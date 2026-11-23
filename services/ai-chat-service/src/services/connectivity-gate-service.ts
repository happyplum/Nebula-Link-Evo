export interface ConnectivityState {
  ok: boolean;
  message?: string;
  latencyMs?: number;
}

export interface ConnectivityTarget {
  revisionId: number;
  provider: string;
  model: string;
  origin?: string;
}

/**
 * Connectivity Gate Service - Fail-close gate for connectivity-dependent operations
 *
 * This service is a singleton that manages connectivity state.
 * When connectivity fails, it blocks new message-start operations
 * Session creation/list/get/recovery endpoints remain functional.
 */
export class ConnectivityGateService {
  private _connectivityState: ConnectivityState | undefined;
  private readonly targetStates = new Map<string, ConnectivityState>();
  private _lastConnectivityCheckTime: number = 0;

  /**
   * Get the current connectivity state
   */
  get state(): ConnectivityState | undefined {
    return this._connectivityState;
  }

  /**
   * Set connectivity state (typically called after connectivity test)
   */
  setConnectivityState(state: ConnectivityState, target?: ConnectivityTarget): void {
    if (target) this.targetStates.set(targetKey(target), state);
    else this._connectivityState = state;
    this._lastConnectivityCheckTime = Date.now();
  }

  /**
   * Check if connectivity has failed (used by message-start endpoint)
   */
  isConnectivityFailed(target?: ConnectivityTarget): boolean {
    const state = target ? this.targetStates.get(targetKey(target)) : this._connectivityState;
    return state !== undefined && !state.ok;
  }

  /**
   * Clear connectivity state (used when connectivity is restored)
   */
  clearConnectivityState(target?: ConnectivityTarget): void {
    if (target) this.targetStates.delete(targetKey(target));
    else {
      this._connectivityState = undefined;
      this.targetStates.clear();
    }
    this._lastConnectivityCheckTime = Date.now();
  }
}

function targetKey(target: ConnectivityTarget): string {
  return JSON.stringify([target.revisionId, target.provider, target.model, target.origin ?? '']);
}

export const connectivityGateService = new ConnectivityGateService();
