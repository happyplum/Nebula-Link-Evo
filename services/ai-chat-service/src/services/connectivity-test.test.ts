import axios from 'axios';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { testConnectivity } from './connectivity-test.js';

vi.mock('axios', () => ({ default: { post: vi.fn() } }));

describe('testConnectivity', () => {
  beforeEach(() => vi.clearAllMocks());

  it('does not count local validation failures as upstream attempts', async () => {
    const onAttemptStart = vi.fn();
    const result = await testConnectivity(
      { provider: 'kimi', baseUrl: 'https://provider.test/v1', modelId: 'model-a' },
      null,
      onAttemptStart
    );

    expect(result).toMatchObject({ ok: false, providerErrorCode: 'AUTH_ERROR' });
    expect(onAttemptStart).not.toHaveBeenCalled();
    expect(axios.post).not.toHaveBeenCalled();
  });

  it('does not count an invalid endpoint or unsupported provider', async () => {
    const onAttemptStart = vi.fn();
    const invalidEndpoint = await testConnectivity(
      {
        provider: 'kimi',
        baseUrl: 'file:///local',
        apiKey: 'fixture-key',
        modelId: 'model-a',
      },
      null,
      onAttemptStart
    );
    expect(invalidEndpoint.ok).toBe(false);
    expect(onAttemptStart).not.toHaveBeenCalled();

    const unsupported = await testConnectivity(
      {
        provider: 'other',
        baseUrl: 'https://provider.test/v1',
        apiKey: 'fixture-key',
        modelId: 'model-a',
      },
      null,
      onAttemptStart
    );
    expect(unsupported.message).toBe('Unsupported provider');
    expect(onAttemptStart).not.toHaveBeenCalled();
  });

  it('starts accounting immediately before the provider request', async () => {
    const onAttemptStart = vi.fn();
    vi.mocked(axios.post).mockResolvedValueOnce({ data: { choices: [] } });

    const result = await testConnectivity(
      {
        provider: 'kimi',
        baseUrl: 'https://provider.test/v1',
        apiKey: 'fixture-key',
        modelId: 'model-a',
      },
      null,
      onAttemptStart
    );

    expect(result.ok).toBe(true);
    expect(onAttemptStart).toHaveBeenCalledTimes(1);
    expect(axios.post).toHaveBeenCalledTimes(1);
  });

  it('returns fixed safe errors without remote response text', async () => {
    const onAttemptStart = vi.fn();
    vi.mocked(axios.post).mockRejectedValueOnce(
      new Error('provider body contains private prompt and fixture-key')
    );

    const result = await testConnectivity(
      {
        provider: 'kimi',
        baseUrl: 'https://provider.test/v1',
        apiKey: 'fixture-key',
        modelId: 'model-a',
      },
      null,
      onAttemptStart
    );

    expect(result.message).toBe('Provider request failed');
    expect(result.message).not.toContain('private prompt');
    expect(result.message).not.toContain('fixture-key');
    expect(onAttemptStart).toHaveBeenCalledTimes(1);
  });
});
