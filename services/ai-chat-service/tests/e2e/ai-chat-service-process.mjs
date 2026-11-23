import { buildApp } from '../../dist/app.js';
import { createHarnessRuntime } from '../../dist/harness/runtime.js';

const configPath = requireEnvironment('AI_CHAT_E2E_CONFIG_PATH');
const dataDir = requireEnvironment('AI_CHAT_E2E_DATA_DIR');
const trustedPluginLockPath = requireEnvironment('AI_CHAT_E2E_PLUGIN_LOCK_PATH');
const gatewayUrl = requireEnvironment('PROXY_ADAPTER_URL');
const app = await buildApp({
  configPath,
  dataDir,
  trustedPluginLockPath,
  skipBackups: true,
  skipPreflight: true,
  serviceConfig: {
    port: 0,
    host: '127.0.0.1',
    logLevel: 'error',
    gatewayUrl,
    corsOrigins: process.env.AI_CHAT_E2E_UI_ORIGIN ? [process.env.AI_CHAT_E2E_UI_ORIGIN] : ['*'],
    skillDirectories: [],
  },
  harnessFactory: (options) => createHarnessRuntime(options),
});

let closing = false;
let resolveShutdown;
const shutdownComplete = new Promise((resolve) => {
  resolveShutdown = resolve;
});
const shutdown = async () => {
  if (closing) return;
  closing = true;
  await app.close();
  resolveShutdown();
};
process.once('SIGINT', () => void shutdown());
process.once('SIGTERM', () => void shutdown());

const configuredPort = Number(process.env.AI_CHAT_E2E_PORT ?? 0);
if (!Number.isSafeInteger(configuredPort) || configuredPort < 0 || configuredPort > 65_535) {
  throw new Error('AI_CHAT_E2E_PORT must be a valid port');
}
const url = await app.listen({ host: '127.0.0.1', port: configuredPort });
process.stdout.write(`E2E_AI_CHAT_READY ${JSON.stringify({ url })}\n`);
await shutdownComplete;

function requireEnvironment(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}
