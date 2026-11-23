import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { CredentialVault } from './credential-vault.js';
import { GatewayConfigStore } from './config-store.js';
import { GatewayUsageStore } from './usage-store.js';
import { VersionedModelRuntime } from './model-runtime.js';

const roots: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

it('starts probe accounting only after local checks and never returns upstream response text', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nebula-runtime-probe-'));
  roots.push(root);
  let attemptStarted = false;
  const server = createServer((request, response) => {
    expect(attemptStarted).toBe(true);
    expect(request.url).toContain('/chat/completions');
    response.writeHead(401, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: { message: 'remote-private-response fixture-secret' } }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Probe server did not bind');
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;
  const vault = new CredentialVault(join(root, 'credentials'));
  const configStore = new GatewayConfigStore(root, vault);
  const usageStore = new GatewayUsageStore(root);
  const runtime = new VersionedModelRuntime({
    configStore,
    credentialVault: vault,
    dataDir: root,
    usageStore,
    gatewayUrl: 'http://127.0.0.1:3000',
  });
  vi.stubEnv('NEBULA_PROBE_TEST_KEY', 'fixture-secret');
  try {
    await configStore.initialize(() => ({
      version: '2.0',
      mcp: { enabled: false, servers: {} },
      defaults: { mode: 'unified', decision: 'test/declared-model' },
      providers: {
        test: {
          enabled: true,
          npmPackage: '@ai-sdk/openai-compatible',
          apiKey: '{NEBULA_PROBE_TEST_KEY}',
          baseUrl,
          models: {
            'declared-model': {
              type: 'decision',
              capabilities: ['decision'],
            },
          },
        },
      },
      settings: { timeout: 2_000, maxRetries: 0, temperature: 0, maxTokens: 100, maxSteps: 2 },
    }));
    const draft = configStore.createDraft();
    const onAttemptStart = vi.fn(() => {
      attemptStarted = true;
    });

    const invalidModel = await runtime.probeDraft(
      draft,
      'test',
      'undeclared-model',
      'decision',
      onAttemptStart
    );
    expect(invalidModel).toMatchObject({ ok: false, errorCode: 'MODEL_NOT_FOUND' });
    expect(onAttemptStart).not.toHaveBeenCalled();

    attemptStarted = false;
    const upstreamFailure = await runtime.probeDraft(
      draft,
      'test',
      'declared-model',
      'decision',
      onAttemptStart
    );
    expect(onAttemptStart).toHaveBeenCalledOnce();
    expect(upstreamFailure).toMatchObject({ ok: false, errorCode: 'AUTH_ERROR' });
    expect(upstreamFailure.error).toBe('Provider authentication failed');
    expect(JSON.stringify(upstreamFailure)).not.toContain('remote-private-response');
    expect(JSON.stringify(upstreamFailure)).not.toContain('fixture-secret');
  } finally {
    await runtime.close();
    usageStore.close();
    configStore.close();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
  }
});
