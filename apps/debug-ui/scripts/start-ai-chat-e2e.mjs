import { appendFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withE2EResources } from '../../../tools/e2e-process-lifecycle.mjs';
import { startOpenAiFixture } from '../../../services/ai-chat-service/tests/e2e/openai-fixture-server.mjs';

process.exitCode = await withE2EResources(
  {
    workspaceRoot: fileURLToPath(new URL('../../..', import.meta.url)),
    parentRoot: requireEnvironment('NEBULA_E2E_RUN_ROOT'),
    name: 'ai-chat-' + (process.env.AI_CHAT_E2E_INSTANCE ?? 'default'),
  },
  async (scope) => {
    const gatewayUrl = requireEnvironment('PROXY_ADAPTER_URL');
    const port = requireEnvironment('AI_CHAT_E2E_PORT');
    const uiOrigin = requireEnvironment('AI_CHAT_E2E_UI_ORIGIN');
    const instance = process.env.AI_CHAT_E2E_INSTANCE ?? 'default';
    const root = scope.root;
    const configPath = join(root, 'config.json');
    const trustedPluginLockPath = join(root, 'trusted-harness-plugins.lock.json');
    const provider = await startFakeProvider();
    try {
      await writeFile(
        join(
          requireEnvironment('NEBULA_E2E_RUN_ROOT'),
          'admin-provider-fixture-' + instance + '.json'
        ),
        JSON.stringify({ baseUrl: provider.baseUrl, stateUrl: provider.stateUrl }),
        'utf8'
      );
      await writeFile(configPath, JSON.stringify(testConfig(provider.baseUrl)), 'utf8');
      await writeFile(trustedPluginLockPath, JSON.stringify(testPluginLock(gatewayUrl)), 'utf8');

      const fixture = fileURLToPath(
        new URL(
          '../../../services/ai-chat-service/tests/e2e/ai-chat-service-process.mjs',
          import.meta.url
        )
      );
      const child = scope.spawn(process.execPath, [fixture], {
        cwd: root,
        env: {
          ...process.env,
          AI_CHAT_E2E_CONFIG_PATH: configPath,
          AI_CHAT_E2E_DATA_DIR: join(root, 'data'),
          AI_CHAT_E2E_PLUGIN_LOCK_PATH: trustedPluginLockPath,
          AI_CHAT_E2E_PORT: port,
          AI_CHAT_E2E_UI_ORIGIN: uiOrigin,
          PROXY_ADAPTER_URL: gatewayUrl,
          E2E_TEST_API_KEY: 'deterministic-test-key',
          TEST_MODE: 'true',
          LOG_LEVEL: 'error',
        },
        stdio: 'inherit',
        windowsHide: true,
      });

      return await scope.waitForExit(child);
    } finally {
      await provider.close();
    }
  }
);

function requireEnvironment(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function testConfig(baseUrl) {
  return {
    version: '2.0',
    providers: {
      test: {
        enabled: true,
        apiKey: '{E2E_TEST_API_KEY}',
        baseUrl,
        models: {
          decision: { type: 'decision', capabilities: ['decision'], maxTokens: 2_000 },
        },
      },
    },
    defaults: { mode: 'unified', decision: 'test/decision' },
    settings: {
      timeout: 30_000,
      maxRetries: 1,
      temperature: 0,
      maxTokens: 2_000,
      maxSteps: 5,
      contextWindowTokens: 10_000,
    },
    mcp: { enabled: false, servers: {} },
  };
}

async function startFakeProvider() {
  let authorizedRequestCount = 0;
  const provider = await startOpenAiFixture({
    credentials: {
      'deterministic-test-key': 'default',
      'e2e-local-provider-key': 'admin',
    },
    onAuthorizedRequest(owner) {
      if (owner === 'admin') authorizedRequestCount += 1;
    },
    getState() {
      return { authorizedRequestCount };
    },
    async complete(_body, owner) {
      if (owner === 'admin') {
        return {
          message: { content: 'Local fixture response' },
          usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
        };
      }
      const startedPath = process.env.E2E_CHAT_STARTED_PATH;
      if (startedPath) await appendFile(startedPath, 'started\n', 'utf8');
      await delay(Number(process.env.E2E_CHAT_DELAY_MS ?? 0));
      return {
        message: { content: 'E2E assistant response' },
        usage: { prompt_tokens: 5, completion_tokens: 4, total_tokens: 9 },
      };
    },
  });
  return provider;
}

async function delay(delayMs) {
  if (!Number.isSafeInteger(delayMs) || delayMs < 0 || delayMs > 30_000)
    throw new Error('E2E_CHAT_DELAY_MS must be an integer between 0 and 30000');
  if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
}

function testPluginLock(proxyUrl) {
  return {
    schema: 'nebula.ai.trusted-harness-plugins/1.0',
    abi: { cordis: '4.0.1', deepseekHarness: '0.1.1-rc.2' },
    plugins: [],
    mcp: [
      {
        transport: 'streamable-http',
        serverName: 'gateway',
        url: new URL('/mcp', proxyUrl).toString(),
        headers: {},
      },
    ],
  };
}
