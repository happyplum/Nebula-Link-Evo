/**
 * Session Routes - Session CRUD operations
 * Relative paths: /, /:id, /:id/messages (POST only)
 */
import { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { Type, Static } from '@sinclair/typebox';
import { randomUUID } from 'node:crypto';
import type { ChatHandler } from '../../conversation/chat-handler.js';
import type { ConversationManager } from '../../conversation/manager.js';
import { ConversationJobQueue } from '../../services/conversation-job-queue.js';
import { ServiceUnavailableError } from '../../errors/http-errors.js';
import { MAX_SCREENSHOT_SIZE_BYTES } from '@nebula-link-evo/shared';
import { validateProviderModel } from '../../config/validator.js';
import { AgentStateSchema, SessionStatusSchema } from './chat-runtime-state.js';
import type { HarnessDeletionService } from '../../harness/deletion-service.js';
import type { GatewayConfigStore } from '../../admin/config-store.js';
import type { VersionedModelRuntime } from '../../admin/model-runtime.js';

// Schemas
const SessionResponseSchema = Type.Object({
  id: Type.String(),
  title: Type.String(),
  created_at: Type.String(),
  updated_at: Type.String(),
  summary: Type.Union([Type.String(), Type.Null()]),
  message_count: Type.Number(),
  provider: Type.String(),
  model: Type.String(),
  configRevision: Type.Optional(Type.Integer({ minimum: 1 })),
  status: Type.Optional(SessionStatusSchema),
  jobId: Type.Optional(Type.String()),
  agentState: Type.Optional(AgentStateSchema),
});

const SessionListResponseSchema = Type.Array(SessionResponseSchema);

const CreateSessionBodySchema = Type.Object({
  title: Type.Optional(Type.String()),
  provider: Type.String({ minLength: 1 }),
  model: Type.String({ minLength: 1 }),
});

const CreateSessionResponseSchema = Type.Object({
  success: Type.Boolean(),
  session: SessionResponseSchema,
});

const ErrorResponseSchema = Type.Object({
  error: Type.String(),
});

const AsyncMessageResponseSchema = Type.Object({
  jobId: Type.String(),
  runId: Type.String(),
  sessionId: Type.String(),
  messageId: Type.String(),
});

const UpdateModelsBodySchema = Type.Object({
  decision: Type.Optional(
    Type.Object({
      provider: Type.Optional(Type.String({ minLength: 1 })),
      model: Type.Optional(Type.String({ minLength: 1 })),
    })
  ),
});

const UpdateModelsResponseSchema = Type.Object({
  session: SessionResponseSchema,
});

const sessionRoutes: FastifyPluginAsyncTypebox = async (fastify) => {
  const conversationManager = (
    fastify as typeof fastify & { conversationManager: ConversationManager }
  ).conversationManager;
  const chatHandler = (fastify as typeof fastify & { chatHandler: ChatHandler }).chatHandler;
  const jobQueue = (fastify as typeof fastify & { jobQueue: ConversationJobQueue }).jobQueue;
  const deletionService = (fastify as typeof fastify & { deletionService: HarnessDeletionService })
    .deletionService;
  const gatewayConfigStore = (
    fastify as typeof fastify & {
      gatewayConfigStore?: GatewayConfigStore;
      versionedModelRuntime?: Pick<VersionedModelRuntime, 'routeForRevision'>;
    }
  ).gatewayConfigStore;
  const modelRuntime = (
    fastify as typeof fastify & {
      versionedModelRuntime?: Pick<VersionedModelRuntime, 'routeForRevision'>;
    }
  ).versionedModelRuntime;

  // POST / - Create a new session
  fastify.post<{ Body: Static<typeof CreateSessionBodySchema> }>(
    '/',
    {
      schema: {
        description: 'Create a new chat session',
        tags: ['Chat'],
        body: CreateSessionBodySchema,
        response: {
          201: CreateSessionResponseSchema,
          400: ErrorResponseSchema,
          500: ErrorResponseSchema,
          503: ErrorResponseSchema,
        },
      },
      schemaErrorFormatter: (errors, dataVar) => {
        const errorMessages = errors.map((err) => {
          if (err.keyword === 'required') {
            return `Property '${err.params.missingProperty}' is required`;
          }
          if (err.keyword === 'minLength') {
            const path = err.instancePath.substring(1) || err.params?.missingProperty || 'field';
            return `Property '${path}' must not be empty`;
          }
          return err.message || `Validation error in ${dataVar}`;
        });
        return new Error(errorMessages.join('; '));
      },
    },
    async (request, reply) => {
      try {
        const { title = '新会话', provider, model } = request.body || {};
        const sessionId = randomUUID();
        const activeConfig = gatewayConfigStore?.active();
        if (gatewayConfigStore && !activeConfig) {
          reply.status(503);
          return { error: 'Active model configuration is unavailable' };
        }
        if (gatewayConfigStore && !modelRuntime) {
          reply.status(503);
          return { error: 'Versioned model runtime is unavailable' };
        }
        if (activeConfig && modelRuntime) {
          await modelRuntime.routeForRevision(activeConfig.id, provider, model);
        } else {
          const config = fastify.appService.getConfig();
          if (config === null) {
            reply.status(500);
            return { error: 'Server configuration unavailable' };
          }
          const result = validateProviderModel(config, provider, model);
          if (!result.valid) {
            reply.status(400);
            return { error: result.errors.join('; ') };
          }

          const registry = fastify.appService.getRegistry();
          if (registry && !registry.isAvailable(provider)) {
            const errorDetail = registry.getAvailabilityError(provider);
            throw new ServiceUnavailableError(
              `Provider '${provider}' is currently unavailable${errorDetail ? `: ${errorDetail}` : ''}`
            );
          }
        }

        const session = conversationManager.createSession({
          id: sessionId,
          title,
          provider,
          model,
        });

        let configRevision: number | undefined;
        try {
          configRevision = gatewayConfigStore
            ? gatewayConfigStore.pin('chat', session.id, activeConfig?.id)
            : undefined;
        } catch (error) {
          conversationManager.deleteSession(session.id);
          throw error;
        }

        await conversationManager.createSessionState({
          sessionId: session.id,
          status: 'idle',
        });

        reply.status(201);
        return {
          success: true,
          session: {
            ...session,
            ...(configRevision === undefined ? {} : { configRevision }),
            status: 'idle',
          },
        };
      } catch (error) {
        if (error instanceof ServiceUnavailableError) {
          reply.status(503);
          return { error: error.message };
        }
        const errorMessage = error instanceof Error ? error.message : String(error);
        request.log.error({ error: errorMessage }, 'Failed to create session');
        reply.status(500);
        return { error: errorMessage };
      }
    }
  );

  // GET / - List sessions
  fastify.get<{ Querystring: { limit?: number; offset?: number } }>(
    '/',
    {
      schema: {
        description: 'Get list of all chat sessions',
        tags: ['Chat'],
        querystring: Type.Object({
          limit: Type.Optional(Type.Number({ minimum: 1 })),
          offset: Type.Optional(Type.Number({ minimum: 0 })),
        }),
        response: {
          200: SessionListResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const limit = request.query.limit ? parseInt(String(request.query.limit), 10) : undefined;
      const offset = request.query.offset ? parseInt(String(request.query.offset), 10) : undefined;

      try {
        const sessions = conversationManager.listSessions({ limit, offset });
        const enrichedSessions = await Promise.all(
          sessions.map(async (session) => {
            const runtimeState = await fastify.chatSessionController.getStatus(session.id);
            return {
              ...session,
              status: runtimeState.status,
              jobId: runtimeState.jobId,
              agentState: runtimeState.agentState,
              ...(gatewayConfigStore
                ? optionalSessionRevision(gatewayConfigStore, session.id)
                : {}),
            };
          })
        );
        return enrichedSessions;
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        request.log.error({ error: errorMessage }, 'Failed to get sessions');
        reply.status(500);
        return { error: errorMessage };
      }
    }
  );

  // GET /:id - Get session details
  fastify.get<{ Params: { id: string } }>(
    '/:id',
    {
      schema: {
        description: 'Get details of a specific chat session',
        tags: ['Chat'],
        params: Type.Object({
          id: Type.String(),
        }),
        response: {
          200: SessionResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const { id: sessionId } = request.params;

      try {
        const session = conversationManager.getSession(sessionId);

        if (!session) {
          reply.status(404);
          return { error: `Session ${sessionId} not found` };
        }

        const runtimeState = await fastify.chatSessionController.getStatus(sessionId);

        return {
          ...session,
          status: runtimeState.status,
          jobId: runtimeState.jobId,
          agentState: runtimeState.agentState,
          ...(gatewayConfigStore ? optionalSessionRevision(gatewayConfigStore, session.id) : {}),
        };
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        request.log.error({ error: errorMessage, sessionId }, 'Failed to get session');
        reply.status(500);
        return { error: errorMessage };
      }
    }
  );

  // PATCH /:id/models - Update session model configuration
  fastify.patch<{ Params: { id: string }; Body: Static<typeof UpdateModelsBodySchema> }>(
    '/:id/models',
    {
      schema: {
        description:
          'Update model configuration for a session. Change takes effect on the next step.',
        tags: ['Chat'],
        params: Type.Object({ id: Type.String() }),
        body: UpdateModelsBodySchema,
        response: {
          200: UpdateModelsResponseSchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
          503: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const { id: sessionId } = request.params;
      const body = request.body || {};
      const { decision } = body;

      if ('vision' in body) {
        reply.status(400);
        return {
          error:
            'vision model override has been removed; vision is configured via defaults.vision in config',
        };
      }

      if (!decision) {
        reply.status(400);
        return { error: 'At least one of decision must be provided' };
      }

      try {
        const change = await jobQueue.withSessionIdle(sessionId, async () => {
          const session = conversationManager.getSession(sessionId);
          if (!session) return { status: 404, body: { error: `Session ${sessionId} not found` } };

          const state = await fastify.chatSessionController.getStatus(sessionId);
          if (!['idle', 'completed', 'cancelled'].includes(state.status)) {
            return {
              status: 409,
              body: { error: 'Finish or cancel the current chat work before changing its model' },
            };
          }

          const decisionProvider = decision?.provider;
          const activeConfig = gatewayConfigStore?.active();
          if (gatewayConfigStore && !activeConfig) {
            return { status: 503, body: { error: 'Active model configuration is unavailable' } };
          }
          const nextProvider = decisionProvider ?? session.provider;
          const nextModel = decision?.model ?? session.model;
          if (gatewayConfigStore && !modelRuntime) {
            return { status: 503, body: { error: 'Versioned model runtime is unavailable' } };
          }
          if (activeConfig && modelRuntime) {
            await modelRuntime.routeForRevision(activeConfig.id, nextProvider, nextModel);
          } else {
            const registry = fastify.appService.getRegistry();
            if (!registry) return { status: 500, body: { error: 'Provider registry unavailable' } };
            if (decisionProvider && !registry.listProviders().includes(decisionProvider)) {
              return {
                status: 400,
                body: { error: `Unknown decision provider: '${decisionProvider}'` },
              };
            }
            if (decisionProvider && !registry.isAvailable(decisionProvider)) {
              const errorDetail = registry.getAvailabilityError(decisionProvider);
              return {
                status: 503,
                body: {
                  error: `Decision provider '${decisionProvider}' is currently unavailable${errorDetail ? `: ${errorDetail}` : ''}`,
                },
              };
            }
          }

          const updateParams: import('../../conversation/types.js').UpdateSessionParams = {};
          if (decision?.provider) updateParams.provider = decision.provider;
          if (decision?.model) updateParams.model = decision.model;

          const updated = conversationManager.updateSession(sessionId, updateParams);
          if (!updated) return { status: 404, body: { error: `Session ${sessionId} not found` } };

          if (gatewayConfigStore && activeConfig) {
            try {
              gatewayConfigStore.repin('chat', sessionId, activeConfig.id);
            } catch (error) {
              conversationManager.updateSession(sessionId, {
                provider: session.provider,
                model: session.model,
              });
              throw error;
            }
          }
          return {
            status: 200,
            body: {
              session: {
                ...updated,
                ...(gatewayConfigStore
                  ? optionalSessionRevision(gatewayConfigStore, sessionId)
                  : {}),
              },
            },
          };
        });
        if (change.busy) {
          reply.status(409);
          return { error: 'Finish or cancel the current chat work before changing its model' };
        }
        reply.status(change.value.status);
        return change.value.body;
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        request.log.error({ error: errorMessage, sessionId }, 'Failed to update session models');
        reply.status(500);
        return { error: errorMessage };
      }
    }
  );

  // DELETE /:id - Delete a session
  fastify.delete<{ Params: { id: string } }>(
    '/:id',
    {
      schema: {
        description: 'Delete a specific chat session',
        tags: ['Chat'],
        params: Type.Object({
          id: Type.String(),
        }),
        response: {
          404: ErrorResponseSchema,
          503: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const { id: sessionId } = request.params;

      try {
        const result = await withTimeout(deletionService.deleteSession(sessionId), 30_000);
        if (result === 'not_found') {
          reply.status(404);
          return { error: `Session ${sessionId} not found` };
        }
        reply.status(204).send();
        return;
      } catch (error) {
        if (error instanceof DeletionPendingError) {
          reply.status(503);
          return { error: 'deletion_pending' };
        }
        const errorMessage = error instanceof Error ? error.message : String(error);
        request.log.error({ error: errorMessage, sessionId }, 'Failed to delete session');
        reply.status(500);
        return { error: errorMessage };
      }
    }
  );

  // DELETE /:sessionId/jobs/:jobId - Cancel a queued job
  fastify.delete<{ Params: { sessionId: string; jobId: string } }>(
    '/:sessionId/jobs/:jobId',
    {
      schema: {
        description: 'Cancel a queued job',
        tags: ['Chat'],
        params: Type.Object({
          sessionId: Type.String(),
          jobId: Type.String(),
        }),
        response: {
          200: Type.Object({ success: Type.Boolean(), jobId: Type.String() }),
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const { sessionId, jobId } = request.params;
      const job = jobQueue.getStatus(jobId);

      if (!job || job.sessionId !== sessionId) {
        reply.status(404);
        return { error: `Job ${jobId} not found for session ${sessionId}` };
      }

      if (job.status === 'running') {
        reply.status(409);
        return { error: `Job ${jobId} is already running and cannot be cancelled` };
      }

      if (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled') {
        reply.status(404);
        return { error: `Job ${jobId} is no longer queued` };
      }

      jobQueue.cancelJob(jobId);
      return { success: true, jobId };
    }
  );

  // POST /:id/messages - Async message endpoint
  fastify.post<{
    Params: { id: string };
    Body: { content: string; screenshot?: string };
  }>(
    '/:id/messages',
    {
      schema: {
        description: 'Send message and queue for async processing',
        tags: ['Chat'],
        params: Type.Object({ id: Type.String() }),
        body: Type.Object({
          content: Type.String(),
          screenshot: Type.Optional(Type.String()),
        }),
        response: {
          202: AsyncMessageResponseSchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const { id: sessionId } = request.params;
      const { content, screenshot } = request.body;
      const sessionEventHub = chatHandler.getSessionEventHub();
      const runId = randomUUID();

      try {
        if (!content || content.trim() === '') {
          reply.status(400);
          return { error: 'Message content is required' };
        }

        if (screenshot) {
          const decodedBytes = Math.ceil((screenshot.length * 3) / 4);
          if (decodedBytes > MAX_SCREENSHOT_SIZE_BYTES) {
            reply.status(400);
            return {
              error: `Screenshot exceeds maximum size of ${MAX_SCREENSHOT_SIZE_BYTES} bytes`,
            };
          }
        }

        const session = conversationManager.getSession(sessionId);
        if (!session) {
          reply.status(404);
          return { error: `Session ${sessionId} not found` };
        }

        // A failed probe only gates work using that exact pinned model revision.
        let configRevision: number | undefined;
        try {
          configRevision = gatewayConfigStore?.pin('chat', sessionId);
        } catch {
          reply.status(503);
          return { error: 'AI configuration is unavailable; repair it in the admin interface' };
        }
        const pinnedConfig = configRevision ? gatewayConfigStore?.revision(configRevision) : null;
        const providerConfig = pinnedConfig?.config.providers[session.provider];
        const origin = getHttpOrigin(providerConfig?.baseUrl);
        if (
          configRevision &&
          fastify.connectivityGate.isConnectivityFailed({
            revisionId: configRevision,
            provider: session.provider,
            model: session.model,
            origin,
          })
        ) {
          reply.status(503);
          return { error: 'Connectivity test required' };
        }

        let messageId: string;
        let jobId: string;

        try {
          messageId = randomUUID();

          jobId = await jobQueue.enqueue({
            sessionId,
            messageId,
            contentPreview: content.trim().substring(0, 100),
            execute: async (context) => {
              await chatHandler.handleChatSend(
                'http',
                {
                  sessionId,
                  message: content.trim(),
                  messageId,
                  skipAddMessage: true,
                  screenshot,
                },
                { runId: context.jobId, statusOwner: 'queue' }
              );
            },
          });
        } catch (innerError) {
          const occurredAt = new Date().toISOString();
          sessionEventHub.persistAndPublish(sessionId, {
            type: 'section.upsert',
            turnId: `run:${runId}`,
            sectionId: `run:${runId}:error`,
            occurredAt,
            section: {
              type: 'error',
              sectionId: `run:${runId}:error`,
              createdAt: occurredAt,
              updatedAt: occurredAt,
              title: '消息执行失败',
              message: '消息未能进入执行队列，请检查服务状态后重试。',
              recoverable: true,
            },
          });
          throw innerError;
        }

        reply.status(202);
        return { jobId, runId, sessionId, messageId };
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        request.log.error({ error: errorMessage, sessionId }, 'Failed to send message');

        if (error instanceof ServiceUnavailableError) {
          reply.status(error.statusCode);
          return { error: errorMessage };
        }

        if (reply.statusCode < 400) {
          reply.status(500);
        }

        return { error: errorMessage };
      }
    }
  );
};

function optionalSessionRevision(
  configStore: GatewayConfigStore,
  sessionId: string
): { configRevision?: number } {
  if (!configStore.activeOrNull() && configStore.pinnedRevision('chat', sessionId) === null)
    return {};
  return { configRevision: configStore.pin('chat', sessionId) };
}

function getHttpOrigin(baseUrl: string | undefined): string {
  try {
    return new URL(baseUrl ?? '').origin;
  } catch {
    return '';
  }
}

export default sessionRoutes;

class DeletionPendingError extends Error {}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new DeletionPendingError()), timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
