/**
 * Connectivity Test Route - Test AI provider connectivity
 * Endpoint: POST /connectivity-test
 */
import { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import type { GatewayConfigStore } from '../../admin/config-store.js';
import type { CredentialVault } from '../../admin/credential-vault.js';
import { decodeCredentialReference } from '../../admin/credential-vault.js';
import type { AdminRuntimePort } from '../../admin/routes.js';
import type { GatewayUsageStore } from '../../admin/usage-store.js';
import { randomUUID } from 'node:crypto';
import { Type, Static } from '@sinclair/typebox';
import { testConnectivity } from '../../services/connectivity-test.js';

interface ConnectivityTestOptions {
  configStore: GatewayConfigStore;
  credentialVault: CredentialVault;
  runtime: AdminRuntimePort;
  usageStore: GatewayUsageStore;
}

const ConnectivityTestBodySchema = Type.Object({
  provider: Type.Optional(Type.String()),
  baseUrl: Type.Optional(Type.String()),
  apiKey: Type.Optional(Type.String()),
  modelId: Type.Optional(Type.String()),
});

const ConnectivityTestResponseSchema = Type.Object({
  ok: Type.Boolean(),
  message: Type.String(),
  latencyMs: Type.Number(),
  providerErrorCode: Type.Optional(Type.String()),
});

const connectivityTestRoutes: FastifyPluginAsyncTypebox<ConnectivityTestOptions> = async (
  fastify,
  options
) => {
  fastify.post<{ Body: Static<typeof ConnectivityTestBodySchema> }>(
    '/connectivity-test',
    {
      schema: {
        description: 'Test connectivity to an AI provider',
        tags: ['Chat'],
        body: ConnectivityTestBodySchema,
        response: {
          200: ConnectivityTestResponseSchema,
        },
      },
    },
    async (request, _reply) => {
      const active = options.configStore.activeOrNull();
      const snapshot = options.runtime.effectiveSnapshot();
      const providerId = request.body.provider ?? snapshot?.config.defaults.decision.provider;
      const modelId = request.body.modelId ?? snapshot?.config.defaults.decision.model;
      let attemptId: string | undefined;
      const startAttempt = () => {
        if (attemptId) return;
        attemptId = options.usageStore.startAttempt({
          requestId: `connectivity:${randomUUID()}`,
          source: 'connectivity_test',
          configRevision: active?.id,
          role: 'decision',
          provider: providerId ?? 'unconfigured',
          model: modelId ?? 'unconfigured',
          attemptIndex: 1,
        });
      };
      let result;
      if (
        active &&
        providerId &&
        modelId &&
        snapshot?.config.providers[providerId]?.enabled &&
        !request.body.baseUrl &&
        !request.body.apiKey
      ) {
        const startedAt = Date.now();
        try {
          const probe = await options.runtime.probe(
            active.id,
            providerId,
            modelId,
            'decision',
            startAttempt
          );
          const errorCode = probe.errorCode ?? connectivityErrorCode(probe.error);
          result = {
            ok: probe.ok,
            message: probe.ok
              ? 'Successfully connected to provider'
              : safeConnectivityMessage(errorCode),
            latencyMs: probe.latencyMs,
            ...(!probe.ok ? { providerErrorCode: errorCode } : {}),
          };
        } catch {
          result = {
            ok: false,
            message: 'Provider request failed',
            latencyMs: Date.now() - startedAt,
            providerErrorCode: 'UNKNOWN_ERROR',
          };
        }
      } else {
        const config = snapshot?.config ?? null;
        const provider = providerId ? config?.providers[providerId] : undefined;
        let resolvedConfig = config;
        if (config && provider && providerId && !request.body.apiKey) {
          resolvedConfig = structuredClone(config);
          const resolvedProvider = resolvedConfig.providers[providerId];
          if (!resolvedProvider) throw new Error('Provider is not configured');
          const sameOrigin =
            !request.body.baseUrl || sameHttpOrigin(provider.baseUrl, request.body.baseUrl);
          if (sameOrigin) {
            const reference = decodeCredentialReference(provider.apiKey);
            const envName = /^\{([A-Za-z_][A-Za-z0-9_]*)\}$/u.exec(provider.apiKey)?.[1];
            const secret = reference
              ? options.credentialVault.get(reference, providerId, getOrigin(provider.baseUrl))
              : envName
                ? process.env[envName]
                : undefined;
            if (secret) resolvedProvider.apiKey = secret;
          } else {
            // A saved credential must never follow an inline URL to another origin.
            resolvedProvider.apiKey = '';
          }
        }
        result = await testConnectivity(request.body, resolvedConfig, startAttempt);
      }
      if (attemptId) {
        options.usageStore.settleAttempt(attemptId, {
          status: result.ok ? 'succeeded' : 'failed',
          durationMs: result.latencyMs,
          errorCode: result.providerErrorCode,
          errorMessage: result.ok ? undefined : result.message,
        });
      }

      // Update gate state based on test result
      if (attemptId && active && providerId && modelId) {
        const configuredBaseUrl = snapshot?.config.providers[providerId]?.baseUrl;
        fastify.connectivityGate.setConnectivityState(
          {
            ok: result.ok,
            message: result.message,
            latencyMs: result.latencyMs,
          },
          {
            revisionId: active.id,
            provider: providerId,
            model: modelId,
            origin: request.body.baseUrl
              ? getOrigin(request.body.baseUrl)
              : getOrigin(configuredBaseUrl),
          }
        );
      }

      return result;
    }
  );
};

export default connectivityTestRoutes;

function sameHttpOrigin(configuredBaseUrl: string | undefined, requestedBaseUrl: string): boolean {
  try {
    return new URL(configuredBaseUrl ?? '').origin === new URL(requestedBaseUrl).origin;
  } catch {
    return false;
  }
}

function getOrigin(baseUrl: string | undefined): string {
  try {
    return new URL(baseUrl ?? '').origin;
  } catch {
    return '';
  }
}

function connectivityErrorCode(error: string | undefined): string {
  const message = error?.toLowerCase() ?? '';
  if (message === 'rate_limited') return 'RATE_LIMITED';
  if (message === 'config_invalid') return 'CONFIG_INVALID';
  if (/401|403|unauthorized|authentication|api key|forbidden/u.test(message)) return 'AUTH_ERROR';
  if (/404|model.*not found/u.test(message)) return 'MODEL_NOT_FOUND';
  if (/timeout|timed out|etimedout/u.test(message)) return 'TIMEOUT';
  if (/network|econn|enotfound|unreachable|fetch failed/u.test(message)) return 'NETWORK_ERROR';
  return 'UNKNOWN_ERROR';
}

function safeConnectivityMessage(code: string): string {
  switch (code) {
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
