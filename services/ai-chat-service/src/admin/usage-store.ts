import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';

export const USAGE_SOURCES = [
  'chat',
  'agent_task',
  'generate',
  'vision',
  'connectivity_test',
] as const;

export type UsageSource = (typeof USAGE_SOURCES)[number];
export type UsageStatus = 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface UsageTokens {
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  reasoningTokens: number | null;
}

export interface UsageAttemptInput {
  requestId: string;
  source: UsageSource;
  configRevision?: number;
  role?: 'decision' | 'vision';
  provider: string;
  model: string;
  sessionId?: string;
  taskId?: string;
  projectId?: string;
  businessVersionId?: string;
  authoringJobId?: string;
  runId?: string;
  attemptIndex: number;
  startedAt?: string;
}

export interface UsageAttempt extends UsageAttemptInput {
  id: string;
  status: UsageStatus;
  finishedAt: string | null;
  durationMs: number | null;
  tokens: UsageTokens;
  usageKnown: boolean;
  providerRequestId: string | null;
  actualModel: string | null;
  errorCode: string | null;
  errorMessage: string | null;
}

export interface UsageFilters {
  from?: string;
  to?: string;
  source?: UsageSource;
  provider?: string;
  model?: string;
  sessionId?: string;
  taskId?: string;
  projectId?: string;
  businessVersionId?: string;
  authoringJobId?: string;
  runId?: string;
  status?: UsageStatus;
}

export interface UsageListResult {
  items: UsageAttempt[];
  total: number;
}

export interface UsageTotals {
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  reasoningTokens: number | null;
}

export interface UsageSummary {
  logicalRequestCount: number;
  totalRequests: number;
  successCount: number;
  failedCount: number;
  runningCount: number;
  cancelledCount: number;
  unknownUsageCount: number;
  usage: UsageTotals;
  bySource: Array<{ source: UsageSource; count: number; usage: UsageTotals }>;
  byModel: Array<{ provider: string; model: string; count: number; usage: UsageTotals }>;
}

export interface UsageAttemptOutcome {
  status: Exclude<UsageStatus, 'running'>;
  durationMs?: number;
  usage?: Partial<Record<keyof UsageTokens, number>>;
  providerRequestId?: string;
  actualModel?: string;
  errorCode?: string;
  errorMessage?: string;
}

type DbUsageRow = {
  id: string;
  request_id: string;
  source: UsageSource;
  config_revision: number | null;
  role: 'decision' | 'vision' | null;
  provider: string;
  model: string;
  session_id: string | null;
  task_id: string | null;
  project_id: string | null;
  business_version_id: string | null;
  authoring_job_id: string | null;
  run_id: string | null;
  attempt_index: number;
  started_at: string;
  status: UsageStatus;
  finished_at: string | null;
  duration_ms: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  reasoning_tokens: number | null;
  usage_known: number;
  provider_request_id: string | null;
  actual_model: string | null;
  error_code: string | null;
  error_message: string | null;
};

const TOKEN_FIELDS = [
  'inputTokens',
  'outputTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
  'reasoningTokens',
] as const satisfies readonly (keyof UsageTokens)[];

const TOKEN_COLUMNS: Record<keyof UsageTokens, string> = {
  inputTokens: 'input_tokens',
  outputTokens: 'output_tokens',
  cacheReadTokens: 'cache_read_tokens',
  cacheWriteTokens: 'cache_write_tokens',
  reasoningTokens: 'reasoning_tokens',
};

/** Durable, metadata-only ledger of individual requests sent to an AI provider. */
export class GatewayUsageStore {
  readonly database: DatabaseSync;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    this.database = new DatabaseSync(join(dataDir, 'model-usage.sqlite'));
    this.database.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS gateway_usage_attempts (
        id TEXT PRIMARY KEY,
        request_id TEXT NOT NULL,
        source TEXT NOT NULL CHECK (source IN ('chat','agent_task','generate','vision','connectivity_test')),
        config_revision INTEGER,
        role TEXT CHECK (role IS NULL OR role IN ('decision','vision')),
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        session_id TEXT,
        task_id TEXT,
        project_id TEXT,
        business_version_id TEXT,
        authoring_job_id TEXT,
        run_id TEXT,
        attempt_index INTEGER NOT NULL CHECK (attempt_index >= 0),
        started_at TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('running','succeeded','failed','cancelled')),
        finished_at TEXT,
        duration_ms INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0),
        input_tokens INTEGER CHECK (input_tokens IS NULL OR input_tokens >= 0),
        output_tokens INTEGER CHECK (output_tokens IS NULL OR output_tokens >= 0),
        cache_read_tokens INTEGER CHECK (cache_read_tokens IS NULL OR cache_read_tokens >= 0),
        cache_write_tokens INTEGER CHECK (cache_write_tokens IS NULL OR cache_write_tokens >= 0),
        reasoning_tokens INTEGER CHECK (reasoning_tokens IS NULL OR reasoning_tokens >= 0),
        usage_known INTEGER NOT NULL DEFAULT 0 CHECK (usage_known IN (0,1)),
        provider_request_id TEXT,
        actual_model TEXT,
        error_code TEXT,
        error_message TEXT,
        UNIQUE (request_id, attempt_index)
      );
      CREATE INDEX IF NOT EXISTS idx_gateway_usage_started_at ON gateway_usage_attempts(started_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_gateway_usage_source ON gateway_usage_attempts(source, started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_gateway_usage_provider_model ON gateway_usage_attempts(provider, model, started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_gateway_usage_session ON gateway_usage_attempts(session_id, started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_gateway_usage_task ON gateway_usage_attempts(task_id, started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_gateway_usage_run ON gateway_usage_attempts(run_id, started_at DESC);
    `);
    this.ensureColumn('business_version_id', 'TEXT');
    this.ensureColumn('authoring_job_id', 'TEXT');
    this.database.exec(`
      CREATE INDEX IF NOT EXISTS idx_gateway_usage_authoring_job ON gateway_usage_attempts(authoring_job_id, started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_gateway_usage_business_version ON gateway_usage_attempts(business_version_id, started_at DESC);
    `);
  }

  startAttempt(input: UsageAttemptInput): string {
    validateAttemptInput(input);
    const id = randomUUID();
    this.database
      .prepare(
        `
        INSERT INTO gateway_usage_attempts (
          id, request_id, source, config_revision, role, provider, model,
          session_id, task_id, project_id, business_version_id, authoring_job_id,
          run_id, attempt_index, started_at, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running')
      `
      )
      .run(
        id,
        input.requestId,
        input.source,
        input.configRevision ?? null,
        input.role ?? null,
        input.provider,
        input.model,
        input.sessionId ?? null,
        input.taskId ?? null,
        input.projectId ?? null,
        input.businessVersionId ?? null,
        input.authoringJobId ?? null,
        input.runId ?? null,
        input.attemptIndex,
        input.startedAt ?? new Date().toISOString()
      );
    return id;
  }

  settleAttempt(id: string, outcome: UsageAttemptOutcome): void {
    const tokens = outcome.usage;
    const usageKnown = tokens?.inputTokens !== undefined && tokens.outputTokens !== undefined;
    for (const field of TOKEN_FIELDS) {
      const value = tokens?.[field];
      if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
        throw new TypeError(`${field} must be a non-negative safe integer`);
      }
    }
    if (
      outcome.durationMs !== undefined &&
      (!Number.isSafeInteger(outcome.durationMs) || outcome.durationMs < 0)
    ) {
      throw new TypeError('durationMs must be a non-negative safe integer');
    }
    const finishedAt = new Date().toISOString();
    const result = this.database
      .prepare(
        `
        UPDATE gateway_usage_attempts
        SET status = ?, finished_at = ?, duration_ms = ?,
            input_tokens = ?, output_tokens = ?, cache_read_tokens = ?,
            cache_write_tokens = ?, reasoning_tokens = ?, usage_known = ?,
            provider_request_id = ?, actual_model = ?, error_code = ?, error_message = ?
        WHERE id = ? AND status = 'running'
      `
      )
      .run(
        outcome.status,
        finishedAt,
        outcome.durationMs ?? null,
        tokens?.inputTokens ?? null,
        tokens?.outputTokens ?? null,
        tokens?.cacheReadTokens ?? null,
        tokens?.cacheWriteTokens ?? null,
        tokens?.reasoningTokens ?? null,
        usageKnown ? 1 : 0,
        boundedText(outcome.providerRequestId, 200),
        boundedText(outcome.actualModel, 200),
        boundedText(outcome.errorCode, 96),
        safeErrorMessage(outcome.errorMessage),
        id
      );
    if (Number(result.changes) !== 1)
      throw new Error(`Usage attempt ${id} is missing or already settled`);
  }

  getAttempt(id: string): UsageAttempt | null {
    const row = this.database
      .prepare('SELECT * FROM gateway_usage_attempts WHERE id = ?')
      .get(id) as DbUsageRow | undefined;
    return row ? toUsageAttempt(row) : null;
  }

  listAttempts(filters: UsageFilters & { limit?: number; offset?: number } = {}): UsageListResult {
    const where = buildWhere(filters);
    const limit = boundedInteger(filters.limit, 50, 1, 200, 'limit');
    const offset = boundedInteger(filters.offset, 0, 0, Number.MAX_SAFE_INTEGER, 'offset');
    const totalRow = this.database
      .prepare(`SELECT COUNT(*) AS count FROM gateway_usage_attempts ${where.sql}`)
      .get(...where.params) as { count: number };
    const rows = this.database
      .prepare(
        `SELECT * FROM gateway_usage_attempts ${where.sql} ORDER BY started_at DESC, id DESC LIMIT ? OFFSET ?`
      )
      .all(...where.params, limit, offset) as DbUsageRow[];
    return { items: rows.map(toUsageAttempt), total: Number(totalRow.count) };
  }

  getSummary(filters: UsageFilters = {}): UsageSummary {
    const where = buildWhere(filters);
    const total = this.database
      .prepare(
        `
      SELECT COUNT(*) AS total_requests, COUNT(DISTINCT request_id) AS logical_requests,
        SUM(CASE WHEN status = 'succeeded' THEN 1 ELSE 0 END) AS succeeded,
        SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
        SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END) AS running,
        SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END) AS cancelled,
        SUM(CASE WHEN usage_known = 0 THEN 1 ELSE 0 END) AS unknown_usage,
        ${TOKEN_FIELDS.map((field) => summaryTokenExpression(TOKEN_COLUMNS[field])).join(',\n')}
      FROM gateway_usage_attempts ${where.sql}
    `
      )
      .get(...where.params) as SummaryDbRow;
    const bySource = this.database
      .prepare(
        `
      SELECT source, COUNT(*) AS count, ${TOKEN_FIELDS.map((field) => summaryTokenExpression(TOKEN_COLUMNS[field])).join(',\n')}
      FROM gateway_usage_attempts ${where.sql} GROUP BY source ORDER BY source
    `
      )
      .all(...where.params) as GroupedSummaryDbRow[];
    const byModel = this.database
      .prepare(
        `
      SELECT provider, model, COUNT(*) AS count, ${TOKEN_FIELDS.map((field) => summaryTokenExpression(TOKEN_COLUMNS[field])).join(',\n')}
      FROM gateway_usage_attempts ${where.sql} GROUP BY provider, model ORDER BY provider, model
    `
      )
      .all(...where.params) as GroupedSummaryDbRow[];
    return {
      logicalRequestCount: Number(total.logical_requests),
      totalRequests: Number(total.total_requests),
      successCount: Number(total.succeeded ?? 0),
      failedCount: Number(total.failed ?? 0),
      runningCount: Number(total.running ?? 0),
      cancelledCount: Number(total.cancelled ?? 0),
      unknownUsageCount: Number(total.unknown_usage ?? 0),
      usage: summaryTokens(total),
      bySource: bySource.map((row) => ({
        source: row.source as UsageSource,
        count: Number(row.count),
        usage: summaryTokens(row),
      })),
      byModel: byModel.map((row) => ({
        provider: String(row.provider),
        model: String(row.model),
        count: Number(row.count),
        usage: summaryTokens(row),
      })),
    };
  }

  close(): void {
    this.database.close();
  }

  connection(): DatabaseSync {
    return this.database;
  }

  private ensureColumn(name: string, definition: string): void {
    const columns = this.database
      .prepare('PRAGMA table_info(gateway_usage_attempts)')
      .all() as Array<{
      name: string;
    }>;
    if (columns.some((column) => column.name === name)) return;
    this.database.exec(`ALTER TABLE gateway_usage_attempts ADD COLUMN ${name} ${definition}`);
  }
}

function validateAttemptInput(input: UsageAttemptInput): void {
  if (!input.requestId.trim() || !input.provider.trim() || !input.model.trim()) {
    throw new TypeError('requestId, provider, and model are required');
  }
  if (!USAGE_SOURCES.includes(input.source)) throw new TypeError('Unsupported usage source');
  if (!Number.isSafeInteger(input.attemptIndex) || input.attemptIndex < 0) {
    throw new TypeError('attemptIndex must be a non-negative safe integer');
  }
  if (
    input.configRevision !== undefined &&
    (!Number.isSafeInteger(input.configRevision) || input.configRevision < 1)
  ) {
    throw new TypeError('configRevision must be a positive safe integer');
  }
}

function boundedInteger(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
  name: string
): number {
  const parsed = value ?? fallback;
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new TypeError(`${name} must be an integer between ${min} and ${max}`);
  }
  return parsed;
}

function buildWhere(filters: UsageFilters): { sql: string; params: Array<string | number> } {
  const clauses: string[] = [];
  const params: Array<string | number> = [];
  const exactFields = [
    ['source', filters.source],
    ['provider', filters.provider],
    ['model', filters.model],
    ['session_id', filters.sessionId],
    ['task_id', filters.taskId],
    ['project_id', filters.projectId],
    ['business_version_id', filters.businessVersionId],
    ['authoring_job_id', filters.authoringJobId],
    ['run_id', filters.runId],
    ['status', filters.status],
  ] as const;
  for (const [field, value] of exactFields) {
    if (value === undefined) continue;
    clauses.push(`${field} = ?`);
    params.push(value);
  }
  if (filters.from !== undefined) {
    clauses.push('started_at >= ?');
    params.push(validDate(filters.from, 'from'));
  }
  if (filters.to !== undefined) {
    clauses.push('started_at <= ?');
    params.push(validDate(filters.to, 'to'));
  }
  return { sql: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', params };
}

function validDate(value: string, name: string): string {
  if (!Number.isFinite(Date.parse(value))) throw new TypeError(`${name} must be a valid date`);
  return new Date(value).toISOString();
}

function toUsageAttempt(row: DbUsageRow): UsageAttempt {
  return {
    id: row.id,
    requestId: row.request_id,
    source: row.source,
    ...(row.config_revision === null ? {} : { configRevision: row.config_revision }),
    ...(row.role === null ? {} : { role: row.role }),
    provider: row.provider,
    model: row.model,
    ...(row.session_id === null ? {} : { sessionId: row.session_id }),
    ...(row.task_id === null ? {} : { taskId: row.task_id }),
    ...(row.project_id === null ? {} : { projectId: row.project_id }),
    ...(row.business_version_id === null ? {} : { businessVersionId: row.business_version_id }),
    ...(row.authoring_job_id === null ? {} : { authoringJobId: row.authoring_job_id }),
    ...(row.run_id === null ? {} : { runId: row.run_id }),
    attemptIndex: row.attempt_index,
    startedAt: row.started_at,
    status: row.status,
    finishedAt: row.finished_at,
    durationMs: row.duration_ms,
    tokens: {
      inputTokens: row.input_tokens,
      outputTokens: row.output_tokens,
      cacheReadTokens: row.cache_read_tokens,
      cacheWriteTokens: row.cache_write_tokens,
      reasoningTokens: row.reasoning_tokens,
    },
    usageKnown: row.usage_known === 1,
    providerRequestId: row.provider_request_id,
    actualModel: row.actual_model,
    errorCode: row.error_code,
    errorMessage: row.error_message,
  };
}

type SummaryDbRow = Record<string, number | null>;
type GroupedSummaryDbRow = SummaryDbRow & {
  source?: string;
  provider?: string;
  model?: string;
  count: number;
};

function summaryTokenExpression(column: string): string {
  return `CASE WHEN COUNT(*) = 0 THEN 0 WHEN SUM(CASE WHEN usage_known = 0 THEN 1 ELSE 0 END) > 0 THEN NULL WHEN COUNT(*) = COUNT(${column}) THEN SUM(${column}) ELSE NULL END AS ${column}`;
}

function summaryTokens(row: SummaryDbRow): UsageTotals {
  return {
    inputTokens:
      row.input_tokens === null || row.input_tokens === undefined ? null : Number(row.input_tokens),
    outputTokens:
      row.output_tokens === null || row.output_tokens === undefined
        ? null
        : Number(row.output_tokens),
    cacheReadTokens:
      row.cache_read_tokens === null || row.cache_read_tokens === undefined
        ? null
        : Number(row.cache_read_tokens),
    cacheWriteTokens:
      row.cache_write_tokens === null || row.cache_write_tokens === undefined
        ? null
        : Number(row.cache_write_tokens),
    reasoningTokens:
      row.reasoning_tokens === null || row.reasoning_tokens === undefined
        ? null
        : Number(row.reasoning_tokens),
  };
}

function boundedText(value: string | undefined, maxLength: number): string | null {
  if (value === undefined || !value.trim()) return null;
  return value.slice(0, maxLength);
}

function safeErrorMessage(value: string | undefined): string | null {
  const safeMessages = new Set([
    'Provider request cancelled',
    'Provider request timed out',
    'Provider rate limited the request',
    'Provider authentication failed',
    'Provider rejected the request',
    'Provider request failed',
  ]);
  return value && safeMessages.has(value) ? value : null;
}
