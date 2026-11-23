import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm';
import {
  getModelRunContext,
  markModelOutput,
  markToolCall,
  startModelAttempt,
  withModelRunContext,
  type ModelCandidate,
} from './usage-instrumentation.js';
import type { UsageTokens } from './usage-store.js';
import { isEligibleModelFailover } from './model-failover.js';

type ModelRole = 'decision' | 'vision';
type OpenModelStream = (options: GenerateOptions) => AsyncIterable<StreamChunk>;
const RETRY_INITIAL_DELAY_MS = 500;
const RETRY_MAX_DELAY_MS = 10_000;
const RETRY_JITTER_RATIO = 0.1;

type MutableRunContext = NonNullable<ReturnType<typeof getModelRunContext>> & {
  preferredCandidateIndex?: number;
};

/** Dispatches one DSH request and, before any output or tool call, may try later approved routes. */
export function dispatchModelStream(
  options: GenerateOptions,
  open: OpenModelStream,
  role?: ModelRole
): AsyncIterable<StreamChunk> {
  const context = getModelRunContext(options.sessionId) as MutableRunContext | undefined;
  const stream = dispatchWithContext(options, open, role, context);
  return context ? preserveRunContext(stream, context) : stream;
}

export function getSelectedModelCandidate(): ModelCandidate | undefined {
  const context = getModelRunContext() as MutableRunContext | undefined;
  if (!context) return undefined;
  const candidates = context.modelCandidates;
  if (!candidates?.length) return undefined;
  const selectedIndex = context.preferredCandidateIndex;
  return selectedIndex === undefined ? undefined : candidates[selectedIndex];
}

async function* dispatchWithContext(
  options: GenerateOptions,
  open: OpenModelStream,
  role: ModelRole | undefined,
  context: MutableRunContext | undefined
): AsyncIterable<StreamChunk> {
  if (!context) {
    yield* open(options);
    return;
  }

  const candidates = context.modelCandidates?.length
    ? context.modelCandidates
    : [
        {
          provider: options.provider,
          model: options.model,
          actualProvider: options.provider,
          actualModel: options.model,
        },
      ];
  const firstIndex = context.preferredCandidateIndex ?? startCandidateIndex(options, candidates);
  const maxRetries = Number.isSafeInteger(context.maxRetries)
    ? Math.max(0, context.maxRetries ?? 0)
    : 0;
  let candidateIndex = firstIndex;

  for (let retryNumber = 0; retryNumber <= maxRetries; retryNumber += 1) {
    const candidate = candidates[candidateIndex];
    if (!candidate) continue;
    context.preferredCandidateIndex = candidateIndex;

    const attempt = startModelAttempt(context.store, {
      provider: candidate.actualProvider,
      model: candidate.actualModel,
      actualModel: candidate.actualModel,
      role: role ?? (context.source === 'vision' ? 'vision' : 'decision'),
    });
    let usage: Partial<Record<keyof UsageTokens, number>> | undefined;
    let iterator: AsyncIterator<StreamChunk>;

    try {
      iterator = open({
        ...options,
        provider: candidate.provider,
        model: candidate.model,
      })[Symbol.asyncIterator]();
    } catch (error) {
      attempt?.settle({ status: 'failed', errorCode: safeErrorCode(error) });
      throw error;
    }

    let attemptSettled = false;
    let iteratorClosed = false;
    const deferredChunks: StreamChunk[] = [];
    try {
      while (true) {
        let result: IteratorResult<StreamChunk>;
        try {
          result = await iterator.next();
        } catch (error) {
          attempt?.settle({
            status: isAborted(options.signal) ? 'cancelled' : 'failed',
            usage,
            errorCode: safeErrorCode(error),
          });
          attemptSettled = true;
          throw error;
        }

        if (result.done) {
          iteratorClosed = true;
          attemptSettled = true;
          attempt?.settle({
            status: 'failed',
            usage,
            errorCode: 'STREAM_INCOMPLETE',
          });
          return;
        }

        const chunk = result.value;
        if (chunk.type === 'usage') usage = chunk.usage;

        if (chunk.type === 'finish' && chunk.reason.kind === 'error') {
          attempt?.settle({
            status: 'failed',
            usage,
            errorCode: chunk.reason.failure.code,
            providerRequestId: chunk.reason.failure.requestId,
          });
          attemptSettled = true;

          const mayRetry =
            retryNumber < maxRetries &&
            !context.boundary.modelOutput &&
            !context.boundary.toolCall &&
            !isAborted(options.signal) &&
            isEligibleModelFailover(chunk.reason.failure);
          if (mayRetry) {
            if (candidateIndex + 1 < candidates.length) candidateIndex += 1;
            const delayed = await waitBeforeRetry(
              retryNumber + 1,
              chunk.reason.failure,
              options.signal
            );
            if (delayed) {
              break;
            }
            if (isAborted(options.signal)) {
              yield abortedFinish();
              return;
            }
          }

          if (context.boundary.modelOutput || context.boundary.toolCall) {
            yield* deferredChunks.splice(0);
          }
          yield chunk;
          return;
        }

        if (chunk.type === 'finish' && chunk.reason.kind === 'aborted') {
          attempt?.settle({
            status: 'cancelled',
            usage,
            errorCode: chunk.reason.failure.code,
            providerRequestId: chunk.reason.failure.requestId,
          });
          attemptSettled = true;
          if (context.boundary.modelOutput || context.boundary.toolCall) {
            yield* deferredChunks.splice(0);
          }
          yield chunk;
          return;
        }

        if (isDeferredChunk(chunk) && !context.boundary.modelOutput && !context.boundary.toolCall) {
          deferredChunks.push(chunk);
          continue;
        }
        const hadOutputBoundary = context.boundary.modelOutput || context.boundary.toolCall;
        markOutputBoundary(chunk);
        if (!hadOutputBoundary && (context.boundary.modelOutput || context.boundary.toolCall)) {
          yield* deferredChunks.splice(0);
        }
        if (chunk.type === 'finish') {
          attempt?.settle({
            status: 'succeeded',
            usage,
            providerRequestId: undefined,
          });
          attemptSettled = true;
          yield* deferredChunks.splice(0);
        }
        yield chunk;

        if (attemptSettled) return;
      }
    } finally {
      if (!attemptSettled) {
        attempt?.settle({
          status: isAborted(options.signal) ? 'cancelled' : 'failed',
          usage,
          errorCode: isAborted(options.signal) ? 'ABORTED' : 'STREAM_CLOSED',
        });
      }
      if (!iteratorClosed) {
        await iterator.return?.();
      }
    }
    continue;
  }
}

async function* preserveRunContext(
  stream: AsyncIterable<StreamChunk>,
  context: MutableRunContext
): AsyncIterable<StreamChunk> {
  const iterator = stream[Symbol.asyncIterator]();
  const run = <T>(work: () => T): T => withModelRunContext(context, work);
  try {
    while (true) {
      const result = await run(() => iterator.next());
      if (result.done) return;
      yield result.value;
    }
  } finally {
    await run(async () => {
      await iterator.return?.();
    });
  }
}

function startCandidateIndex(
  options: GenerateOptions,
  candidates: readonly ModelCandidate[]
): number {
  const selected = candidates.findIndex(
    (candidate) => candidate.provider === options.provider && candidate.model === options.model
  );
  return selected < 0 ? 0 : selected;
}

function markOutputBoundary(chunk: StreamChunk): void {
  if (
    chunk.type === 'text-delta' ||
    chunk.type === 'reasoning-delta' ||
    (chunk.type === 'block-end' &&
      (chunk.block.type === 'text' || chunk.block.type === 'reasoning'))
  ) {
    markModelOutput();
  } else if (
    chunk.type === 'tool-call-delta' ||
    (chunk.type === 'block-end' && chunk.block.type === 'tool-call')
  ) {
    markToolCall();
  } else if (chunk.type === 'block-end') {
    markModelOutput();
  }
}

function isDeferredChunk(chunk: StreamChunk): boolean {
  return chunk.type === 'usage' || chunk.type === 'block-start';
}

async function waitBeforeRetry(
  retryNumber: number,
  failure: { providerRetryAfterMs?: number },
  signal: AbortSignal | undefined
): Promise<boolean> {
  if (signal?.aborted) return false;
  const providerDelay = failure.providerRetryAfterMs;
  if (providerDelay !== undefined && providerDelay > RETRY_MAX_DELAY_MS) return false;
  const exponentialDelay = Math.min(
    RETRY_INITIAL_DELAY_MS * 2 ** (retryNumber - 1),
    RETRY_MAX_DELAY_MS
  );
  const localDelay = Math.round(
    exponentialDelay * (1 - RETRY_JITTER_RATIO + Math.random() * RETRY_JITTER_RATIO * 2)
  );
  const delay = providerDelay && providerDelay > 0 ? providerDelay : localDelay;

  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, delay);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function abortedFinish(): StreamChunk {
  return {
    type: 'finish',
    reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'Request aborted' } },
  };
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function safeErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const record = error as Record<string, unknown>;
  for (const key of ['code', 'name']) {
    if (typeof record[key] === 'string') return record[key].slice(0, 96);
  }
  return undefined;
}
