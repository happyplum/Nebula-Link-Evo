import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { mapHarnessInfrastructure } from '../harness/config-mapper.js';
import { createHarnessRuntime } from '../harness/runtime.js';
import { CredentialVault } from './credential-vault.js';
import { GatewayConfigStore } from './config-store.js';
import { GatewayUsageStore } from './usage-store.js';
import { VersionedModelRuntime } from './model-runtime.js';

it('activates exactly the winning revision, keeps old routes and prepares rollback under its new id', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nebula-publication-'));
  const vault = new CredentialVault(join(root, 'credentials'));
  const configStore = new GatewayConfigStore(root, vault);
  const usageStore = new GatewayUsageStore(root);
  const models = new VersionedModelRuntime({
    configStore,
    credentialVault: vault,
    dataDir: root,
    usageStore,
    gatewayUrl: 'http://127.0.0.1:3000',
  });
  let harness: Awaited<ReturnType<typeof createHarnessRuntime>> | undefined;
  vi.stubEnv('NEBULA_PUBLISH_TEST', 'local-fixture');
  try {
    await configStore.initialize(() => ({
      version: '2.0',
      mcp: { enabled: false, servers: {} },
      defaults: { mode: 'unified', decision: 'test/decision' },
      providers: {
        test: {
          enabled: true,
          apiKey: '{NEBULA_PUBLISH_TEST}',
          baseUrl: 'http://127.0.0.1:1/v1',
          models: { decision: { type: 'decision', capabilities: ['decision'] } },
        },
      },
      settings: { timeout: 1000, maxRetries: 0, temperature: 0, maxTokens: 400, maxSteps: 1 },
    }));
    const first = configStore.active();
    if (!first) throw new Error('Initial configuration did not migrate');
    harness = await createHarnessRuntime({
      ...mapHarnessInfrastructure(first.config, { dataDir: root }),
      piAi: { providers: {} },
      modelRuntime: models,
    });
    const originalRoute = await models.routeForRevision(first.id, 'test', 'decision');
    const draft = configStore.createDraft();
    draft.config.settings.maxTokens = 800;
    const saved = configStore.saveDraft(draft.id, draft.updatedAt, draft.config, draft.routes);
    const target = configStore.nextRevisionId();
    const publish = () =>
      models.publishPrepared(saved, target, () =>
        configStore.publishDraft(saved.id, first.id, target, saved.updatedAt)
      );
    const results = await Promise.allSettled([publish(), publish()]);
    expect(results.map((result) => result.status)).toEqual(['fulfilled', 'rejected']);
    expect(models.effectiveSnapshot()?.config.settings.maxTokens).toBe(800);
    expect(await models.routeForRevision(first.id, 'test', 'decision')).toEqual(originalRoute);
    const revertId = configStore.nextRevisionId();
    await models.publishPrepared(first, revertId, () =>
      configStore.rollback(first.id, target, revertId)
    );
    const reverted = await models.activeDecisionRoute();
    expect(reverted).toMatchObject({
      revisionId: revertId,
      actualProvider: 'test',
      maxTokens: 400,
    });
    expect(reverted?.provider).not.toBe(originalRoute.provider);

    const staleDraft = configStore.createDraft();
    const unused = configStore.nextRevisionId();
    configStore.saveDraft(
      staleDraft.id,
      staleDraft.updatedAt,
      staleDraft.config,
      staleDraft.routes
    );
    await expect(
      models.publishPrepared(staleDraft, unused, () =>
        configStore.publishDraft(staleDraft.id, revertId, unused, staleDraft.updatedAt)
      )
    ).rejects.toThrow(/changed/);
    expect(configStore.active()?.id).toBe(revertId);
    expect(await models.activeDecisionRoute()).toEqual(reverted);
  } finally {
    await harness?.dispose();
    await models.close();
    usageStore.close();
    configStore.close();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});
