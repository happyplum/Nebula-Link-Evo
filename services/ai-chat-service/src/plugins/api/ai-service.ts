import { createUserMessage } from '@deepseek-ai/dsh-llm';
import type { FinishReason, StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm';
import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import type { HarnessModelRoute, HarnessRuntime } from '../../harness/index.js';
import type { VersionedModelRuntime } from '../../admin/model-runtime.js';
import { markModelOutput, withModelRunContext } from '../../admin/usage-instrumentation.js';
import { getSelectedModelCandidate } from '../../admin/model-dispatch.js';

interface GenerateBody {
  prompt: string;
  temperature?: number;
  maxTokens?: number;
}

export interface AiServiceRouteOptions {
  harness: HarnessRuntime;
  modelRuntime?: VersionedModelRuntime;
  decision?: HarnessModelRoute;
  timeoutMs?: number;
}

const aiServiceRoutes: FastifyPluginAsyncTypebox<AiServiceRouteOptions> = async (
  fastify,
  routeOptions
) => {
  fastify.post<{ Body: GenerateBody }>(
    '/generate',
    {
      schema: {
        description: 'Generate plain text with the configured decision model',
        tags: ['AI'],
        body: {
          type: 'object',
          required: ['prompt'],
          properties: {
            prompt: { type: 'string', minLength: 1 },
            temperature: { type: 'number', minimum: 0, maximum: 2 },
            maxTokens: { type: 'integer', minimum: 1 },
          },
        },
        response: {
          200: {
            type: 'object',
            required: ['success', 'text', 'tokenUsage'],
            properties: {
              success: { type: 'boolean' },
              text: { type: 'string' },
              tokenUsage: {
                type: 'object',
                required: ['promptTokens', 'completionTokens'],
                properties: {
                  promptTokens: { type: 'number' },
                  completionTokens: { type: 'number' },
                },
              },
              model: { type: 'string' },
            },
          },
          502: {
            type: 'object',
            required: ['error'],
            properties: { error: { type: 'string' } },
          },
          503: {
            type: 'object',
            required: ['error'],
            properties: { error: { type: 'string' } },
          },
        },
      },
    },
    async (request, reply) => {
      const candidates = routeOptions.modelRuntime
        ? await routeOptions.modelRuntime.activeCandidateRoutes('decision').catch(() => null)
        : [];
      const route = routeOptions.modelRuntime ? candidates?.[0] : routeOptions.decision;
      if (!route) return reply.status(503).send({ error: 'AI model configuration is not ready' });
      try {
        let text = '';
        let usage: TokenUsage | undefined;
        let finish: FinishReason | undefined;
        let actualProvider = route.actualProvider ?? route.provider;
        let actualModel = route.actualModel ?? route.model;
        const consume = async () => {
          const chunks = routeOptions.harness.stream({
            provider: route.provider,
            model: route.model,
            messages: [
              createUserMessage({
                content: [{ type: 'text', text: request.body.prompt }],
                source: { kind: 'user' },
              }),
            ],
            temperature: request.body.temperature ?? route.temperature,
            maxTokens: request.body.maxTokens ?? route.maxTokens,
            signal: AbortSignal.timeout(route.timeoutMs ?? routeOptions.timeoutMs ?? 30_000),
          });
          for await (const chunk of chunks) {
            const previous = text;
            ({ text, usage, finish } = collectChunk(chunk, text, usage, finish));
            if (text.length > previous.length) markModelOutput();
          }
          return getSelectedModelCandidate();
        };
        if (routeOptions.modelRuntime) {
          const selectedCandidate = await withModelRunContext(
            {
              store: routeOptions.modelRuntime.getUsageStore(),
              source: 'generate',
              configRevision: route.revisionId,
              maxRetries: route.maxRetries,
              modelCandidates: (candidates ?? []).map((candidate) => ({
                provider: candidate.provider,
                model: candidate.model,
                actualProvider: candidate.actualProvider,
                actualModel: candidate.actualModel,
              })),
            },
            consume
          );
          actualProvider = selectedCandidate?.actualProvider ?? actualProvider;
          actualModel = selectedCandidate?.actualModel ?? actualModel;
        } else {
          await consume();
        }
        if (!finish || finish.kind === 'error' || finish.kind === 'aborted') {
          const detail =
            finish?.kind === 'error' || finish?.kind === 'aborted'
              ? finish.failure.code
              : 'model stream ended without a finish event';
          return reply.status(502).send({ error: `Text generation failed: ${detail}` });
        }
        return reply.send({
          success: true,
          text,
          tokenUsage: {
            promptTokens:
              (usage?.inputTokens ?? 0) +
              (usage?.cacheReadTokens ?? 0) +
              (usage?.cacheWriteTokens ?? 0),
            completionTokens: usage?.outputTokens ?? 0,
          },
          model: `${actualProvider}/${actualModel}`,
        });
      } catch (error) {
        const rawMessage = error instanceof Error ? error.message : 'Unknown text generation error';
        const message = routeOptions.modelRuntime?.redactSensitiveText(rawMessage) ?? rawMessage;
        const unavailable = /NO_ADAPTER|MISSING_CREDENTIAL|AUTH|credential|adapter/iu.test(message);
        fastify.log.error(
          {
            provider: route.actualProvider ?? route.provider,
            model: route.actualModel ?? route.model,
            reason: unavailable ? 'configuration_unavailable' : 'provider_failed',
          },
          'Harness text generation failed'
        );
        return reply.status(unavailable ? 503 : 502).send({
          error: `Text generation failed for '${route.provider}/${route.model}': ${message}`,
        });
      }
    }
  );
};

function collectChunk(
  chunk: StreamChunk,
  text: string,
  usage: TokenUsage | undefined,
  finish: FinishReason | undefined
): { text: string; usage: TokenUsage | undefined; finish: FinishReason | undefined } {
  if (chunk.type === 'text-delta') return { text: text + chunk.text, usage, finish };
  if (chunk.type === 'usage') return { text, usage: chunk.usage, finish };
  if (chunk.type === 'finish') return { text, usage, finish: chunk.reason };
  return { text, usage, finish };
}

export default aiServiceRoutes;
