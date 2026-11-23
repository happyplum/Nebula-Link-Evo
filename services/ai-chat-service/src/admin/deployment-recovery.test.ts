import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import type { Config } from '../config/schema.js';
import { GatewayConfigStore } from './config-store.js';

it('serves local administration after restoring a database without its deployment vault', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nebula-deployment-recovery-'));
  const path = join(dir, 'config.json');
  const initial: Config = {
    version: '2.0',
    defaults: { mode: 'unified', decision: 'test/decision' },
    mcp: { enabled: false, servers: {} },
    providers: {
      test: {
        enabled: true,
        apiKey: '{NEBULA_LOCAL_FIXTURE}',
        baseUrl: 'http://127.0.0.1:1/v1',
        models: { decision: { type: 'decision', capabilities: ['decision'] } },
      },
    },
    settings: { maxRetries: 0, timeout: 1000, temperature: 0, maxTokens: 50, maxSteps: 2 },
  };
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  vi.stubEnv('NEBULA_LOCAL_FIXTURE', 'fixture-only');
  try {
    await writeFile(path, JSON.stringify(initial));
    const seed = new GatewayConfigStore(dir);
    let activeId: number | undefined;
    try {
      await seed.initialize(() => initial);
      activeId = seed.active()?.id;
      expect(activeId, seed.migrationStatus().error ?? '').toBeDefined();
      seed
        .connection()
        .prepare(
          'UPDATE config_state SET deployment_ref=?, deployment_required=1 WHERE singleton=1'
        )
        .run('00000000-0000-4000-8000-000000000001');
    } finally {
      seed.close();
    }
    app = await buildApp({ dataDir: dir, configPath: path });
    const headers = { origin: 'http://127.0.0.1:5173' };
    const overview = await app.inject({ url: '/api/v1/admin/overview', headers });
    expect(overview.json()).toMatchObject({
      deploymentRecoveryRequired: true,
      runtimeAvailable: false,
      activeRevision: { id: activeId },
    });
    const blocked = await app.inject({
      method: 'POST',
      url: '/api/v1/ai/generate',
      payload: { prompt: 'fixture' },
    });
    expect(blocked.statusCode).toBe(503);
    const recover = '/api/v1/admin/config/recover-deployment';
    expect((await app.inject({ method: 'POST', url: recover, headers })).statusCode).toBe(403);
    const session = await app.inject({ url: '/api/v1/admin/session', headers });
    const repaired = await app.inject({
      method: 'POST',
      url: recover,
      headers: { ...headers, 'x-nebula-admin-token': session.json<{ token: string }>().token },
    });
    expect(repaired.statusCode).toBe(200);
    expect(repaired.json()).toEqual({ restartRequired: true });
    await app.close();
    app = undefined;
    const restored = new GatewayConfigStore(dir);
    try {
      expect((await restored.resolveDeploymentConfig()).mcp.servers).toEqual({});
      expect(restored.active()?.id).toBe(activeId);
    } finally {
      restored.close();
    }
  } finally {
    await app?.close();
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  }
});
