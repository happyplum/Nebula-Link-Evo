import { describe, expect, it } from 'vitest';
import { ConnectivityGateService } from './connectivity-gate-service.js';

describe('ConnectivityGateService', () => {
  it('gates only the matching pinned revision and model', () => {
    const gate = new ConnectivityGateService();
    const target = {
      revisionId: 3,
      provider: 'provider-a',
      model: 'model-a',
      origin: 'https://a.test',
    };
    gate.setConnectivityState({ ok: false, message: 'offline' }, target);

    expect(gate.isConnectivityFailed(target)).toBe(true);
    expect(gate.isConnectivityFailed({ ...target, model: 'model-b' })).toBe(false);
    expect(gate.isConnectivityFailed({ ...target, revisionId: 4 })).toBe(false);
    expect(gate.isConnectivityFailed({ ...target, origin: 'https://other.test' })).toBe(false);
  });

  it('retains legacy unscoped gate behavior and clears both forms', () => {
    const gate = new ConnectivityGateService();
    gate.setConnectivityState({ ok: false });
    expect(gate.isConnectivityFailed()).toBe(true);
    gate.clearConnectivityState();
    expect(gate.isConnectivityFailed()).toBe(false);
  });
});
