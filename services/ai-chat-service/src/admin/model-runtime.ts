import { createHash } from 'node:crypto';
import { CredentialProvider } from '@deepseek-ai/dsh-credentials';
import type {
  CredentialInfo,
  CredentialKey,
  CredentialRecord,
  CredentialRecordEntry,
  CredentialRecordInfo,
  CredentialRef,
  ResolvedCredential,
} from '@deepseek-ai/dsh-credentials';
import type { Context } from '@deepseek-ai/cordis';
import { settingsNamespace } from '@deepseek-ai/dsh-settings';
import type { Config, ResolvedConfig } from '../config/schema.js';
import { resolveConfig } from '../config/resolver.js';
import { withRequiredGateway } from '../config/loader.js';
import type {
  GatewayConfigDraft,
  GatewayConfigRevision,
  GatewayConfigStore,
} from './config-store.js';
import { decodeCredentialReference, type CredentialVault } from './credential-vault.js';
import type { GatewayUsageStore } from './usage-store.js';
import { RuntimeSettingsProvider } from './runtime-settings-provider.js';
import { mapHarnessConfig } from '../harness/config-mapper.js';
import type { HarnessModelRoute } from '../harness/types.js';
import { NebulaGlmLlmAdapter } from '../harness/glm-adapter.js';
import type { NebulaGlmAdapterOptions } from '../harness/glm-adapter.js';
import { ProviderRegistry } from '../services/provider/registry.js';
import type { ProviderConfig } from '../services/provider/types.js';

const PI_AI_SETTINGS = settingsNamespace('llm-pi-ai');
const CREDENTIAL_ALIAS_PREFIX = 'NEBULA_RUNTIME_CREDENTIAL_';
const ENV_REFERENCE = /^\{([A-Za-z_][A-Za-z0-9_]*)\}$/u;

interface VersionedProviderCredential {
  providerId: string;
  reference: string;
  origin: string;
}

interface PreparedRevision {
  revisionId?: number;
  config: Config;
  routes: GatewayConfigRevision['routes'];
  profiles: Record<string, unknown>;
  aliases: Map<string, { alias: string; model: string }>;
  resolved: ResolvedConfig;
  registry: ProviderRegistry;
  secrets: string[];
  glm?: Omit<NebulaGlmAdapterOptions, 'attachments' | 'resolveApiKey'> & {
    credentialAlias: string;
  };
}

interface VisionModelResolution {
  model: import('@ai-sdk/provider').LanguageModelV4;
  provider: string;
  modelId: string;
  config: import('../vision/types.js').VisionConfig;
}

export interface ModelProbeResult {
  ok: boolean;
  latencyMs: number;
  tokenUsage: {
    inputTokens: number | null;
    outputTokens: number | null;
    cacheReadTokens: number | null;
    cacheWriteTokens: number | null;
    reasoningTokens: number | null;
  } | null;
  providerRequestId?: string;
  actualModel?: string;
  error?: string;
  errorCode?: string;
}

export interface VersionedModelRoute extends HarnessModelRoute {
  revisionId: number;
  actualProvider: string;
  actualModel: string;
  timeoutMs: number;
  maxRetries: number;
}

export interface VersionedModelRuntimeOptions {
  configStore: GatewayConfigStore;
  credentialVault: CredentialVault;
  dataDir: string;
  usageStore: GatewayUsageStore;
  gatewayUrl: string;
}

/** Keeps durable revisions in SQLite and projects immutable provider aliases into DSH. */
export class VersionedModelRuntime {
  private context: Context | undefined;
  private settings: Context['settings'] | undefined;
  private credentialAliases = new Map<string, VersionedProviderCredential>();
  private prepared = new Map<number, PreparedRevision>();
  private projectionQueue: Promise<void> = Promise.resolve();
  private activeRevisionId: number | null = null;
  private registeredAdapters = new Set<string>();

  constructor(private readonly options: VersionedModelRuntimeOptions) {}

  async install(context: Context): Promise<void> {
    if (this.context) throw new Error('Versioned model runtime is already installed');
    this.context = context;
    await context.plugin(RuntimeSettingsProvider);
    await context.plugin(VaultCredentialProvider, { runtime: this });
    this.settings = context.settings;
  }

  async initialize(context: Context): Promise<void> {
    if (this.context !== context || !this.settings)
      throw new Error('Versioned model runtime must be installed before initialization');
    const state = this.options.configStore.migrationStatus();
    const active = state.status === 'ready' ? this.options.configStore.active() : null;
    if (active) {
      try {
        const prepared = await this.buildRevision(active);
        await this.applyProfiles(prepared.profiles);
        this.prepared.set(active.id, prepared);
        this.activeRevisionId = active.id;
      } catch {
        // Admin must remain available to repair a revision that cannot build.
        this.activeRevisionId = null;
      }
    }
  }

  publishPrepared(
    candidate: Pick<GatewayConfigDraft, 'config' | 'routes'>,
    revisionId: number,
    commit: () => GatewayConfigRevision
  ): Promise<GatewayConfigRevision> {
    return this.changeProjection(async () => {
      if (this.options.configStore.nextRevisionId() !== revisionId) {
        throw new Error('Active configuration changed; reload before publishing');
      }
      const prepared = await this.build({
        config: candidate.config,
        routes: candidate.routes,
        revisionId,
      });
      // Install under unused aliases. Existing work retains every previously installed profile.
      await this.applyProfiles(this.profilesWith(prepared));
      const revision = commit();
      // No async work or fallible provider operations between the SQLite commit and activation.
      this.prepared.set(revision.id, prepared);
      this.activeRevisionId = revision.id;
      return revision;
    });
  }

  private changeProjection<T>(work: () => Promise<T>): Promise<T> {
    const result = this.projectionQueue.then(work);
    this.projectionQueue = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }

  effectiveSnapshot(): { config: ResolvedConfig; registry: ProviderRegistry } | null {
    if (this.options.configStore.migrationStatus().status !== 'ready') return null;
    const active = this.options.configStore.active();
    if (!active || active.id !== this.activeRevisionId) return null;
    const snapshot = this.prepared.get(active.id);
    return snapshot ? { config: snapshot.resolved, registry: snapshot.registry } : null;
  }

  async activeDecisionRoute(): Promise<VersionedModelRoute | null> {
    const revision = this.options.configStore.active();
    if (!revision || this.options.configStore.migrationStatus().status !== 'ready') return null;
    const selector = revision.routes.decision[0];
    if (!selector) return null;
    const slash = selector.indexOf('/');
    return this.routeForRevision(
      revision.id,
      selector.slice(0, slash),
      selector.slice(slash + 1),
      'decision'
    );
  }

  async activeCandidateRoutes(
    role: 'decision' | 'vision' = 'decision'
  ): Promise<VersionedModelRoute[]> {
    const revision = this.options.configStore.active();
    if (!revision || this.options.configStore.migrationStatus().status !== 'ready') return [];
    return this.candidateRoutesForRevision(revision.id, role);
  }

  async candidateRoutesForRevision(
    revisionId: number,
    role: 'decision' | 'vision' = 'decision'
  ): Promise<VersionedModelRoute[]> {
    const revision = this.options.configStore.revision(revisionId);
    if (!revision) throw new Error(`Configuration revision ${revisionId} was not found`);
    const seen = new Set<string>();
    const routes: VersionedModelRoute[] = [];
    for (const selector of revision.routes[role]) {
      const slash = selector.indexOf('/');
      const provider = selector.slice(0, slash);
      const model = selector.slice(slash + 1);
      if (seen.has(selector)) continue;
      seen.add(selector);
      routes.push(await this.routeForRevision(revisionId, provider, model, role));
    }
    return routes;
  }

  getUsageStore(): GatewayUsageStore {
    return this.options.usageStore;
  }

  redactSensitiveText(value: string): string {
    let result = value;
    for (const prepared of this.prepared.values()) {
      for (const secret of prepared.secrets)
        if (secret) result = result.split(secret).join('[redacted]');
    }
    return result.slice(0, 500);
  }

  async routeForRevision(
    revisionId: number,
    provider: string,
    modelOverride?: string,
    role: 'decision' | 'vision' = 'decision'
  ): Promise<VersionedModelRoute> {
    const prepared = await this.getPrepared(revisionId);
    const route = prepared.aliases.get(provider);
    if (!route)
      throw new Error(
        `Provider ${provider} is not available in configuration revision ${revisionId}`
      );
    const model = modelOverride ?? route.model;
    this.assertDeclaredModel(prepared.config, provider, model);
    const providerConfig = prepared.config.providers[provider];
    if (!providerConfig?.enabled) throw new Error(`Provider ${provider} is disabled`);
    const modelConfig = providerConfig.models?.[model];
    if (modelConfig && !modelConfig.capabilities.includes(role)) {
      throw new Error(`Model ${provider}/${model} does not support ${role}`);
    }
    if (
      !(await this.resolveProviderKey(
        provider,
        providerConfig.apiKey,
        providerConfig.baseUrl ?? ''
      ))
    ) {
      throw new Error(`Provider ${provider} credential is unavailable`);
    }
    if (
      prepared.glm?.provider === route.alias &&
      this.context &&
      !this.registeredAdapters.has(route.alias)
    ) {
      const glm = prepared.glm;
      this.context.llm.registerAdapter(
        [route.alias],
        new NebulaGlmLlmAdapter({
          ...glm,
          resolveApiKey: async () => (await this.resolveCredential(glm.credentialAlias))?.value,
          attachments: () => this.context?.attachments,
        })
      );
      this.registeredAdapters.add(route.alias);
    }
    return {
      revisionId,
      provider: route.alias,
      model,
      actualProvider: provider,
      actualModel: model,
      temperature: prepared.resolved.settings.temperature,
      maxTokens: prepared.resolved.settings.maxTokens,
      timeoutMs: prepared.resolved.settings.timeout,
      maxRetries: prepared.resolved.settings.maxRetries,
    };
  }

  async resolveVisionModel(revisionId?: number): Promise<VisionModelResolution> {
    const active = this.options.configStore.active();
    const id = revisionId ?? active?.id;
    if (id === undefined || id === null) throw new Error('AI configuration is not ready');
    const prepared = await this.getPrepared(id);
    const selector = prepared.routes.vision[0];
    if (!selector) throw new Error(`Configuration revision ${id} has no Vision model route`);
    const slash = selector.indexOf('/');
    const provider = selector.slice(0, slash);
    const modelId = selector.slice(slash + 1);
    const providerConfig = prepared.config.providers[provider];
    if (!providerConfig?.enabled) throw new Error(`Vision provider ${provider} is disabled`);
    this.assertDeclaredModel(prepared.config, provider, modelId);
    if (
      !(await this.resolveProviderKey(
        provider,
        providerConfig.apiKey,
        providerConfig.baseUrl ?? ''
      ))
    ) {
      throw new Error(`Vision provider ${provider} credential is unavailable`);
    }
    const model = await prepared.registry.resolve(provider, modelId);
    return {
      model,
      provider,
      modelId,
      config: {
        maxTokens: prepared.resolved.settings.maxTokens,
        temperature: prepared.resolved.settings.temperature,
        timeoutMs: prepared.resolved.settings.timeout,
        maxRetries: prepared.resolved.settings.maxRetries,
      },
    };
  }

  async probeDraft(
    draft: GatewayConfigDraft,
    providerId: string,
    model: string,
    role: 'decision' | 'vision',
    onAttemptStart?: () => void
  ): Promise<ModelProbeResult> {
    const started = Date.now();
    try {
      const prepared = await this.build({ config: draft.config, routes: draft.routes });
      const provider = prepared.resolved.providers[providerId];
      if (!provider?.enabled) throw new ProbeValidationError('PROVIDER_DISABLED');
      if (!prepared.registry.getProviderConfig(providerId).apiKey) {
        throw new ProbeValidationError('CREDENTIAL_UNAVAILABLE');
      }
      const modelConfig = provider.models[model];
      if (Object.keys(provider.models).length > 0 && !modelConfig) {
        throw new ProbeValidationError('MODEL_NOT_FOUND');
      }
      if (modelConfig && !modelConfig.capabilities.includes(role)) {
        throw new ProbeValidationError('MODEL_NOT_SUPPORTED');
      }
      const { generateText } = await import('ai');
      const resolvedModel = await prepared.registry.resolve(providerId, model);
      onAttemptStart?.();
      const result = await generateText({
        model: resolvedModel,
        prompt: 'Reply with OK.',
        maxOutputTokens: 8,
        maxRetries: 0,
        abortSignal: AbortSignal.timeout(prepared.resolved.settings.timeout),
      });
      const usage = result.usage as unknown as Record<string, unknown>;
      const numberOrNull = (value: unknown): number | null =>
        typeof value === 'number' ? value : null;
      const details = usage.inputTokenDetails as Record<string, unknown> | undefined;
      return {
        ok: true,
        latencyMs: Date.now() - started,
        tokenUsage: {
          inputTokens: numberOrNull(usage.inputTokens),
          outputTokens: numberOrNull(usage.outputTokens),
          cacheReadTokens: numberOrNull(details?.cacheReadTokens),
          cacheWriteTokens: numberOrNull(details?.cacheWriteTokens),
          reasoningTokens: numberOrNull(
            (usage.outputTokenDetails as Record<string, unknown> | undefined)?.reasoningTokens
          ),
        },
        providerRequestId: typeof result.response?.id === 'string' ? result.response.id : undefined,
        actualModel: typeof result.response?.modelId === 'string' ? result.response.modelId : model,
      };
    } catch (error) {
      const errorCode = classifyProbeError(error);
      return {
        ok: false,
        latencyMs: Date.now() - started,
        tokenUsage: null,
        errorCode,
        error: safeProbeErrorMessage(errorCode),
      };
    }
  }

  async probe(
    revisionId: number,
    providerId: string,
    model: string,
    role: 'decision' | 'vision',
    onAttemptStart?: () => void
  ): Promise<ModelProbeResult> {
    const revision = this.options.configStore.revision(revisionId);
    if (!revision) throw new Error(`Configuration revision ${revisionId} was not found`);
    return this.probeDraft(
      {
        id: `probe-${revisionId}`,
        baseRevisionId: revisionId,
        config: revision.config,
        routes: revision.routes,
        updatedAt: new Date().toISOString(),
      },
      providerId,
      model,
      role,
      onAttemptStart
    );
  }

  async close(): Promise<void> {
    this.prepared.clear();
    this.credentialAliases.clear();
    this.registeredAdapters.clear();
    this.settings = undefined;
    this.context = undefined;
  }

  async resolveCredential(alias: string): Promise<ResolvedCredential | undefined> {
    const entry = this.credentialAliases.get(alias);
    if (!entry) return undefined;
    const vaultRef = decodeCredentialReference(entry.reference);
    if (vaultRef) {
      const value = this.options.credentialVault.get(vaultRef, entry.providerId, entry.origin);
      return value ? { value, source: 'vault' } : undefined;
    }
    const envName = ENV_REFERENCE.exec(entry.reference)?.[1];
    if (
      !envName ||
      !this.options.configStore.isCredentialOriginBound(
        entry.providerId,
        entry.reference,
        entry.origin
      )
    )
      return undefined;
    const value = envName ? process.env[envName] : undefined;
    return value ? { value, source: 'env' } : undefined;
  }

  private async getPrepared(revisionId: number): Promise<PreparedRevision> {
    const existing = this.prepared.get(revisionId);
    if (existing) return existing;
    return this.changeProjection(async () => {
      const cached = this.prepared.get(revisionId);
      if (cached) return cached;
      const revision = this.options.configStore.revision(revisionId);
      if (!revision) throw new Error(`Configuration revision ${revisionId} was not found`);
      const prepared = await this.buildRevision(revision);
      await this.applyProfiles(this.profilesWith(prepared));
      this.prepared.set(revisionId, prepared);
      return prepared;
    });
  }

  private assertDeclaredModel(config: Config, providerId: string, modelId: string): void {
    const provider = config.providers[providerId];
    if (!provider?.enabled) throw new Error(`Provider ${providerId} is disabled`);
    if (Object.keys(provider.models ?? {}).length > 0 && !provider.models?.[modelId]) {
      throw new Error(`Model ${providerId}/${modelId} is not declared`);
    }
  }

  private async buildRevision(revision: GatewayConfigRevision): Promise<PreparedRevision> {
    return this.build({
      config: revision.config,
      routes: revision.routes,
      revisionId: revision.id,
    });
  }

  private async build(input: {
    config: Config;
    routes: GatewayConfigRevision['routes'];
    revisionId?: number;
  }): Promise<PreparedRevision> {
    const sourceConfig = structuredClone(input.config);
    const resolvedInput = structuredClone(sourceConfig);
    for (const provider of Object.values(resolvedInput.providers)) provider.apiKey = '';
    resolvedInput.defaults.decision = input.routes.decision[0] ?? sourceConfig.defaults.decision;
    resolvedInput.defaults.vision = input.routes.vision[0] ?? undefined;
    const resolvedResult = resolveConfig(
      withRequiredGateway(resolvedInput, this.options.gatewayUrl)
    );
    if (!resolvedResult.result.success) throw new Error(resolvedResult.result.errors.join('; '));
    const resolved = {
      ...resolvedResult.config,
      providers: Object.fromEntries(
        Object.entries(resolvedResult.config.providers).map(([id, provider]) => [
          id,
          { ...provider, apiKey: sourceConfig.providers[id]?.apiKey ?? '' },
        ])
      ),
    } as ResolvedConfig;
    const providers: Record<string, ProviderConfig> = {};
    const secrets: string[] = [];
    for (const [providerId, provider] of Object.entries(sourceConfig.providers)) {
      if (!provider.enabled) continue;
      const key =
        (await this.resolveProviderKey(providerId, provider.apiKey, provider.baseUrl ?? '')) ?? '';
      if (key) secrets.push(key);
      providers[providerId] = {
        npmPackage: provider.npmPackage,
        baseUrl: provider.baseUrl,
        apiKey: key,
      };
    }
    const aliases = new Map<string, { alias: string; model: string }>();
    const config = structuredClone(sourceConfig);
    const revisionKey = input.revisionId ?? 'draft';
    const aliasByProvider = new Map<string, string>();
    for (const [providerId, provider] of Object.entries(config.providers)) {
      if (provider.enabled)
        aliasByProvider.set(providerId, versionedAlias(revisionKey, providerId));
    }
    const normalizedRoutes = structuredClone(input.routes);
    const safeEnv: Record<string, string> = {};
    for (const [providerId, alias] of aliasByProvider) {
      const provider = config.providers[providerId];
      if (!provider) continue;
      const refAlias = credentialAlias(revisionKey, providerId);
      safeEnv[refAlias] = 'managed';
      if (input.revisionId !== undefined) {
        this.credentialAliases.set(refAlias, {
          providerId,
          reference: provider.apiKey,
          origin: provider.baseUrl ?? '',
        });
      }
      provider.apiKey = `{${refAlias}}`;
      config.providers[alias] = provider;
      delete config.providers[providerId];
      for (const role of ['decision', 'vision'] as const) {
        normalizedRoutes[role] = normalizedRoutes[role].map((value) => {
          const split = value.indexOf('/');
          return value.slice(0, split) === providerId ? `${alias}${value.slice(split)}` : value;
        });
      }
    }
    config.providers = Object.fromEntries(
      [...aliasByProvider].map(([providerId, alias]) => [
        alias,
        config.providers[alias] ?? config.providers[providerId],
      ])
    );
    config.defaults.decision = normalizedRoutes.decision[0] ?? '';
    config.defaults.vision = normalizedRoutes.vision[0];
    for (const [providerId, alias] of aliasByProvider) {
      const model = Object.keys(input.config.providers[providerId]?.models ?? {})[0] ?? '';
      aliases.set(providerId, { alias, model });
    }
    for (const [role, selectors] of Object.entries(input.routes)) {
      for (const selector of selectors) {
        const slash = selector.indexOf('/');
        const providerId = selector.slice(0, slash);
        const model = selector.slice(slash + 1);
        if (role === 'decision')
          aliases.set(providerId, { alias: aliasByProvider.get(providerId) ?? providerId, model });
      }
    }
    const mapperConfig = structuredClone(config);
    let glmAlias: string | undefined;
    let glmCredentialAlias: string | undefined;
    for (const [providerId, alias] of aliasByProvider) {
      if (providerId !== 'glm') continue;
      const glmProfile = mapperConfig.providers[alias];
      if (!glmProfile) continue;
      glmAlias = alias;
      glmCredentialAlias = credentialAlias(revisionKey, providerId);
      mapperConfig.providers.glm = glmProfile;
      delete mapperConfig.providers[alias];
      for (const role of ['decision', 'vision'] as const) {
        const current = mapperConfig.defaults[role];
        if (current) mapperConfig.defaults[role] = current.replace(`${alias}/`, 'glm/');
      }
    }
    mapperConfig.settings = resolved.settings;
    const harness = mapHarnessConfig(mapperConfig, {
      dataDir: this.options.dataDir,
      env: safeEnv,
      cwd: process.cwd(),
    });
    const profileSet = harness.piAi.providers as Record<
      string,
      { retryPolicy?: { mode: 'normal'; maxRetries: number } }
    >;
    for (const profile of Object.values(profileSet)) {
      profile.retryPolicy = { mode: 'normal', maxRetries: 0 };
    }
    const glm =
      harness.glm && glmAlias && glmCredentialAlias
        ? {
            ...harness.glm,
            provider: glmAlias,
            apiKeyEnv: glmCredentialAlias,
            retryPolicy: { mode: 'normal' as const, maxRetries: 0 },
            env: safeEnv,
            credentialAlias: glmCredentialAlias,
          }
        : undefined;
    const registry = new ProviderRegistry(providers);
    return {
      revisionId: input.revisionId,
      config: input.config,
      routes: structuredClone(input.routes),
      profiles: profileSet,
      aliases,
      resolved,
      registry,
      secrets,
      ...(glm ? { glm } : {}),
    };
  }

  private async resolveProviderKey(
    providerId: string,
    reference: string,
    baseUrl: string
  ): Promise<string | undefined> {
    const vaultRef = decodeCredentialReference(reference);
    if (vaultRef) {
      const value = this.options.credentialVault.get(vaultRef, providerId, baseUrl);
      return value;
    }
    const envName = ENV_REFERENCE.exec(reference)?.[1];
    if (
      !envName ||
      !this.options.configStore.isCredentialOriginBound(providerId, reference, baseUrl)
    ) {
      return undefined;
    }
    const value = envName ? process.env[envName] : undefined;
    return value;
  }

  private async applyProfiles(profiles: Record<string, unknown>): Promise<void> {
    if (!this.settings) throw new Error('Versioned model runtime is not initialized');
    await this.settings.replace(PI_AI_SETTINGS, { providers: profiles });
  }

  private profilesWith(candidate: PreparedRevision): Record<string, unknown> {
    const merged: Record<string, unknown> = {};
    for (const prepared of this.prepared.values()) {
      Object.assign(merged, prepared.profiles);
    }
    Object.assign(merged, candidate.profiles);
    return merged;
  }
}

class VaultCredentialProvider extends CredentialProvider {
  readonly writable = false;

  constructor(
    ctx: Context,
    private readonly options: { runtime: VersionedModelRuntime }
  ) {
    super(ctx);
  }

  async resolve(ref: CredentialRef): Promise<ResolvedCredential | undefined> {
    return this.options.runtime.resolveCredential(String(ref));
  }
  async describe(_ref: CredentialRef): Promise<CredentialInfo> {
    return { configured: false, writable: false };
  }
  async set(_ref: CredentialRef, _value: string): Promise<void> {
    throw new Error('Runtime credentials are read-only');
  }
  async unset(_ref: CredentialRef): Promise<void> {
    throw new Error('Runtime credentials are read-only');
  }
  async readRecord(_key: CredentialKey): Promise<CredentialRecord | undefined> {
    return undefined;
  }
  async describeRecord(_key: CredentialKey): Promise<CredentialRecordInfo> {
    return { configured: false, writable: false };
  }
  async listRecords(): Promise<readonly CredentialRecordEntry[]> {
    return [];
  }
  async modifyRecord(
    _key: CredentialKey,
    _mutate: (current: CredentialRecord | undefined) => Promise<CredentialRecord | undefined>
  ): Promise<CredentialRecord | undefined> {
    throw new Error('Runtime credentials are read-only');
  }
  async deleteRecord(_key: CredentialKey): Promise<void> {
    throw new Error('Runtime credentials are read-only');
  }
}

function versionedAlias(revisionId: number | string, providerId: string): string {
  return `nebula-r${revisionId}-${createHash('sha256').update(providerId).digest('hex').slice(0, 10)}`;
}

function credentialAlias(revisionId: number | string, providerId: string): string {
  return `${CREDENTIAL_ALIAS_PREFIX}${revisionId}_${createHash('sha256').update(providerId).digest('hex').slice(0, 16)}`;
}

class ProbeValidationError extends Error {
  constructor(readonly probeCode: string) {
    super(probeCode);
  }
}

function classifyProbeError(error: unknown): string {
  if (error instanceof ProbeValidationError) return error.probeCode;
  const record = isRecord(error) ? error : {};
  const status = record.statusCode ?? record.status;
  if (status === 401 || status === 403) return 'AUTH_ERROR';
  if (status === 404) return 'MODEL_NOT_FOUND';
  if (status === 429) return 'RATE_LIMITED';
  const name = typeof record.name === 'string' ? record.name.toUpperCase() : '';
  const code = typeof record.code === 'string' ? record.code.toUpperCase() : '';
  if (name.includes('TIMEOUT') || code.includes('TIMEOUT')) return 'TIMEOUT';
  if (
    name === 'ABORTERROR' ||
    [
      'ECONNREFUSED',
      'ECONNRESET',
      'ENOTFOUND',
      'EAI_AGAIN',
      'ETIMEDOUT',
      'UND_ERR_CONNECT_TIMEOUT',
    ].includes(code)
  ) {
    return 'NETWORK_ERROR';
  }
  if (code.includes('MODEL_NOT_FOUND') || code.includes('MODEL_NOT_SUPPORTED')) {
    return 'MODEL_NOT_FOUND';
  }
  return 'UNKNOWN_ERROR';
}

function safeProbeErrorMessage(code: string): string {
  switch (code) {
    case 'PROVIDER_DISABLED':
      return 'Provider is not enabled';
    case 'CREDENTIAL_UNAVAILABLE':
      return 'Provider credential is unavailable';
    case 'MODEL_NOT_SUPPORTED':
      return 'Selected model does not support the requested role';
    case 'MODEL_NOT_FOUND':
      return 'Provider model is unavailable';
    case 'AUTH_ERROR':
      return 'Provider authentication failed';
    case 'TIMEOUT':
      return 'Provider request timed out';
    case 'NETWORK_ERROR':
      return 'Provider network request failed';
    case 'RATE_LIMITED':
      return 'Provider rate limit exceeded';
    case 'CONFIG_INVALID':
      return 'AI configuration is invalid';
    default:
      return 'Provider request failed';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
