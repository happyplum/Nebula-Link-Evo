import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  cp,
  lstat,
  mkdir,
  readFile,
  realpath,
  writeFile,
  link,
} from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withE2EResources } from './e2e-process-lifecycle.mjs';

const exec = promisify(execFile);
const repository = resolve(fileURLToPath(new URL('..', import.meta.url)));
const portBase = Number(
  process.env.NEBULA_SMOKE_PORT_BASE ?? process.env.NEBULA_SMOKE_PROXY_PORT ?? 3000
);
const proxyPort = readPort('NEBULA_SMOKE_PROXY_PORT', portBase);
const aiChatPort = readPort('NEBULA_SMOKE_AI_CHAT_PORT', portBase + 1);
const e2ePort = readPort('NEBULA_SMOKE_AI_E2E_PORT', portBase + 2);
const ports = [proxyPort, aiChatPort, e2ePort, 5173, 7880];
if (ports.some((port) => !Number.isSafeInteger(port) || port < 1 || port > 65535) || new Set(ports).size !== ports.length) {
  throw new Error('Smoke ports must be unique TCP ports in the 1..65535 range.');
}

if (process.platform !== 'win32') {
  throw new Error('This smoke test requires Windows batch launchers.');
}

function readPort(name, fallback) {
  const value = process.env[name];
  if (value === undefined || value === '') return fallback;
  if (!/^\d+$/u.test(value)) throw new Error(`${name} must contain a TCP port number.`);
  return Number(value);
}

await withE2EResources({ workspaceRoot: repository, name: 'admin-launcher-smoke' }, async (scope) => {
  const workspace = join(scope.root, 'workspace');
  await copyWorkspace(repository, workspace);
  const provider = await startFakeProvider(scope);
  await writeFixture(workspace, provider.url, proxyPort);

  const env = {
    ...process.env,
    NODE_ENV: 'production',
    PROXY_PORT: String(proxyPort),
    AI_CHAT_SERVICE_PORT: String(aiChatPort),
    AI_E2E_PORT: String(e2ePort),
    MANAGEMENT_UI_PORT: '5173',
    PROXY_ADAPTER_URL: `http://127.0.0.1:${proxyPort}`,
    AI_CHAT_SERVICE_URL: `http://127.0.0.1:${aiChatPort}`,
    AI_CHAT_CONFIG_PATH: join(workspace, 'config', 'config.json'),
    AI_CHAT_DATA_DIR: join(scope.root, 'runtime', 'ai-chat-service'),
    AI_E2E_DB_PATH: join(scope.root, 'runtime', 'ai-e2e.sqlite'),
    NEBULA_RUNTIME_DIR: join(scope.root, 'runtime'),
    NEBULA_LIVEKIT_SKIP_UPDATE_CHECK: '1',
    DEBUG_UI_AI_TARGET: `http://127.0.0.1:${aiChatPort}`,
    DEBUG_UI_PROXY_TARGET: `http://127.0.0.1:${proxyPort}`,
    DEBUG_UI_E2E_TARGET: `http://127.0.0.1:${e2ePort}`,
    MANAGEMENT_AI_URL: `http://127.0.0.1:${aiChatPort}`,
    MANAGEMENT_PROXY_URL: `http://127.0.0.1:${proxyPort}`,
    MANAGEMENT_E2E_URL: `http://127.0.0.1:${e2ePort}`,
  };

  await assertPortsFree(ports);
  await runPnpm(
    scope,
    workspace,
    ['--config.registry=https://registry.npmjs.org', 'install', '--offline', '--frozen-lockfile'],
    env
  );
  await assertPortsFree(ports);

  await runLifecyclePhase(scope, workspace, env, 'start', 'management-ui', provider);

  console.log('[smoke] restart production services');
  await runLifecyclePhase(scope, workspace, env, 'start', 'management-ui', provider);

  console.log('[smoke] start and stop development services');
  await runLifecyclePhase(scope, workspace, env, 'start:dev', 'management-ui-dev', provider);

  console.log('[smoke] verify stop preserves an outside listener');
  const foreign = await startForeignListener(scope, aiChatPort);
  await runPnpm(scope, workspace, ['stop'], env);
  assert.equal(await isAlive(foreign.pid), true);
  assert.equal((await listeningPorts([aiChatPort]))[0]?.pid, foreign.pid);
  await foreign.close();
  await waitForExit(foreign.child);
  await assertNoModelRequests(provider);
  console.log('[smoke] production, restart, development, and stop checks passed');
});

async function copyWorkspace(source, target) {
  await mkdir(target);
  const ignoredDirectories = new Set([
    '.git', '.tmp', 'node_modules', 'dist', 'build', 'coverage', 'data',
    '.vite', '.cache', '.turbo', '.next', '.parcel-cache', 'playwright-report', 'test-results',
  ]);
  const { stdout } = await exec('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
    cwd: source,
    encoding: 'buffer',
    maxBuffer: 32 * 1024 * 1024,
  });
  const inventory = Buffer.isBuffer(stdout) ? stdout.toString('utf8') : String(stdout);
  for (const file of inventory.split('\0').filter(Boolean)) {
    const segments = file.replaceAll('\\', '/').split('/');
    if (
      segments.some((segment) => ignoredDirectories.has(segment)) ||
      segments.at(-1)?.startsWith('.env') ||
      segments.at(-1)?.endsWith('.tsbuildinfo') ||
      (segments.at(-1) === 'config.json' && segments.at(-2) === 'config')
    ) {
      continue;
    }
    const from = join(source, ...segments);
    const to = join(target, ...segments);
    const stat = await lstat(from);
    if (stat.isSymbolicLink() || !stat.isFile()) continue;
    await mkdir(dirname(to), { recursive: true });
    if (segments.at(-1) === 'livekit-server.exe') await link(from, to);
    else await cp(from, to);
  }
  const livekitSource = join(source, 'tools', 'livekit');
  const livekitTarget = join(target, 'tools', 'livekit');
  await mkdir(livekitTarget, { recursive: true });
  for (const name of ['livekit-server.exe', '.version']) {
    const from = join(livekitSource, name);
    const to = join(livekitTarget, name);
    const stat = await lstat(from);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`Required offline LiveKit file is missing or redirected: tools/livekit/${name}`);
    }
    if (name === 'livekit-server.exe') await link(from, to);
    else await cp(from, to);
  }
  await readFile(join(target, 'pnpm-lock.yaml'));
  const stat = await lstat(target);
  if (stat.isSymbolicLink() || resolve(await realpath(target)) !== resolve(target)) {
    throw new Error('Temporary workspace path was redirected.');
  }
}

async function writeFixture(workspace, providerUrl, selectedProxyPort) {
  const configDirectory = join(workspace, 'config');
  await mkdir(configDirectory, { recursive: true });
  const config = {
    version: '2.0',
    description: 'Local launcher smoke fixture',
    providers: {
      smoke: {
        enabled: true,
        npmPackage: '@ai-sdk/openai-compatible',
        baseUrl: providerUrl,
        apiKey: '{SMOKE_PROVIDER_KEY}',
        models: {
          'smoke-model': { type: 'multimodal', capabilities: ['decision', 'vision'] },
        },
      },
    },
    defaults: {
      mode: 'unified',
      decision: 'smoke/smoke-model',
      vision: 'smoke/smoke-model',
    },
    mcp: { enabled: false, servers: {} },
    settings: { timeout: 1000, maxRetries: 0, temperature: 0, maxTokens: 64, maxSteps: 1 },
  };
  await writeFile(join(configDirectory, 'config.json'), JSON.stringify(config, null, 2), {
    mode: 0o600,
  });
  await writeFile(
    join(workspace, '.env'),
    [
      'SMOKE_PROVIDER_KEY=offline-smoke-key',
      'CORS_ORIGINS=http://localhost:5173,http://127.0.0.1:5173',
      'AI_CHAT_CONFIG_PATH=config/config.json',
      'AI_CHAT_DATA_DIR=../.tmp/runtime/ai-chat-service',
      'AI_E2E_DB_PATH=../.tmp/runtime/ai-e2e.sqlite',
      'NEBULA_LIVEKIT_SKIP_UPDATE_CHECK=1',
      '',
    ].join('\n'),
    { mode: 0o600 }
  );

  const lockPath = join(
    workspace,
    'services',
    'ai-chat-service',
    'trusted-harness-plugins.lock.json'
  );
  const deploymentLock = JSON.parse(await readFile(lockPath, 'utf8'));
  const gateways = deploymentLock.mcp?.filter((entry) => entry.serverName === 'gateway') ?? [];
  assert.equal(gateways.length, 1, 'isolated deployment lock must contain one gateway record');
  assert.equal(gateways[0].url, 'http://127.0.0.1:3000/mcp', 'unexpected gateway lock baseline');
  gateways[0].url = `http://127.0.0.1:${selectedProxyPort}/mcp`;
  await writeFile(lockPath, JSON.stringify(deploymentLock, null, 2) + '\n', { mode: 0o600 });
}

async function startFakeProvider(scope) {
  const path = join(scope.root, 'fake-provider.mjs');
  await writeFile(
    path,
    [
      "import http from 'node:http';",
      'let calls = 0;',
      "const server=http.createServer((req,res)=>{",
      "if(req.url==='/__smoke/count'){res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({calls}));return;}",
      "calls++;res.writeHead(404);res.end();",
      '});',
      "server.listen(0,'127.0.0.1',()=>process.stdout.write(JSON.stringify({port:server.address().port})+'\\n'));",
    ].join('\n'),
    { mode: 0o600 }
  );
  const child = scope.spawn(process.execPath, [path], {
    cwd: scope.root,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const address = await firstJsonLine(child, scope);
  return {
    child,
    url: 'http://127.0.0.1:' + address.port + '/v1',
    async assertUnused() {
      const response = await globalThis.fetch('http://127.0.0.1:' + address.port + '/__smoke/count');
      assert.equal((await response.json()).calls, 0, 'no AI inference is allowed during launcher smoke');
    },
  };
}

async function startForeignListener(scope, port) {
  await assertPortsFree([port]);
  const path = join(scope.root, 'foreign-listener.mjs');
  await writeFile(
    path,
    [
      "import http from 'node:http';",
      "const server=http.createServer((req,res)=>{if(req.url==='/stop'){res.end('ok');server.close(()=>process.exit(0));return;}res.end('foreign');});",
      "server.listen(" + port + ",'127.0.0.1',()=>process.stdout.write(JSON.stringify({pid:process.pid})+'\\n'));",
    ].join('\n'),
    { mode: 0o600 }
  );
  const child = scope.spawn(process.execPath, [path], {
    cwd: scope.root,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const metadata = await firstJsonLine(child, scope);
  return {
    pid: metadata.pid,
    child,
    async close() {
      await globalThis.fetch('http://127.0.0.1:' + port + '/stop', { method: 'POST' });
    },
  };
}

async function firstJsonLine(child, scope) {
  let output = '';
  return scope.wait(
    new Promise((resolve, reject) => {
      child.stdout.on('data', (chunk) => {
        output += String(chunk);
        const line = output.split(/\r?\n/u).find((value) => value.startsWith('{'));
        if (line) resolve(JSON.parse(line));
      });
      child.stderr.on('data', (chunk) => {
        output += String(chunk);
      });
      child.once('error', reject);
      child.once('exit', (code) => {
        if (code !== 0) reject(new Error('Fixture process exited early: ' + output));
      });
    })
  );
}

async function runLifecyclePhase(scope, workspace, env, script, uiService, provider) {
  let states = [];
  let failure;
  try {
    await assertPortsFree(ports);
    await runPnpm(scope, workspace, [script], env);
    states = await readAndVerifyStates(workspace, env.NEBULA_RUNTIME_DIR, uiService);
    await assertOwnedListeners(ports, states);
    await assertServices();
    await assertNoModelRequests(provider);
  } catch (error) {
    failure = error;
  } finally {
    const cleanupErrors = [];
    try {
      if (states.length === 0) {
        states = await readExistingStates(workspace, env.NEBULA_RUNTIME_DIR);
      }
    } catch (error) {
      cleanupErrors.push(error);
    }
    try {
      // The real stop helper rechecks PID, command, creation time, and listener ownership.
      await stopPhase(scope, workspace, env);
      await assertPortsFree(ports);
      await assertStateProcessesStopped(states);
    } catch (cleanupError) {
      cleanupErrors.push(cleanupError);
    }
    if (cleanupErrors.length) {
      const cleanupError = new AggregateError(cleanupErrors, 'Owned service cleanup failed');
      failure = failure
        ? new AggregateError([failure, cleanupError], 'Smoke phase failed and owned service cleanup failed')
        : cleanupError;
    }
  }
  if (failure) throw failure;
}

async function stopPhase(scope, workspace, env) {
  let firstError;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await runPnpm(scope, workspace, ['stop'], env);
    } catch (error) {
      firstError ??= error;
    }
    if ((await listeningPorts(ports)).length === 0) {
      if (firstError) throw firstError;
      return;
    }
  }
  if (firstError) throw firstError;
  await assertPortsFree(ports);
}

async function runPnpm(scope, workspace, args, env) {
  const child = scope.spawn('pnpm.cmd', args, {
    cwd: workspace,
    env,
    stdio: 'inherit',
    shell: true,
  });
  const code = await scope.waitForExit(child);
  assert.equal(code, 0, 'pnpm ' + args.join(' ') + ' must succeed');
}

async function assertServices() {
  const base = 'http://127.0.0.1:5173';
  const redirect = await globalThis.fetch(base + '/', { redirect: 'manual' });
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.get('location'), '/debug/#/overview');

  const overviewResponse = await requestUntilReady(base + '/api/v1/admin/overview', {
    headers: { Origin: base },
  });
  const overview = await readJsonResponse(overviewResponse, '/api/v1/admin/overview');
  assert.equal(overview.status, 'ready', 'AI gateway overview must report a ready runtime');
  assert.equal(overview.runtimeAvailable, true);
  assert.ok(Number.isSafeInteger(overview.activeRevision?.id) && overview.activeRevision.id > 0);
  assert.ok(Number.isFinite(Date.parse(overview.activeRevision.createdAt)));
  assert.equal(overview.migrationStatus?.status, 'ready');

  const projectsResponse = await requestUntilReady(base + '/api/v1/projects');
  const projects = await readJsonResponse(projectsResponse, '/api/v1/projects');
  assert.ok(Array.isArray(projects.data?.projects), 'projects must belong to the ai-e2e success envelope');
  assert.ok(typeof projects.meta?.requestId === 'string' && projects.meta.requestId.length > 0);
  for (const project of projects.data.projects) {
    assert.ok(typeof project.id === 'string' && typeof project.name === 'string');
    assert.ok(typeof project.createdBy === 'string' && typeof project.createdAt === 'string');
    assert.ok(typeof project.updatedAt === 'string');
  }

  const attentionResponse = await requestUntilReady(base + '/api/v1/admin/e2e/attention?limit=1&offset=0');
  const attention = await readJsonResponse(attentionResponse, '/api/v1/admin/e2e/attention');
  assert.ok(Array.isArray(attention.data?.items), 'attention must belong to the ai-e2e success envelope');
  assert.ok(Number.isSafeInteger(attention.data.total) && attention.data.total >= attention.data.items.length);
  assert.equal(attention.data.limit, 1);
  assert.equal(attention.data.offset, 0);
  assert.ok(typeof attention.meta?.requestId === 'string' && attention.meta.requestId.length > 0);
  for (const item of attention.data.items) {
    assert.ok(['failed_run', 'open_decision'].includes(item.kind));
    assert.ok(['run', 'authoring'].includes(item.contextType));
    assert.ok(typeof item.projectId === 'string' && typeof item.title === 'string');
  }

  const healthResponse = await requestUntilReady(base + '/api/v1/health');
  const health = await readJsonResponse(healthResponse, '/api/v1/health');
  assert.equal(health.status, 'healthy', 'proxy-adapter must own /api/v1/health');
  assert.equal(typeof health.mcp?.enabled, 'boolean');
  assert.ok(Array.isArray(health.mcp?.servers));
  assert.ok(health.mcp.servers.every((server) =>
    typeof server.name === 'string' && typeof server.running === 'boolean' && typeof server.toolsCount === 'number'
  ));
  assert.equal(typeof health.services?.playwright, 'string');

  const debugUrl = base + '/debug/';
  const debugResponse = await requestUntilReady(debugUrl);
  assert.match(debugResponse.headers.get('content-type') ?? '', /text\/html/u);
  const html = await debugResponse.text();
  assert.match(html, /<div\s+id=["']root["']/iu, '/debug/ must serve the debug application shell');
  const moduleSources = [...html.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/giu)].map((match) => match[1]);
  assert.ok(moduleSources.length > 0, '/debug/ must reference an executable JavaScript module');
  for (const source of moduleSources) {
    const scriptUrl = new URL(source, debugUrl).toString();
    const scriptResponse = await requestUntilReady(scriptUrl);
    assert.match(scriptResponse.headers.get('content-type') ?? '', /javascript|ecmascript/iu);
    const script = await scriptResponse.text();
    assert.ok(script.length > 0 && !/^\s*<!doctype\s+html/iu.test(script));
  }
}

async function readJsonResponse(response, path) {
  assert.equal(response.status, 200, `${path} must return HTTP 200`);
  assert.match(response.headers.get('content-type') ?? '', /application\/json/iu, `${path} must return JSON`);
  const body = await response.text();
  assert.ok(!/^\s*<!doctype\s+html/iu.test(body), `${path} returned an HTML page instead of its owner API response`);
  try {
    return JSON.parse(body);
  } catch (error) {
    throw new Error(`${path} returned invalid JSON`, { cause: error });
  }
}

async function requestUntilReady(url, options = {}) {
  const until = Date.now() + 120_000;
  let lastError;
  while (Date.now() < until) {
    let response;
    try {
      response = await globalThis.fetch(url, { ...options, signal: AbortSignal.timeout(3000) });
    } catch (error) {
      lastError = error;
    }
    if (response?.status === 200) return response;
    if (response && response.status >= 400 && response.status < 500) {
      throw new Error(url + ' returned HTTP ' + response.status);
    }
    if (response) lastError = new Error(url + ' returned HTTP ' + response.status);
    await new Promise((done) => setTimeout(done, 400));
  }
  throw new Error('Service did not become ready at ' + url, { cause: lastError });
}

async function assertNoModelRequests(provider) {
  await provider.assertUnused();
}

async function assertPortsFree(expected) {
  const current = await listeningPorts(expected);
  if (current.length) {
    throw new Error(
      'Refusing to touch occupied ports: ' +
        current.map((item) => ':' + item.port + ' PID ' + item.pid + ' (' + item.name + ')').join(', ')
    );
  }
}

async function assertOwnedListeners(expected, owned) {
  const current = await listeningPorts(expected);
  const ownedPids = await processTreeFromStates(owned);
  const outsiders = current.filter((item) => !ownedPids.has(item.pid));
  if (outsiders.length) {
    throw new Error(
      'Expected service port belongs to an outside process: ' +
        outsiders.map((item) => ':' + item.port + ' PID ' + item.pid + ' (' + item.name + ')').join(', ')
    );
  }
}

async function listeningPorts(expected) {
  const code =
    '$p=@(' +
    expected.join(',') +
    '); Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { $p -contains $_.LocalPort } | ForEach-Object { $x=Get-CimInstance Win32_Process -Filter "ProcessId=$($_.OwningProcess)" -ErrorAction SilentlyContinue; [pscustomobject]@{port=$_.LocalPort;pid=$_.OwningProcess;name=if($x){$x.Name}else{"unknown"}} } | ConvertTo-Json -Compress';
  const result = await executePowerShell(code);
  if (!result.stdout.trim()) return [];
  const decoded = JSON.parse(result.stdout);
  return Array.isArray(decoded) ? decoded : [decoded];
}

async function readAndVerifyStates(workspace, runtimeRoot, uiService) {
  const names = ['livekit', 'proxy-adapter', 'ai-chat-service', 'ai-e2e', uiService];
  const states = await readStates(workspace, runtimeRoot, names, false);
  assert.equal(states.length, names.length, 'launcher must record every expected service');
  return states;
}

async function readExistingStates(workspace, runtimeRoot) {
  return readStates(workspace, runtimeRoot, [
    'livekit', 'proxy-adapter', 'ai-chat-service', 'ai-e2e', 'management-ui', 'management-ui-dev',
  ], true);
}

async function readStates(workspace, runtimeRoot, names, allowMissing) {
  const stateDirectory = join(runtimeRoot, 'processes');
  const states = [];
  for (const name of names) {
    const statePath = join(stateDirectory, name + '.json');
    let state;
    try {
      state = JSON.parse(await readFile(statePath, 'utf8'));
    } catch (error) {
      if (allowMissing && error.code === 'ENOENT') continue;
      throw error;
    }
    const expected = expectedCwd(workspace, name);
    assert.equal(normalizePath(state.cwd), normalizePath(expected), `${name} state CWD must be the isolated clone`);
    assert.equal(state.name, name);
    assert.ok(Number.isSafeInteger(state.pid) && state.pid > 0, `${name} state must record its PID`);
    assert.ok(state.createdAt && state.executablePath && Array.isArray(state.args), `${name} state is incomplete`);
    const processInfo = await inspectProcess(state.pid);
    assert.ok(processInfo, `${name} managed PID ${state.pid} is not running`);
    verifyStateIdentity(state, processInfo);
    states.push(state);
  }
  return states;
}

function verifyStateIdentity(state, processInfo) {
  const normalize = (value) => normalizePath(String(value ?? '')).replaceAll('"', '');
  const normalizeArgument = (value) =>
    isAbsolute(value)
      ? normalize(value)
      : String(value).toLowerCase().replaceAll('/', '\\').replaceAll('"', '').trim();
  assert.equal(normalize(processInfo.Path), normalize(state.executablePath), `${state.name} executable mismatch`);
  const commandLine = String(processInfo.CommandLine ?? '').toLowerCase().replaceAll('/', '\\').replaceAll('"', '');
  for (const argument of [state.executablePath, ...state.args]) {
    assert.ok(commandLine.includes(normalizeArgument(argument)), `${state.name} command line mismatch`);
  }
  assert.ok(
    Math.abs(Date.parse(processInfo.CreatedUtc) - Date.parse(state.createdAt)) < 10_000,
    `${state.name} process creation time mismatch`
  );
}

function normalizePath(value) {
  return resolve(value).toLowerCase().replaceAll('/', '\\');
}

function expectedCwd(workspace, name) {
  const suffix = {
    livekit: 'tools/livekit',
    'proxy-adapter': 'services/proxy-adapter',
    'ai-chat-service': 'services/ai-chat-service',
    'ai-e2e': 'services/ai-e2e',
    'management-ui-dev': 'apps/debug-ui',
    'management-ui': '.',
  }[name];
  assert.ok(suffix, `unexpected managed process state ${name}`);
  return join(workspace, suffix);
}

async function inspectProcess(pid) {
  const code =
    `$p=Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}" -ErrorAction SilentlyContinue; ` +
    'if($p){[pscustomobject]@{Path=$p.ExecutablePath;CommandLine=$p.CommandLine;CreatedUtc=([DateTime]$p.CreationDate).ToUniversalTime().ToString("o")} | ConvertTo-Json -Compress}';
  const result = await executePowerShell(code);
  return result.stdout.trim() ? JSON.parse(result.stdout) : null;
}

async function processTreeFromStates(states) {
  const code =
    'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,@{Name="CreatedUtc";Expression={([DateTime]$_.CreationDate).ToUniversalTime().ToString("o")}} | ConvertTo-Json -Compress';
  const result = await executePowerShell(code);
  const decoded = JSON.parse(result.stdout || '[]');
  const processes = Array.isArray(decoded) ? decoded : [decoded];
  const ancestry = new Map(states.map((state) => [state.pid, Date.parse(state.createdAt)]));
  const pids = new Set(ancestry.keys());
  for (let changed = true; changed;) {
    changed = false;
    for (const item of processes) {
      const parentCreated = ancestry.get(item.ParentProcessId);
      const pid = Number(item.ProcessId);
      if (parentCreated !== undefined && !ancestry.has(pid) && Date.parse(item.CreatedUtc) >= parentCreated) {
        ancestry.set(pid, Date.parse(item.CreatedUtc));
        pids.add(pid);
        changed = true;
      }
    }
  }
  return pids;
}

async function assertStateProcessesStopped(states) {
  const until = Date.now() + 15_000;
  while (Date.now() < until) {
    const remaining = [];
    for (const state of states) {
      const processInfo = await inspectProcess(state.pid);
      if (processInfo && Math.abs(Date.parse(processInfo.CreatedUtc) - Date.parse(state.createdAt)) < 10_000) {
        remaining.push(state.name + ':' + state.pid);
      }
    }
    if (remaining.length === 0) return;
    await new Promise((done) => setTimeout(done, 200));
  }
  throw new Error('Managed service processes remain after stop: ' + states.map((state) => state.name + ':' + state.pid).join(', '));
}

async function alivePids(ids) {
  if (ids.length === 0) return [];
  const code =
    '$p=@(' +
    ids.join(',') +
    '); Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $p -contains $_.ProcessId } | Select-Object -ExpandProperty ProcessId | ConvertTo-Json -Compress';
  const result = await executePowerShell(code);
  if (!result.stdout.trim()) return [];
  const decoded = JSON.parse(result.stdout);
  return (Array.isArray(decoded) ? decoded : [decoded]).map(Number);
}

async function isAlive(pid) {
  return (await alivePids([pid])).includes(pid);
}

async function waitForExit(child) {
  await new Promise((resolve, reject) => {
    if (child.exitCode !== null) return resolve();
    child.once('error', reject);
    child.once('exit', resolve);
  });
}

async function executePowerShell(command) {
  return exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024,
  });
}
