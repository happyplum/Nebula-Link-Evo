import { createServer, type Server } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { buildApp } from './app.js';
import { createHarnessRuntime, publicMcpToolName } from './harness/index.js';

it('imports legacy JSON, protects admin writes, publishes a new upstream revision, and records real generate usage', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nebula-admin-gateway-e2e-'));
  const dataDir = join(root, 'data');
  const configPath = join(root, 'config.json');
  const pluginLockPath = join(root, 'plugins.lock.json');
  const previousKey = process.env.NEBULA_GATEWAY_E2E_KEY;
  const previousTimeout = process.env.NEBULA_GATEWAY_E2E_TIMEOUT;
  const previousRetries = process.env.NEBULA_GATEWAY_E2E_RETRIES;
  const first = await makeUpstream('first-revision');
  const second = await makeUpstream('second-revision');
  const backup = await makeUpstream('backup-revision');
  process.env.NEBULA_GATEWAY_E2E_KEY = 'fixture-only-key';
  process.env.NEBULA_GATEWAY_E2E_TIMEOUT = '10000';
  process.env.NEBULA_GATEWAY_E2E_RETRIES = '1';

  try {
    await writeFile(configPath, JSON.stringify(config(first.url)), 'utf8');
    await writeFile(
      pluginLockPath,
      JSON.stringify({
        schema: 'nebula.ai.trusted-harness-plugins/1.0',
        abi: { cordis: '4.0.1', deepseekHarness: '0.1.1-rc.2' },
        plugins: [],
        mcp: [],
      }),
      'utf8'
    );

    const app = await buildApp({
      configPath,
      dataDir,
      trustedPluginLockPath: pluginLockPath,
      skipBackups: true,
      harnessFactory: async (options) => {
        const runtime = await createHarnessRuntime({ ...options, mcp: [] });
        return {
          ...runtime,
          transportToolNames: () => [
            publicMcpToolName('gateway', 'browser-control.operation_execute'),
            publicMcpToolName('gateway', 'browser-control.operation_get'),
            publicMcpToolName('gateway', 'browser-control.operation_cancel'),
          ],
        };
      },
    });
    try {
      await app.ready();
      const origin = 'http://127.0.0.1:5173';
      const headers = { origin };
      const session = await app.inject({ method: 'GET', url: '/api/v1/admin/session', headers });
      expect(session.statusCode).toBe(200);
      const token = session.json<{ token: string }>().token;

      const denied = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/config/draft',
        headers,
        payload: {},
      });
      expect(denied.statusCode).toBe(403);

      const active = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/config/active',
        headers,
      });
      const overview = await app.inject({ method: 'GET', url: '/api/v1/admin/overview', headers });
      expect(active.statusCode, active.body).toBe(200);
      expect(
        active.json(),
        JSON.stringify({ active: active.json(), overview: overview.json() })
      ).toMatchObject({
        revision: expect.objectContaining({ id: expect.any(Number) }),
        config: { providers: { fixture: { apiKey: '' } } },
      });
      const initialRevision = active.json().revision.id as number;

      const oldSession = await app.inject({
        method: 'POST',
        url: '/api/v1/chat/sessions',
        payload: { title: 'pinned before publish', provider: 'fixture', model: 'decision' },
      });
      expect(oldSession.statusCode).toBe(201);
      expect(oldSession.json().session.configRevision).toBe(initialRevision);

      const writeHeaders = { ...headers, 'x-nebula-admin-token': token };
      const createdDraft = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/config/draft',
        headers: writeHeaders,
        payload: { baseRevisionId: initialRevision },
      });
      expect(createdDraft.statusCode).toBe(201);
      const draft = createdDraft.json().draft;
      const editedConfig = structuredClone(draft.config);
      editedConfig.providers.fixture.baseUrl = second.url;
      const saved = await app.inject({
        method: 'PUT',
        url: `/api/v1/admin/config/draft/${draft.id}`,
        headers: writeHeaders,
        payload: { expectedUpdatedAt: draft.updatedAt, config: editedConfig, routes: draft.routes },
      });
      expect(saved.statusCode).toBe(200);
      const savedDraft = saved.json().draft;
      const unboundProbe = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/providers/fixture/probe',
        headers: writeHeaders,
        payload: { draftId: draft.id, model: 'decision', role: 'decision' },
      });
      expect(unboundProbe.statusCode).toBe(200);
      expect(unboundProbe.json().ok).toBe(false);
      expect(unboundProbe.json().attempted).toBe(false);
      expect(second.requests).toBe(0);
      const attemptsBeforeBoundProbe = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/calls?source=connectivity_test&limit=10',
        headers,
      });
      expect(attemptsBeforeBoundProbe.json()).toMatchObject({ items: [], total: 0 });
      const unboundPublish = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/config/publish',
        headers: writeHeaders,
        payload: {
          draftId: draft.id,
          expectedUpdatedAt: savedDraft.updatedAt,
          expectedActiveRevisionId: initialRevision,
        },
      });
      expect(unboundPublish.statusCode).toBe(422);
      expect(second.requests).toBe(0);
      const credential = await app.inject({
        method: 'PUT',
        url: '/api/v1/admin/providers/fixture/credential',
        headers: writeHeaders,
        payload: {
          draftId: draft.id,
          expectedUpdatedAt: savedDraft.updatedAt,
          apiKey: 'fixture-only-key',
        },
      });
      expect(credential.statusCode).toBe(200);
      expect(credential.json().draft.config.providers.fixture.apiKey).toBe('');
      const staleCredential = await app.inject({
        method: 'PUT',
        url: '/api/v1/admin/providers/fixture/credential',
        headers: writeHeaders,
        payload: {
          draftId: draft.id,
          expectedUpdatedAt: savedDraft.updatedAt,
          apiKey: 'stale-write-fixture-key',
        },
      });
      expect(staleCredential.statusCode).toBe(409);
      const providersAfterStaleCredential = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/providers?draftId=${encodeURIComponent(draft.id)}`,
        headers,
      });
      expect(providersAfterStaleCredential.statusCode).toBe(200);
      expect(providersAfterStaleCredential.json().providers).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: 'fixture',
            credential: expect.objectContaining({ source: 'vault', status: 'available' }),
          }),
        ])
      );
      const validated = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/config/validate',
        headers: writeHeaders,
        payload: { draftId: draft.id },
      });
      expect(validated.statusCode).toBe(200);
      expect(validated.json().valid).toBe(true);
      const stalePublish = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/config/publish',
        headers: writeHeaders,
        payload: {
          draftId: draft.id,
          expectedUpdatedAt: savedDraft.updatedAt,
          expectedActiveRevisionId: initialRevision,
        },
      });
      expect(stalePublish.statusCode).toBe(409);
      const published = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/config/publish',
        headers: writeHeaders,
        payload: {
          draftId: draft.id,
          expectedUpdatedAt: credential.json().draft.updatedAt,
          expectedActiveRevisionId: initialRevision,
        },
      });
      expect(published.statusCode).toBe(200);
      const newRevision = published.json().revision.id as number;

      const newSession = await app.inject({
        method: 'POST',
        url: '/api/v1/chat/sessions',
        payload: { title: 'pinned after publish', provider: 'fixture', model: 'decision' },
      });
      expect(newSession.statusCode).toBe(201);
      expect(newSession.json().session.configRevision).toBe(newRevision);
      expect(oldSession.json().session.configRevision).toBe(initialRevision);

      const oldMessage = await app.inject({
        method: 'POST',
        url: `/api/v1/chat/sessions/${oldSession.json().session.id}/messages`,
        payload: { content: 'Use the session pinned before publication' },
      });
      expect(oldMessage.statusCode).toBe(202);
      await waitFor(() => first.requests === 1);
      expect(first.authorizedRequests).toBe(1);
      await waitFor(
        async () =>
          (
            await app.inject({
              method: 'GET',
              url: `/api/v1/chat/sessions/${oldSession.json().session.id}/status`,
            })
          ).json().status === 'completed'
      );
      const afterPublish = await app.inject({
        method: 'POST',
        url: '/api/v1/ai/generate',
        payload: { prompt: 'use the newly published route' },
      });
      expect(afterPublish.statusCode, afterPublish.body).toBe(200);
      expect(afterPublish.json().text).toBe('second-revision');
      expect(second.requests).toBe(1);
      expect(second.authorizedRequests).toBe(1);

      const newMessage = await app.inject({
        method: 'POST',
        url: `/api/v1/chat/sessions/${newSession.json().session.id}/messages`,
        payload: { content: 'Use the newly pinned session route' },
      });
      expect(newMessage.statusCode).toBe(202);
      await waitFor(() => second.requests === 2);
      expect(second.authorizedRequests).toBe(2);
      await waitFor(
        async () =>
          (
            await app.inject({
              method: 'GET',
              url: `/api/v1/chat/sessions/${newSession.json().session.id}/status`,
            })
          ).json().status === 'completed'
      );

      const calls = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/calls?limit=50',
        headers,
      });
      expect(calls.statusCode).toBe(200);
      expect(calls.json().items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            source: 'generate',
            configRevision: newRevision,
            status: 'succeeded',
          }),
        ])
      );
      const generateAttempt = calls
        .json()
        .items.find((item: { source: string }) => item.source === 'generate');
      expect(generateAttempt).toMatchObject({
        usageKnown: true,
        tokens: { inputTokens: 7, outputTokens: 3 },
      });
      const usage = await app.inject({ method: 'GET', url: '/api/v1/admin/usage', headers });
      expect(usage.statusCode).toBe(200);
      expect(usage.json().successCount).toBeGreaterThanOrEqual(1);

      second.setTaskResult('pinned-old-revision');
      const scheduler = (
        app as unknown as {
          harnessRunScheduler: {
            enqueue: (request: {
              runId: string;
              ownerType: 'chat';
              ownerId: string;
              messageId: string;
            }) => 'active' | 'queued';
            complete: (runId: string) => void;
          };
        }
      ).harnessRunScheduler;
      const heldRuns = Array.from({ length: 4 }, (_, index) => `e2e-held-${index}`);
      for (const runId of heldRuns) {
        expect(
          scheduler.enqueue({
            runId,
            ownerType: 'chat',
            ownerId: runId,
            messageId: runId,
          })
        ).toBe('active');
      }
      const queuedTaskResponse = await app.inject({
        method: 'POST',
        url: '/api/v1/agent-tasks',
        payload: {
          schema: 'nebula.ai.agent-task/1.0',
          clientTaskId: 'gateway-pinned-task',
          modelRole: 'decision',
          input: { objective: 'Return a result object' },
          responseSchema: {
            type: 'object',
            properties: { result: { type: 'string' } },
            required: ['result'],
            additionalProperties: false,
          },
          toolPolicy: { allow: [] },
          skillPolicy: { allow: [] },
          budgets: { maxDurationMs: 10_000, maxModelTurns: 1, maxToolCalls: 0, maxTokens: 2_000 },
          correlation: {
            projectId: 'e2e-project',
            businessVersionId: 'e2e-version',
            authoringJobId: 'e2e-authoring-job',
            runId: 'e2e-business-run',
          },
        },
      });
      expect(queuedTaskResponse.statusCode, queuedTaskResponse.body).toBe(202);
      const queuedTaskId = queuedTaskResponse.json().taskId as string;
      expect(queuedTaskResponse.json().status).toBe('created');

      const failoverDraftResponse = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/config/draft',
        headers: writeHeaders,
        payload: { baseRevisionId: newRevision },
      });
      expect(failoverDraftResponse.statusCode).toBe(201);
      const failoverDraft = failoverDraftResponse.json().draft;
      const failoverConfig = structuredClone(failoverDraft.config);
      failoverConfig.providers.fixture.baseUrl = first.url;
      failoverConfig.providers.fixture.apiKey = '';
      failoverConfig.providers.backup = {
        ...structuredClone(failoverConfig.providers.fixture),
        baseUrl: backup.url,
        apiKey: '',
      };
      const failoverRoutes = {
        decision: ['fixture/decision', 'backup/decision'],
        vision: [],
      };
      const failoverSaved = await app.inject({
        method: 'PUT',
        url: `/api/v1/admin/config/draft/${failoverDraft.id}`,
        headers: writeHeaders,
        payload: {
          expectedUpdatedAt: failoverDraft.updatedAt,
          config: failoverConfig,
          routes: failoverRoutes,
        },
      });
      expect(failoverSaved.statusCode, failoverSaved.body).toBe(200);
      const firstCredential = await app.inject({
        method: 'PUT',
        url: '/api/v1/admin/providers/fixture/credential',
        headers: writeHeaders,
        payload: {
          draftId: failoverDraft.id,
          expectedUpdatedAt: failoverSaved.json().draft.updatedAt,
          apiKey: 'fixture-only-key',
        },
      });
      expect(firstCredential.statusCode).toBe(200);
      const backupCredential = await app.inject({
        method: 'PUT',
        url: '/api/v1/admin/providers/backup/credential',
        headers: writeHeaders,
        payload: {
          draftId: failoverDraft.id,
          expectedUpdatedAt: firstCredential.json().draft.updatedAt,
          apiKey: 'fixture-only-key',
        },
      });
      expect(backupCredential.statusCode).toBe(200);
      const failoverPublished = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/config/publish',
        headers: writeHeaders,
        payload: {
          draftId: failoverDraft.id,
          expectedUpdatedAt: backupCredential.json().draft.updatedAt,
          expectedActiveRevisionId: newRevision,
        },
      });
      expect(failoverPublished.statusCode, failoverPublished.body).toBe(200);
      const failoverRevision = failoverPublished.json().revision.id as number;

      scheduler.complete(heldRuns[0]!);
      await waitFor(async () => {
        const task = await app.inject({
          method: 'GET',
          url: `/api/v1/agent-tasks/${queuedTaskId}`,
        });
        return ['completed', 'failed', 'interrupted', 'blocked'].includes(task.json().status);
      });
      const queuedTaskFinal = await app.inject({
        method: 'GET',
        url: `/api/v1/agent-tasks/${queuedTaskId}`,
      });
      expect(queuedTaskFinal.json().status, queuedTaskFinal.body).toBe('completed');
      expect(
        second.requests,
        JSON.stringify({
          firstRequests: first.requests,
          secondRequests: second.requests,
          backupRequests: backup.requests,
          task: (
            await app.inject({
              method: 'GET',
              url: `/api/v1/agent-tasks/${queuedTaskId}`,
            })
          ).json(),
          events: (
            await app.inject({
              method: 'GET',
              url: `/api/v1/agent-tasks/${queuedTaskId}/event-log`,
            })
          ).json(),
          harnessEvents: await (
            app as unknown as {
              harnessRuntime: {
                inspect(sessionId: string, fromSeq?: number): Promise<{ events: unknown[] }>;
              };
            }
          ).harnessRuntime.inspect(`agent-task-${queuedTaskId}`, 0),
          attempts: (
            await app.inject({
              method: 'GET',
              url: `/api/v1/admin/calls?taskId=${encodeURIComponent(queuedTaskId)}&limit=20`,
              headers,
            })
          ).json(),
        })
      ).toBe(3);
      const taskCalls = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/calls?source=agent_task&taskId=${encodeURIComponent(queuedTaskId)}&limit=20`,
        headers,
      });
      expect(taskCalls.statusCode).toBe(200);
      expect(taskCalls.json().items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            source: 'agent_task',
            taskId: queuedTaskId,
            configRevision: newRevision,
            projectId: 'e2e-project',
            businessVersionId: 'e2e-version',
            authoringJobId: 'e2e-authoring-job',
            runId: 'e2e-business-run',
          }),
        ])
      );
      for (const runId of heldRuns.slice(1)) scheduler.complete(runId);

      first.failNext('rate-limit');
      const failedOver = await app.inject({
        method: 'POST',
        url: '/api/v1/ai/generate',
        payload: { prompt: 'retry this rate-limited request on the backup' },
      });
      const failedOverCalls = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/calls?limit=100',
        headers,
      });
      expect(
        failedOver.statusCode,
        JSON.stringify({
          response: failedOver.body,
          routes: (
            await app.inject({ method: 'GET', url: '/api/v1/admin/config/active', headers })
          ).json().routes,
          attempts: failedOverCalls
            .json()
            .items.filter(
              (item: { configRevision: number }) => item.configRevision === failoverRevision
            ),
          backupRequests: backup.requests,
        })
      ).toBe(200);
      expect(failedOver.json().text).toBe('backup-revision');
      expect(failedOver.json().model).toContain('backup');
      expect(first.requests).toBe(2);
      expect(backup.requests).toBe(1);
      expect(backup.authorizedRequests).toBe(1);
      expect(first.authorizedRequests).toBe(2);
      expect(second.authorizedRequests).toBe(3);

      first.failNext('partial-output');
      const partialFailure = await app.inject({
        method: 'POST',
        url: '/api/v1/ai/generate',
        payload: { prompt: 'do not retry after emitting partial text' },
      });
      expect(partialFailure.statusCode).toBe(502);
      expect(backup.requests).toBe(1);
      expect(first.requests).toBe(3);
      expect(first.authorizedRequests).toBe(3);
      expect(second.authorizedRequests).toBe(3);

      const cancelSession = await app.inject({
        method: 'POST',
        url: '/api/v1/chat/sessions',
        payload: {
          title: 'cancel during upstream request',
          provider: 'fixture',
          model: 'decision',
        },
      });
      expect(cancelSession.statusCode).toBe(201);
      first.failNext('delayed-rate-limit');
      const cancelSessionId = cancelSession.json().session.id as string;
      const cancelMessage = await app.inject({
        method: 'POST',
        url: `/api/v1/chat/sessions/${cancelSessionId}/messages`,
        payload: { content: 'Cancel before the delayed rate limit returns' },
      });
      expect(cancelMessage.statusCode).toBe(202);
      await waitFor(() => first.requests === 4);
      const cancelled = await app.inject({
        method: 'POST',
        url: `/api/v1/chat/sessions/${cancelSessionId}/cancel`,
        payload: {},
      });
      expect(cancelled.statusCode).toBe(200);
      await waitFor(
        async () =>
          (
            await app.inject({
              method: 'GET',
              url: `/api/v1/chat/sessions/${cancelSessionId}/status`,
            })
          ).json().status === 'cancelled'
      );
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(backup.requests).toBe(1);
      const cancelledCalls = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/calls?source=chat&sessionId=${encodeURIComponent(cancelSessionId)}&limit=10`,
        headers,
      });
      expect(cancelledCalls.json().items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            source: 'chat',
            sessionId: cancelSessionId,
            status: 'cancelled',
          }),
        ])
      );

      const failoverCalls = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/calls?limit=100',
        headers,
      });
      const attempts = failoverCalls
        .json()
        .items.filter(
          (attempt: { source: string; configRevision: number }) =>
            attempt.source === 'generate' && attempt.configRevision === failoverRevision
        );
      expect(attempts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ provider: 'fixture', attemptIndex: 0, status: 'failed' }),
          expect.objectContaining({ provider: 'backup', attemptIndex: 1, status: 'succeeded' }),
        ])
      );
      const rateLimitAttempt = attempts.find(
        (attempt: { errorCode: string | null }) => attempt.errorCode === 'RATE_LIMIT'
      );
      const partialAttempt = attempts.find(
        (attempt: { errorCode: string | null }) => attempt.errorCode === 'TRANSPORT'
      );
      expect(rateLimitAttempt?.requestId).toBe(
        attempts.find(
          (attempt: { provider: string; status: string }) =>
            attempt.provider === 'backup' && attempt.status === 'succeeded'
        )?.requestId
      );
      expect(partialAttempt).toMatchObject({ provider: 'fixture', status: 'failed' });
      expect(
        attempts.some(
          (attempt: { provider: string; requestId: string }) =>
            attempt.provider === 'backup' && attempt.requestId === partialAttempt?.requestId
        )
      ).toBe(false);

      const rolledBack = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/config/rollback',
        headers: writeHeaders,
        payload: { revisionId: newRevision, expectedActiveRevisionId: failoverRevision },
      });
      expect(rolledBack.statusCode, rolledBack.body).toBe(200);
      const rollbackRevision = rolledBack.json().revision.id as number;
      const afterRollback = await app.inject({
        method: 'POST',
        url: '/api/v1/ai/generate',
        payload: { prompt: 'use the restored second endpoint' },
      });
      expect(afterRollback.statusCode, afterRollback.body).toBe(200);
      expect(afterRollback.json().text).toBe('second-revision');
      expect(second.authorizedRequests).toBe(4);
      const rollbackCalls = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/calls?limit=100',
        headers,
      });
      expect(rollbackCalls.json().items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            source: 'generate',
            configRevision: rollbackRevision,
            status: 'succeeded',
          }),
        ])
      );
      const finalChatCalls = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/calls?source=chat&limit=100',
        headers,
      });
      expect(finalChatCalls.json().items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            source: 'chat',
            configRevision: initialRevision,
            sessionId: oldSession.json().session.id,
          }),
          expect.objectContaining({
            source: 'chat',
            configRevision: newRevision,
            sessionId: newSession.json().session.id,
          }),
        ])
      );

      second.failNext('remote-error');
      const safeProbeDraftResponse = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/config/draft',
        headers: writeHeaders,
        payload: { baseRevisionId: rollbackRevision },
      });
      expect(safeProbeDraftResponse.statusCode).toBe(201);
      const remoteProbe = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/providers/fixture/probe',
        headers: writeHeaders,
        payload: {
          draftId: safeProbeDraftResponse.json().draft.id,
          model: 'decision',
          role: 'decision',
        },
      });
      expect(remoteProbe.statusCode).toBe(200);
      expect(remoteProbe.json()).toMatchObject({ ok: false, error: 'Provider request failed' });
      expect(remoteProbe.body).not.toContain('fixture-only-key');
      expect(remoteProbe.body).not.toContain('fixture-upstream-secret');
      const probeCalls = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/calls?source=connectivity_test&limit=10',
        headers,
      });
      expect(probeCalls.json().items).toEqual([
        expect.objectContaining({
          source: 'connectivity_test',
          status: 'failed',
          errorMessage: 'Provider request failed',
        }),
      ]);
    } finally {
      await app.close();
    }
  } finally {
    if (previousKey === undefined) delete process.env.NEBULA_GATEWAY_E2E_KEY;
    else process.env.NEBULA_GATEWAY_E2E_KEY = previousKey;
    if (previousTimeout === undefined) delete process.env.NEBULA_GATEWAY_E2E_TIMEOUT;
    else process.env.NEBULA_GATEWAY_E2E_TIMEOUT = previousTimeout;
    if (previousRetries === undefined) delete process.env.NEBULA_GATEWAY_E2E_RETRIES;
    else process.env.NEBULA_GATEWAY_E2E_RETRIES = previousRetries;
    await closeUpstream(first.server);
    await closeUpstream(second.server);
    await closeUpstream(backup.server);
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

function config(baseUrl: string): Record<string, unknown> {
  return {
    version: '2.0',
    providers: {
      fixture: {
        enabled: true,
        apiKey: '{NEBULA_GATEWAY_E2E_KEY}',
        baseUrl,
        models: { decision: { type: 'decision', capabilities: ['decision'], maxTokens: 500 } },
      },
    },
    defaults: { mode: 'unified', decision: 'fixture/decision' },
    settings: {
      timeout: '{NEBULA_GATEWAY_E2E_TIMEOUT}',
      maxRetries: '{NEBULA_GATEWAY_E2E_RETRIES}',
      temperature: 0,
      maxTokens: 500,
      maxSteps: 5,
      contextWindowTokens: 2_000,
    },
    mcp: { enabled: false, servers: {} },
  };
}

type FixtureFailure = 'rate-limit' | 'partial-output' | 'delayed-rate-limit' | 'remote-error';

async function makeUpstream(content: string): Promise<{
  server: Server;
  url: string;
  requests: number;
  observedRequests: number;
  observedPaths: string[];
  authorizedRequests: number;
  setTaskResult: (value: string) => void;
  failNext: (failure: FixtureFailure) => void;
}> {
  let requests = 0;
  let observedRequests = 0;
  const observedPaths: string[] = [];
  let authorizedRequests = 0;
  let taskResult: string | undefined;
  const queuedFailures: FixtureFailure[] = [];
  const server = createServer((request, response) => {
    observedRequests += 1;
    observedPaths.push(request.url ?? '');
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
      response.writeHead(404).end();
      return;
    }
    requests += 1;
    if (request.headers.authorization === 'Bearer fixture-only-key') authorizedRequests += 1;
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => {
      body += chunk;
    });
    request.resume();
    request.on('end', () => {
      const failure = queuedFailures.shift();
      if (failure === 'rate-limit') {
        response.writeHead(429, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({ error: { message: 'fixture rate limit', type: 'rate_limit_error' } })
        );
        return;
      }
      if (failure === 'delayed-rate-limit') {
        const timer = setTimeout(() => {
          if (response.destroyed) return;
          response.writeHead(429, { 'content-type': 'application/json' });
          response.end(
            JSON.stringify({
              error: { message: 'fixture delayed rate limit', type: 'rate_limit_error' },
            })
          );
        }, 250);
        response.on('close', () => clearTimeout(timer));
        return;
      }
      if (failure === 'remote-error') {
        response.writeHead(500, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            error: { message: 'fixture-only-key fixture-upstream-secret', type: 'server_error' },
          })
        );
        return;
      }
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      const id = `fixture-${requests}`;
      if (taskResult && body.includes('submit_result')) {
        response.write(
          `data: ${JSON.stringify({
            id,
            object: 'chat.completion.chunk',
            created: 1,
            model: 'decision',
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: `fixture-call-${requests}`,
                      type: 'function',
                      function: {
                        name: 'submit_result',
                        arguments: JSON.stringify({ result: { result: taskResult } }),
                      },
                    },
                  ],
                },
                finish_reason: 'tool_calls',
              },
            ],
          })}\n\n`
        );
        response.end('data: [DONE]\n\n');
        return;
      }
      if (failure === 'partial-output') {
        response.write(
          `data: ${JSON.stringify({
            id,
            object: 'chat.completion.chunk',
            created: 1,
            model: 'decision',
            choices: [
              {
                index: 0,
                delta: { role: 'assistant', content: 'partial output' },
                finish_reason: null,
              },
            ],
          })}\n\n`
        );
        setTimeout(() => response.destroy(), 25);
        return;
      }
      response.write(
        `data: ${JSON.stringify({
          id,
          object: 'chat.completion.chunk',
          created: 1,
          model: 'decision',
          choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }],
        })}\n\n`
      );
      response.write(
        `data: ${JSON.stringify({
          id,
          object: 'chat.completion.chunk',
          created: 1,
          model: 'decision',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
        })}\n\n`
      );
      response.end('data: [DONE]\n\n');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Fixture upstream failed to bind');
  return {
    server,
    url: `http://127.0.0.1:${address.port}/v1`,
    get requests() {
      return requests;
    },
    get observedRequests() {
      return observedRequests;
    },
    get observedPaths() {
      return observedPaths;
    },
    get authorizedRequests() {
      return authorizedRequests;
    },
    setTaskResult(value: string) {
      taskResult = value;
    },
    failNext(failure: FixtureFailure) {
      queuedFailures.push(failure);
    },
  };
}

async function closeUpstream(server: Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve()))
  );
}

async function waitFor(condition: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('Timed out waiting for the expected gateway integration event');
}
