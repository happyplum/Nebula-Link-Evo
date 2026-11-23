import { buildApp } from '../../../ai-chat-service/dist/app.js';

const configPath = required('AI_CHAT_E2E_CONFIG_PATH');
const dataDir = required('AI_CHAT_E2E_DATA_DIR');
const trustedPluginLockPath = required('AI_CHAT_E2E_PLUGIN_LOCK_PATH');
const gatewayUrl = required('PROXY_ADAPTER_URL');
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
    corsOrigins: ['*'],
    skillDirectories: [],
  },
});

let closing = false;
const shutdown = async () => {
  if (closing) return;
  closing = true;
  await app.close();
  process.exitCode = 0;
};
process.once('SIGINT', () => void shutdown());
process.once('SIGTERM', () => void shutdown());
const url = await app.listen({ host: '127.0.0.1', port: 0 });
process.stdout.write(`E2E_AI_CHAT_READY ${JSON.stringify({ url })}\n`);

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}
