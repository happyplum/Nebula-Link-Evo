import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/schema.js';
import { CredentialVault } from './credential-vault.js';
import { GatewayConfigStore } from './config-store.js';

const roots: string[] = [];
const stores: GatewayConfigStore[] = [];

function root(): string {
  const path = mkdtempSync(join(tmpdir(), 'nebula-config-store-'));
  roots.push(path);
  return path;
}

function createStore(): GatewayConfigStore {
  const store = new GatewayConfigStore(root());
  stores.push(store);
  return store;
}

function config(apiKey = '{OPENAI_KEY}', model = 'openai/gpt-test'): Config {
  const [provider] = model.split('/');
  const id = model.slice(provider.length + 1);
  return {
    version: '2.0',
    providers: {
      [provider]: {
        enabled: true,
        apiKey,
        baseUrl: 'https://api.example.test/v1',
        models: { [id]: { type: 'decision', capabilities: ['decision'] } },
      },
    },
    mcp: { enabled: false, servers: {} },
    defaults: { mode: 'unified', decision: model },
    settings: {
      timeout: 10_000,
      maxRetries: 2,
      temperature: 0.2,
      maxTokens: 500,
      maxSteps: 5,
      contextWindowTokens: 16_000,
    },
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const store of stores.splice(0)) store.close();
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true });
});

beforeEach(() => {
  vi.stubEnv('OPENAI_KEY', 'config-store-test-key');
});

describe('GatewayConfigStore', () => {
  it('imports once, publishes immutable versions and preserves pins through rollback', async () => {
    const store = createStore();
    let loads = 0;
    await store.initialize(() => {
      loads += 1;
      return config();
    });
    await store.initialize(() => {
      loads += 1;
      return config('{OTHER_KEY}');
    });
    expect(loads).toBe(1);

    const first = store.active();
    expect(first?.routes.decision).toEqual(['openai/gpt-test']);
    expect(store.pin('chat', 'session-1')).toBe(first?.id);
    expect(store.pin('chat', 'session-1', 999)).toBe(first?.id);
    store.unpin('chat', 'session-1');
    expect(store.pinnedRevision('chat', 'session-1')).toBeNull();
    expect(store.pin('chat', 'session-1')).toBe(first?.id);

    const draft = store.createDraft();
    const changed = config('{OPENAI_KEY}', 'openai/gpt-next');
    const saved = store.saveDraft(draft.id, draft.updatedAt, changed, {
      decision: ['openai/gpt-next'],
      vision: [],
    });
    expect(saved.config.defaults.decision).toBe('openai/gpt-next');
    expect(store.validateDraft(saved.id).warnings).toEqual([]);
    const published = store.publishDraft(
      saved.id,
      first?.id ?? null,
      store.nextRevisionId(),
      saved.updatedAt
    );
    expect(published.config.defaults.decision).toBe('openai/gpt-next');
    expect(store.active()?.id).toBe(published.id);
    expect(store.revision(first?.id ?? 0)?.config.defaults.decision).toBe('openai/gpt-test');

    const restored = store.rollback(first?.id ?? 0, published.id, store.nextRevisionId());
    expect(restored.config.defaults.decision).toBe('openai/gpt-test');
    expect(store.pinnedRevision('chat', 'session-1')).toBe(first?.id);
    expect(JSON.parse(store.exportConfig(restored.id)).config.providers.openai.apiKey).toBe('');
  });

  it('keeps a failed first migration repairable and never stores an inline key', async () => {
    const secret = 'inline-key-must-not-be-persisted';
    const path = root();
    const vault = new CredentialVault(join(path, 'vault'), {
      protect: (value) => Buffer.from(value, 'utf8').toString('base64'),
      unprotect: (value) => Buffer.from(value, 'base64').toString('utf8'),
    });
    const store = new GatewayConfigStore(join(path, 'database'), vault);
    stores.push(store);
    await store.initialize(() => config(secret));
    expect(store.migrationStatus().status).toBe('repair_required');
    expect(store.migrationStatus().error).not.toContain(secret);
    expect(store.active()).toBeNull();

    const draft = store.currentDraft() ?? store.createDraft();
    expect(draft.baseRevisionId).toBeNull();
    expect(draft.config.providers.openai.apiKey).toBe('');
    const invalid = store.validateDraft(draft.id);
    expect(invalid.valid).toBe(false);

    const completed = config();
    const reference = vault.put('openai', 'https://api.example.test/v1', 'replacement-key');
    completed.providers.openai!.apiKey = JSON.stringify({
      vault: { id: reference.id, version: reference.version },
    });
    const saved = store.saveDraft(draft.id, draft.updatedAt, completed, {
      decision: ['openai/gpt-test'],
      vision: [],
    });
    const published = store.publishDraft(saved.id, null, store.nextRevisionId(), saved.updatedAt);
    expect(published.id).toBeGreaterThan(0);
    expect(store.migrationStatus().status).toBe('ready');
    const persisted = store
      .connection()
      .prepare(
        'SELECT config_json AS value FROM config_revisions UNION ALL SELECT deployment_json AS value FROM config_state'
      )
      .all() as Array<{ value: string | null }>;
    expect(JSON.stringify(persisted)).not.toContain(secret);
  });

  it('keeps malformed initial JSON repairable without storing the source payload', async () => {
    const marker = 'malformed-secret-payload-918273';
    const cases: unknown[] = [
      { ...config(), providers: { broken: null } },
      { ...config(), unexpectedSection: { marker } },
      { ...config(), mcp: null },
      [{ marker }],
    ];
    for (const candidate of cases) {
      const store = createStore();
      await expect(
        store.initialize(() => candidate as Config, 'C:/config/source.json')
      ).resolves.toBeUndefined();
      expect(store.migrationStatus().status).toBe('repair_required');
      expect(store.currentDraft() ?? store.createDraft()).toBeTruthy();
      const stored = JSON.stringify(
        store
          .connection()
          .prepare('SELECT migration_error, source_file, deployment_json FROM config_state')
          .get()
      );
      expect(stored).not.toContain(marker);
    }
  });

  it('rejects plaintext credentials and deployment-managed config edits', async () => {
    const store = createStore();
    await store.initialize(() => config());
    const draft = store.createDraft();
    expect(() =>
      store.saveDraft(draft.id, draft.updatedAt, config('plaintext-secret'), {
        decision: ['openai/gpt-test'],
        vision: [],
      })
    ).toThrow(/environment variable or vault credential reference/u);

    const changedMcp = config();
    changedMcp.mcp = {
      enabled: true,
      servers: {
        injected: { enabled: true, command: 'node', args: ['untrusted.js'], env: {} },
      },
    };
    expect(() =>
      store.saveDraft(draft.id, draft.updatedAt, changedMcp, {
        decision: ['openai/gpt-test'],
        vision: [],
      })
    ).toThrow(/Deployment-managed/u);

    const importedMcp = JSON.parse(JSON.stringify(config())) as Config;
    importedMcp.mcp = {
      enabled: true,
      servers: {
        injected: { enabled: true, command: 'node', args: ['untrusted.js'], env: {} },
      },
    };
    expect(() => store.importDraft(importedMcp)).toThrow(/Deployment-managed/u);

    const importedPackage = JSON.parse(JSON.stringify(config())) as Config;
    importedPackage.providers.openai!.npmPackage = 'attacker/package';
    expect(() => store.importDraft(importedPackage)).toThrow(/Deployment-managed/u);
  });

  it('keeps deployment MCP secrets out of SQLite and restores the immutable startup snapshot', async () => {
    const base = root();
    const vault = new CredentialVault(join(base, 'vault'), {
      protect: (value) => Buffer.from(value, 'utf8').toString('base64'),
      unprotect: (value) => Buffer.from(value, 'base64').toString('utf8'),
    });
    const store = new GatewayConfigStore(join(base, 'database'), vault);
    stores.push(store);
    const original = config();
    const argsSecret = 'mcp-arg-secret-91827';
    const envSecret = 'mcp-env-secret-29384';
    const urlSecret = 'mcp-url-secret-17384';
    original.mcp = {
      enabled: true,
      servers: {
        private: {
          enabled: true,
          command: 'node',
          args: ['--token', argsSecret],
          env: { API_TOKEN: envSecret },
          url: `https://example.test/mcp?token=${urlSecret}`,
        },
      },
    };
    original.providers.openai!.mcp = [`provider-secret-${argsSecret}`];
    await store.initialize(() => original);

    const storedText = JSON.stringify(
      store
        .connection()
        .prepare(
          `SELECT config_json AS value FROM config_revisions
           UNION ALL SELECT deployment_json AS value FROM config_state
           UNION ALL SELECT deployment_ref AS value FROM config_state`
        )
        .all()
    );
    expect(storedText).not.toContain(argsSecret);
    expect(storedText).not.toContain(envSecret);
    expect(storedText).not.toContain(urlSecret);
    expect(storedText).not.toContain(`provider-secret-${argsSecret}`);
    expect(store.active()?.config.mcp).toEqual({ enabled: true, servers: {} });
    expect(store.active()?.config.providers.openai?.mcp).toBeUndefined();
    expect((await store.resolveDeploymentConfig()).mcp).toEqual(original.mcp);
    expect(store.exportConfig()).not.toContain(argsSecret);
    expect(store.exportConfig()).not.toContain(envSecret);
  });

  it('does not require platform credential protection for an empty deployment MCP template', async () => {
    const store = createStore();
    const template = config();
    template.mcp.enabled = true;
    await store.initialize(() => template);
    expect(store.migrationStatus().status).toBe('ready');
    expect((await store.resolveDeploymentConfig()).mcp).toEqual({ enabled: true, servers: {} });
  });

  it('binds environment credentials to the original provider and origin', async () => {
    const store = createStore();
    await store.initialize(() => config('{OPENAI_KEY}'));
    expect(
      store.isCredentialOriginBound('openai', '{OPENAI_KEY}', 'https://api.example.test/v1')
    ).toBe(true);
    expect(
      store.isCredentialOriginBound('other', '{OPENAI_KEY}', 'https://api.example.test/v1')
    ).toBe(false);
    expect(
      store.isCredentialOriginBound('openai', '{OPENAI_KEY}', 'https://other.example.test/v1')
    ).toBe(false);
    const draft = store.createDraft();

    const changedOrigin = config('{OPENAI_KEY}');
    changedOrigin.providers.openai!.baseUrl = 'https://other.example.test/v1';
    expect(() => store.saveDraft(draft.id, draft.updatedAt, changedOrigin, draft.routes)).toThrow(
      /invalid for this provider or origin/u
    );

    const transferred = config();
    transferred.providers.other = { ...transferred.providers.openai!, apiKey: '{OPENAI_KEY}' };
    transferred.providers.other.models = {
      model: { type: 'decision', capabilities: ['decision'] },
    };
    expect(() => store.importDraft(transferred)).toThrow(/invalid for this provider or origin/u);
  });

  it('rejects provider URLs with embedded credentials or query data before saving', async () => {
    const store = createStore();
    await store.initialize(() => config());
    const draft = store.createDraft();
    for (const baseUrl of [
      'https://user:password@example.test/v1',
      'https://api.example.test/v1?token=inline-secret',
    ]) {
      const candidate = config();
      candidate.providers.openai!.baseUrl = baseUrl;
      expect(() => store.saveDraft(draft.id, draft.updatedAt, candidate, draft.routes)).toThrow(
        /credentials, query, or fragment/u
      );
    }
    const unsupported = config() as Config & { launchCommand?: string };
    unsupported.launchCommand = 'node --require injected.js';
    expect(() => store.importDraft(unsupported)).toThrow(/unsupported fields/u);
  });

  it('scrubs a legacy SQLite deployment snapshot, fails closed, and supports explicit recovery', async () => {
    const path = root();
    const dbPath = join(path, 'gateway-config.sqlite');
    const original = config();
    const secret = 'legacy-mcp-secret-452817';
    original.mcp = {
      enabled: true,
      servers: {
        legacy: {
          enabled: true,
          command: 'node',
          args: ['--credential', secret],
          env: { TOKEN: secret },
        },
      },
    };
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE config_revisions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        config_json TEXT NOT NULL,
        routes_json TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        source TEXT NOT NULL,
        source_revision_id INTEGER
      );
      CREATE TABLE config_state (
        singleton INTEGER PRIMARY KEY,
        active_revision_id INTEGER,
        migration_error TEXT,
        source_file TEXT,
        deployment_json TEXT
      );
    `);
    const routes = { decision: ['openai/gpt-test'], vision: [] };
    legacy
      .prepare(
        `INSERT INTO config_revisions(id, config_json, routes_json, content_hash, created_at, source)
       VALUES (1, ?, ?, 'legacy-hash', ?, 'initial')`
      )
      .run(JSON.stringify(original), JSON.stringify(routes), new Date().toISOString());
    legacy
      .prepare(
        'INSERT INTO config_state(singleton, active_revision_id, source_file, deployment_json) VALUES (1, 1, ?, ?)'
      )
      .run('C:/config/legacy.json', JSON.stringify(original));
    legacy.close();

    let protectionAvailable = false;
    const vault = new CredentialVault(join(path, 'vault'), {
      protect: (value) => {
        if (!protectionAvailable) throw new Error('protector unavailable');
        return Buffer.from(value, 'utf8').toString('base64');
      },
      unprotect: (value) => Buffer.from(value, 'base64').toString('utf8'),
    });
    const store = new GatewayConfigStore(path, vault);
    stores.push(store);
    await store.initialize(() => {
      throw new Error('legacy store must not reread its JSON source');
    });
    expect(store.active()).toBeNull();
    expect(store.migrationStatus().status).toBe('repair_required');
    expect(store.migrationStatus().sourceFile).toBe('C:/config/legacy.json');
    await expect(store.resolveDeploymentConfig()).rejects.toThrow(/DEPLOYMENT_CONFIG_UNAVAILABLE/u);
    const scrubbedDatabase = readFileSync(dbPath).toString('utf8');
    expect(scrubbedDatabase).not.toContain(secret);
    expect(store.revision(1)?.config.mcp).toEqual({ enabled: true, servers: {} });

    protectionAvailable = true;
    await store.recoverDeployment(() => original);
    expect((await store.resolveDeploymentConfig()).mcp).toEqual(original.mcp);
    expect(store.active()).toBeNull();
  });

  it('rejects publishing a draft version that changed during runtime preparation', async () => {
    const store = createStore();
    await store.initialize(() => config());
    const active = store.active()!;
    const draft = store.createDraft();
    const changed = config('{OPENAI_KEY}', 'openai/gpt-next');
    const saved = store.saveDraft(draft.id, draft.updatedAt, changed, {
      decision: ['openai/gpt-next'],
      vision: [],
    });
    expect(saved.updatedAt).not.toBe(draft.updatedAt);
    expect(() =>
      store.publishDraft(saved.id, active.id, store.nextRevisionId(), draft.updatedAt)
    ).toThrow(/draft changed/u);
    expect(store.active()?.id).toBe(active.id);
    const published = store.publishDraft(
      saved.id,
      active.id,
      store.nextRevisionId(),
      saved.updatedAt
    );
    expect(store.active()?.id).toBe(published.id);
  });

  it('refuses to roll back to a revision whose bound credential has been revoked', async () => {
    const path = root();
    const vault = new CredentialVault(join(path, 'vault'), {
      protect: (value) => Buffer.from(value, 'utf8').toString('base64'),
      unprotect: (value) => Buffer.from(value, 'base64').toString('utf8'),
    });
    const store = new GatewayConfigStore(join(path, 'database'), vault);
    stores.push(store);

    const initial = config();
    const firstCredential = vault.put('openai', 'https://api.example.test/v1', 'first-key');
    initial.providers.openai!.apiKey = JSON.stringify({
      vault: { id: firstCredential.id, version: firstCredential.version },
    });
    await store.initialize(() => initial);
    const first = store.active()!;

    const draft = store.createDraft();
    const secondCredential = vault.put('openai', 'https://api.example.test/v1', 'second-key');
    const secondConfig = config();
    secondConfig.providers.openai!.apiKey = JSON.stringify({
      vault: { id: secondCredential.id, version: secondCredential.version },
    });
    const saved = store.saveDraft(draft.id, draft.updatedAt, secondConfig, draft.routes);
    const current = store.publishDraft(saved.id, first.id, store.nextRevisionId(), saved.updatedAt);

    expect(() => store.rollback(first.id, current.id, store.nextRevisionId() + 1)).toThrow(
      /revision allocation changed/u
    );
    expect(store.active()?.id).toBe(current.id);

    vault.revoke(firstCredential);
    expect(() => store.rollback(first.id, current.id, store.nextRevisionId())).toThrow(
      /invalid, unavailable, or bound to a different origin/u
    );
    expect(store.active()?.id).toBe(current.id);
    expect(store.history()).toHaveLength(2);
  });

  it('starts a new active-base draft after rollback leaves an older-base draft behind', async () => {
    const store = createStore();
    await store.initialize(() => config());
    const original = store.active()!;
    const staleDraft = store.createDraft();
    const modified = config('{OPENAI_KEY}', 'openai/gpt-unpublished');
    store.saveDraft(staleDraft.id, staleDraft.updatedAt, modified, {
      decision: ['openai/gpt-unpublished'],
      vision: [],
    });

    const rolledBack = store.rollback(original.id, original.id, store.nextRevisionId());
    expect(store.active()?.id).toBe(rolledBack.id);
    expect(store.currentDraft()).toBeNull();

    const freshDraft = store.createDraft();
    expect(freshDraft.baseRevisionId).toBe(rolledBack.id);
    const fresh = store.saveDraft(freshDraft.id, freshDraft.updatedAt, config(), freshDraft.routes);
    const published = store.publishDraft(
      fresh.id,
      rolledBack.id,
      store.nextRevisionId(),
      fresh.updatedAt
    );
    expect(store.active()?.id).toBe(published.id);
  });
});
