import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GatewayUsageStore } from './usage-store.js';
import {
  createModelRunContext,
  bindModelRunContext,
  getModelRunContext,
  markModelOutput,
  markToolCall,
  readResultUsage,
  startModelAttempt,
  withModelAttempt,
  withModelRunContext,
} from './usage-instrumentation.js';

const roots: string[] = [];
const stores: GatewayUsageStore[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) if (store.database.isOpen) store.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('model usage instrumentation', () => {
  it('keeps independent request context across asynchronous calls', async () => {
    const store = createStore();
    const context = createModelRunContext({
      store,
      source: 'chat',
      configRevision: 5,
      sessionId: 'session-5',
      preferredCandidateIndex: 2,
    });

    await withModelRunContext(context, async () => {
      await Promise.resolve();
      expect(getModelRunContext()?.requestId).toBe(context.requestId);
      markModelOutput();
      markToolCall();
    });

    expect(context.boundary).toEqual({ modelOutput: true, toolCall: true });
    expect(context.preferredCandidateIndex).toBe(2);
    expect(getModelRunContext()).toBeUndefined();
    store.close();
  });

  it('binds trusted request context for later model calls by session', () => {
    const store = createStore();
    const context = createModelRunContext({
      store,
      source: 'chat',
      sessionId: 'session-bridge',
      maxRetries: 2,
    });
    const dispose = bindModelRunContext('session-bridge', context);
    expect(getModelRunContext('session-bridge')).toBe(context);
    expect(getModelRunContext('other-session')).toBeUndefined();
    dispose();
    expect(getModelRunContext('session-bridge')).toBeUndefined();
    store.close();
  });

  it('persists successful usage and records failures without caller payloads', async () => {
    const store = createStore();
    const context = createModelRunContext({
      store,
      source: 'agent_task',
      configRevision: 2,
      taskId: 'task-2',
      projectId: 'project-2',
      businessVersionId: 'version-2',
      authoringJobId: 'authoring-2',
    });

    await withModelRunContext(context, () =>
      withModelAttempt(
        store,
        { provider: 'provider-a', model: 'model-a', role: 'vision', source: 'vision' },
        async () => ({
          usage: {
            inputTokens: 8,
            outputTokens: 3,
            inputTokenDetails: { cacheReadTokens: 2, cacheWriteTokens: 1 },
            outputTokenDetails: { reasoningTokens: 2 },
          },
          text: 'must not be persisted',
        })
      )
    );
    await withModelRunContext(context, () =>
      expect(
        withModelAttempt(store, { provider: 'provider-a', model: 'model-a' }, async () => {
          throw Object.assign(new Error('provider failed: Bearer private-secret123'), {
            code: 'TEMP_UNAVAILABLE',
          });
        })
      ).rejects.toThrow('provider failed')
    );

    const attempts = store
      .listAttempts({ taskId: 'task-2', authoringJobId: 'authoring-2' })
      .items.sort((first, second) => first.attemptIndex - second.attemptIndex);
    expect(attempts).toHaveLength(2);
    expect(attempts[0]).toMatchObject({
      status: 'succeeded',
      requestId: context.requestId,
      attemptIndex: 0,
      source: 'vision',
      usageKnown: true,
      role: 'vision',
      projectId: 'project-2',
      businessVersionId: 'version-2',
      tokens: {
        inputTokens: 8,
        outputTokens: 3,
        cacheReadTokens: 2,
        cacheWriteTokens: 1,
        reasoningTokens: 2,
      },
    });
    expect(attempts[1]).toMatchObject({
      status: 'failed',
      errorCode: 'TEMP_UNAVAILABLE',
      errorMessage: 'Provider request failed',
    });
    expect(JSON.stringify(attempts)).not.toContain('private-secret123');
    expect(JSON.stringify(attempts)).not.toContain('must not be persisted');
    store.close();
  });

  it('starts and settles a streamed DSH provider attempt', async () => {
    const store = createStore();
    const context = createModelRunContext({ store, source: 'agent_task', taskId: 'task-stream' });

    await withModelRunContext(context, async () => {
      const attempt = startModelAttempt(store, {
        provider: 'provider-a',
        model: 'model-stream',
        role: 'decision',
      });
      expect(attempt).toBeDefined();
      await Promise.resolve();
      attempt?.settle({ status: 'succeeded', usage: { inputTokens: 11, outputTokens: 5 } });
    });

    expect(store.listAttempts({ taskId: 'task-stream' }).items[0]).toMatchObject({
      status: 'succeeded',
      role: 'decision',
      tokens: { inputTokens: 11, outputTokens: 5 },
    });
    store.close();
  });

  it('reads supported usage fields and leaves absent dimensions unknown', () => {
    expect(
      readResultUsage({ usage: { inputTokens: 5, outputTokens: 2, reasoningTokens: 1 } })
    ).toEqual({
      inputTokens: 5,
      outputTokens: 2,
      reasoningTokens: 1,
    });
    expect(
      readResultUsage({
        usage: {
          inputTokens: 10,
          inputTokenDetails: { noCacheTokens: 4, cacheReadTokens: 5, cacheWriteTokens: 1 },
          outputTokens: 8,
          outputTokenDetails: { textTokens: 3, reasoningTokens: 5 },
          totalTokens: 18,
        },
      })
    ).toEqual({
      inputTokens: 10,
      outputTokens: 8,
      cacheReadTokens: 5,
      cacheWriteTokens: 1,
      reasoningTokens: 5,
    });
    expect(
      readResultUsage({
        usage: {
          inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 0, reasoning: 0, text: 0 },
        },
      })
    ).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
    });
    expect(readResultUsage({ usage: {} })).toBeUndefined();
    expect(readResultUsage({ text: 'no usage metadata' })).toBeUndefined();
  });
});

function createStore(): GatewayUsageStore {
  const root = mkdtempSync(join(tmpdir(), 'nebula-usage-'));
  roots.push(root);
  const store = new GatewayUsageStore(root);
  stores.push(store);
  return store;
}
