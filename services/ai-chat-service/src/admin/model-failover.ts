const TEMPORARY_HTTP_STATUSES = new Set([429, 500, 502, 503, 504]);

const TRANSIENT_NETWORK_CODES = new Set([
  'ECONNABORTED',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETDOWN',
  'ENETUNREACH',
  'EAI_AGAIN',
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
]);

const TRANSIENT_PROVIDER_CODES = new Set([
  'RATE_LIMIT',
  'RATE_LIMITED',
  'SERVER',
  'SERVICE_UNAVAILABLE',
  'BAD_GATEWAY',
  'GATEWAY_TIMEOUT',
]);

/** Only errors that can reasonably recover on another upstream are eligible. */
export function isEligibleModelFailover(error: unknown): boolean {
  const pending: unknown[] = [error];
  const visited = new Set<object>();

  while (pending.length > 0) {
    const current = pending.pop();
    if (!current || typeof current !== 'object') continue;
    if (visited.has(current)) continue;
    visited.add(current);

    const record = current as Record<string, unknown>;
    const status = readStatus(record);
    if (status !== undefined && TEMPORARY_HTTP_STATUSES.has(status)) return true;

    const code = readString(record.code);
    if (code && TRANSIENT_PROVIDER_CODES.has(code.toUpperCase())) return true;
    if (code && TRANSIENT_NETWORK_CODES.has(code.toUpperCase())) return true;
    if (code && /(?:^|_)TIMEOUT$/iu.test(code)) return true;

    if (record.name === 'TimeoutError') return true;

    if (record.cause && typeof record.cause === 'object') pending.push(record.cause);
    if (Array.isArray(record.errors)) pending.push(...record.errors);
    const details = record.details;
    if (details && typeof details === 'object') pending.push(details);
  }

  return false;
}

function readStatus(record: Record<string, unknown>): number | undefined {
  const direct = record.statusCode ?? record.status;
  if (typeof direct === 'number' && Number.isInteger(direct)) return direct;

  const details = record.details;
  if (details && typeof details === 'object') {
    const nested = (details as Record<string, unknown>).status;
    if (typeof nested === 'number' && Number.isInteger(nested)) return nested;
  }

  return undefined;
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}
