import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Config } from '../config/schema.js';
import { resolveConfig } from '../config/resolver.js';
import { validateConfig as validateResolvedConfig } from '../config/validator.js';
import { decodeCredentialReference, encodeCredentialReference } from './credential-vault.js';
import type { CredentialVault } from './credential-vault.js';

export interface GatewayConfigRoutes {
  decision: string[];
  vision: string[];
}

export interface GatewayConfigRevision {
  id: number;
  config: Config;
  routes: GatewayConfigRoutes;
  contentHash: string;
  createdAt: string;
  source: 'initial' | 'published' | 'rollback' | 'import';
  sourceRevisionId: number | null;
}

export interface GatewayConfigDraft {
  id: string;
  baseRevisionId: number | null;
  config: Config;
  routes: GatewayConfigRoutes;
  updatedAt: string;
}

export interface GatewayConfigValidation {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

export interface GatewayConfigSnapshot extends GatewayConfigRevision {
  active: boolean;
}

export interface GatewayConfigMigrationStatus {
  status: 'ready' | 'repair_required';
  error: string | null;
  sourceFile: string | null;
}

interface RevisionRow {
  id: number;
  config_json: string;
  routes_json: string;
  content_hash: string;
  created_at: string;
  source: GatewayConfigRevision['source'];
  source_revision_id: number | null;
}

interface DraftRow {
  id: string;
  base_revision_id: number | null;
  config_json: string;
  routes_json: string;
  updated_at: string;
}

interface PinRow {
  revision_id: number;
}

interface ConfigStateRow {
  active_revision_id: number | null;
  migration_error: string | null;
  source_file: string | null;
  deployment_json: string | null;
  deployment_ref: string | null;
  deployment_required: number;
  environment_migrated: number;
}

const ENV_REFERENCE = /^\{[A-Za-z_][A-Za-z0-9_]*\}$/u;

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function cloneConfig(config: Config): Config {
  return JSON.parse(JSON.stringify(config)) as Config;
}

function assertRecord(value: unknown, field: string): asserts value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${field} must be an object`);
  }
}

function assertSupportedKeys(
  value: Record<string, unknown>,
  allowed: string[],
  field: string
): void {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unknown.length > 0)
    throw new Error(`${field} contains unsupported fields: ${unknown.join(', ')}`);
}

function assertSupportedConfig(config: Config): void {
  assertRecord(config, 'config');
  const root = config as unknown as Record<string, unknown>;
  assertSupportedKeys(
    root,
    ['$schema', 'version', 'description', 'providers', 'mcp', 'defaults', 'settings'],
    'config'
  );
  if (typeof root.version !== 'string') throw new Error('config.version must be a string');
  assertRecord(root.providers, 'providers');
  for (const [id, unknownProvider] of Object.entries(root.providers)) {
    assertRecord(unknownProvider, `providers.${id}`);
    assertSupportedKeys(
      unknownProvider,
      ['name', 'enabled', 'apiKey', 'baseUrl', 'npmPackage', 'mcp', 'models'],
      `providers.${id}`
    );
    if (
      typeof unknownProvider.enabled !== 'boolean' ||
      typeof unknownProvider.apiKey !== 'string'
    ) {
      throw new Error(`providers.${id} requires boolean enabled and string apiKey fields`);
    }
    for (const field of ['name', 'baseUrl', 'npmPackage'] as const) {
      if (unknownProvider[field] !== undefined && typeof unknownProvider[field] !== 'string') {
        throw new Error(`providers.${id}.${field} must be a string`);
      }
    }
    if (
      unknownProvider.mcp !== undefined &&
      (!Array.isArray(unknownProvider.mcp) ||
        unknownProvider.mcp.some((name) => typeof name !== 'string'))
    ) {
      throw new Error(`providers.${id}.mcp must be a string array`);
    }
    if (unknownProvider.models !== undefined) {
      assertRecord(unknownProvider.models, `providers.${id}.models`);
      for (const [modelId, unknownModel] of Object.entries(unknownProvider.models)) {
        assertRecord(unknownModel, `providers.${id}.models.${modelId}`);
        assertSupportedKeys(
          unknownModel,
          ['type', 'capabilities', 'temperature', 'maxTokens'],
          `providers.${id}.models.${modelId}`
        );
        if (
          unknownModel.capabilities !== undefined &&
          (!Array.isArray(unknownModel.capabilities) ||
            unknownModel.capabilities.some((item) => typeof item !== 'string'))
        ) {
          throw new Error(`providers.${id}.models.${modelId}.capabilities must be a string array`);
        }
      }
    }
  }
  assertRecord(root.mcp, 'mcp');
  assertSupportedKeys(root.mcp, ['enabled', 'servers', 'reconnect'], 'mcp');
  const mcp = root.mcp as Record<string, unknown>;
  if (typeof mcp.enabled !== 'boolean') throw new Error('mcp.enabled must be boolean');
  if (mcp.servers !== undefined) {
    assertRecord(mcp.servers, 'mcp.servers');
    for (const [id, unknownServer] of Object.entries(mcp.servers)) {
      assertRecord(unknownServer, `mcp.servers.${id}`);
      assertSupportedKeys(
        unknownServer,
        ['enabled', 'command', 'args', 'env', 'optional', 'cwd', 'url'],
        `mcp.servers.${id}`
      );
      if (typeof unknownServer.enabled !== 'boolean' || typeof unknownServer.command !== 'string') {
        throw new Error(`mcp.servers.${id} requires boolean enabled and string command fields`);
      }
      for (const field of ['cwd', 'url'] as const) {
        if (unknownServer[field] !== undefined && typeof unknownServer[field] !== 'string') {
          throw new Error(`mcp.servers.${id}.${field} must be a string`);
        }
      }
      if (
        unknownServer.args !== undefined &&
        (!Array.isArray(unknownServer.args) ||
          unknownServer.args.some((item) => typeof item !== 'string'))
      ) {
        throw new Error(`mcp.servers.${id}.args must be a string array`);
      }
      if (unknownServer.env !== undefined) {
        assertRecord(unknownServer.env, `mcp.servers.${id}.env`);
        if (Object.values(unknownServer.env).some((item) => typeof item !== 'string')) {
          throw new Error(`mcp.servers.${id}.env values must be strings`);
        }
      }
    }
  }
  if (mcp.reconnect !== undefined) {
    assertRecord(mcp.reconnect, 'mcp.reconnect');
    assertSupportedKeys(
      mcp.reconnect,
      ['enabled', 'maxAttempts', 'baseDelayMs', 'maxDelayMs'],
      'mcp.reconnect'
    );
  }
  assertRecord(root.defaults, 'defaults');
  assertSupportedKeys(root.defaults, ['mode', 'vision', 'decision'], 'defaults');
  if (typeof root.defaults.mode !== 'string' || typeof root.defaults.decision !== 'string') {
    throw new Error('defaults requires string mode and decision fields');
  }
  if (root.defaults.vision !== undefined && typeof root.defaults.vision !== 'string') {
    throw new Error('defaults.vision must be a string');
  }
  assertRecord(root.settings, 'settings');
  assertSupportedKeys(
    root.settings,
    ['timeout', 'maxRetries', 'temperature', 'maxTokens', 'maxSteps', 'contextWindowTokens'],
    'settings'
  );
  for (const [key, value] of Object.entries(root.settings)) {
    if (typeof value !== 'number' && typeof value !== 'string') {
      throw new Error(`settings.${key} must be numeric or a supported numeric placeholder`);
    }
  }
}

function emptyMcp(): Config['mcp'] {
  return { enabled: false, servers: {} };
}

function deploymentSnapshot(
  config: Config
): { mcp: Config['mcp']; providerMcp: Record<string, string[]> } | null {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return null;
  const providerMcp = Object.fromEntries(
    Object.entries(config.providers ?? {})
      .filter(
        ([, provider]) =>
          provider !== null &&
          typeof provider === 'object' &&
          Array.isArray(provider.mcp) &&
          provider.mcp.length > 0
      )
      .map(([id, provider]) => [id, [...provider.mcp!]])
  );
  const hasMcp = Object.keys(config.mcp?.servers ?? {}).length > 0;
  if (!hasMcp && Object.keys(providerMcp).length === 0) return null;
  return { mcp: config.mcp, providerMcp };
}

function stripDeploymentFields(config: Config): Config {
  const safe = cloneConfig(config);
  safe.mcp = {
    enabled: Boolean(config.mcp?.enabled),
    servers: {},
    ...(config.mcp?.reconnect ? { reconnect: { ...config.mcp.reconnect } } : {}),
  };
  for (const provider of Object.values(safe.providers ?? {})) delete provider.mcp;
  return safe;
}

function hasDeploymentFields(config: Config): boolean {
  return (
    Object.keys(config.mcp?.servers ?? {}).length > 0 ||
    Object.values(config.providers ?? {}).some(
      (provider) => Array.isArray(provider.mcp) && provider.mcp.length > 0
    )
  );
}

function providerOrigin(config: Config, providerId: string): string {
  const baseUrl = config.providers[providerId]?.baseUrl;
  if (!baseUrl) return '';
  try {
    const parsed = new URL(baseUrl);
    if (!isSafeProviderBaseUrl(baseUrl)) return '';
    return parsed.origin;
  } catch {
    return '';
  }
}

function isSafeProviderBaseUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return (
      (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
      !parsed.username &&
      !parsed.password &&
      !parsed.search &&
      !parsed.hash
    );
  } catch {
    return false;
  }
}

function assertSafeProviderUrls(config: Config): void {
  for (const [providerId, provider] of Object.entries(config.providers ?? {})) {
    if (provider.baseUrl && !isSafeProviderBaseUrl(provider.baseUrl)) {
      throw new Error(
        `Provider ${providerId}.baseUrl must not contain credentials, query, or fragment`
      );
    }
  }
}

function parseRoutes(routesJson: string): GatewayConfigRoutes {
  const value: unknown = JSON.parse(routesJson);
  if (
    value === null ||
    typeof value !== 'object' ||
    !Array.isArray((value as GatewayConfigRoutes).decision) ||
    !Array.isArray((value as GatewayConfigRoutes).vision) ||
    !(value as GatewayConfigRoutes).decision.every((item) => typeof item === 'string') ||
    !(value as GatewayConfigRoutes).vision.every((item) => typeof item === 'string')
  ) {
    throw new Error('Stored model routes are invalid');
  }
  return {
    decision: [...(value as GatewayConfigRoutes).decision],
    vision: [...(value as GatewayConfigRoutes).vision],
  };
}

function defaultRoutes(config: Config): GatewayConfigRoutes {
  const decision = config.defaults.decision;
  const vision = config.defaults.vision;
  return {
    decision: [decision],
    vision: vision ? [vision] : [],
  };
}

function alignDefaultsWithRoutes(config: Config, routes: GatewayConfigRoutes): Config {
  const aligned = cloneConfig(config);
  aligned.defaults.decision = routes.decision[0] ?? '';
  if (routes.vision[0]) aligned.defaults.vision = routes.vision[0];
  else delete aligned.defaults.vision;
  return aligned;
}

function parseSelector(selector: string): { provider: string; model: string } | null {
  const separator = selector.indexOf('/');
  if (separator < 1 || separator === selector.length - 1) return null;
  return {
    provider: selector.slice(0, separator),
    model: selector.slice(separator + 1),
  };
}

function safeConfig(config: Config, allowMissingCredentials = false): Config {
  assertSupportedConfig(config);
  const normalized = cloneConfig(config);
  for (const [providerId, provider] of Object.entries(normalized.providers ?? {})) {
    const apiKey = provider.apiKey;
    if (
      typeof apiKey !== 'string' ||
      ((apiKey !== '' || !allowMissingCredentials) &&
        !ENV_REFERENCE.test(apiKey) &&
        !decodeCredentialReference(apiKey))
    ) {
      throw new Error(
        `Provider ${providerId} must use an environment variable or vault credential reference`
      );
    }
  }
  return normalized;
}

function emptyRepairConfig(): Config {
  return {
    version: '2.0',
    providers: {},
    mcp: { enabled: false, servers: {} },
    defaults: { mode: 'unified', decision: '' },
    settings: {
      timeout: 30_000,
      maxRetries: 3,
      temperature: 0.2,
      maxTokens: 1_000,
      maxSteps: 10,
      contextWindowTokens: 131_072,
    },
  };
}

function sameDeploymentConfig(previous: Config, next: Config): boolean {
  const allowedAdapters = new Set(
    Object.values(previous.providers).flatMap((provider) =>
      provider.npmPackage ? [provider.npmPackage] : []
    )
  );
  for (const [providerId, provider] of Object.entries(previous.providers)) {
    const nextProvider = next.providers[providerId];
    if (nextProvider && nextProvider.npmPackage !== provider.npmPackage) {
      return false;
    }
  }
  for (const [providerId, provider] of Object.entries(next.providers)) {
    if (
      !previous.providers[providerId] &&
      provider.npmPackage &&
      !allowedAdapters.has(provider.npmPackage)
    )
      return false;
  }
  return canonicalJson(previous.mcp) === canonicalJson(next.mcp);
}

export function redactConfigSecrets(config: Config): Config {
  const redacted = cloneConfig(config);
  for (const provider of Object.values(redacted.providers ?? {})) {
    if (
      typeof provider.apiKey === 'string' &&
      (ENV_REFERENCE.test(provider.apiKey) || decodeCredentialReference(provider.apiKey))
    ) {
      provider.apiKey = '';
    }
  }
  return redacted;
}

export const encodeVaultCredentialRef = encodeCredentialReference;
export const decodeVaultCredentialRef = decodeCredentialReference;

/** Local immutable configuration history and the durable binding for long-lived work. */
export class GatewayConfigStore {
  private readonly db: DatabaseSync;
  private readonly vault?: CredentialVault;

  constructor(dataDir: string, vault?: CredentialVault) {
    this.vault = vault;
    const dbPath = join(dataDir, 'gateway-config.sqlite');
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec(
      'PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;'
    );
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS config_revisions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        config_json TEXT NOT NULL,
        routes_json TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        source TEXT NOT NULL CHECK (source IN ('initial', 'published', 'rollback', 'import')),
        source_revision_id INTEGER REFERENCES config_revisions(id)
      );
      CREATE TABLE IF NOT EXISTS config_state (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        active_revision_id INTEGER REFERENCES config_revisions(id),
        migration_error TEXT,
        source_file TEXT,
        deployment_json TEXT,
        deployment_ref TEXT,
        deployment_required INTEGER NOT NULL DEFAULT 0,
        environment_migrated INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS config_drafts (
        id TEXT PRIMARY KEY,
        base_revision_id INTEGER REFERENCES config_revisions(id),
        config_json TEXT NOT NULL,
        routes_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS config_work_pins (
        kind TEXT NOT NULL CHECK (kind IN ('chat', 'task')),
        work_id TEXT NOT NULL,
        revision_id INTEGER NOT NULL REFERENCES config_revisions(id),
        created_at TEXT NOT NULL,
        PRIMARY KEY (kind, work_id)
      );
      CREATE INDEX IF NOT EXISTS idx_config_work_pins_revision
        ON config_work_pins(revision_id);
    `);
    const stateColumns = this.db.prepare('PRAGMA table_info(config_state)').all() as Array<{
      name: string;
    }>;
    if (!stateColumns.some((column) => column.name === 'deployment_ref')) {
      this.db.exec('ALTER TABLE config_state ADD COLUMN deployment_ref TEXT');
    }
    if (!stateColumns.some((column) => column.name === 'environment_migrated')) {
      this.db.exec(
        'ALTER TABLE config_state ADD COLUMN environment_migrated INTEGER NOT NULL DEFAULT 0'
      );
    }
    if (!stateColumns.some((column) => column.name === 'deployment_required')) {
      this.db.exec(
        'ALTER TABLE config_state ADD COLUMN deployment_required INTEGER NOT NULL DEFAULT 0'
      );
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS config_env_credentials (
        env_reference TEXT PRIMARY KEY,
        provider_id TEXT NOT NULL,
        origin TEXT NOT NULL
      );
    `);
  }

  async initialize(initial: () => Config, sourceFile?: string): Promise<void> {
    if (this.db.prepare('SELECT 1 FROM config_state WHERE singleton = 1').get()) {
      await this.migrateLegacyDeploymentData();
      this.normalizeStoredRouteDefaults();
      return;
    }

    let raw: Config | null = null;
    let deploymentRef: string | null = null;
    let deploymentRequired = false;
    let imported: Config | null = null;
    let migrationError: string | null = null;
    try {
      raw = initial();
      deploymentRequired = deploymentSnapshot(raw) !== null;
      deploymentRef = this.persistDeploymentSnapshot(raw);
      assertSupportedConfig(raw);
      assertSafeProviderUrls(raw);
      imported = this.safeStoredConfig(raw);
      this.registerEnvironmentCredentials(imported);
      this.assertVaultCredentials(imported);
      const validation = this.validate(imported, defaultRoutes(imported));
      if (!validation.valid) migrationError = validation.errors.join('; ');
    } catch (error) {
      migrationError =
        error instanceof Error ? error.message : 'Unable to read initial AI configuration';
    }

    let repair: Config | null = null;
    if (raw) {
      try {
        repair = this.safeStoredConfig(raw);
      } catch {
        repair = null;
      }
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (!this.db.prepare('SELECT 1 FROM config_state WHERE singleton = 1').get()) {
        const revisionId =
          imported !== null && migrationError === null
            ? this.insertRevision(imported, defaultRoutes(imported), 'initial', null)
            : null;
        this.db
          .prepare(
            'INSERT INTO config_state(singleton, active_revision_id, migration_error, source_file, deployment_json, deployment_ref, deployment_required, environment_migrated) VALUES (1, ?, ?, ?, ?, ?, ?, 1)'
          )
          .run(
            revisionId,
            migrationError,
            sourceFile ?? null,
            repair ? canonicalJson(repair) : null,
            deploymentRef,
            deploymentRequired ? 1 : 0
          );
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private safeStoredConfig(config: Config): Config {
    const safe = stripDeploymentFields(config);
    for (const provider of Object.values(safe.providers ?? {})) {
      if (provider.baseUrl && !isSafeProviderBaseUrl(provider.baseUrl)) provider.baseUrl = '';
      if (
        typeof provider.apiKey !== 'string' ||
        (provider.apiKey !== '' &&
          !ENV_REFERENCE.test(provider.apiKey) &&
          !decodeCredentialReference(provider.apiKey))
      ) {
        provider.apiKey = '';
      }
    }
    return safeConfig(safe, true);
  }

  private normalizeStoredRouteDefaults(): void {
    const revisions = this.db
      .prepare('SELECT * FROM config_revisions')
      .all() as unknown as RevisionRow[];
    const drafts = this.db.prepare('SELECT * FROM config_drafts').all() as unknown as DraftRow[];
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const row of revisions) {
        const routes = parseRoutes(row.routes_json);
        const config = safeConfig(
          alignDefaultsWithRoutes(
            this.safeStoredConfig(JSON.parse(row.config_json) as Config),
            routes
          )
        );
        const configJson = canonicalJson(config);
        const contentHash = createHash('sha256')
          .update(`${configJson}\n${row.routes_json}`)
          .digest('hex');
        this.db
          .prepare('UPDATE config_revisions SET config_json = ?, content_hash = ? WHERE id = ?')
          .run(configJson, contentHash, row.id);
      }
      for (const row of drafts) {
        const routes = parseRoutes(row.routes_json);
        const config = safeConfig(
          alignDefaultsWithRoutes(
            this.safeStoredConfig(JSON.parse(row.config_json) as Config),
            routes
          ),
          true
        );
        this.db
          .prepare('UPDATE config_drafts SET config_json = ?, updated_at = ? WHERE id = ?')
          .run(canonicalJson(config), new Date().toISOString(), row.id);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private persistDeploymentSnapshot(config: Config): string | null {
    const snapshot = deploymentSnapshot(config);
    if (!snapshot) return null;
    if (!this.vault)
      throw new Error('Deployment MCP configuration requires the local credential vault');
    return this.vault.putDeploymentSnapshot(canonicalJson(snapshot));
  }

  private async migrateLegacyDeploymentData(): Promise<void> {
    const state = this.db.prepare('SELECT * FROM config_state WHERE singleton = 1').get() as
      ConfigStateRow | undefined;
    if (!state) return;

    const rows = this.db
      .prepare('SELECT * FROM config_revisions ORDER BY id DESC')
      .all() as unknown as RevisionRow[];
    const activeRow = rows.find((row) => row.id === state.active_revision_id);
    const currentConfig = activeRow
      ? (JSON.parse(activeRow.config_json) as Config)
      : state.deployment_json
        ? (JSON.parse(state.deployment_json) as Config)
        : rows[0]
          ? (JSON.parse(rows[0].config_json) as Config)
          : null;
    if (!currentConfig) return;

    if (!state.environment_migrated) {
      try {
        for (const row of rows) {
          this.registerEnvironmentCredentials(
            this.safeStoredConfig(JSON.parse(row.config_json) as Config)
          );
        }
        this.registerEnvironmentCredentials(this.safeStoredConfig(currentConfig));
        this.db
          .prepare('UPDATE config_state SET environment_migrated = 1 WHERE singleton = 1')
          .run();
      } catch (error) {
        this.db
          .prepare(
            'UPDATE config_state SET active_revision_id = NULL, migration_error = ? WHERE singleton = 1'
          )
          .run(
            (error instanceof Error
              ? error.message
              : 'Environment credentials require repair'
            ).slice(0, 1000)
          );
        this.db
          .prepare('UPDATE config_state SET environment_migrated = 1 WHERE singleton = 1')
          .run();
      }
    }
    if (state.deployment_ref) return;
    const stateConfig = state.deployment_json
      ? (JSON.parse(state.deployment_json) as Config)
      : null;
    const revisionConfigs = rows.map((row) => JSON.parse(row.config_json) as Config);
    const deploymentSource = hasDeploymentFields(currentConfig)
      ? currentConfig
      : stateConfig && hasDeploymentFields(stateConfig)
        ? stateConfig
        : revisionConfigs.find(hasDeploymentFields);
    if (
      !hasDeploymentFields(currentConfig) &&
      !(stateConfig && hasDeploymentFields(stateConfig)) &&
      !revisionConfigs.some(hasDeploymentFields)
    ) {
      return;
    }

    let deploymentRef: string | null = null;
    let failure: string | null = null;
    try {
      assertSafeProviderUrls(currentConfig);
      deploymentRef = deploymentSource ? this.persistDeploymentSnapshot(deploymentSource) : null;
      const safe = this.safeStoredConfig(currentConfig);
      this.registerEnvironmentCredentials(safe);
      this.assertVaultCredentials(safe);
    } catch (error) {
      failure = error instanceof Error ? error.message : 'Deployment configuration requires repair';
    }

    this.db.exec('PRAGMA secure_delete = ON; BEGIN IMMEDIATE');
    try {
      const revisions = this.db
        .prepare('SELECT * FROM config_revisions')
        .all() as unknown as RevisionRow[];
      for (const row of revisions) {
        const config = this.safeStoredConfig(JSON.parse(row.config_json) as Config);
        const configJson = canonicalJson(config);
        const contentHash = createHash('sha256')
          .update(`${configJson}\n${row.routes_json}`)
          .digest('hex');
        this.db
          .prepare('UPDATE config_revisions SET config_json = ?, content_hash = ? WHERE id = ?')
          .run(configJson, contentHash, row.id);
      }
      const drafts = this.db.prepare('SELECT id, config_json FROM config_drafts').all() as Array<{
        id: string;
        config_json: string;
      }>;
      for (const draft of drafts) {
        const configJson = canonicalJson(
          this.safeStoredConfig(JSON.parse(draft.config_json) as Config)
        );
        this.db
          .prepare('UPDATE config_drafts SET config_json = ? WHERE id = ?')
          .run(configJson, draft.id);
      }
      const safeBaseline = canonicalJson(this.safeStoredConfig(stateConfig ?? currentConfig));
      this.db
        .prepare(
          `UPDATE config_state SET deployment_json = ?, deployment_ref = ?, deployment_required = ?,
         active_revision_id = CASE WHEN ? IS NOT NULL THEN NULL ELSE active_revision_id END,
         migration_error = CASE WHEN ? IS NOT NULL THEN ? WHEN active_revision_id IS NOT NULL THEN NULL ELSE migration_error END
         WHERE singleton = 1`
        )
        .run(safeBaseline, deploymentRef, deploymentSource ? 1 : 0, failure, failure, failure);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE); VACUUM; PRAGMA wal_checkpoint(TRUNCATE);');
  }

  private registerEnvironmentCredentials(config: Config): void {
    const insert = this.db.prepare(
      'INSERT OR IGNORE INTO config_env_credentials(env_reference, provider_id, origin) VALUES (?, ?, ?)'
    );
    const lookup = this.db.prepare(
      'SELECT provider_id, origin FROM config_env_credentials WHERE env_reference = ?'
    );
    for (const [providerId, provider] of Object.entries(config.providers)) {
      if (ENV_REFERENCE.test(provider.apiKey)) {
        const origin = providerOrigin(config, providerId);
        insert.run(provider.apiKey, providerId, origin);
        const binding = lookup.get(provider.apiKey) as
          { provider_id: string; origin: string } | undefined;
        if (!binding || binding.provider_id !== providerId || binding.origin !== origin) {
          throw new Error(
            `Environment credential for provider ${providerId} is already bound elsewhere`
          );
        }
      }
    }
  }

  private assertEnvironmentCredentials(config: Config): void {
    const lookup = this.db.prepare(
      'SELECT provider_id, origin FROM config_env_credentials WHERE env_reference = ?'
    );
    for (const [providerId, provider] of Object.entries(config.providers)) {
      if (!ENV_REFERENCE.test(provider.apiKey)) continue;
      const binding = lookup.get(provider.apiKey) as
        { provider_id: string; origin: string } | undefined;
      if (
        !binding ||
        binding.provider_id !== providerId ||
        binding.origin !== providerOrigin(config, providerId)
      ) {
        throw new Error(
          `Environment credential for provider ${providerId} is invalid for this provider or origin`
        );
      }
    }
  }

  private assertVaultCredentials(config: Config): void {
    for (const [providerId, provider] of Object.entries(config.providers)) {
      const reference = decodeCredentialReference(provider.apiKey);
      if (!reference) continue;
      if (
        !this.vault ||
        this.vault.status(reference, providerId, providerOrigin(config, providerId)) !== 'available'
      ) {
        throw new Error(
          `Vault credential for provider ${providerId} is invalid, unavailable, or bound to a different origin`
        );
      }
    }
  }

  async resolveDeploymentConfig(): Promise<Pick<Config, 'mcp'>> {
    const state = this.db
      .prepare('SELECT deployment_ref, deployment_required FROM config_state WHERE singleton = 1')
      .get() as
      | {
          deployment_ref: string | null;
          deployment_required: number;
        }
      | undefined;
    if (!state) return { mcp: emptyMcp() };
    if (!state.deployment_ref) {
      if (state.deployment_required) {
        throw new Error(
          'DEPLOYMENT_CONFIG_UNAVAILABLE: restore the local credential vault and reimport the deployment configuration'
        );
      }
      const baseline = this.db
        .prepare('SELECT deployment_json FROM config_state WHERE singleton = 1')
        .get() as { deployment_json: string | null } | undefined;
      return {
        mcp: baseline?.deployment_json
          ? ((JSON.parse(baseline.deployment_json) as Config).mcp ?? emptyMcp())
          : emptyMcp(),
      };
    }
    if (!this.vault)
      throw new Error('DEPLOYMENT_CONFIG_UNAVAILABLE: local credential vault is unavailable');
    const encoded = this.vault.getDeploymentSnapshot(state.deployment_ref);
    if (!encoded)
      throw new Error(
        'DEPLOYMENT_CONFIG_UNAVAILABLE: restore the local credential vault and reimport the deployment configuration'
      );
    const snapshot = JSON.parse(encoded) as { mcp: Config['mcp'] };
    return { mcp: snapshot.mcp };
  }

  async recoverDeployment(initial: () => Config): Promise<void> {
    const state = this.db
      .prepare('SELECT active_revision_id FROM config_state WHERE singleton = 1')
      .get() as { active_revision_id: number | null } | undefined;
    if (!state) throw new Error('DEPLOYMENT_RECOVERY_INVALID: config store is not initialized');
    let ref: string | null;
    let required: number;
    try {
      const config = initial();
      assertSupportedConfig(config);
      required = deploymentSnapshot(config) ? 1 : 0;
      ref = this.persistDeploymentSnapshot(config);
    } catch {
      throw new Error(
        'DEPLOYMENT_RECOVERY_FAILED: could not protect the supplied deployment configuration'
      );
    }
    this.db
      .prepare(
        `UPDATE config_state SET deployment_ref = ?, deployment_required = ?,
         migration_error = CASE WHEN active_revision_id IS NOT NULL THEN NULL ELSE migration_error END
         WHERE singleton = 1`
      )
      .run(ref, required);
  }

  isCredentialOriginBound(providerId: string, reference: string, origin: string): boolean {
    if (!providerId || !origin || !isSafeProviderBaseUrl(origin)) return false;
    const normalizedOrigin = new URL(origin).origin;
    if (ENV_REFERENCE.test(reference)) {
      const binding = this.db
        .prepare('SELECT provider_id, origin FROM config_env_credentials WHERE env_reference = ?')
        .get(reference) as { provider_id: string; origin: string } | undefined;
      return binding?.provider_id === providerId && binding.origin === normalizedOrigin;
    }
    const vaultRef = decodeCredentialReference(reference);
    if (!vaultRef || !this.vault) return false;
    try {
      return this.vault.status(vaultRef, providerId, normalizedOrigin) === 'available';
    } catch {
      return false;
    }
  }

  active(): GatewayConfigRevision | null {
    const row = this.db
      .prepare(
        `SELECT revision.* FROM config_state state
         JOIN config_revisions revision ON revision.id = state.active_revision_id
         WHERE state.singleton = 1`
      )
      .get() as RevisionRow | undefined;
    return row ? this.readRevision(row) : null;
  }

  activeOrNull(): GatewayConfigRevision | null {
    return this.active();
  }

  migrationStatus(): GatewayConfigMigrationStatus {
    const row = this.db
      .prepare(
        'SELECT active_revision_id, migration_error, source_file FROM config_state WHERE singleton = 1'
      )
      .get() as
      | {
          active_revision_id: number | null;
          migration_error: string | null;
          source_file: string | null;
        }
      | undefined;
    return {
      status: row?.active_revision_id ? 'ready' : 'repair_required',
      error: row?.migration_error ?? null,
      sourceFile: row?.source_file ?? null,
    };
  }

  connection(): DatabaseSync {
    return this.db;
  }

  currentDraft(baseRevisionId = this.tryActiveId()): GatewayConfigDraft | null {
    const row = this.db
      .prepare(
        'SELECT * FROM config_drafts WHERE base_revision_id IS ? ORDER BY updated_at DESC, rowid DESC LIMIT 1'
      )
      .get(baseRevisionId) as DraftRow | undefined;
    return row ? this.readDraft(row) : null;
  }

  private tryActiveId(): number | null {
    const row = this.db
      .prepare('SELECT active_revision_id FROM config_state WHERE singleton = 1')
      .get() as { active_revision_id: number | null } | undefined;
    return row?.active_revision_id ?? null;
  }

  private repairConfig(): Config {
    const row = this.db
      .prepare('SELECT deployment_json FROM config_state WHERE singleton = 1')
      .get() as { deployment_json: string | null } | undefined;
    return row?.deployment_json
      ? safeConfig(JSON.parse(row.deployment_json) as Config, true)
      : emptyRepairConfig();
  }

  private assertRepairDeploymentFields(config: Config): void {
    const baseline = this.db
      .prepare('SELECT deployment_json FROM config_state WHERE singleton = 1')
      .get() as { deployment_json: string | null } | undefined;
    if (baseline?.deployment_json) {
      const deployed = JSON.parse(baseline.deployment_json) as Config;
      if (!sameDeploymentConfig(deployed, config)) {
        throw new Error(
          'Deployment-managed MCP and provider adapter settings cannot be changed in a repair draft'
        );
      }
      return;
    }
    if (Object.values(config.providers ?? {}).some((provider) => Boolean(provider.npmPackage))) {
      throw new Error(
        'Provider adapter packages are managed by deployment and cannot be changed in a repair draft'
      );
    }
    if (Object.keys(config.mcp?.servers ?? {}).length > 0) {
      throw new Error('MCP connections are managed by the approved MCP settings');
    }
  }

  revision(id: number): GatewayConfigRevision | null {
    const row = this.db.prepare('SELECT * FROM config_revisions WHERE id = ?').get(id) as
      RevisionRow | undefined;
    return row ? this.readRevision(row) : null;
  }

  history(): GatewayConfigSnapshot[] {
    const activeId = this.tryActiveId();
    const rows = this.db
      .prepare('SELECT * FROM config_revisions ORDER BY id DESC')
      .all() as unknown as RevisionRow[];
    return rows.map((row) => ({ ...this.readRevision(row), active: row.id === activeId }));
  }

  createDraft(baseRevisionId?: number): GatewayConfigDraft {
    const selectedBaseId = baseRevisionId ?? this.tryActiveId();
    const base = selectedBaseId === null ? null : this.revision(selectedBaseId);
    if (selectedBaseId !== null && !base)
      throw new Error(`Configuration revision ${selectedBaseId} was not found`);
    const existing = this.currentDraft(selectedBaseId);
    if (existing) return existing;
    const config = base?.config ?? this.repairConfig();
    const routes = base?.routes ?? defaultRoutes(config);
    const id = randomUUID();
    const updatedAt = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO config_drafts(id, base_revision_id, config_json, routes_json, updated_at)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(id, base?.id ?? null, canonicalJson(config), canonicalJson(routes), updatedAt);
    return { id, baseRevisionId: base?.id ?? null, config, routes, updatedAt };
  }

  importDraft(input: string | unknown, baseRevisionId?: number): GatewayConfigDraft {
    const parsed = typeof input === 'string' ? JSON.parse(input) : input;
    if (parsed === null || typeof parsed !== 'object')
      throw new Error('Imported configuration must be a JSON object');
    const record = parsed as { config?: Config; routes?: GatewayConfigRoutes };
    const importedConfig = (record.config ?? parsed) as Config;
    assertSafeProviderUrls(importedConfig);
    if (hasDeploymentFields(importedConfig)) {
      throw new Error(
        'Deployment-managed MCP settings cannot be imported into a configuration draft'
      );
    }
    const routes = record.config
      ? parseRoutes(canonicalJson(record.routes ?? defaultRoutes(importedConfig)))
      : defaultRoutes(importedConfig);
    const config = safeConfig(
      stripDeploymentFields(alignDefaultsWithRoutes(importedConfig, routes)),
      true
    );
    const selectedBaseId = baseRevisionId ?? this.tryActiveId();
    const base = selectedBaseId === null ? null : this.revision(selectedBaseId);
    if (selectedBaseId !== null && !base)
      throw new Error(`Configuration revision ${selectedBaseId} was not found`);
    if (base && !sameDeploymentConfig(base.config, config)) {
      throw new Error(
        'Deployment-managed MCP and provider adapter settings cannot be changed in an imported draft'
      );
    }
    if (!base) this.assertRepairDeploymentFields(config);
    this.assertEnvironmentCredentials(config);
    this.assertVaultCredentials(config);
    const id = randomUUID();
    const updatedAt = new Date().toISOString();
    this.db
      .prepare(
        'INSERT INTO config_drafts(id, base_revision_id, config_json, routes_json, updated_at) VALUES (?, ?, ?, ?, ?)'
      )
      .run(id, base?.id ?? null, canonicalJson(config), canonicalJson(routes), updatedAt);
    return { id, baseRevisionId: base?.id ?? null, config, routes, updatedAt };
  }

  draft(id: string): GatewayConfigDraft | null {
    const row = this.db.prepare('SELECT * FROM config_drafts WHERE id = ?').get(id) as
      DraftRow | undefined;
    return row ? this.readDraft(row) : null;
  }

  saveDraft(
    id: string,
    expectedUpdatedAt: string,
    config: Config,
    routes: GatewayConfigRoutes
  ): GatewayConfigDraft {
    if (hasDeploymentFields(config)) {
      throw new Error('Deployment-managed MCP settings cannot be changed in a configuration draft');
    }
    assertSafeProviderUrls(config);
    const normalizedRoutes = parseRoutes(canonicalJson(routes));
    const normalized = safeConfig(
      stripDeploymentFields(alignDefaultsWithRoutes(config, normalizedRoutes)),
      true
    );
    const currentDraft = this.draft(id);
    if (!currentDraft) throw new Error('Configuration draft was not found');
    if (currentDraft.baseRevisionId !== null) {
      const base = this.revision(currentDraft.baseRevisionId);
      if (base && !sameDeploymentConfig(base.config, normalized)) {
        throw new Error(
          'Deployment-managed MCP and provider adapter settings cannot be changed in a configuration draft'
        );
      }
    } else {
      this.assertRepairDeploymentFields(normalized);
    }
    this.assertEnvironmentCredentials(normalized);
    this.assertVaultCredentials(normalized);
    const previousTime = Date.parse(expectedUpdatedAt);
    const updatedAt = new Date(
      Math.max(Date.now(), Number.isFinite(previousTime) ? previousTime + 1 : 0)
    ).toISOString();
    const result = this.db
      .prepare(
        `UPDATE config_drafts
         SET config_json = ?, routes_json = ?, updated_at = ?
         WHERE id = ? AND updated_at = ?`
      )
      .run(
        canonicalJson(normalized),
        canonicalJson(normalizedRoutes),
        updatedAt,
        id,
        expectedUpdatedAt
      );
    if (Number(result.changes) !== 1)
      throw new Error('Configuration draft changed or was removed; reload it before saving');
    const saved = this.draft(id);
    if (!saved) throw new Error('Configuration draft disappeared after saving');
    return saved;
  }

  validateDraft(id: string): GatewayConfigValidation {
    const draft = this.draft(id);
    if (!draft)
      return { valid: false, errors: ['Configuration draft was not found'], warnings: [] };
    return this.validate(draft.config, draft.routes);
  }

  nextRevisionId(): number {
    const row = this.db
      .prepare('SELECT COALESCE(MAX(id), 0) + 1 AS id FROM config_revisions')
      .get() as { id: number };
    return row.id;
  }

  publishDraft(
    id: string,
    expectedActiveRevisionId: number | null,
    expectedRevisionId: number,
    expectedDraftUpdatedAt: string
  ): GatewayConfigRevision {
    const draft = this.draft(id);
    if (!draft) throw new Error('Configuration draft was not found');
    if (draft.updatedAt !== expectedDraftUpdatedAt) {
      throw new Error('Configuration draft changed; prepare the runtime again');
    }
    const validation = this.validate(draft.config, draft.routes);
    if (!validation.valid)
      throw new Error(`Configuration draft is invalid: ${validation.errors.join('; ')}`);
    this.assertEnvironmentCredentials(draft.config);
    this.assertVaultCredentials(draft.config);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const currentDraft = this.db
        .prepare('SELECT updated_at FROM config_drafts WHERE id = ?')
        .get(id) as { updated_at: string } | undefined;
      if (currentDraft?.updated_at !== expectedDraftUpdatedAt) {
        throw new Error('Configuration draft changed; prepare the runtime again');
      }
      const active = this.tryActiveId();
      if (
        active !== expectedActiveRevisionId ||
        (draft.baseRevisionId || null) !== expectedActiveRevisionId
      ) {
        throw new Error('Active configuration changed; reload the draft before publishing');
      }
      const allocatedRevisionId = this.nextRevisionId();
      if (allocatedRevisionId !== expectedRevisionId) {
        throw new Error('Configuration revision allocation changed; prepare the runtime again');
      }
      const revisionId = this.insertRevision(
        draft.config,
        draft.routes,
        'published',
        draft.baseRevisionId
      );
      if (revisionId !== allocatedRevisionId)
        throw new Error('Configuration revision allocation changed during publish');
      const result =
        expectedActiveRevisionId === null
          ? this.db
              .prepare(
                'UPDATE config_state SET active_revision_id = ?, migration_error = NULL WHERE singleton = 1 AND active_revision_id IS NULL'
              )
              .run(revisionId)
          : this.db
              .prepare(
                'UPDATE config_state SET active_revision_id = ?, migration_error = NULL WHERE singleton = 1 AND active_revision_id = ?'
              )
              .run(revisionId, expectedActiveRevisionId);
      if (Number(result.changes) !== 1)
        throw new Error('Active configuration changed during publish');
      this.db.prepare('DELETE FROM config_drafts WHERE id = ?').run(id);
      this.db.exec('COMMIT');
      const revision = this.revision(revisionId);
      if (!revision) throw new Error('Published configuration revision was not found');
      return revision;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  rollback(
    revisionId: number,
    expectedActiveRevisionId: number,
    expectedRevisionId: number
  ): GatewayConfigRevision {
    const source = this.revision(revisionId);
    if (!source) throw new Error(`Configuration revision ${revisionId} was not found`);
    const validation = this.validate(source.config, source.routes);
    if (!validation.valid) {
      throw new Error(
        `Configuration revision ${revisionId} is invalid: ${validation.errors.join('; ')}`
      );
    }
    this.assertEnvironmentCredentials(source.config);
    this.assertVaultCredentials(source.config);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const active = this.active()?.id;
      if (active !== expectedActiveRevisionId)
        throw new Error('Active configuration changed; reload before rollback');
      const transactionValidation = this.validate(source.config, source.routes);
      if (!transactionValidation.valid) {
        throw new Error(
          `Configuration revision ${revisionId} is invalid: ${transactionValidation.errors.join('; ')}`
        );
      }
      this.assertEnvironmentCredentials(source.config);
      this.assertVaultCredentials(source.config);
      const allocatedRevisionId = this.nextRevisionId();
      if (allocatedRevisionId !== expectedRevisionId) {
        throw new Error('Configuration revision allocation changed; prepare the runtime again');
      }
      const newRevisionId = this.insertRevision(
        source.config,
        source.routes,
        'rollback',
        source.id
      );
      if (newRevisionId !== allocatedRevisionId) {
        throw new Error('Configuration revision allocation changed during rollback');
      }
      const result = this.db
        .prepare(
          'UPDATE config_state SET active_revision_id = ? WHERE singleton = 1 AND active_revision_id = ?'
        )
        .run(newRevisionId, expectedActiveRevisionId);
      if (Number(result.changes) !== 1)
        throw new Error('Active configuration changed during rollback');
      this.db.exec('COMMIT');
      const revision = this.revision(newRevisionId);
      if (!revision) throw new Error('Rolled back configuration revision was not found');
      return revision;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  exportConfig(revisionId = this.active()?.id): string {
    if (revisionId === null || revisionId === undefined)
      throw new Error('AI configuration is not ready for export');
    const revision = this.revision(revisionId);
    if (!revision) throw new Error(`Configuration revision ${revisionId} was not found`);
    const config = redactConfigSecrets(revision.config);
    return JSON.stringify({ config, routes: revision.routes }, null, 2);
  }

  pin(kind: 'chat' | 'task', id: string, revisionId?: number): number {
    if (!id.trim()) throw new Error('Configuration pin work ID must not be empty');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.db
        .prepare('SELECT revision_id FROM config_work_pins WHERE kind = ? AND work_id = ?')
        .get(kind, id) as PinRow | undefined;
      if (existing) {
        this.db.exec('COMMIT');
        return existing.revision_id;
      }
      const selectedRevision = revisionId ?? this.tryActiveId();
      if (selectedRevision === null) throw new Error('AI configuration is not ready');
      if (!this.revision(selectedRevision))
        throw new Error(`Configuration revision ${selectedRevision} was not found`);
      this.db
        .prepare(
          'INSERT INTO config_work_pins(kind, work_id, revision_id, created_at) VALUES (?, ?, ?, ?)'
        )
        .run(kind, id, selectedRevision, new Date().toISOString());
      this.db.exec('COMMIT');
      return selectedRevision;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  repin(kind: 'chat' | 'task', id: string, revisionId: number): void {
    if (!this.revision(revisionId))
      throw new Error(`Configuration revision ${revisionId} was not found`);
    const result = this.db
      .prepare('UPDATE config_work_pins SET revision_id = ? WHERE kind = ? AND work_id = ?')
      .run(revisionId, kind, id);
    if (Number(result.changes) !== 1)
      throw new Error(`Configuration pin for ${kind} ${id} was not found`);
  }

  pinnedRevision(kind: 'chat' | 'task', id: string): number | null {
    const row = this.db
      .prepare('SELECT revision_id FROM config_work_pins WHERE kind = ? AND work_id = ?')
      .get(kind, id) as PinRow | undefined;
    return row?.revision_id ?? null;
  }

  unpin(kind: 'chat' | 'task', id: string): void {
    this.db.prepare('DELETE FROM config_work_pins WHERE kind = ? AND work_id = ?').run(kind, id);
  }

  close(): void {
    this.db.close();
  }

  private readRevision(row: RevisionRow): GatewayConfigRevision {
    return {
      id: row.id,
      config: safeConfig(JSON.parse(row.config_json) as Config),
      routes: parseRoutes(row.routes_json),
      contentHash: row.content_hash,
      createdAt: row.created_at,
      source: row.source,
      sourceRevisionId: row.source_revision_id,
    };
  }

  private readDraft(row: DraftRow): GatewayConfigDraft {
    return {
      id: row.id,
      baseRevisionId: row.base_revision_id,
      config: safeConfig(JSON.parse(row.config_json) as Config, true),
      routes: parseRoutes(row.routes_json),
      updatedAt: row.updated_at,
    };
  }

  private insertRevision(
    config: Config,
    routes: GatewayConfigRoutes,
    source: GatewayConfigRevision['source'],
    sourceRevisionId: number | null
  ): number {
    const configJson = canonicalJson(safeConfig(config));
    const routesJson = canonicalJson(routes);
    const contentHash = createHash('sha256').update(`${configJson}\n${routesJson}`).digest('hex');
    const result = this.db
      .prepare(
        `INSERT INTO config_revisions(config_json, routes_json, content_hash, created_at, source, source_revision_id)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(configJson, routesJson, contentHash, new Date().toISOString(), source, sourceRevisionId);
    return Number(result.lastInsertRowid);
  }

  private validate(config: Config, routes: GatewayConfigRoutes): GatewayConfigValidation {
    const errors: string[] = [];
    const warnings: string[] = [];
    if (
      !config ||
      typeof config !== 'object' ||
      !config.providers ||
      !config.defaults ||
      !config.settings ||
      !config.mcp
    ) {
      return { valid: false, errors: ['Configuration is missing required sections'], warnings };
    }
    if (Object.keys(config.providers).length === 0)
      errors.push('At least one provider must be configured');
    if (config.version !== '2.0') errors.push('Only AI configuration version 2.0 is supported');
    if (config.defaults.mode !== 'unified') errors.push('defaults.mode must be unified');
    if (typeof config.defaults.decision !== 'string' || !config.defaults.decision.trim()) {
      errors.push('defaults.decision must select a model');
    }
    for (const [providerId, provider] of Object.entries(config.providers)) {
      if (!provider || typeof provider !== 'object') {
        errors.push(`Provider ${providerId} is invalid`);
        continue;
      }
      if (typeof provider.enabled !== 'boolean')
        errors.push(`Provider ${providerId}.enabled must be boolean`);
      if (provider.enabled && !provider.baseUrl)
        errors.push(`Provider ${providerId} is missing baseUrl`);
      if (provider.baseUrl) {
        if (!providerOrigin(config, providerId)) {
          errors.push(
            `Provider ${providerId}.baseUrl must be HTTP(S) without username, password, query, or fragment`
          );
        }
      }
      if (
        typeof provider.apiKey !== 'string' ||
        (!ENV_REFERENCE.test(provider.apiKey) && !decodeCredentialReference(provider.apiKey))
      ) {
        errors.push(
          `Provider ${providerId} must use an environment variable or vault credential reference`
        );
      }
      if (ENV_REFERENCE.test(provider.apiKey) && !providerOrigin(config, providerId)) {
        errors.push(
          `Environment credential for provider ${providerId} requires a valid baseUrl origin`
        );
      }
      for (const [modelId, model] of Object.entries(provider.models ?? {})) {
        if (!model || typeof model !== 'object') {
          errors.push(`Provider ${providerId} model ${modelId} is invalid`);
          continue;
        }
        if (!['vision', 'decision', 'multimodal'].includes(model.type)) {
          errors.push(`Provider ${providerId} model ${modelId} has an invalid type`);
        }
        if (
          !Array.isArray(model.capabilities) ||
          model.capabilities.length === 0 ||
          model.capabilities.some(
            (capability) => capability !== 'vision' && capability !== 'decision'
          )
        ) {
          errors.push(`Provider ${providerId} model ${modelId} must declare valid capabilities`);
        }
        if (model.temperature !== undefined && !Number.isFinite(Number(model.temperature))) {
          errors.push(`Provider ${providerId} model ${modelId} temperature must be finite`);
        }
        if (
          model.maxTokens !== undefined &&
          (!Number.isInteger(Number(model.maxTokens)) || Number(model.maxTokens) <= 0)
        ) {
          errors.push(
            `Provider ${providerId} model ${modelId} maxTokens must be a positive integer`
          );
        }
      }
    }
    for (const role of ['decision', 'vision'] as const) {
      const selectors = routes[role];
      if (!Array.isArray(selectors) || selectors.some((selector) => typeof selector !== 'string')) {
        errors.push(`The ${role} model route is invalid`);
        continue;
      }
      if (role === 'decision' && selectors.length === 0)
        errors.push('The decision route requires a primary model');
      if (role === 'vision' && config.defaults.vision && selectors.length === 0)
        errors.push('The vision route requires a primary model');
      const seen = new Set<string>();
      for (const selector of selectors) {
        if (seen.has(selector))
          errors.push(`The ${role} route contains duplicate model ${selector}`);
        seen.add(selector);
        const parsed = parseSelector(selector);
        if (!parsed) {
          errors.push(`Model route '${selector}' must use provider/model format`);
          continue;
        }
        const provider = config.providers[parsed.provider];
        if (!provider?.enabled) {
          errors.push(`${role} route provider ${parsed.provider} is missing or disabled`);
          continue;
        }
        const model = provider.models?.[parsed.model];
        if (provider.models && Object.keys(provider.models).length > 0 && !model) {
          errors.push(`${role} route model ${selector} is not declared`);
        } else if (model && model.capabilities?.includes && !model.capabilities.includes(role)) {
          errors.push(`${role} route model ${selector} lacks the ${role} capability`);
        }
      }
    }
    if (routes.decision[0] !== config.defaults.decision) {
      errors.push('defaults.decision must match the primary decision route');
    }
    if ((routes.vision[0] ?? '') !== (config.defaults.vision ?? '')) {
      errors.push('defaults.vision must match the primary vision route');
    }

    const resolvable = cloneConfig(config);
    const validationEnv: Record<string, string> = { ...process.env } as Record<string, string>;
    for (const provider of Object.values(resolvable.providers)) {
      if (!decodeCredentialReference(provider.apiKey)) continue;
      const placeholder = `NEBULA_CONFIG_STORE_VAULT_${randomUUID().replaceAll('-', '')}`;
      validationEnv[placeholder] = 'vault-reference-present';
      provider.apiKey = `{${placeholder}}`;
    }
    try {
      const resolution = resolveConfig(resolvable, { env: validationEnv });
      errors.push(...resolution.result.errors);
      if (resolution.result.success) {
        const resolvedValidation = validateResolvedConfig(resolution.config);
        errors.push(...resolvedValidation.errors);
        const settings = resolution.config.settings;
        if (!Number.isFinite(settings.timeout) || settings.timeout <= 0) {
          errors.push('settings.timeout must be a positive number');
        }
        if (!Number.isInteger(settings.maxRetries) || settings.maxRetries < 0) {
          errors.push('settings.maxRetries must be a non-negative integer');
        }
        if (!Number.isFinite(settings.temperature))
          errors.push('settings.temperature must be finite');
        if (!Number.isInteger(settings.maxTokens) || settings.maxTokens <= 0) {
          errors.push('settings.maxTokens must be a positive integer');
        }
        if (!Number.isInteger(settings.maxSteps) || settings.maxSteps <= 0) {
          errors.push('settings.maxSteps must be a positive integer');
        }
        if (!Number.isInteger(settings.contextWindowTokens) || settings.contextWindowTokens <= 0) {
          errors.push('settings.contextWindowTokens must be a positive integer');
        }
      }
    } catch {
      errors.push('Configuration settings and environment references could not be resolved');
    }
    return { valid: errors.length === 0, errors, warnings };
  }
}
