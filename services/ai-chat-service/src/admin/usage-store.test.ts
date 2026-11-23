import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GatewayUsageStore } from './usage-store.js';

const roots: string[] = [];
const stores: GatewayUsageStore[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) if (store.database.isOpen) store.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('GatewayUsageStore', () => {
  it('persists metadata-only attempts and reports unknown token usage', () => {
    const store = createStore();
    const id = store.startAttempt({
      requestId: 'request-1',
      source: 'agent_task',
      configRevision: 3,
      role: 'decision',
      provider: 'provider-a',
      model: 'model-a',
      projectId: 'project-1',
      businessVersionId: 'version-3',
      authoringJobId: 'authoring-1',
      taskId: 'task-1',
      runId: 'run-1',
      attemptIndex: 0,
    });
    store.settleAttempt(id, {
      status: 'failed',
      durationMs: 13,
      errorCode: 'RATE_LIMITED',
      errorMessage: 'request failed with Bearer super-secret and sk-abcdefghijklmnopqrstuvw',
    });

    expect(store.getAttempt(id)).toMatchObject({
      requestId: 'request-1',
      source: 'agent_task',
      configRevision: 3,
      taskId: 'task-1',
      runId: 'run-1',
      businessVersionId: 'version-3',
      authoringJobId: 'authoring-1',
      projectId: 'project-1',
      status: 'failed',
      usageKnown: false,
      tokens: {
        inputTokens: null,
        outputTokens: null,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        reasoningTokens: null,
      },
      errorMessage: null,
    });
    expect(store.listAttempts({ runId: 'run-1' })).toMatchObject({ total: 1, items: [{ id }] });
    expect(
      store.listAttempts({ authoringJobId: 'authoring-1', businessVersionId: 'version-3' })
    ).toMatchObject({
      total: 1,
      items: [{ id, projectId: 'project-1' }],
    });
    expect(store.getSummary({ runId: 'run-1' })).toMatchObject({
      totalRequests: 1,
      failedCount: 1,
      unknownUsageCount: 1,
      usage: {
        inputTokens: null,
        outputTokens: null,
        cacheReadTokens: null,
      },
    });
    expect(JSON.stringify(store.getAttempt(id))).not.toContain('super-secret');
    store.close();
  });

  it('keeps cache and reasoning dimensions separate and filters paginated results', () => {
    const store = createStore();
    const first = store.startAttempt({
      requestId: 'request-2',
      source: 'chat',
      provider: 'provider-a',
      model: 'model-a',
      sessionId: 'session-1',
      attemptIndex: 0,
    });
    store.settleAttempt(first, {
      status: 'succeeded',
      usage: {
        inputTokens: 10,
        outputTokens: 4,
        cacheReadTokens: 3,
        cacheWriteTokens: 2,
        reasoningTokens: 1,
      },
    });
    const second = store.startAttempt({
      requestId: 'request-3',
      source: 'vision',
      provider: 'provider-a',
      model: 'model-b',
      projectId: 'project-1',
      attemptIndex: 0,
    });
    store.settleAttempt(second, {
      status: 'succeeded',
      usage: { inputTokens: 8, outputTokens: 2 },
    });

    expect(store.getSummary({ sessionId: 'session-1' })).toMatchObject({
      totalRequests: 1,
      successCount: 1,
      usage: { inputTokens: 10, outputTokens: 4, cacheReadTokens: 3, reasoningTokens: 1 },
    });
    expect(store.getSummary({ projectId: 'project-1' })).toMatchObject({
      totalRequests: 1,
      bySource: [{ source: 'vision', count: 1 }],
    });
    expect(store.getSummary()).toMatchObject({
      logicalRequestCount: 2,
      totalRequests: 2,
      usage: {
        inputTokens: 18,
        outputTokens: 6,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        reasoningTokens: null,
      },
    });
    expect(store.listAttempts({ limit: 1, offset: 1 })).toMatchObject({
      total: 2,
      items: [{ id: first }],
    });
    store.close();
  });

  it('rejects invalid pagination and duplicate settlement', () => {
    const store = createStore();
    const id = store.startAttempt({
      requestId: 'request-4',
      source: 'generate',
      provider: 'provider-a',
      model: 'model-a',
      attemptIndex: 0,
    });
    store.settleAttempt(id, { status: 'cancelled' });

    expect(() => store.listAttempts({ limit: 201 })).toThrow('limit');
    expect(() => store.settleAttempt(id, { status: 'failed' })).toThrow('already settled');
    store.close();
  });
});

function createStore(): GatewayUsageStore {
  const root = mkdtempSync(join(tmpdir(), 'nebula-usage-'));
  roots.push(root);
  const store = new GatewayUsageStore(root);
  stores.push(store);
  return store;
}
