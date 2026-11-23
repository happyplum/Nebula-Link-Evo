import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { ApiError, apiClient } from '@/shared/api/client';
import { adminWriteHeaders } from '../api/admin.js';
import styles from './McpManagementPage.module.css';

type McpStatus =
  | 'draft'
  | 'discovered'
  | 'pending_restart'
  | 'active'
  | 'quarantined'
  | 'disabled'
  | 'disabled_pending_restart';

interface McpTool {
  name: string;
  description?: string;
  inputSchema: unknown;
}

interface McpServer {
  id: string;
  name: string;
  url: string;
  status: McpStatus;
  tools: McpTool[];
  approvedSha256?: string;
  discoveredSha256?: string;
  pendingRestart: boolean;
  credentialConfigured: boolean;
  credentialStatus:
    'available' | 'missing' | 'unavailable' | 'origin_mismatch' | 'revoked' | 'unconfigured';
}

interface McpServerList {
  servers: McpServer[];
}

interface CreateServerInput {
  name: string;
  url: string;
  credential?: { headerName: string; value: string };
}

type ServerAction = {
  server: McpServer;
  action: 'discover' | 'approve' | 'delete';
};

const ENDPOINT = '/api/v1/admin/mcp';
const MCP_MANAGEMENT_QUERY_KEY = ['admin', 'mcp'] as const;

const STATUS_LABELS: Record<McpStatus, string> = {
  draft: '草稿',
  discovered: '已发现工具',
  pending_restart: '等待重启',
  active: '运行中',
  quarantined: '已隔离',
  disabled: '已停用',
  disabled_pending_restart: '已停用，待重启',
};

const CREDENTIAL_STATUS_LABELS: Record<McpServer['credentialStatus'], string> = {
  available: '可用',
  missing: '凭据缺失',
  unavailable: '凭据不可用',
  origin_mismatch: '服务来源不匹配',
  revoked: '凭据已撤销',
  unconfigured: '未配置',
};

function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return `请求失败（${error.status} ${error.statusText}）`;
  if (error instanceof TypeError) return '无法连接到管理服务，请确认服务在线后重试。';
  return error instanceof Error ? error.message : '发生未知错误';
}

export function McpManagementPage() {
  const queryClient = useQueryClient();
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [headerName, setHeaderName] = useState('');
  const [credentialValue, setCredentialValue] = useState('');

  const serversQuery = useQuery({
    queryKey: MCP_MANAGEMENT_QUERY_KEY,
    queryFn: () => apiClient.get<McpServerList>(ENDPOINT),
  });

  const addServerMutation = useMutation({
    mutationFn: async (input: CreateServerInput) =>
      apiClient.post<{ server: McpServer }>(ENDPOINT, input, await adminWriteHeaders()),
    onSuccess: async () => {
      setName('');
      setUrl('');
      setHeaderName('');
      setCredentialValue('');
      await queryClient.invalidateQueries({ queryKey: MCP_MANAGEMENT_QUERY_KEY });
    },
  });

  const serverActionMutation = useMutation({
    mutationFn: async ({ server, action }: ServerAction) => {
      const endpoint = `${ENDPOINT}/${encodeURIComponent(server.id)}`;
      const headers = await adminWriteHeaders();

      if (action === 'delete') {
        return apiClient.delete<{ server: McpServer }>(endpoint, headers);
      }

      const body = action === 'approve' ? { discoverySha256: server.discoveredSha256 } : undefined;
      if (action === 'approve' && !server.discoveredSha256) {
        throw new Error('请先发现工具并读取当前摘要');
      }

      return apiClient.post<{ server: McpServer }>(`${endpoint}/${action}`, body, headers);
    },
    onSuccess: async (_result, { action }) => {
      if (action === 'delete') setConfirmDeleteId(null);
      await queryClient.invalidateQueries({ queryKey: MCP_MANAGEMENT_QUERY_KEY });
    },
  });

  const servers = serversQuery.data?.servers ?? [];
  const mutationError = addServerMutation.error
    ? errorMessage(addServerMutation.error)
    : serverActionMutation.error
      ? `${serverActionMutation.variables?.server.name ?? 'MCP 服务'}：${errorMessage(serverActionMutation.error)}`
      : '';

  const handleAdd = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const credential =
      headerName.trim() && credentialValue
        ? { headerName: headerName.trim(), value: credentialValue }
        : undefined;
    addServerMutation.mutate({
      name: name.trim(),
      url: url.trim(),
      ...(credential ? { credential } : {}),
    });
  };

  const runServerAction = (server: McpServer, action: ServerAction['action']) => {
    serverActionMutation.mutate({ server, action });
  };

  return (
    <div className={styles.page}>
      {mutationError && (
        <div className={styles.error} role="alert">
          {mutationError}
        </div>
      )}

      <section className={styles.panel} aria-labelledby="mcp-add-heading">
        <h2 id="mcp-add-heading" className={styles.sectionTitle}>
          添加 MCP 服务
        </h2>
        <form className={styles.form} onSubmit={handleAdd}>
          <label className={styles.field}>
            <span>名称</span>
            <input
              value={name}
              onChange={(event) => setName(event.target.value)}
              required
              maxLength={32}
            />
          </label>
          <label className={styles.field}>
            <span>服务 URL</span>
            <input
              type="url"
              value={url}
              onChange={(event) => setUrl(event.target.value)}
              required
              placeholder="https://example.com/mcp"
            />
          </label>
          <fieldset className={styles.credentialFieldset}>
            <legend>可选请求凭据</legend>
            <label className={styles.field}>
              <span>请求头名称</span>
              <input
                autoComplete="off"
                value={headerName}
                onChange={(event) => setHeaderName(event.target.value)}
                placeholder="Authorization"
              />
            </label>
            <label className={styles.field}>
              <span>请求头值</span>
              <input
                type="password"
                autoComplete="new-password"
                value={credentialValue}
                onChange={(event) => setCredentialValue(event.target.value)}
              />
            </label>
            <p className={styles.helpText}>凭据仅在添加时提交，不会在列表中回显。</p>
          </fieldset>
          <div className={styles.formActions}>
            <button
              type="submit"
              className={styles.primaryButton}
              disabled={
                addServerMutation.isPending ||
                !name.trim() ||
                !url.trim() ||
                !!headerName.trim() !== !!credentialValue
              }
            >
              {addServerMutation.isPending ? '添加中…' : '添加服务'}
            </button>
          </div>
        </form>
      </section>

      <section className={styles.listSection} aria-labelledby="mcp-list-heading">
        <div className={styles.sectionHeading}>
          <h2 id="mcp-list-heading" className={styles.sectionTitle}>
            已登记服务
          </h2>
          <button
            type="button"
            className={styles.secondaryButton}
            onClick={() => void serversQuery.refetch()}
            disabled={serversQuery.isFetching}
          >
            刷新
          </button>
        </div>
        {serversQuery.isPending ? (
          <p className={styles.notice} role="status">
            正在加载 MCP 服务…
          </p>
        ) : serversQuery.isError ? (
          <div className={styles.error} role="alert">
            <span>加载 MCP 服务失败：{errorMessage(serversQuery.error)}</span>
            <button
              type="button"
              className={styles.secondaryButton}
              onClick={() => void serversQuery.refetch()}
            >
              重试
            </button>
          </div>
        ) : servers.length === 0 ? (
          <p className={styles.notice}>还没有登记 MCP 服务。</p>
        ) : (
          <ul className={styles.serverList}>
            {servers.map((server) => (
              <li key={server.id} className={styles.serverCard}>
                <div className={styles.serverHeader}>
                  <div className={styles.serverIdentity}>
                    <h3 className={styles.serverName}>{server.name}</h3>
                    <code className={styles.serverUrl}>{server.url}</code>
                  </div>
                  <span className={`${styles.status} ${styles[`status_${server.status}`]}`}>
                    {STATUS_LABELS[server.status]}
                  </span>
                </div>
                {server.pendingRestart && (
                  <p className={styles.pendingNote}>
                    {server.status === 'disabled_pending_restart'
                      ? '当前运行中的工具仍可调用；服务重启后才会卸载。'
                      : '变更将在服务重启后生效。'}
                  </p>
                )}
                <p className={styles.helpText}>
                  凭据配置：{server.credentialConfigured ? '已配置' : '未配置'}；状态：
                  {CREDENTIAL_STATUS_LABELS[server.credentialStatus]}
                </p>
                {server.discoveredSha256 && (
                  <p className={styles.fingerprint}>
                    当前发现摘要：<code>{server.discoveredSha256}</code>
                  </p>
                )}
                {server.approvedSha256 && (
                  <p className={styles.fingerprint}>
                    已批准工具摘要：<code>{server.approvedSha256}</code>
                  </p>
                )}
                <details className={styles.toolsDetails}>
                  <summary>工具（{server.tools.length}）</summary>
                  {server.tools.length ? (
                    <ul className={styles.toolList}>
                      {server.tools.map((tool) => (
                        <li key={tool.name}>
                          <strong>{tool.name}</strong>
                          {tool.description && <p>{tool.description}</p>}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className={styles.helpText}>尚未发现工具。</p>
                  )}
                </details>
                <div className={styles.serverActions}>
                  {server.status !== 'disabled' && server.status !== 'disabled_pending_restart' && (
                    <>
                      <button
                        type="button"
                        className={styles.secondaryButton}
                        onClick={() => runServerAction(server, 'discover')}
                        disabled={serverActionMutation.isPending}
                      >
                        {serverActionMutation.isPending &&
                        serverActionMutation.variables?.server.id === server.id
                          ? '处理中…'
                          : '发现工具'}
                      </button>
                      <button
                        type="button"
                        className={styles.secondaryButton}
                        onClick={() => runServerAction(server, 'approve')}
                        disabled={serverActionMutation.isPending}
                      >
                        批准当前工具
                      </button>
                    </>
                  )}
                  {confirmDeleteId === server.id ? (
                    <span className={styles.confirmGroup}>
                      <span>确认删除“{server.name}”？</span>
                      <button
                        type="button"
                        className={styles.dangerButton}
                        onClick={() => runServerAction(server, 'delete')}
                        disabled={serverActionMutation.isPending}
                      >
                        确认删除
                      </button>
                      <button
                        type="button"
                        className={styles.secondaryButton}
                        onClick={() => setConfirmDeleteId(null)}
                        disabled={serverActionMutation.isPending}
                      >
                        取消
                      </button>
                    </span>
                  ) : (
                    <button
                      type="button"
                      className={styles.dangerButton}
                      onClick={() => setConfirmDeleteId(server.id)}
                      disabled={serverActionMutation.isPending}
                    >
                      删除
                    </button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
