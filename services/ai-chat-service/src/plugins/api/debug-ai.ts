import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { randomUUID } from 'node:crypto';
import { Type } from '@sinclair/typebox';
import type { GatewayConfigStore } from '../../admin/config-store.js';
import type { AdminRuntimePort } from '../../admin/routes.js';
import type { GatewayUsageStore } from '../../admin/usage-store.js';

interface DebugAiOptions {
  configStore: GatewayConfigStore;
  runtime: AdminRuntimePort;
  usageStore: GatewayUsageStore;
}

const DecisionResultSchema = Type.Object({
  status: Type.String(),
  provider: Type.Optional(Type.String()),
  model: Type.Optional(Type.String()),
  responseTime: Type.Number(),
  error: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  intro: Type.Optional(Type.String()),
});

const VisionAgentResultSchema = Type.Object({
  status: Type.String(),
  tools: Type.Array(Type.String()),
  responseTime: Type.Number(),
  error: Type.Optional(Type.Union([Type.String(), Type.Null()])),
});

const TestAIResponseSchema = Type.Object({
  decision: DecisionResultSchema,
  visionAgent: VisionAgentResultSchema,
  totalResponseTime: Type.Number(),
});

const PublicConfigResponseSchema = Type.Object({
  mode: Type.Literal('unified'),
  decision: Type.Object({
    provider: Type.String(),
    model: Type.String(),
  }),
  vision: Type.Optional(
    Type.Object({
      provider: Type.String(),
      model: Type.String(),
    })
  ),
  providers: Type.Array(Type.String()),
});

const debugAiRoutes: FastifyPluginAsyncTypebox<DebugAiOptions> = async (fastify, options) => {
  fastify.get(
    '/config',
    {
      schema: {
        description: 'Get the public AI runtime configuration without secrets',
        tags: ['AI'],
        response: { 200: PublicConfigResponseSchema },
      },
    },
    async () => {
      const config = fastify.appService.getConfig();
      if (!config) {
        throw new Error('AI runtime configuration is unavailable');
      }
      return {
        mode: config.defaults.mode,
        decision: config.defaults.decision,
        ...(config.defaults.vision ? { vision: config.defaults.vision } : {}),
        providers: Object.entries(config.providers)
          .filter(([, provider]) => provider.enabled)
          .map(([provider]) => provider),
      };
    }
  );

  fastify.post(
    '/test-ai',
    {
      schema: {
        description: 'Test AI provider connectivity',
        tags: ['AI'],
        response: {
          200: TestAIResponseSchema,
        },
      },
    },
    async () => {
      const revision = options.configStore.activeOrNull();
      const defaults = options.runtime.effectiveSnapshot()?.config.defaults;
      if (!revision || !defaults) return fastify.appService.testAIConnectivity();
      const provider = defaults.decision.provider;
      const model = defaults.decision.model;
      let attemptId: string | undefined;
      const startAttempt = () => {
        if (attemptId) return;
        attemptId = options.usageStore.startAttempt({
          requestId: `connectivity:${randomUUID()}`,
          source: 'connectivity_test',
          configRevision: revision.id,
          role: 'decision',
          provider,
          model,
          attemptIndex: 1,
        });
      };
      let decision: Awaited<ReturnType<AdminRuntimePort['probe']>>;
      try {
        decision = await options.runtime.probe(
          revision.id,
          provider,
          model,
          'decision',
          startAttempt
        );
      } catch {
        decision = {
          ok: false,
          latencyMs: 0,
          tokenUsage: null,
          error: 'Provider request failed',
        };
      }
      if (attemptId) {
        options.usageStore.settleAttempt(attemptId, {
          status: decision.ok ? 'succeeded' : 'failed',
          durationMs: decision.latencyMs,
          ...(decision.tokenUsage
            ? {
                usage: Object.fromEntries(
                  Object.entries(decision.tokenUsage).filter(
                    (entry): entry is [string, number] => typeof entry[1] === 'number'
                  )
                ),
              }
            : {}),
          ...(decision.errorCode ? { errorCode: decision.errorCode } : {}),
          ...(decision.error ? { errorMessage: safeProbeMessage(decision.errorCode) } : {}),
        });
      }
      const origin = getOrigin(revision.config.providers[provider]?.baseUrl);
      if (attemptId) {
        fastify.connectivityGate.setConnectivityState(
          {
            ok: decision.ok,
            message: decision.error ? safeProbeMessage(decision.errorCode) : undefined,
            latencyMs: decision.latencyMs,
          },
          { revisionId: revision.id, provider, model, origin }
        );
      }
      const result = await fastify.appService.testAIConnectivity(async () => ({
        status: decision.ok ? 'connected' : 'disconnected',
        provider,
        model,
        responseTime: decision.latencyMs,
        error: decision.ok ? null : safeProbeMessage(decision.errorCode),
      }));
      return result;
    }
  );
};

function getOrigin(baseUrl: string | undefined): string {
  try {
    return new URL(baseUrl ?? '').origin;
  } catch {
    return '';
  }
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

export default debugAiRoutes;
