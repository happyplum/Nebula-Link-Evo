import { spawn, execFile } from 'node:child_process';
import { Buffer } from 'node:buffer';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const executeFile = promisify(execFile);
const workspaceRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const runtimeRoot = resolve(process.env.NEBULA_RUNTIME_DIR ?? join(tmpdir(), 'nebula-link-evo'));
const serviceNamePattern = /^[a-z0-9][a-z0-9-]{0,48}$/u;
const startupTimeoutMs = 20_000;
const healthTimeoutMs = 2_000;

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli().catch((error) => {
    console.error(`[ERROR] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}

export async function startService({
  name,
  port,
  cwd,
  healthPath,
  executable,
  args = [],
  env = process.env,
}) {
  validateName(name);
  const workingDirectory = resolveFromRoot(cwd);
  const command = executable === 'node' ? process.execPath : resolveFromRoot(executable);
  const commandArgs =
    executable === 'node'
      ? [resolve(workingDirectory, args[0] ?? ''), ...args.slice(1)]
      : [...args];
  const statePath = getStatePath(name);

  try {
    const previous = JSON.parse(await fs.readFile(statePath, 'utf8'));
    const previousProcess = await inspectProcess(previous.pid);
    if (previousProcess) {
      verifyProcessIdentity(previous, previousProcess);
      throw new Error(`${name} is already running as managed PID ${previous.pid}.`);
    }
    await fs.rm(statePath, { force: true });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  if (await isPortOpen(port)) {
    throw new Error(
      `Port ${port} is already in use. The launcher will not adopt an existing process.`
    );
  }

  const expected = { name, port, cwd: workingDirectory, command, args: commandArgs };
  const stdoutPath = join(runtimeRoot, 'logs', `${name}.stdout.log`);
  const stderrPath = join(runtimeRoot, 'logs', `${name}.stderr.log`);
  await fs.mkdir(dirname(stdoutPath), { recursive: true });
  const stdout = await fs.open(stdoutPath, 'a');
  const stderr = await fs.open(stderrPath, 'a');

  const child = spawn(command, commandArgs, {
    cwd: workingDirectory,
    detached: true,
    windowsHide: true,
    stdio: ['ignore', stdout.fd, stderr.fd],
    env,
  });

  try {
    await new Promise((resolveSpawn, rejectSpawn) => {
      child.once('spawn', resolveSpawn);
      child.once('error', rejectSpawn);
    });
  } finally {
    await Promise.all([stdout.close(), stderr.close()]);
  }

  let processInfo;
  try {
    processInfo = await inspectProcess(child.pid);
  } catch (error) {
    try {
      await terminateSpawnedChild(child);
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        `${name} identity lookup failed after spawn and its process tree could not be cleaned up.`,
        { cause: cleanupError }
      );
    }
    throw new Error(`${name} process identity could not be captured after spawn.`, {
      cause: error,
    });
  }
  if (!processInfo) {
    await terminateSpawnedChild(child);
    throw new Error(`${name} stopped before its process identity could be recorded.`);
  }

  const state = {
    ...expected,
    pid: child.pid,
    executablePath: command,
    createdAt: processInfo.CreatedUtc,
    stdoutPath,
    stderrPath,
  };
  verifyProcessIdentity(state, processInfo);
  child.unref();

  try {
    await writeState(statePath, state);
    await waitUntilReady(state, healthPath, Date.now() + startupTimeoutMs);
  } catch (error) {
    try {
      await terminateOwnedProcess(state);
      await removeOwnedState(statePath, state);
      await fs.rm(`${statePath}.${process.pid}.tmp`, { force: true });
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        `${name} failed to start and its process could not be fully cleaned up.`,
        { cause: cleanupError }
      );
    }
    throw error;
  }

  console.log(`[OK] ${name} is ready at http://127.0.0.1:${port}/ (PID ${child.pid})`);
  console.log(`[INFO] ${name} logs: ${stdoutPath} and ${stderrPath}`);
  return state;
}

export async function stopService(name, { ignoreMissing = false } = {}) {
  validateName(name);
  const statePath = getStatePath(name);
  let state;
  try {
    state = JSON.parse(await fs.readFile(statePath, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT' && ignoreMissing) return false;
    if (error.code === 'ENOENT') {
      console.log(`[INFO] No managed process was recorded for ${name}.`);
      return false;
    }
    throw new Error(`Cannot read ${name} process state. Refusing to stop a process.`, {
      cause: error,
    });
  }

  const processInfo = await inspectProcess(state.pid);
  if (!processInfo) {
    await removeOwnedState(statePath, state);
    console.log(`[INFO] ${name} had already stopped.`);
    return false;
  }

  verifyProcessIdentity(state, processInfo);

  await terminateOwnedProcess(state, processInfo);
  const remainingListeners = await listenersForPort(state.port);
  await removeOwnedState(statePath, state);
  if (remainingListeners.length > 0) {
    throw new Error(
      `Stopped the managed ${name} process. Port ${state.port} remains occupied by ${remainingListeners.join(', ')}.`
    );
  }

  console.log(`[OK] Stopped ${name} (PID ${state.pid}).`);
  return true;
}

async function terminateOwnedProcess(state, knownProcessInfo) {
  const processInfo = knownProcessInfo ?? (await inspectProcess(state.pid));
  if (!processInfo) return false;
  verifyProcessIdentity(state, processInfo);

  if (process.platform === 'win32') {
    try {
      await executeFile('taskkill.exe', ['/PID', String(state.pid), '/T', '/F'], {
        windowsHide: true,
        timeout: 10_000,
      });
    } catch (error) {
      if (await inspectProcess(state.pid)) throw error;
    }
  } else {
    try {
      process.kill(state.pid, 'SIGTERM');
    } catch (error) {
      if (await inspectProcess(state.pid)) throw error;
    }
  }

  await waitForExit(state.pid, Date.now() + 10_000);
  return true;
}

async function terminateSpawnedChild(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return false;
  const processInfo = await inspectProcess(child.pid);
  if (!processInfo) return false;

  if (process.platform === 'win32') {
    await executeFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
      windowsHide: true,
      timeout: 10_000,
    });
  } else {
    child.kill('SIGTERM');
  }

  await waitForExit(child.pid, Date.now() + 10_000);
  return true;
}

async function removeOwnedState(statePath, state) {
  try {
    const current = JSON.parse(await fs.readFile(statePath, 'utf8'));
    if (
      current.pid === state.pid &&
      current.name === state.name &&
      current.executablePath === state.executablePath &&
      current.createdAt === state.createdAt
    ) {
      await fs.rm(statePath, { force: true });
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

async function runCli() {
  const [action, name, ...parameters] = process.argv.slice(2);
  if (action === 'start') {
    const [portText, cwd, healthPath, executable, ...args] = parameters;
    const port = Number(portText);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error('A valid TCP port is required.');
    }
    if (!cwd || !healthPath || !executable) {
      throw new Error(
        'Usage: start <name> <port> <cwd> <health-path|-> <node|executable> [args...]'
      );
    }
    await startService({
      name,
      port,
      cwd,
      healthPath: healthPath === '-' ? undefined : healthPath,
      executable,
      args,
    });
    return;
  }

  if (action === 'stop') {
    await stopService(name);
    return;
  }

  throw new Error('Usage: node tools/service-lifecycle.mjs start|stop ...');
}

async function waitUntilReady(state, healthPath, deadline) {
  while (Date.now() < deadline) {
    if (!(await inspectProcess(state.pid))) {
      throw new Error(`${state.name} stopped during startup. See ${state.stderrPath}.`);
    }
    if (healthPath ? await healthCheck(state.port, healthPath) : await isPortOpen(state.port)) {
      const listeners = await listenersForPort(state.port);
      if (listeners.length > 0 && !listeners.includes(state.pid)) {
        throw new Error(`Port ${state.port} was claimed by an unmanaged process.`);
      }
      return;
    }
    await delay(200);
  }
  throw new Error(
    `${state.name} did not become ready on port ${state.port}. See ${state.stderrPath}.`
  );
}

async function healthCheck(port, healthPath) {
  return new Promise((resolveHealth) => {
    const request = http.get(
      { host: '127.0.0.1', port, path: healthPath, timeout: healthTimeoutMs },
      (response) => {
        response.resume();
        resolveHealth(response.statusCode >= 200 && response.statusCode < 400);
      }
    );
    request.once('timeout', () => request.destroy());
    request.once('error', () => resolveHealth(false));
  });
}

async function isPortOpen(port) {
  return new Promise((resolveOpen) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    socket.once('connect', () => {
      socket.destroy();
      resolveOpen(true);
    });
    socket.once('error', () => resolveOpen(false));
  });
}

async function listenersForPort(port) {
  if (process.platform !== 'win32') return [];
  try {
    const script = [
      '$Error.Clear()',
      '$connections = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue)',
      "$queryErrors = @($Error | Where-Object { $_.FullyQualifiedErrorId -ne 'CmdletizationQuery_NotFound,Get-NetTCPConnection' })",
      'if ($queryErrors.Count -gt 0) { [Console]::Error.WriteLine($queryErrors[0].Exception.Message); exit 1 }',
      `$ids = @($connections | Where-Object { $_.LocalPort -eq ${Number(port)} } | Select-Object -ExpandProperty OwningProcess -Unique)`,
      "[Console]::Out.Write([string]::Join(',', [string[]]$ids))",
      'exit 0',
    ].join('; ');
    const encodedScript = Buffer.from(script, 'utf16le').toString('base64');
    const { stdout } = await executeFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodedScript],
      { windowsHide: true, timeout: 15_000 }
    );
    return stdout.trim().split(',').filter(Boolean).map(Number);
  } catch (error) {
    const details = [
      `code=${error.code ?? 'unknown'}`,
      `killed=${Boolean(error.killed)}`,
      `signal=${error.signal ?? 'none'}`,
      String(error.stderr ?? '').trim(),
    ]
      .filter(Boolean)
      .join('; ');
    throw new Error(`Cannot verify listeners for port ${port}: ${details}`, { cause: error });
  }
}

async function inspectProcess(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return null;
  if (process.platform === 'win32') {
    const command =
      `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue; ` +
      'if ($p) { [pscustomobject]@{ Path=$p.ExecutablePath; CommandLine=$p.CommandLine; ' +
      'CreatedUtc=([DateTime]$p.CreationDate).ToUniversalTime().ToString("o") } | ConvertTo-Json -Compress }';
    try {
      const { stdout } = await executeFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', command],
        { windowsHide: true, timeout: 5_000 }
      );
      return stdout.trim() ? JSON.parse(stdout) : null;
    } catch (error) {
      throw new Error(`Cannot verify managed process PID ${pid}: ${error.message}`, {
        cause: error,
      });
    }
  }

  try {
    process.kill(pid, 0);
    const commandLine = await fs.readFile(`/proc/${pid}/cmdline`, 'utf8');
    const executablePath = await fs.realpath(`/proc/${pid}/exe`);
    const stat = await fs.stat(`/proc/${pid}`);
    return {
      Path: executablePath,
      CommandLine: commandLine.replaceAll('\0', ' '),
      CreatedUtc: stat.birthtime.toISOString(),
    };
  } catch {
    return null;
  }
}

function verifyProcessIdentity(state, processInfo) {
  const expectedPath = normalizePath(state.executablePath);
  const actualPath = normalizePath(processInfo.Path ?? '');
  const commandLine = normalizeCommandLine(processInfo.CommandLine ?? '');
  const expectedArguments = [state.executablePath, ...state.args].map(normalizeCommandLine);
  const commandMatches = expectedArguments.every((argument) => commandLine.includes(argument));
  const timeMatches = Boolean(state.createdAt) && processInfo.CreatedUtc === state.createdAt;

  if (actualPath !== expectedPath || !commandMatches || !timeMatches) {
    throw new Error(
      `PID ${state.pid} no longer matches the recorded ${state.name} process. Refusing to stop it.`
    );
  }
}

async function waitForExit(pid, deadline) {
  while (Date.now() < deadline) {
    if (!(await inspectProcess(pid))) return;
    await delay(100);
  }
  throw new Error(`Managed process PID ${pid} did not exit.`);
}

async function writeState(statePath, state) {
  await fs.mkdir(dirname(statePath), { recursive: true });
  const temporaryPath = `${statePath}.${process.pid}.tmp`;
  await fs.writeFile(temporaryPath, JSON.stringify(state, null, 2), { mode: 0o600, flag: 'wx' });
  await fs.rename(temporaryPath, statePath);
}

function getStatePath(name) {
  return join(runtimeRoot, 'processes', `${name}.json`);
}

function resolveFromRoot(path) {
  return isAbsolute(path) ? resolve(path) : resolve(workspaceRoot, path);
}

function normalizePath(path) {
  return resolve(path).toLowerCase().replaceAll('/', '\\');
}

function normalizeCommandLine(value) {
  return value.toLowerCase().replaceAll('/', '\\').replaceAll('"', '').trim();
}

function validateName(name) {
  if (!serviceNamePattern.test(name ?? '')) throw new Error('Invalid managed process name.');
}

function delay(ms) {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}
