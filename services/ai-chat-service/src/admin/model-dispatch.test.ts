import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { dispatchModelStream } from './model-dispatch.js';
import {
  bindModelRunContext,
  createModelRunContext,
  getModelRunContext,
  markToolCall,
  withModelRunContext,
} from './usage-instrumentation.js';
import { GatewayUsageStore } from './usage-store.js';

const roots: string[] = [];
const stores: GatewayUsageStore[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) if (store.database.isOpen) store.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('dispatchModelStream', () => {
  it('records each attempt and switches after a rate limit before output', async () => {
    const store = createStore();
    const open = vi.fn(async function* (options: GenerateOptions) {
      if (options.provider === 'first-r4') {
        yield failed('RATE_LIMIT', 429);
        return;
      }
      yield { type: 'usage', usage: { inputTokens: 9, outputTokens: 2 } } as StreamChunk;
      yield { type: 'text-delta', index: 0, text: 'ready' } as StreamChunk;
      yield { type: 'finish', reason: { kind: 'stop' } } as StreamChunk;
    });

    const chunks = await collect(
      withModelRunContext(
        {
          store,
          source: 'generate',
          configRevision: 4,
          maxRetries: 1,
          modelCandidates: [
            candidate('first-r4', 'vendor-a', 'model-a'),
            candidate('second-r4', 'vendor-b', 'model-b'),
          ],
        },
        () => dispatchModelStream(options('first-r4'), open)
      )
    );

    expect(chunks.map((chunk) => chunk.type)).toEqual(['usage', 'text-delta', 'finish']);
    expect(open.mock.calls.map(([item]) => item.provider)).toEqual(['first-r4', 'second-r4']);
    expect(attempts(store)).toMatchObject([
      {
        attemptIndex: 0,
        provider: 'vendor-a',
        model: 'model-a',
        status: 'failed',
        errorCode: 'RATE_LIMIT',
      },
      {
        attemptIndex: 1,
        provider: 'vendor-b',
        model: 'model-b',
        actualModel: 'model-b',
        status: 'succeeded',
        usageKnown: true,
        tokens: { inputTokens: 9, outputTokens: 2 },
      },
    ]);
  });

  it('closes the upstream iterator after a successful finish chunk', async () => {
    const store = createStore();
    const closed: string[] = [];
    const open = vi.fn(async function* (options: GenerateOptions) {
      try {
        yield { type: 'finish', reason: { kind: 'stop' } } as StreamChunk;
      } finally {
        closed.push(options.provider);
      }
    });

    await collect(
      withModelRunContext(
        {
          store,
          source: 'generate',
          modelCandidates: [candidate('first-r4', 'vendor-a', 'model-a')],
        },
        () => dispatchModelStream(options('first-r4'), open)
      )
    );

    expect(closed).toEqual(['first-r4']);
    expect(attempts(store)).toMatchObject([{ status: 'succeeded' }]);
  });

  it('closes each upstream iterator once when switching candidates', async () => {
    const store = createStore();
    const closed: string[] = [];
    const open = vi.fn(async function* (options: GenerateOptions) {
      try {
        yield options.provider === 'first-r4'
          ? failed('RATE_LIMIT', 429)
          : ({ type: 'finish', reason: { kind: 'stop' } } as StreamChunk);
      } finally {
        closed.push(options.provider);
      }
    });

    await collect(
      withModelRunContext(
        {
          store,
          source: 'generate',
          maxRetries: 1,
          modelCandidates: [
            candidate('first-r4', 'vendor-a', 'model-a'),
            candidate('second-r4', 'vendor-b', 'model-b'),
          ],
        },
        () => dispatchModelStream(options('first-r4'), open)
      )
    );

    expect(closed).toEqual(['first-r4', 'second-r4']);
    expect(attempts(store)).toMatchObject([{ status: 'failed' }, { status: 'succeeded' }]);
  });

  it('does not switch after partial text or reasoning output', async () => {
    for (const output of [
      { type: 'text-delta', index: 0, text: 'partial' },
      { type: 'reasoning-delta', index: 0, text: 'reasoning' },
    ] as const) {
      const store = createStore();
      const open = vi.fn(async function* () {
        yield output as StreamChunk;
        yield failed('RATE_LIMIT', 429);
      });

      const chunks = await collect(
        withModelRunContext(
          {
            store,
            source: 'chat',
            maxRetries: 1,
            modelCandidates: [
              candidate('first-r4', 'vendor-a', 'model-a'),
              candidate('second-r4', 'vendor-b', 'model-b'),
            ],
          },
          () => dispatchModelStream(options('first-r4'), open)
        )
      );

      expect(chunks.map((chunk) => chunk.type)).toEqual([output.type, 'finish']);
      expect(open).toHaveBeenCalledTimes(1);
      expect(attempts(store)).toMatchObject([{ status: 'failed', errorCode: 'RATE_LIMIT' }]);
    }
  });

  it('does not switch for authorization errors or when the caller cancels', async () => {
    const store = createStore();
    const unauthorized = vi.fn(async function* () {
      yield failed('AUTH', 401);
    });
    const chunks = await collect(
      withModelRunContext(
        {
          store,
          source: 'generate',
          modelCandidates: [
            candidate('first-r4', 'vendor-a', 'model-a'),
            candidate('second-r4', 'vendor-b', 'model-b'),
          ],
        },
        () => dispatchModelStream(options('first-r4'), unauthorized)
      )
    );
    expect(chunks.at(-1)).toMatchObject({
      type: 'finish',
      reason: { kind: 'error', failure: { code: 'AUTH' } },
    });
    expect(unauthorized).toHaveBeenCalledTimes(1);

    const controller = new AbortController();
    controller.abort();
    const cancelled = vi.fn(async function* () {
      yield failed('ABORTED', undefined, 'aborted');
    });
    const result = await collect(
      withModelRunContext(
        {
          store,
          source: 'generate',
          modelCandidates: [
            candidate('first-r4', 'vendor-a', 'model-a'),
            candidate('second-r4', 'vendor-b', 'model-b'),
          ],
        },
        () => dispatchModelStream(options('first-r4', controller.signal), cancelled)
      )
    );
    expect(result.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'aborted' } });
    expect(cancelled).toHaveBeenCalledTimes(1);
    expect(
      attempts(store)
        .map((attempt) => attempt.status)
        .sort()
    ).toEqual(['cancelled', 'failed']);
  });

  it('remembers the selected fallback for later turns in the same request context', async () => {
    const store = createStore();
    const open = vi.fn(async function* (options: GenerateOptions) {
      if (options.provider === 'first-r4') yield failed('RATE_LIMIT', 429);
      else yield { type: 'finish', reason: { kind: 'stop' } } as StreamChunk;
    });

    await withModelRunContext(
      {
        store,
        source: 'agent_task',
        maxRetries: 1,
        taskId: 'task-1',
        modelCandidates: [
          candidate('first-r4', 'vendor-a', 'model-a'),
          candidate('second-r4', 'vendor-b', 'model-b'),
        ],
      },
      async () => {
        await collect(dispatchModelStream(options('first-r4'), open));
        await collect(dispatchModelStream(options('first-r4'), open));
      }
    );

    expect(open.mock.calls.map(([item]) => item.provider)).toEqual([
      'first-r4',
      'second-r4',
      'second-r4',
    ]);
    expect(attempts(store)).toMatchObject([
      { attemptIndex: 0, status: 'failed' },
      { attemptIndex: 1, status: 'succeeded' },
      { attemptIndex: 2, status: 'succeeded' },
    ]);
  });

  it('does not switch after a generated tool call', async () => {
    const store = createStore();
    const open = vi.fn(async function* () {
      yield {
        type: 'tool-call-delta',
        index: 0,
        id: 'tool-call-1',
        name: 'search',
        argumentsDelta: '{}',
      } as StreamChunk;
      yield failed('RATE_LIMIT', 429);
    });

    const chunks = await collect(
      withModelRunContext(
        {
          store,
          source: 'agent_task',
          maxRetries: 1,
          modelCandidates: [
            candidate('first-r4', 'vendor-a', 'model-a'),
            candidate('second-r4', 'vendor-b', 'model-b'),
          ],
        },
        () => dispatchModelStream(options('first-r4'), open)
      )
    );

    expect(chunks.map((chunk) => chunk.type)).toEqual(['tool-call-delta', 'finish']);
    expect(open).toHaveBeenCalledTimes(1);
    expect(attempts(store)).toMatchObject([{ status: 'failed', errorCode: 'RATE_LIMIT' }]);
  });

  it('does not replay when a detached tool callback marks the bound DSH session', async () => {
    const store = createStore();
    const sessionId = 'detached-tool-session';
    const context = createModelRunContext({
      store,
      source: 'agent_task',
      maxRetries: 1,
      sessionId,
      modelCandidates: [
        candidate('first-r4', 'vendor-a', 'model-a'),
        candidate('second-r4', 'vendor-b', 'model-b'),
      ],
    });
    const unbind = bindModelRunContext(sessionId, context);
    try {
      expect(getModelRunContext()).toBeUndefined();
      markToolCall(sessionId);
      expect(context.boundary.toolCall).toBe(true);

      const open = vi.fn(async function* () {
        yield failed('RATE_LIMIT', 429);
      });
      await collect(dispatchModelStream(options('first-r4', undefined, sessionId), open));

      expect(open).toHaveBeenCalledTimes(1);
      expect(attempts(store)).toMatchObject([{ status: 'failed', errorCode: 'RATE_LIMIT' }]);
    } finally {
      unbind();
    }
  });

  it('shares one retry budget across ordered fallback routes', async () => {
    const store = createStore();
    const open = vi.fn(async function* () {
      yield failed('RATE_LIMIT', 429);
    });
    const chunks = await collect(
      withModelRunContext(
        {
          store,
          source: 'generate',
          maxRetries: 1,
          modelCandidates: [
            candidate('first-r4', 'vendor-a', 'model-a'),
            candidate('second-r4', 'vendor-b', 'model-b'),
            candidate('third-r4', 'vendor-c', 'model-c'),
          ],
        },
        () => dispatchModelStream(options('first-r4'), open)
      )
    );

    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error' } });
    expect(open.mock.calls.map(([item]) => item.provider)).toEqual(['first-r4', 'second-r4']);
    expect(attempts(store)).toMatchObject([
      { attemptIndex: 0, provider: 'vendor-a', status: 'failed' },
      { attemptIndex: 1, provider: 'vendor-b', status: 'failed' },
    ]);
  });

  it('passes through without instrumentation when there is no trusted run context', async () => {
    const open = vi.fn(async function* () {
      yield { type: 'finish', reason: { kind: 'stop' } } as StreamChunk;
    });
    expect(await collect(dispatchModelStream(options('first-r4'), open))).toHaveLength(1);
    expect(open).toHaveBeenCalledTimes(1);
  });
});

function createStore(): GatewayUsageStore {
  const root = mkdtempSync(join(tmpdir(), 'nebula-model-dispatch-'));
  roots.push(root);
  const store = new GatewayUsageStore(root);
  stores.push(store);
  return store;
}

function attempts(store: GatewayUsageStore) {
  return store.listAttempts().items.sort((left, right) => left.attemptIndex - right.attemptIndex);
}

function candidate(provider: string, actualProvider: string, actualModel: string) {
  return { provider, model: 'decision', actualProvider, actualModel };
}

function options(provider: string, signal?: AbortSignal, sessionId?: string): GenerateOptions {
  return {
    provider,
    model: 'decision',
    messages: [],
    ...(signal ? { signal } : {}),
    ...(sessionId ? { sessionId: sessionId as GenerateOptions['sessionId'] } : {}),
  };
}

function failed(code: string, status?: number, kind: 'error' | 'aborted' = 'error'): StreamChunk {
  return {
    type: 'finish',
    reason: {
      kind,
      failure: { code, message: code, ...(status ? { status } : {}) },
    },
  } as StreamChunk;
}

async function collect(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const result: StreamChunk[] = [];
  for await (const chunk of stream) result.push(chunk);
  return result;
}
