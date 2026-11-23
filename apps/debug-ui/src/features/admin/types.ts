export interface AdminModelConfig {
  type: 'decision' | 'vision' | 'multimodal';
  capabilities: Array<'decision' | 'vision'>;
  maxTokens?: number;
  temperature?: number;
}

export interface AdminConfig {
  version: string;
  providers: Record<
    string,
    {
      name?: string;
      enabled: boolean;
      apiKey: string;
      baseUrl?: string;
      models?: Record<string, AdminModelConfig>;
    }
  >;
  defaults: { mode: 'unified'; decision: string; vision?: string };
  settings: {
    timeout: number | string;
    maxRetries: number | string;
    temperature: number | string;
    maxTokens: number | string;
    maxSteps: number | string;
    contextWindowTokens?: number | string;
  };
  mcp: unknown;
}

export interface AdminConfigRevision {
  id: number;
  createdAt: string;
}

export interface AdminConfigRevisionSummary extends AdminConfigRevision {
  contentHash: string;
  source: string;
  sourceRevisionId?: number;
}

export interface AdminConfigDraft {
  id: string;
  baseRevisionId: number | null;
  updatedAt: string;
  config: AdminConfig;
  routes: { decision: string[]; vision: string[] };
  pendingRestart?: boolean;
}

export type AdminPageId = 'overview' | 'providers' | 'routing' | 'calls' | 'settings';

export interface AdminConfigActive {
  revision: AdminConfigRevisionSummary | null;
  config: AdminConfig | null;
  routes: { decision: string[]; vision: string[] } | null;
}

export type AdminProviderStatus = 'disabled' | 'configured' | 'ready' | 'degraded';
export type AdminCredentialStatus =
  'available' | 'missing' | 'unavailable' | 'origin_mismatch' | 'revoked';

export interface AdminProvider {
  id: string;
  name: string;
  baseUrl?: string;
  enabled: boolean;
  status: AdminProviderStatus;
  credential: { source: 'vault' | 'environment'; status: AdminCredentialStatus };
  runtimeError: string | null;
  models: Array<{
    id: string;
    type: 'decision' | 'vision' | 'multimodal';
    capabilities: Array<'decision' | 'vision'>;
    maxTokens?: number;
    temperature?: number;
  }>;
  lastProbe: null | { ok: boolean; checkedAt: string; latencyMs?: number; error?: string };
}

export interface AdminOverview {
  status: 'configuration_repair_required' | 'runtime_unavailable' | 'ready';
  runtimeAvailable: boolean;
  deploymentRecoveryRequired: boolean;
  migrationStatus: {
    status: 'ready' | 'repair_required';
    error: string | null;
    sourceFile: string | null;
  };
  activeRevision: { id: number; createdAt: string } | null;
  providerCount: number;
  modelCount: number;
  providers: Array<{ id: string; name: string; status: AdminProviderStatus }>;
  mcp: { enabled: boolean; servers: Array<{ name: string; state: string }> };
  usageSummary: {
    totalRequests: number;
    successCount: number;
    failedCount: number;
    unknownUsageCount: number;
    usage: {
      inputTokens: number | null;
      outputTokens: number | null;
      cacheReadTokens: number | null;
      cacheWriteTokens: number | null;
      reasoningTokens: number | null;
    };
  };
}

export interface E2EAttentionItem {
  kind: 'failed_run' | 'open_decision';
  contextType: 'run' | 'authoring';
  contextId: string;
  decisionId?: string;
  projectId: string;
  projectName: string;
  title: string;
  status: string;
  category?: string;
  question?: string;
  createdAt: string;
  workspaceUrl: string;
  modelCallsUrl: string;
}

export interface E2EAttentionResponse {
  data: { items: E2EAttentionItem[]; total: number; limit: number; offset: number };
  meta: unknown;
}

export interface AdminProbeResult {
  ok: boolean;
  provider: string;
  model: string;
  role: 'decision' | 'vision';
  latencyMs: number;
  tokenUsage: {
    inputTokens: number | null;
    outputTokens: number | null;
    cacheReadTokens: number | null;
    cacheWriteTokens: number | null;
    reasoningTokens: number | null;
  } | null;
  error?: string;
}
