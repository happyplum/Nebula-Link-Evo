import {
  TypeBoxValidatorCompiler,
  type FastifyPluginAsyncTypebox,
} from '@fastify/type-provider-typebox';
import { randomUUID } from 'node:crypto';
import { Type, type Static } from '@sinclair/typebox';
import type { ResolvedConfig } from '../config/schema.js';
import type { AppService } from '../services/app-service.js';
import type { ProviderRegistry } from '../services/provider/registry.js';
import {
  decodeCredentialReference,
  encodeCredentialReference,
  type CredentialVault,
} from './credential-vault.js';
import type {
  GatewayConfigDraft,
  GatewayConfigRevision,
  GatewayConfigStore,
} from './config-store.js';
import { LocalAdminError, LocalAdminGuard } from './local-admin-guard.js';
import type { GatewayUsageStore, UsageFilters } from './usage-store.js';

export interface AdminProbeResult {
  ok: boolean;
  latencyMs: number;
  tokenUsage: {
    inputTokens: number | null;
    outputTokens: number | null;
    cacheReadTokens: number | null;
    cacheWriteTokens: number | null;
    reasoningTokens: number | null;
  } | null;
  error?: string;
  errorCode?: string;
  providerRequestId?: string;
  actualModel?: string;
}

export interface AdminRuntimePort {
  effectiveSnapshot(): { config: ResolvedConfig; registry: ProviderRegistry } | null;
  redactSensitiveText(value: string): string;
  publishPrepared(
    candidate: Pick<GatewayConfigDraft, 'config' | 'routes'>,
    revisionId: number,
    commit: () => GatewayConfigRevision
  ): Promise<GatewayConfigRevision>;
  probe(
    revisionId: number,
    providerId: string,
    model: string,
    role: 'decision' | 'vision',
    onAttemptStart?: () => void
  ): Promise<AdminProbeResult>;
  probeDraft(
    draft: GatewayConfigDraft,
    providerId: string,
    model: string,
    role: 'decision' | 'vision',
    onAttemptStart?: () => void
  ): Promise<AdminProbeResult>;
}

export interface AdminRoutesOptions {
  configStore: GatewayConfigStore;
  credentialVault: CredentialVault;
  usageStore: GatewayUsageStore;
  runtime: AdminRuntimePort;
  appService: AppService;
  guard: LocalAdminGuard;
  recoverDeployment?: () => Promise<void> | void;
}

const ErrorBody = Type.Object({ error: Type.String() });
const SessionResponse = Type.Object({ token: Type.String() });
const IdParams = Type.Object({ id: Type.String({ minLength: 1, maxLength: 128 }) });
const ProviderParams = Type.Object({ providerId: Type.String({ minLength: 1, maxLength: 96 }) });
const DraftParams = Type.Object({ draftId: Type.String({ minLength: 1, maxLength: 128 }) });
const RevisionQuery = Type.Object({ revisionId: Type.Optional(Type.Integer({ minimum: 1 })) });
const DraftQuery = Type.Object({
  draftId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
});
const ExpectedActiveRevision = Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]);

const CreateDraftBody = Type.Object({
  baseRevisionId: Type.Optional(Type.Integer({ minimum: 1 })),
});
const DraftBody = Type.Object({
  expectedUpdatedAt: Type.String({ minLength: 1 }),
  config: Type.Record(Type.String(), Type.Unknown()),
  routes: Type.Object({ decision: Type.Array(Type.String()), vision: Type.Array(Type.String()) }),
});
const DraftActionBody = Type.Object({ draftId: Type.String({ minLength: 1, maxLength: 128 }) });
const PublishBody = Type.Intersect([
  DraftActionBody,
  Type.Object({
    expectedActiveRevisionId: ExpectedActiveRevision,
    expectedUpdatedAt: Type.String({ minLength: 1 }),
  }),
]);
const RollbackBody = Type.Object({
  revisionId: Type.Integer({ minimum: 1 }),
  expectedActiveRevisionId: ExpectedActiveRevision,
});
const ImportBody = Type.Object({
  config: Type.Union([Type.String(), Type.Record(Type.String(), Type.Unknown())]),
  routes: Type.Optional(
    Type.Object({ decision: Type.Array(Type.String()), vision: Type.Array(Type.String()) })
  ),
});
const CredentialBody = Type.Object({
  draftId: Type.String({ minLength: 1, maxLength: 128 }),
  expectedUpdatedAt: Type.String({ minLength: 1 }),
  apiKey: Type.String({ minLength: 1, maxLength: 16_384 }),
});
const RemoveCredentialBody = Type.Object({
  draftId: Type.String({ minLength: 1, maxLength: 128 }),
  expectedUpdatedAt: Type.String({ minLength: 1 }),
});
const ProbeBody = Type.Object({
  draftId: Type.String({ minLength: 1, maxLength: 128 }),
  model: Type.String({ minLength: 1, maxLength: 256 }),
  role: Type.Union([Type.Literal('decision'), Type.Literal('vision')]),
});
const UsageQuery = Type.Object({
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
  offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 2_000_000_000 })),
  from: Type.Optional(Type.String({ format: 'date-time' })),
  to: Type.Optional(Type.String({ format: 'date-time' })),
  source: Type.Optional(
    Type.Union([
      Type.Literal('chat'),
      Type.Literal('agent_task'),
      Type.Literal('generate'),
      Type.Literal('vision'),
      Type.Literal('connectivity_test'),
    ])
  ),
  provider: Type.Optional(Type.String({ maxLength: 96 })),
  model: Type.Optional(Type.String({ maxLength: 256 })),
  sessionId: Type.Optional(Type.String({ maxLength: 128 })),
  taskId: Type.Optional(Type.String({ maxLength: 128 })),
  authoringJobId: Type.Optional(Type.String({ maxLength: 128 })),
  businessVersionId: Type.Optional(Type.String({ maxLength: 128 })),
  projectId: Type.Optional(Type.String({ maxLength: 128 })),
  runId: Type.Optional(Type.String({ maxLength: 128 })),
  status: Type.Optional(
    Type.Union([
      Type.Literal('running'),
      Type.Literal('succeeded'),
      Type.Literal('failed'),
      Type.Literal('cancelled'),
    ])
  ),
});

export const adminRoutes: FastifyPluginAsyncTypebox<AdminRoutesOptions> = async (
  fastify,
  options
) => {
  fastify.setValidatorCompiler(TypeBoxValidatorCompiler);

  fastify.setErrorHandler((error, request, reply) => {
    if (error instanceof LocalAdminError) {
      return reply.status(error.statusCode).send({ error: error.message });
    }
    if (error && typeof error === 'object' && 'validation' in error && error.validation) {
      return reply.status(400).send({ error: '请求参数格式无效' });
    }
    request.log.error({ err: error }, 'AI gateway admin request failed');
    return reply.status(500).send({ error: '管理请求失败，请查看服务日志' });
  });

  fastify.get(
    '/session',
    { schema: { response: { 200: SessionResponse, 403: ErrorBody } } },
    async (request) => options.guard.session(request)
  );

  fastify.get('/overview', async (request) => {
    options.guard.assertRead(request);
    const migration = options.configStore.migrationStatus();
    const active = options.configStore.activeOrNull();
    const summary = options.usageStore.getSummary({});
    const mcp = options.appService.getMCPStatus();
    const runtimeSnapshot = options.runtime.effectiveSnapshot();
    const providers = active
      ? providerSummaries(
          active.config,
          options.credentialVault,
          runtimeSnapshot?.registry,
          options.usageStore,
          active.id,
          true
        )
      : [];
    const modelCount = providers.reduce((count, provider) => count + provider.models.length, 0);
    return {
      deploymentRecoveryRequired: Boolean(options.recoverDeployment),
      status:
        migration.status === 'repair_required'
          ? 'configuration_repair_required'
          : runtimeSnapshot
            ? 'ready'
            : 'runtime_unavailable',
      runtimeAvailable: runtimeSnapshot !== null,
      migrationStatus: migration,
      activeRevision: active ? { id: active.id, createdAt: active.createdAt } : null,
      providerCount: providers.length,
      modelCount,
      providers,
      mcp,
      usageSummary: summary,
    };
  });

  fastify.post('/config/recover-deployment', async (request) => {
    options.guard.assertWrite(request);
    if (!options.recoverDeployment) throw new LocalAdminError(409, '部署快照可以正常读取');
    try {
      await options.recoverDeployment();
    } catch {
      throw new LocalAdminError(422, '恢复失败，请检查本机启动配置与 Windows 凭据保管是否可用');
    }
    return { restartRequired: true };
  });

  fastify.get('/config/active', async (request) => {
    options.guard.assertRead(request);
    const revision = options.configStore.activeOrNull();
    return {
      revision: revision
        ? {
            id: revision.id,
            contentHash: revision.contentHash,
            createdAt: revision.createdAt,
            source: revision.source,
            sourceRevisionId: revision.sourceRevisionId,
          }
        : null,
      config: revision ? redactConfig(revision.config) : null,
      routes: revision?.routes ?? null,
    };
  });

  fastify.get<{ Querystring: Static<typeof DraftQuery> }>(
    '/config/draft',
    { schema: { querystring: DraftQuery } },
    async (request) => {
      options.guard.assertRead(request);
      const draft = request.query.draftId
        ? options.configStore.draft(request.query.draftId)
        : options.configStore.currentDraft();
      return { draft: draft ? safeDraft(draft) : null };
    }
  );

  fastify.post<{ Body: Static<typeof CreateDraftBody> }>(
    '/config/draft',
    { schema: { body: CreateDraftBody } },
    async (request, reply) => {
      options.guard.assertWrite(request);
      const draft = options.configStore.createDraft(request.body.baseRevisionId);
      return reply.status(201).send({ draft: safeDraft(draft) });
    }
  );

  fastify.get<{ Params: Static<typeof DraftParams> }>(
    '/config/draft/:draftId',
    { schema: { params: DraftParams } },
    async (request, reply) => {
      options.guard.assertRead(request);
      const draft = options.configStore.draft(request.params.draftId);
      if (!draft) return reply.status(404).send({ error: '配置草稿不存在' });
      return { draft: safeDraft(draft) };
    }
  );

  fastify.put<{ Params: Static<typeof DraftParams>; Body: Static<typeof DraftBody> }>(
    '/config/draft/:draftId',
    { schema: { params: DraftParams, body: DraftBody } },
    async (request) => {
      options.guard.assertWrite(request);
      const existing = requireDraft(options.configStore, request.params.draftId);
      const config = mergeSafeConfig(request.body.config, existing.config);
      const routes = request.body.routes;
      assertDeploymentOwnedSettings(config, existing.config);
      let saved: GatewayConfigDraft;
      try {
        saved = options.configStore.saveDraft(
          existing.id,
          request.body.expectedUpdatedAt,
          config,
          routes
        );
      } catch (error) {
        throw conflictIfStale(error);
      }
      return { draft: safeDraft(saved) };
    }
  );

  fastify.post<{ Body: Static<typeof DraftActionBody> }>(
    '/config/validate',
    { schema: { body: DraftActionBody } },
    async (request) => {
      options.guard.assertWrite(request);
      return options.configStore.validateDraft(request.body.draftId);
    }
  );

  fastify.post<{ Body: Static<typeof PublishBody> }>(
    '/config/publish',
    { schema: { body: PublishBody } },
    async (request) => {
      options.guard.assertWrite(request);
      const draft = requireDraft(options.configStore, request.body.draftId);
      if (draft.updatedAt !== request.body.expectedUpdatedAt) {
        throw new LocalAdminError(409, '草稿已被其他操作更新，请重新加载后确认要发布的内容');
      }
      const validation = options.configStore.validateDraft(draft.id);
      if (!validation.valid) throw new LocalAdminError(422, validation.errors.join('；'));
      const expectedRevisionId = options.configStore.nextRevisionId();
      try {
        const revision = await options.runtime.publishPrepared(draft, expectedRevisionId, () =>
          options.configStore.publishDraft(
            draft.id,
            request.body.expectedActiveRevisionId,
            expectedRevisionId,
            draft.updatedAt
          )
        );
        return { revision: revisionSummary(revision) };
      } catch (error) {
        throw conflictIfStale(error);
      }
    }
  );

  fastify.get('/config/history', async (request) => {
    options.guard.assertRead(request);
    return {
      revisions: options.configStore.history().map((revision) => ({
        ...revisionSummary(revision),
        active: revision.active,
      })),
    };
  });

  fastify.post<{ Body: Static<typeof RollbackBody> }>(
    '/config/rollback',
    { schema: { body: RollbackBody } },
    async (request) => {
      options.guard.assertWrite(request);
      const activeId = request.body.expectedActiveRevisionId;
      if (activeId === null) {
        throw new LocalAdminError(409, '首次配置尚未发布，无法回滚');
      }
      const source = options.configStore.revision(request.body.revisionId);
      if (!source) throw new LocalAdminError(404, '要恢复的配置版本不存在');
      const expectedId = options.configStore.nextRevisionId();
      try {
        const revision = await options.runtime.publishPrepared(source, expectedId, () =>
          options.configStore.rollback(source.id, activeId, expectedId)
        );
        return { revision: revisionSummary(revision) };
      } catch (error) {
        throw conflictIfStale(error);
      }
    }
  );

  fastify.post<{ Body: Static<typeof ImportBody> }>(
    '/config/import',
    { schema: { body: ImportBody } },
    async (request, reply) => {
      options.guard.assertWrite(request);
      const input =
        typeof request.body.config === 'string'
          ? request.body.config
          : {
              config: request.body.config,
              ...(request.body.routes ? { routes: request.body.routes } : {}),
            };
      const draft = options.configStore.importDraft(input);
      return reply.status(201).send({ draft: safeDraft(draft) });
    }
  );

  fastify.post<{ Querystring: Static<typeof RevisionQuery> }>(
    '/config/export',
    { schema: { querystring: RevisionQuery } },
    async (request, reply) => {
      options.guard.assertWrite(request);
      const exported = options.configStore.exportConfig(request.query.revisionId);
      reply.header('Content-Disposition', 'attachment; filename="nebula-config-redacted.json"');
      return reply.type('application/json; charset=utf-8').send(redactExport(exported));
    }
  );

  fastify.get<{ Querystring: Static<typeof DraftQuery> }>(
    '/providers',
    { schema: { querystring: DraftQuery } },
    async (request) => {
      options.guard.assertRead(request);
      const draft = request.query.draftId
        ? requireDraft(options.configStore, request.query.draftId)
        : null;
      const active = draft ? null : options.configStore.activeOrNull();
      const snapshot = draft ? null : options.runtime.effectiveSnapshot();
      return {
        providers: draft
          ? providerSummaries(draft.config, options.credentialVault)
          : active
            ? providerSummaries(
                active.config,
                options.credentialVault,
                snapshot?.registry,
                options.usageStore,
                active.id,
                true
              )
            : [],
      };
    }
  );

  fastify.put<{ Params: Static<typeof ProviderParams>; Body: Static<typeof CredentialBody> }>(
    '/providers/:providerId/credential',
    { schema: { params: ProviderParams, body: CredentialBody } },
    async (request) => {
      options.guard.assertWrite(request);
      const draft = requireDraft(options.configStore, request.body.draftId);
      const provider = draft.config.providers[request.params.providerId];
      if (!provider) throw new LocalAdminError(404, '供应商尚未加入配置草稿');
      const origin = providerOrigin(provider.baseUrl ?? '');
      const reference = options.credentialVault.put(
        request.params.providerId,
        origin,
        request.body.apiKey
      );
      const config = structuredClone(draft.config);
      const updatedProvider = config.providers[request.params.providerId];
      if (!updatedProvider) {
        options.credentialVault.revoke(reference);
        throw new LocalAdminError(404, '供应商尚未加入配置草稿');
      }
      updatedProvider.apiKey = encodeCredentialReference(reference);
      let saved: GatewayConfigDraft;
      try {
        saved = options.configStore.saveDraft(
          draft.id,
          request.body.expectedUpdatedAt,
          config,
          draft.routes
        );
      } catch (error) {
        options.credentialVault.revoke(reference);
        throw conflictIfStale(error);
      }
      return { draft: safeDraft(saved), credentialStatus: 'available' };
    }
  );

  fastify.delete<{
    Params: Static<typeof ProviderParams>;
    Body: Static<typeof RemoveCredentialBody>;
  }>(
    '/providers/:providerId/credential',
    { schema: { params: ProviderParams, body: RemoveCredentialBody } },
    async (request) => {
      options.guard.assertWrite(request);
      const draft = requireDraft(options.configStore, request.body.draftId);
      const provider = draft.config.providers[request.params.providerId];
      if (!provider) throw new LocalAdminError(404, '供应商尚未加入配置草稿');
      const config = structuredClone(draft.config);
      const updatedProvider = config.providers[request.params.providerId];
      if (!updatedProvider) throw new LocalAdminError(404, '供应商尚未加入配置草稿');
      updatedProvider.apiKey = '';
      let saved: GatewayConfigDraft;
      try {
        saved = options.configStore.saveDraft(
          draft.id,
          request.body.expectedUpdatedAt,
          config,
          draft.routes
        );
      } catch (error) {
        throw conflictIfStale(error);
      }
      return { draft: safeDraft(saved), credentialStatus: 'missing' };
    }
  );

  fastify.post<{ Params: Static<typeof ProviderParams>; Body: Static<typeof ProbeBody> }>(
    '/providers/:providerId/probe',
    { schema: { params: ProviderParams, body: ProbeBody } },
    async (request) => {
      options.guard.assertWrite(request);
      const draft = requireDraft(options.configStore, request.body.draftId);
      const provider = draft.config.providers[request.params.providerId];
      if (!provider?.enabled) throw new LocalAdminError(422, '供应商不存在或尚未启用');
      let attemptId: string | undefined;
      const startAttempt = () => {
        if (attemptId) return;
        attemptId = options.usageStore.startAttempt({
          requestId: `probe:${randomUUID()}`,
          source: 'connectivity_test',
          // Candidate probes are intentionally not attributed to the active revision.
          role: request.body.role,
          provider: request.params.providerId,
          model: request.body.model,
          attemptIndex: 1,
        });
      };
      let result: AdminProbeResult;
      try {
        result = await options.runtime.probeDraft(
          draft,
          request.params.providerId,
          request.body.model,
          request.body.role,
          startAttempt
        );
      } catch {
        result = {
          ok: false,
          latencyMs: 0,
          tokenUsage: null,
          error: 'Provider request failed',
        };
      }
      if (attemptId) {
        options.usageStore.settleAttempt(attemptId, {
          status: result.ok ? 'succeeded' : 'failed',
          durationMs: result.latencyMs,
          ...(result.tokenUsage ? { usage: knownTokenUsage(result.tokenUsage) } : {}),
          ...(result.providerRequestId ? { providerRequestId: result.providerRequestId } : {}),
          ...(result.actualModel ? { actualModel: result.actualModel } : {}),
          ...(result.errorCode ? { errorCode: result.errorCode } : {}),
          ...(result.error ? { errorMessage: safeProbeMessage(result.errorCode) } : {}),
        });
      }
      const reference = decodeCredentialReference(provider.apiKey);
      return {
        ...result,
        attempted: attemptId !== undefined,
        ...(result.error ? { error: safeProbeMessage(result.errorCode) } : {}),
        provider: request.params.providerId,
        model: request.body.model,
        role: request.body.role,
        credentialStatus: reference
          ? options.credentialVault.status(
              reference,
              request.params.providerId,
              providerOrigin(provider.baseUrl ?? '')
            )
          : envCredentialStatus(provider.apiKey),
      };
    }
  );

  fastify.get<{ Querystring: Static<typeof UsageQuery> }>(
    '/calls',
    { schema: { querystring: UsageQuery } },
    async (request) => {
      options.guard.assertRead(request);
      const { limit = 50, offset = 0, ...filters } = request.query;
      return options.usageStore.listAttempts({ ...filters, limit, offset });
    }
  );

  fastify.get<{ Params: Static<typeof IdParams> }>(
    '/calls/:id',
    { schema: { params: IdParams } },
    async (request, reply) => {
      options.guard.assertRead(request);
      const attempt = options.usageStore.getAttempt(request.params.id);
      if (!attempt) return reply.status(404).send({ error: '模型调用记录不存在' });
      return { attempt };
    }
  );

  fastify.get<{ Querystring: Static<typeof UsageQuery> }>(
    '/usage',
    { schema: { querystring: UsageQuery } },
    async (request) => {
      options.guard.assertRead(request);
      const {
        limit: _limit,
        offset: _offset,
        source,
        provider,
        model,
        sessionId,
        taskId,
        authoringJobId,
        businessVersionId,
        projectId,
        runId,
        status,
        from,
        to,
      } = request.query;
      const filters: UsageFilters = {
        source,
        provider,
        model,
        sessionId,
        taskId,
        authoringJobId,
        businessVersionId,
        projectId,
        runId,
        status,
        from,
        to,
      };
      return options.usageStore.getSummary(filters);
    }
  );
};

function requireDraft(store: GatewayConfigStore, id: string): GatewayConfigDraft {
  const draft = store.draft(id);
  if (!draft) throw new LocalAdminError(404, '配置草稿不存在');
  return draft;
}

function conflictIfStale(error: unknown): Error {
  const message =
    error instanceof Error ? error.message : 'Configuration changed; reload and retry';
  if (/changed|revision id.*expected/iu.test(message)) {
    return new LocalAdminError(409, message.slice(0, 300));
  }
  if (/not found/iu.test(message)) return new LocalAdminError(404, message.slice(0, 300));
  if (/invalid|must /iu.test(message)) return new LocalAdminError(422, message.slice(0, 300));
  return error instanceof Error ? error : new Error(message);
}

function safeDraft(
  draft: GatewayConfigDraft
): Omit<GatewayConfigDraft, 'config'> & { config: GatewayConfigDraft['config'] } {
  return { ...draft, config: redactConfig(draft.config) };
}

function revisionSummary(revision: GatewayConfigRevision) {
  return {
    id: revision.id,
    contentHash: revision.contentHash,
    createdAt: revision.createdAt,
    source: revision.source,
    sourceRevisionId: revision.sourceRevisionId,
    config: redactConfig(revision.config),
    routes: revision.routes,
  };
}

function redactConfig(config: GatewayConfigDraft['config']): GatewayConfigDraft['config'] {
  const safe = structuredClone(config);
  for (const provider of Object.values(safe.providers)) provider.apiKey = '';
  return safe;
}

function redactExport(exported: string): string {
  const parsed = JSON.parse(exported) as { config?: GatewayConfigDraft['config'] };
  if (parsed.config) parsed.config = redactConfig(parsed.config);
  return JSON.stringify(parsed, null, 2);
}

function mergeSafeConfig(
  input: Record<string, unknown>,
  existing: GatewayConfigDraft['config']
): GatewayConfigDraft['config'] {
  const candidate = structuredClone(input) as unknown as GatewayConfigDraft['config'];
  if (!candidate || !candidate.providers || typeof candidate.providers !== 'object') {
    throw new LocalAdminError(400, '供应商配置格式无效');
  }
  for (const [providerId, provider] of Object.entries(candidate.providers)) {
    const oldProvider = existing.providers[providerId];
    if (provider.apiKey === '') {
      if (
        oldProvider &&
        providerOrigin(oldProvider.baseUrl ?? '') === providerOrigin(provider.baseUrl ?? '')
      ) {
        provider.apiKey = oldProvider.apiKey;
      }
    } else if (provider.apiKey !== oldProvider?.apiKey) {
      throw new LocalAdminError(400, '请通过供应商凭据页面添加或轮换 API Key');
    }
  }
  return candidate;
}

function assertDeploymentOwnedSettings(
  candidate: GatewayConfigDraft['config'],
  existing: GatewayConfigDraft['config']
): void {
  if (JSON.stringify(candidate.mcp) !== JSON.stringify(existing.mcp)) {
    throw new LocalAdminError(400, 'MCP 连接请通过工具连接管理页面变更');
  }
  for (const [id, provider] of Object.entries(candidate.providers)) {
    const existingProvider = existing.providers[id];
    if (existingProvider && provider.npmPackage !== existingProvider.npmPackage) {
      throw new LocalAdminError(400, '供应商 SDK 包由部署配置管理');
    }
  }
}

function providerSummaries(
  config: GatewayConfigDraft['config'],
  vault: CredentialVault,
  registry?: ProviderRegistry,
  usageStore?: GatewayUsageStore,
  revisionId?: number,
  runtimeExpected = false
) {
  return Object.entries(config.providers).map(([id, provider]) => {
    const reference = decodeCredentialReference(provider.apiKey);
    const credential = reference
      ? {
          source: 'vault' as const,
          status: vault.status(reference, id, providerOrigin(provider.baseUrl ?? '')),
        }
      : { source: 'environment' as const, status: envCredentialStatus(provider.apiKey) };
    const lastAttempt =
      usageStore && revisionId !== undefined
        ? usageStore
            .listAttempts({ source: 'connectivity_test', provider: id, limit: 200 })
            .items.find(
              (attempt) => attempt.configRevision === revisionId && attempt.status !== 'running'
            )
        : undefined;
    const lastProbe = lastAttempt
      ? {
          ok: lastAttempt.status === 'succeeded',
          checkedAt: lastAttempt.finishedAt ?? lastAttempt.startedAt,
          ...(lastAttempt.durationMs !== null ? { latencyMs: lastAttempt.durationMs } : {}),
          ...(lastAttempt.errorMessage ? { error: lastAttempt.errorMessage } : {}),
        }
      : null;
    return {
      id,
      name: provider.name ?? id,
      enabled: provider.enabled,
      baseUrl: provider.baseUrl ?? '',
      models: Object.entries(provider.models ?? {}).map(([modelId, model]) => ({
        id: modelId,
        type: model.type,
        capabilities: model.capabilities,
        ...(model.maxTokens !== undefined ? { maxTokens: model.maxTokens } : {}),
      })),
      credential,
      status: !provider.enabled
        ? 'disabled'
        : credential.status !== 'available' ||
            (runtimeExpected && !registry) ||
            (registry !== undefined && !registry.isAvailable(id))
          ? 'degraded'
          : lastProbe
            ? lastProbe.ok
              ? 'ready'
              : 'degraded'
            : 'configured',
      runtimeError:
        credential.status !== 'available'
          ? `Credential ${credential.status}`
          : (registry?.getAvailabilityError(id) ??
            (runtimeExpected && !registry ? 'Model runtime is unavailable' : null)),
      lastProbe,
    };
  });
}

function knownTokenUsage(
  usage: NonNullable<AdminProbeResult['tokenUsage']>
): Partial<
  Record<
    'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheWriteTokens' | 'reasoningTokens',
    number
  >
> {
  return Object.fromEntries(
    Object.entries(usage).filter((entry): entry is [string, number] => typeof entry[1] === 'number')
  );
}

function safeProbeMessage(errorCode: string | undefined): string {
  switch (errorCode) {
    case 'PROVIDER_DISABLED':
      return 'Provider is not enabled';
    case 'CREDENTIAL_UNAVAILABLE':
      return 'Provider credential is unavailable';
    case 'MODEL_NOT_SUPPORTED':
      return 'Selected model does not support the requested role';
    case 'CONFIG_INVALID':
      return 'AI configuration is invalid';
    case 'AUTH_ERROR':
      return 'Provider authentication failed';
    case 'MODEL_NOT_FOUND':
      return 'Provider model is unavailable';
    case 'TIMEOUT':
      return 'Provider request timed out';
    case 'NETWORK_ERROR':
      return 'Provider network request failed';
    case 'RATE_LIMITED':
      return 'Provider rate limit exceeded';
    default:
      return 'Provider request failed';
  }
}

function envCredentialStatus(reference: string): 'available' | 'missing' | 'unavailable' {
  const match = /^\{([A-Za-z_][A-Za-z0-9_]*)(?::[^{}]*)?\}$/u.exec(reference);
  if (!match?.[1]) return 'missing';
  return process.env[match[1]]?.trim() ? 'available' : 'missing';
}

function providerOrigin(baseUrl: string): string {
  try {
    return new URL(baseUrl).origin;
  } catch {
    return '';
  }
}
