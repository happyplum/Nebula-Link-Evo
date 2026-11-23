import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { once } from 'node:events';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const helperPath = fileURLToPath(new URL('./service-lifecycle.mjs', import.meta.url));
const workspaceRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));

test('managed service starts on its own port and stops by the recorded process identity', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nebula-lifecycle-'));
  const runtimeRoot = join(root, 'runtime');
  const serviceRoot = join(root, 'service');
  await mkdir(serviceRoot);
  const entryPath = join(serviceRoot, 'server.mjs');
  await writeFile(
    entryPath,
    `import http from 'node:http';\n` +
      `http.createServer((request, response) => { response.writeHead(200); response.end('ok'); }).listen(Number(process.argv[2]), '127.0.0.1');\n`
  );
  const port = await findAvailablePort();
  const env = { ...process.env, NEBULA_RUNTIME_DIR: runtimeRoot };
  const statePath = join(runtimeRoot, 'processes', 'isolated-test.json');
  let state;
  let restoreStateBeforeCleanup = false;

  try {
    await runLifecycle(
      [
        'start',
        'isolated-test',
        String(port),
        serviceRoot,
        '/health',
        'node',
        entryPath,
        String(port),
      ],
      env
    );
    const response = await globalThis.fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'ok');

    state = JSON.parse(await readFile(statePath, 'utf8'));
    assert.equal(state.port, port);
    assert.equal(resolve(state.cwd), serviceRoot);
    assert.ok(state.pid > 0);
    assert.equal(typeof state.createdAt, 'string');

    const legacyState = { ...state };
    delete legacyState.createdAt;
    await writeFile(statePath, JSON.stringify(legacyState));
    restoreStateBeforeCleanup = true;
    const legacyStop = await runLifecycleResult(['stop', 'isolated-test'], env);
    assert.notEqual(legacyStop.code, 0);
    assert.match(legacyStop.stderr, /no longer matches/u);
    assert.equal((await globalThis.fetch(`http://127.0.0.1:${port}/health`)).status, 200);

    await writeFile(statePath, JSON.stringify(state));
    restoreStateBeforeCleanup = false;

    await runLifecycle(['stop', 'isolated-test'], env);
    await assert.rejects(globalThis.fetch(`http://127.0.0.1:${port}/health`));
  } finally {
    if (restoreStateBeforeCleanup && state) {
      await writeFile(statePath, JSON.stringify(state)).catch(() => {});
    }
    await runLifecycle(['stop', 'isolated-test'], env).catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('start refuses to adopt an unmanaged listener', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nebula-lifecycle-'));
  const runtimeRoot = join(root, 'runtime');
  const server = createServer((_request, response) => response.end('owned by test'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const env = { ...process.env, NEBULA_RUNTIME_DIR: runtimeRoot };

  try {
    const result = await runLifecycleResult(
      ['start', 'isolated-foreign', String(port), root, '-', 'node', helperPath],
      env
    );
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /already in use/u);
    assert.equal(
      await (await globalThis.fetch(`http://127.0.0.1:${port}`)).text(),
      'owned by test'
    );
    await assert.rejects(readFile(join(runtimeRoot, 'processes', 'isolated-foreign.json')));
  } finally {
    server.close();
    await once(server, 'close');
    await rm(root, { recursive: true, force: true });
  }
});

test('stop refuses a state record whose PID belongs to a different process', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nebula-lifecycle-'));
  const runtimeRoot = join(root, 'runtime');
  const stateRoot = join(runtimeRoot, 'processes');
  const currentExecutable = process.execPath;
  const serviceState = {
    name: 'isolated-identity',
    pid: process.pid,
    port: await findAvailablePort(),
    executablePath: currentExecutable,
    args: ['unrelated-child.mjs'],
    createdAt: new Date().toISOString(),
  };
  const env = { ...process.env, NEBULA_RUNTIME_DIR: runtimeRoot };
  await mkdir(stateRoot, { recursive: true });
  await writeFile(join(stateRoot, 'isolated-identity.json'), JSON.stringify(serviceState));

  try {
    const result = await runLifecycleResult(['stop', 'isolated-identity'], env);
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /Refusing to stop it/u);
    process.kill(process.pid, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function findAvailablePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  server.close();
  await once(server, 'close');
  return port;
}

async function runLifecycle(args, env) {
  const result = await runLifecycleResult(args, env);
  assert.equal(result.code, 0, result.stderr || result.stdout);
  return result;
}

async function runLifecycleResult(args, env) {
  const child = spawn(process.execPath, [helperPath, ...args], {
    cwd: workspaceRoot,
    env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
  child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
  const [code] = await once(child, 'close');
  return { code, stdout, stderr };
}
