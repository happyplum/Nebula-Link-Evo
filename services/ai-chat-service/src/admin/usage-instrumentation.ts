import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type {
  UsageAttemptInput,
  UsageAttemptOutcome,
  UsageSource,
  UsageTokens,
} from './usage-store.js';
import { GatewayUsageStore } from './usage-store.js';

export interface ModelRunContext {
  store: GatewayUsageStore;
  requestId: string;
  source: UsageSource;
  configRevision?: number;
  sessionId?: string;
  taskId?: string;
  projectId?: string;
  businessVersionId?: string;
  authoringJobId?: string;
  runId?: string;
  modelCandidates?: readonly ModelCandidate[];
  preferredCandidateIndex?: number;
  maxRetries?: number;
  boundary: {
    modelOutput: boolean;
    toolCall: boolean;
  };
  nextAttemptIndex: number;
}

export interface ModelCandidate {
  provider: string;
  model: string;
  actualProvider: string;
  actualModel: string;
}

export interface ModelRunContextInput extends Omit<
  ModelRunContext,
  'boundary' | 'nextAttemptIndex' | 'requestId'
> {
  requestId?: string;
}

export interface ModelAttemptOptions {
  provider: string;
  model: string;
  source?: UsageSource;
  role?: 'decision' | 'vision';
  actualModel?: string;
}

export interface ModelAttemptHandle {
  settle(outcome: Omit<UsageAttemptOutcome, 'durationMs'> & { durationMs?: number }): void;
}

const modelRunStorage = new AsyncLocalStorage<ModelRunContext>();
const sessionContexts = new Map<string, ModelRunContext[]>();

export function createModelRunContext(input: ModelRunContextInput): ModelRunContext {
  if (
    input.maxRetries !== undefined &&
    (!Number.isSafeInteger(input.maxRetries) || input.maxRetries < 0)
  ) {
    throw new TypeError('maxRetries must be a non-negative safe integer');
  }
  return {
    ...input,
    requestId: input.requestId ?? randomUUID(),
    boundary: { modelOutput: false, toolCall: false },
    nextAttemptIndex: 0,
  };
}

export function withModelRunContext<T>(
  context: ModelRunContextInput | ModelRunContext,
  work: () => T
): T {
  return modelRunStorage.run(
    'boundary' in context ? context : createModelRunContext(context),
    work
  );
}

export function getModelRunContext(sessionId?: string): ModelRunContext | undefined {
  const active = modelRunStorage.getStore();
  if (active && (sessionId === undefined || active.sessionId === sessionId)) return active;
  if (sessionId !== undefined) return sessionContexts.get(sessionId)?.at(-1);
  return undefined;
}

/** Keeps trusted request metadata available to later agent-loop model calls for this session. */
export function bindModelRunContext(sessionId: string, context: ModelRunContext): () => void {
  if (!sessionId.trim()) throw new TypeError('sessionId is required');
  const stack = sessionContexts.get(sessionId) ?? [];
  stack.push(context);
  sessionContexts.set(sessionId, stack);
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    const contexts = sessionContexts.get(sessionId);
    if (!contexts) return;
    const index = contexts.lastIndexOf(context);
    if (index >= 0) contexts.splice(index, 1);
    if (contexts.length === 0) sessionContexts.delete(sessionId);
  };
}

export function markModelOutput(): void {
  const context = getModelRunContext();
  if (context) context.boundary.modelOutput = true;
}

export function markToolCall(sessionId?: string): void {
  const context = getModelRunContext(sessionId);
  if (context) context.boundary.toolCall = true;
}

export function startModelAttempt(
  store: GatewayUsageStore,
  options: ModelAttemptOptions
): ModelAttemptHandle | undefined {
  const context = getModelRunContext();
  if (!context) return undefined;
  const input: UsageAttemptInput = {
    requestId: context.requestId,
    source: options.source ?? context.source,
    ...(context.configRevision === undefined ? {} : { configRevision: context.configRevision }),
    ...(options.role === undefined ? {} : { role: options.role }),
    provider: options.provider,
    model: options.model,
    ...(context.sessionId === undefined ? {} : { sessionId: context.sessionId }),
    ...(context.taskId === undefined ? {} : { taskId: context.taskId }),
    ...(context.projectId === undefined ? {} : { projectId: context.projectId }),
    ...(context.businessVersionId === undefined
      ? {}
      : { businessVersionId: context.businessVersionId }),
    ...(context.authoringJobId === undefined ? {} : { authoringJobId: context.authoringJobId }),
    ...(context.runId === undefined ? {} : { runId: context.runId }),
    attemptIndex: context.nextAttemptIndex++,
  };
  const attemptId = store.startAttempt(input);
  const startedAt = performance.now();
  let settled = false;
  return {
    settle(outcome) {
      if (settled) return;
      settled = true;
      store.settleAttempt(attemptId, {
        ...outcome,
        durationMs: outcome.durationMs ?? Math.max(0, Math.round(performance.now() - startedAt)),
        actualModel: outcome.actualModel ?? options.actualModel,
      });
    },
  };
}

/** Wraps one provider HTTP request and persists an attempt without logging its input or response. */
export async function withModelAttempt<T>(
  store: GatewayUsageStore,
  options: ModelAttemptOptions,
  work: () => Promise<T>,
  readUsage: (result: T) => Partial<Record<keyof UsageTokens, number>> | undefined = readResultUsage
): Promise<T> {
  const context = getModelRunContext();
  if (!context) return work();

  const attempt = startModelAttempt(store, options);
  if (!attempt) return work();
  const startedAt = performance.now();
  try {
    const result = await work();
    attempt.settle({
      status: 'succeeded',
      durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
      usage: readUsage(result),
    });
    return result;
  } catch (error) {
    attempt.settle({
      status: isCancellation(error) ? 'cancelled' : 'failed',
      durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
      errorCode: readErrorCode(error),
      errorMessage: classifyError(error),
    });
    throw error;
  }
}

export function readResultUsage(
  value: unknown
): Partial<Record<keyof UsageTokens, number>> | undefined {
  if (!isRecord(value) || !isRecord(value.usage)) return undefined;
  const usage = value.usage;
  const inputDetails = isRecord(usage.inputTokenDetails) ? usage.inputTokenDetails : undefined;
  const outputDetails = isRecord(usage.outputTokenDetails) ? usage.outputTokenDetails : undefined;
  const inputTokens = numberFrom(
    usage.inputTokens,
    usage.promptTokens,
    nestedTotal(usage.inputTokens)
  );
  const outputTokens = numberFrom(
    usage.outputTokens,
    usage.completionTokens,
    nestedTotal(usage.outputTokens)
  );
  const cacheReadTokens = numberFrom(
    inputDetails?.cacheReadTokens,
    usage.cacheReadTokens,
    usage.cachedInputTokens,
    nestedDimension(usage.inputTokens, 'cacheRead')
  );
  const cacheWriteTokens = numberFrom(
    inputDetails?.cacheWriteTokens,
    usage.cacheWriteTokens,
    nestedDimension(usage.inputTokens, 'cacheWrite')
  );
  const reasoningTokens = numberFrom(
    outputDetails?.reasoningTokens,
    usage.reasoningTokens,
    nestedDimension(usage.outputTokens, 'reasoning')
  );
  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    cacheReadTokens === undefined &&
    cacheWriteTokens === undefined &&
    reasoningTokens === undefined
  ) {
    return undefined;
  }
  return {
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
    ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
  };
}

function nestedTotal(value: unknown): unknown {
  return isRecord(value) ? value.total : undefined;
}

function nestedDimension(value: unknown, key: string): unknown {
  return isRecord(value) ? value[key] : undefined;
}

function numberFrom(...values: unknown[]): number | undefined {
  return values.find(
    (candidate): candidate is number =>
      typeof candidate === 'number' && Number.isSafeInteger(candidate) && candidate >= 0
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function readErrorCode(error: unknown): string | undefined {
  if (!isRecord(error)) return undefined;
  for (const key of ['code', 'providerErrorCode']) {
    const value = error[key];
    if (typeof value === 'string' && /^[A-Z][A-Z0-9_:-]{0,95}$/u.test(value)) return value;
  }
  return undefined;
}

function classifyError(error: unknown): string {
  if (!isRecord(error)) return 'Provider request failed';
  const code = typeof error.code === 'string' ? error.code.toUpperCase() : '';
  const status = typeof error.statusCode === 'number' ? error.statusCode : error.status;
  if (isCancellation(error)) return 'Provider request cancelled';
  if (/TIMEOUT|ETIMEDOUT|DEADLINE/iu.test(code)) return 'Provider request timed out';
  if (status === 429 || /RATE.?LIMIT|QUOTA/iu.test(code))
    return 'Provider rate limited the request';
  if (status === 401 || status === 403 || /AUTH|CREDENTIAL|API.?KEY/iu.test(code))
    return 'Provider authentication failed';
  if (typeof status === 'number' && status >= 400 && status < 500)
    return 'Provider rejected the request';
  return 'Provider request failed';
}

function isCancellation(error: unknown): boolean {
  if (!isRecord(error)) return false;
  return (
    error.name === 'AbortError' || error.name === 'CanceledError' || error.code === 'ABORT_ERR'
  );
}
