import { apiClient } from '@/shared/api/client.js';
import type {
  AdminConfig,
  AdminConfigDraft,
  AdminConfigActive,
  AdminProbeResult,
  AdminProvider,
  AdminOverview,
  E2EAttentionResponse,
  AdminConfigRevisionSummary,
} from '../types.js';

const ROOT = '/api/v1/admin';

let adminTokenRequest: Promise<string> | null = null;
async function writeHeaders(): Promise<HeadersInit> {
  adminTokenRequest ??= apiClient
    .get<{ token: string }>(`${ROOT}/session`)
    .then((result) => result.token);
  try {
    return { 'x-nebula-admin-token': await adminTokenRequest };
  } catch (error) {
    adminTokenRequest = null;
    throw error;
  }
}
async function adminPost<T>(url: string, body?: unknown): Promise<T> {
  return apiClient.post<T>(url, body, await writeHeaders());
}
async function adminPut<T>(url: string, body: unknown): Promise<T> {
  return apiClient.put<T>(url, body, await writeHeaders());
}

export const adminApi = {
  overview: () => apiClient.get<AdminOverview>(`${ROOT}/overview`),
  attention: (params: Record<string, string>) =>
    apiClient.get<E2EAttentionResponse>(`${ROOT}/e2e/attention`, params),
  getDraft: async () =>
    (await apiClient.get<{ draft: AdminConfigDraft | null }>(`${ROOT}/config/draft`)).draft,
  createDraft: async (baseRevisionId?: number) =>
    (
      await adminPost<{ draft: AdminConfigDraft }>(`${ROOT}/config/draft`, {
        ...(baseRevisionId ? { baseRevisionId } : {}),
      })
    ).draft,
  getActive: () => apiClient.get<AdminConfigActive | null>(`${ROOT}/config/active`),
  saveDraft: async (draft: AdminConfigDraft) =>
    (
      await adminPut<{ draft: AdminConfigDraft }>(`${ROOT}/config/draft/${draft.id}`, {
        expectedUpdatedAt: draft.updatedAt,
        config: draft.config,
        routes: draft.routes,
      })
    ).draft,
  validateDraft: async (draftId: string) =>
    apiClient.post<{
      valid: boolean;
      errors: string[];
      warnings: string[];
    }>(`${ROOT}/config/validate`, { draftId }, await writeHeaders()),
  publishDraft: async (draft: AdminConfigDraft, expectedActiveRevisionId: number | null) =>
    adminPost(`${ROOT}/config/publish`, {
      draftId: draft.id,
      expectedUpdatedAt: draft.updatedAt,
      expectedActiveRevisionId,
    }),
  history: () =>
    apiClient.get<{ revisions: AdminConfigRevisionSummary[] }>(`${ROOT}/config/history`),
  rollback: (revisionId: number, expectedActiveRevisionId: number | null) =>
    adminPost(`${ROOT}/config/rollback`, { revisionId, expectedActiveRevisionId }),
  recoverDeployment: () =>
    adminPost<{ restartRequired: boolean }>(`${ROOT}/config/recover-deployment`, {}),
  providers: (draftId?: string) =>
    apiClient.get<{ providers: AdminProvider[] }>(
      `${ROOT}/providers`,
      draftId ? { draftId } : undefined
    ),
  probe: (providerId: string, draftId: string, model: string, role: 'decision' | 'vision') =>
    adminPost<AdminProbeResult>(`${ROOT}/providers/${encodeURIComponent(providerId)}/probe`, {
      draftId,
      model,
      role,
    }),
  saveCredential: async (providerId: string, draft: AdminConfigDraft, apiKey: string) =>
    (
      await adminPut<{ draft: AdminConfigDraft }>(
        `${ROOT}/providers/${encodeURIComponent(providerId)}/credential`,
        {
          draftId: draft.id,
          expectedUpdatedAt: draft.updatedAt,
          apiKey,
        }
      )
    ).draft,
  clearCredential: async (providerId: string, draft: AdminConfigDraft) =>
    (
      await apiClient.delete<{ draft: AdminConfigDraft }>(
        `${ROOT}/providers/${encodeURIComponent(providerId)}/credential`,
        await writeHeaders(),
        {
          draftId: draft.id,
          expectedUpdatedAt: draft.updatedAt,
        }
      )
    ).draft,
  exportConfig: async (revisionId?: number) =>
    apiClient.post<{ config: AdminConfig; routes: AdminConfigDraft['routes'] }>(
      `${ROOT}/config/export${revisionId ? `?revisionId=${revisionId}` : ''}`,
      {},
      await writeHeaders()
    ),
  importConfig: async (config: AdminConfig | string) =>
    (await adminPost<{ draft: AdminConfigDraft }>(`${ROOT}/config/import`, { config })).draft,
};

export const adminWriteHeaders = writeHeaders;
