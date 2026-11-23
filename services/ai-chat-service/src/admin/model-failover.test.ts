import { describe, expect, it } from 'vitest';
import { isEligibleModelFailover } from './model-failover.js';

describe('isEligibleModelFailover', () => {
  it.each([429, 500, 502, 503, 504])('allows temporary HTTP status %i', (status) => {
    expect(isEligibleModelFailover({ statusCode: status })).toBe(true);
  });

  it.each([400, 401, 403, 404, 501])('rejects non-transient HTTP status %i', (status) => {
    expect(isEligibleModelFailover({ statusCode: status })).toBe(false);
  });

  it('recognizes transient nested transport errors', () => {
    expect(
      isEligibleModelFailover({
        name: 'RetryError',
        errors: [{ code: 'ECONNRESET' }],
      })
    ).toBe(true);
    expect(isEligibleModelFailover({ code: 'RATE_LIMIT' })).toBe(true);
    expect(isEligibleModelFailover({ code: 'SERVER' })).toBe(true);
  });

  it('recognizes timeouts while excluding user cancellation and validation errors', () => {
    expect(isEligibleModelFailover({ name: 'TimeoutError' })).toBe(true);
    expect(isEligibleModelFailover({ name: 'AbortError' })).toBe(false);
    expect(isEligibleModelFailover({ code: 'INVALID_REQUEST', cause: { status: 400 } })).toBe(
      false
    );
  });
});
