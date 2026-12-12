import { useState } from 'react';
import { useMutation, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import { Link, NavLink, Outlet, useLocation, useSearchParams } from 'react-router-dom';
import { adminApi } from '../api/admin.js';
import { ApiError, apiClient } from '@/shared/api/client.js';
import { useAdminOverview } from '../hooks/useAdminOverview.js';
import { useConfigDraft } from '../hooks/useConfigDraft.js';
import type { AdminConfig, AdminConfigDraft, AdminPageId, E2EAttentionResponse } from '../types.js';
import { CallUsagePage } from './CallUsagePage.js';
import { McpManagementPage } from './McpManagementPage.js';
import { ProviderManagementPage } from './ProviderManagementPage.js';
import { formatDateTime } from '@/shared/lib/date.js';
import {
  addBackupRoute,
  availableModelRoutes,
  moveBackupRoute,
  removeBackupRoute,
  splitModelRoute,
} from '../lib/config-editors.js';
import styles from './AdminPages.module.css';

const NAV_ITEMS: Array<{ to: string; label: string; search?: string; external?: boolean }> = [
  { to: '/overview', label: '总览' },
  { to: '/providers', label: '供应商与模型' },
  { to: '/routing', label: '模型路由' },
  { to: '/calls', label: '调用与 Token' },
  { to: '/settings', search: '?tab=config', label: '配置管理' },
  { to: '/settings', search: '?tab=mcp', label: 'MCP 管理' },
  { to: '/chat', label: 'Chat' },
  { to: '/ai-e2e/', label: 'E2E 工作台', external: true },
];

const PAGE_COPY: Record<AdminPageId, { title: string; description: string }> = {
  overview: { title: '运行总览', description: '查看 AI 服务状态、线路异常与待处理事项。' },
  providers: { title: '供应商与模型', description: '管理模型上游、凭据状态和可用能力。' },
  routing: { title: '模型路由', description: '为决策和视觉任务配置主线路与备用线路。' },
  calls: { title: '调用与 Token', description: '按调用来源查看实际模型、失败原因和 Token 用量。' },
  settings: { title: '管理设置', description: '维护配置版本、模型参数和远端工具连接。' },
};

export function AdminLayout() {
  const location = useLocation();
  const activePage = NAV_ITEMS.find(
    (item) =>
      !item.external &&
      location.pathname === item.to &&
      (!item.search || location.search === item.search)
  );

  return (
    <div className={styles.shell}>
      <aside className={styles.sidebar}>
        <NavLink className={styles.brand} to="/overview" aria-label="Nebula 管理后台首页">
          <span className={styles.brandMark}>N</span>
          <span>
            <strong>Nebula Link</strong>
            <small>管理控制台</small>
          </span>
        </NavLink>
        <nav className={styles.nav} aria-label="管理后台">
          <div className={styles.navLabel}>管理</div>
          {NAV_ITEMS.filter((item) => !item.external && item.to !== '/chat').map((item) => (
            <Link
              key={`${item.to}${item.search ?? ''}`}
              to={{ pathname: item.to, search: item.search ?? '' }}
              className={`${styles.navItem} ${activePage === item ? styles.navActive : ''}`}
              aria-current={activePage === item ? 'page' : undefined}
            >
              {item.label}
            </Link>
          ))}
          <div className={styles.navLabel}>工作区</div>
          {NAV_ITEMS.filter((item) => item.external || item.to === '/chat').map((item) =>
            item.external ? (
              <a key={item.to} className={styles.navItem} href={item.to}>
                {item.label}
              </a>
            ) : (
              <NavLink
                key={item.to}
                to={item.to}
                className={({ isActive }) =>
                  `${styles.navItem} ${isActive ? styles.navActive : ''}`
                }
              >
                {item.label}
              </NavLink>
            )
          )}
        </nav>
        <div className={styles.sidebarFooter}>
          <span className={styles.liveDot} />
          本机运行
        </div>
      </aside>

      <main className={styles.main}>
        <header className={styles.topbar}>
          <div className={styles.breadcrumb}>
            控制台 <span>/</span> {activePage?.label ?? '总览'}
          </div>
          <NavLink to="/" className={styles.debugLink}>
            浏览器调试
          </NavLink>
        </header>
        <div className={styles.content}>
          <Outlet />
        </div>
      </main>
    </div>
  );
}

export function AdminPage({ page }: { page: AdminPageId }) {
  const copy = PAGE_COPY[page];
  return (
    <>
      <div className={styles.pageHeading}>
        <div>
          <div className={styles.eyebrow}>NEBULA LINK EVO</div>
          <h1>{copy.title}</h1>
          <p>{copy.description}</p>
        </div>
      </div>
      {page === 'overview' && <OverviewPage />}
      {page === 'providers' && <ProviderManagementPage />}
      {page === 'routing' && <RoutingPage />}
      {page === 'calls' && <CallUsagePage />}
      {page === 'settings' && <SettingsPage />}
    </>
  );
}

function OverviewPage() {
  const ai = useAdminOverview();
  const proxy = useQuery({
    queryKey: ['admin', 'service-health', 'proxy'],
    queryFn: () =>
      apiClient.get<{ status: string; services: { playwright: string } }>('/api/v1/health'),
    retry: 1,
  });
  const e2e = useQuery({
    queryKey: ['admin', 'service-health', 'e2e'],
    queryFn: () =>
      apiClient.get<{ data: { service: string; serviceVersion: string; generatedAt: string } }>(
        '/api/v1/capabilities'
      ),
    retry: 1,
  });
  const attention = useQuery({
    queryKey: ['admin', 'e2e', 'attention', 6],
    queryFn: () => adminApi.attention({ limit: '6', offset: '0' }),
  });
  const refreshing = [ai, proxy, e2e, attention].some((query) => query.isRefetching);
  const recovery = useMutation({ mutationFn: adminApi.recoverDeployment });
  const [recoveryMessage, setRecoveryMessage] = useState('');
  const data = ai.data;
  const refreshAll = () => {
    void ai.refetch();
    void proxy.refetch();
    void e2e.refetch();
    void attention.refetch();
  };

  return (
    <div className={styles.pageStack}>
      {data?.migrationStatus.status === 'repair_required' && (
        <section className={styles.warningBanner}>
          <strong>模型配置待修复</strong>
          <span>
            {data.migrationStatus.error || '尚无可用的配置版本。请在配置管理中创建或导入草稿。'}
          </span>
          <NavLink to="/settings?tab=config">打开配置管理</NavLink>
        </section>
      )}
      {data?.deploymentRecoveryRequired && (
        <section className={styles.warningBanner}>
          <strong>部署配置快照需要恢复</strong>
          <span>部署快照无法解密。恢复会从本机启动配置重建工具连接，之后需重启服务。</span>
          <button
            type="button"
            className={styles.secondaryButton}
            disabled={recovery.isPending}
            onClick={() => {
              if (!window.confirm('从本机启动配置重建部署快照？完成后需重启服务。')) return;
              void recovery
                .mutateAsync()
                .then((result) =>
                  setRecoveryMessage(
                    result.restartRequired
                      ? '恢复完成；请重启服务后再使用工具连接。'
                      : '部署快照恢复完成。'
                  )
                )
                .catch((error) => setRecoveryMessage(getErrorMessage(error)));
            }}
          >
            {recovery.isPending ? '正在恢复…' : '从本机配置恢复'}
          </button>
          {recoveryMessage && <span role="status">{recoveryMessage}</span>}
        </section>
      )}
      <section className={styles.panel}>
        <div className={styles.panelHeading}>
          <div>
            <h2>服务状态</h2>
            <p>各服务独立读取，单个服务不可用时仍可访问其他工作区。</p>
          </div>
          <button
            className={styles.ghostButton}
            type="button"
            onClick={refreshAll}
            disabled={refreshing}
          >
            {refreshing ? '刷新中…' : '刷新状态'}
          </button>
        </div>
        <div className={styles.serviceStatusGrid}>
          <ServiceStatusCard
            title="AI 模型网关"
            pending={ai.isPending}
            error={ai.error}
            degraded={Boolean(data && data.status !== 'ready')}
            status={
              data
                ? data.status === 'ready'
                  ? '运行正常'
                  : data.status === 'runtime_unavailable'
                    ? '运行时不可用'
                    : '配置待修复'
                : undefined
            }
            detail={
              data?.activeRevision
                ? `生效版本 ${data.activeRevision.id}`
                : data?.migrationStatus.sourceFile
                  ? `等待导入 ${data.migrationStatus.sourceFile}`
                  : undefined
            }
            onRetry={() => void ai.refetch()}
          />
          <ServiceStatusCard
            title="浏览器代理"
            pending={proxy.isPending}
            error={proxy.error}
            degraded={Boolean(
              proxy.data &&
              (proxy.data.status !== 'healthy' || proxy.data.services.playwright !== 'ok')
            )}
            status={
              proxy.data?.status === 'healthy'
                ? proxy.data.services.playwright === 'ok'
                  ? '服务在线'
                  : '服务在线，浏览器引擎异常'
                : proxy.data?.status
            }
            detail={proxy.data ? `浏览器引擎：${proxy.data.services.playwright}` : undefined}
            onRetry={() => void proxy.refetch()}
          />
          <ServiceStatusCard
            title="E2E 工作台"
            pending={e2e.isPending}
            error={e2e.error}
            status={e2e.data?.data.service === 'ai-e2e' ? '运行正常' : e2e.data?.data.service}
            detail={e2e.data ? `服务版本 ${e2e.data.data.serviceVersion}` : undefined}
            onRetry={() => void e2e.refetch()}
          />
        </div>
        <div className={styles.summaryGrid}>
          <SummaryCard
            label="供应商"
            value={ai.isPending ? '读取中…' : ai.error ? '不可用' : data?.providerCount}
          />
          <SummaryCard
            label="模型"
            value={ai.isPending ? '读取中…' : ai.error ? '不可用' : data?.modelCount}
          />
          <SummaryCard
            label="待处理事项"
            value={
              attention.isPending
                ? '读取中…'
                : attention.error
                  ? '不可用'
                  : attention.data?.data.total
            }
          />
          <SummaryCard
            label="累计调用尝试"
            value={
              ai.isPending ? '读取中…' : ai.error ? '不可用' : data?.usageSummary.totalRequests
            }
          />
          <SummaryCard
            label="输入 / 输出 Token"
            value={
              ai.isPending
                ? '读取中…'
                : ai.error
                  ? '不可用'
                  : data
                    ? `${formatTokens(data.usageSummary.usage.inputTokens)} / ${formatTokens(data.usageSummary.usage.outputTokens)}`
                    : undefined
            }
          />
        </div>
        {ai.error && (
          <div className={styles.tableStateError}>
            AI 网关信息暂时不可用。<button onClick={() => void ai.refetch()}>重试</button>
          </div>
        )}
        {ai.data?.status === 'runtime_unavailable' && (
          <div className={styles.warningBanner}>
            AI 配置已保存，但运行时尚未就绪；可继续管理配置或查看 E2E 工作台。
          </div>
        )}
      </section>
      <AttentionList query={attention} />
      <div className={styles.quickLinks}>
        <NavLink to="/providers">
          管理供应商 <span aria-hidden="true">→</span>
        </NavLink>
        <NavLink to="/calls">
          查看调用记录 <span aria-hidden="true">→</span>
        </NavLink>
        <NavLink to="/settings">
          配置模型和工具 <span aria-hidden="true">→</span>
        </NavLink>
      </div>
    </div>
  );
}

function ServiceStatusCard({
  title,
  pending,
  error,
  degraded = false,
  status,
  detail,
  onRetry,
}: {
  title: string;
  pending: boolean;
  error: unknown;
  degraded?: boolean;
  status?: string;
  detail?: string;
  onRetry: () => void;
}) {
  return (
    <article className={styles.serviceStatusCard}>
      <div>
        <strong>{title}</strong>
        <span
          className={
            pending
              ? styles.neutralPill
              : error || degraded
                ? styles.warningPill
                : styles.statusPill
          }
        >
          {pending ? '读取中…' : error ? '无法连接' : (status ?? '未知')}
        </span>
      </div>
      {detail && <small>{detail}</small>}
      {Boolean(error) && (
        <button type="button" className={styles.ghostButton} onClick={onRetry}>
          重试
        </button>
      )}
    </article>
  );
}

function AttentionList({ query }: { query: UseQueryResult<E2EAttentionResponse> }) {
  if (query.isPending)
    return (
      <section className={styles.panel}>
        <div className={styles.panelHeading}>
          <h2>待处理</h2>
        </div>
        <div className={styles.tableState}>正在加载事项…</div>
      </section>
    );
  if (query.error)
    return (
      <section className={styles.panel}>
        <div className={styles.panelHeading}>
          <h2>待处理</h2>
        </div>
        <div className={styles.tableStateError}>
          待处理事项暂时无法获取 <button onClick={() => void query.refetch()}>重试</button>
        </div>
      </section>
    );
  const { items, total } = query.data.data;
  return (
    <section className={styles.panel}>
      <div className={styles.panelHeading}>
        <div>
          <h2>待处理</h2>
          <p>
            {total ? `共 ${total} 项需要查看` : '跨项目运行失败与待决策事项'}
            {total > items.length && `，显示最近 ${items.length} 项`}
          </p>
        </div>
        <NavLink to="/calls" className={styles.textLink}>
          模型调用记录 →
        </NavLink>
      </div>
      {items.length === 0 ? (
        <EmptyState title="目前没有待处理事项" detail="新的失败运行和人工决策会显示在这里。" />
      ) : (
        <div className={styles.attentionList}>
          {items.map((item) => (
            <article
              className={styles.attentionRow}
              key={`${item.kind}:${item.decisionId ?? item.contextId}`}
            >
              <span
                className={
                  item.kind === 'open_decision' ? styles.decisionMarker : styles.failedMarker
                }
              />
              <div className={styles.attentionContent}>
                <div className={styles.attentionTitle}>{item.question ?? item.title}</div>
                <div className={styles.attentionMeta}>
                  {item.projectName} · {item.kind === 'open_decision' ? '等待决策' : '运行失败'} ·{' '}
                  {formatDateTime(item.createdAt)}
                </div>
              </div>
              <div className={styles.attentionActions}>
                <a href={item.modelCallsUrl} className={styles.textLink}>
                  查看模型调用
                </a>
                <a href={item.workspaceUrl} className={styles.secondaryButton}>
                  {item.kind === 'open_decision' ? '处理决策' : '查看证据'}
                </a>
              </div>
            </article>
          ))}
        </div>
      )}
    </section>
  );
}

function RoutingPage() {
  const { data, isPending, error, refetch } = useConfigDraft();
  const activeQuery = useQuery({
    queryKey: ['admin', 'config', 'active'],
    queryFn: adminApi.getActive,
  });
  const active = activeQuery.data;
  const draft = data ?? null;
  if (isPending || activeQuery.isPending) return <SectionState title="正在加载模型配置" />;
  if (error || activeQuery.error)
    return (
      <SectionState
        title="模型配置加载失败"
        detail="请检查管理服务后重试。"
        onRetry={() => {
          void refetch();
          void activeQuery.refetch();
        }}
      />
    );
  const config = draft?.config ?? active?.config;
  const routes = draft?.routes ?? active?.routes;
  if (!config || !routes)
    return (
      <SectionState
        title="还没有已发布配置"
        detail="先在工具连接页面导入或建立配置，再发布第一个版本。"
      />
    );
  return (
    <div className={styles.pageStack}>
      <section className={styles.panel}>
        <div className={styles.panelHeading}>
          <div>
            <h2>{draft ? '待发布路由草稿' : '当前生效路由'}</h2>
            <p>
              {active?.revision
                ? `当前生效版本 ${active.revision.id} · ${formatDateTime(active.revision.createdAt)}`
                : '还没有已发布版本'}
            </p>
          </div>
          <NavLink className={styles.primaryButton} to="/settings?tab=config">
            配置模型
          </NavLink>
        </div>
        <div className={styles.routeGrid}>
          <RouteCard
            label="决策模型"
            value={config.defaults.decision}
            candidates={routes.decision}
          />
          <RouteCard label="视觉模型" value={config.defaults.vision} candidates={routes.vision} />
        </div>
      </section>
      <section className={styles.panel}>
        <div className={styles.panelHeading}>
          <div>
            <h2>运行参数</h2>
            <p>新会话和新任务从当前已发布配置读取。</p>
          </div>
        </div>
        <div className={styles.settingsGrid}>
          <SettingValue label="单步超时" value={config.settings.timeout} suffix="毫秒" />
          <SettingValue label="最大重试" value={config.settings.maxRetries} suffix="次" />
          <SettingValue label="最大输出 Token" value={config.settings.maxTokens} />
          <SettingValue
            label="上下文长度"
            value={config.settings.contextWindowTokens}
            suffix="Token"
          />
        </div>
      </section>
    </div>
  );
}

function SettingsPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const tab = searchParams.get('tab') === 'mcp' ? 'mcp' : 'config';
  const setTab = (next: 'config' | 'mcp') => setSearchParams({ tab: next });
  return (
    <div className={styles.pageStack}>
      <div className={styles.sectionTabs} role="tablist" aria-label="系统设置">
        <button
          role="tab"
          aria-selected={tab === 'config'}
          className={tab === 'config' ? styles.selectedTab : ''}
          onClick={() => setTab('config')}
        >
          配置管理
        </button>
        <button
          role="tab"
          aria-selected={tab === 'mcp'}
          className={tab === 'mcp' ? styles.selectedTab : ''}
          onClick={() => setTab('mcp')}
        >
          远端 MCP
        </button>
      </div>
      {tab === 'config' ? <ConfigManagement /> : <McpManagementPage />}
    </div>
  );
}

function ConfigManagement() {
  const queryClient = useQueryClient();
  const {
    data: active,
    isPending: activePending,
    error: activeError,
    refetch: refetchActive,
  } = useQuery({ queryKey: ['admin', 'config', 'active'], queryFn: adminApi.getActive });
  const {
    data: draftData,
    isPending: draftPending,
    error: draftError,
    refetch: refetchDraft,
  } = useConfigDraft();
  const history = useQuery({ queryKey: ['admin', 'config', 'history'], queryFn: adminApi.history });
  const [message, setMessage] = useState('');
  const [conflict, setConflict] = useState(false);
  const [localDraft, setLocalDraft] = useState<AdminConfigDraft | null>(null);
  const draft = localDraft ?? draftData ?? null;
  const draftDirty = localDraft !== null;
  const [validation, setValidation] = useState<{
    valid: boolean;
    errors: string[];
    warnings: string[];
  } | null>(null);
  const [importText, setImportText] = useState('');
  const create = useMutation({
    mutationFn: () => adminApi.createDraft(active?.revision?.id),
    onSuccess: (result) => {
      setConflict(false);
      queryClient.setQueryData(['admin', 'config', 'draft'], result);
      setLocalDraft(null);
      setMessage('已创建配置草稿。');
    },
  });
  const save = useMutation({
    mutationFn: (value: AdminConfigDraft) => adminApi.saveDraft(value),
    onSuccess: (result) => {
      setConflict(false);
      queryClient.setQueryData(['admin', 'config', 'draft'], result);
      setLocalDraft(null);
      setValidation(null);
      setMessage('草稿已保存。');
    },
    onError: (error) => {
      setConflict(error instanceof ApiError && error.status === 409);
      setMessage(getErrorMessage(error));
    },
  });
  const validate = useMutation({
    mutationFn: () => {
      if (!draft) throw new Error('请先创建草稿');
      if (draftDirty) throw new Error('先保存草稿，再执行校验');
      return adminApi.validateDraft(draft.id);
    },
    onSuccess: (result) => setValidation(result),
  });
  const publish = useMutation({
    mutationFn: async () => {
      if (!draft) throw new Error('请先创建草稿');
      if (draftDirty) throw new Error('先保存草稿，再发布配置');
      if (!validation?.valid) throw new Error('请先验证当前草稿');
      const result = await adminApi.publishDraft(draft, active?.revision?.id ?? null);
      return result;
    },
    onSuccess: async () => {
      setConflict(false);
      setMessage('配置已发布，新会话和新任务将使用当前版本。');
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['admin', 'config'] }),
        queryClient.invalidateQueries({ queryKey: ['admin', 'overview'] }),
      ]);
    },
    onError: (error) => {
      setConflict(error instanceof ApiError && error.status === 409);
      setMessage(getErrorMessage(error));
    },
  });
  const rollback = useMutation({
    mutationFn: (revisionId: number) => adminApi.rollback(revisionId, active?.revision?.id ?? null),
    onSuccess: async () => {
      setConflict(false);
      setMessage('已从历史版本创建新配置版本。');
      setLocalDraft(null);
      setValidation(null);
      await queryClient.invalidateQueries({ queryKey: ['admin'] });
    },
    onError: (error) => {
      setConflict(error instanceof ApiError && error.status === 409);
      setMessage(getErrorMessage(error));
    },
  });
  const importConfig = useMutation({
    mutationFn: () => adminApi.importConfig(importText),
    onSuccess: (result) => {
      setConflict(false);
      queryClient.setQueryData(['admin', 'config', 'draft'], result);
      setLocalDraft(null);
      setValidation(null);
      setImportText('');
      setMessage('配置已导入为草稿。');
    },
  });
  const exportConfig = useMutation({
    mutationFn: () => adminApi.exportConfig(active?.revision?.id),
    onSuccess: (result) => {
      const url = URL.createObjectURL(
        new Blob([JSON.stringify(result, null, 2)], { type: 'application/json' })
      );
      const link = document.createElement('a');
      link.href = url;
      link.download = 'nebula-ai-config-redacted.json';
      link.click();
      URL.revokeObjectURL(url);
    },
  });

  if (activePending || draftPending) return <SectionState title="正在加载配置版本" />;
  if (activeError || draftError)
    return (
      <SectionState
        title="配置管理暂时不可用"
        detail="请检查服务后重试。当前页面没有保存或改写配置。"
        onRetry={() => {
          void refetchActive();
          void refetchDraft();
        }}
      />
    );

  function updateConfig(
    mutator: (
      config: AdminConfig,
      routes: AdminConfigDraft['routes']
    ) => { config: AdminConfig; routes: AdminConfigDraft['routes'] }
  ) {
    if (!draft) return;
    setLocalDraft({ ...draft, ...mutator(draft.config, draft.routes) });
    setValidation(null);
  }
  async function reloadServerConfig() {
    const [latestDraft, latestActive] = await Promise.all([refetchDraft(), refetchActive()]);
    const currentDraft = latestDraft.data ?? null;
    queryClient.setQueryData(['admin', 'config', 'draft'], currentDraft);
    setLocalDraft(null);
    setValidation(null);
    setConflict(false);
    setMessage(
      `已重新加载后台版本${latestActive.data?.revision ? `（生效版本 ${latestActive.data.revision.id}）` : ''}。`
    );
  }
  const decisionModelOptions = draft ? availableModelRoutes(draft.config, 'decision') : [];
  const visionModelOptions = draft ? availableModelRoutes(draft.config, 'vision') : [];

  return (
    <div className={styles.pageStack}>
      {message && (
        <div className={styles.inlineNotice} role="status">
          {message}
          {conflict && (
            <button
              type="button"
              className={styles.ghostButton}
              onClick={() => void reloadServerConfig()}
            >
              放弃本地改动并重新加载
            </button>
          )}
        </div>
      )}
      <section className={styles.panel}>
        <div className={styles.panelHeading}>
          <div>
            <h2>配置版本</h2>
            <p>所有编辑先保存为草稿，通过校验后再发布。</p>
          </div>
          {active?.revision && (
            <span className={styles.statusPill}>生效版本 {active.revision.id}</span>
          )}
        </div>
        {draft ? (
          <>
            <div className={styles.revisionMeta}>
              草稿 #{draft.id} · 更新于 {formatDateTime(draft.updatedAt)} · 基于版本{' '}
              {draft.baseRevisionId ?? '未发布'}
            </div>
            <fieldset className={styles.configFieldset} disabled={save.isPending}>
              <div className={styles.formGrid}>
                <label className={styles.field}>
                  <span>默认决策模型</span>
                  <select
                    value={draft.config.defaults.decision}
                    onChange={(event) =>
                      updateConfig((config) => ({
                        config: {
                          ...config,
                          defaults: { ...config.defaults, decision: event.target.value },
                        },
                        routes: {
                          ...draft.routes,
                          decision: [
                            event.target.value,
                            ...draft.routes.decision.filter(
                              (route) => route !== event.target.value
                            ),
                          ],
                        },
                      }))
                    }
                  >
                    <option value="">请选择模型</option>
                    {decisionModelOptions.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className={styles.field}>
                  <span>默认视觉模型</span>
                  <select
                    value={draft.config.defaults.vision ?? ''}
                    onChange={(event) =>
                      updateConfig((config) => ({
                        config: {
                          ...config,
                          defaults: { ...config.defaults, vision: event.target.value || undefined },
                        },
                        routes: {
                          ...draft.routes,
                          vision: event.target.value
                            ? [
                                event.target.value,
                                ...draft.routes.vision.filter(
                                  (route) => route !== event.target.value
                                ),
                              ]
                            : [],
                        },
                      }))
                    }
                  >
                    <option value="">未设置</option>
                    {visionModelOptions.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </label>
                {(
                  [
                    'timeout',
                    'maxRetries',
                    'maxTokens',
                    'contextWindowTokens',
                    'temperature',
                  ] as const
                ).map((key) => (
                  <label className={styles.field} key={key}>
                    <span>{settingLabel(key)}</span>
                    <input
                      type="number"
                      value={draft.config.settings[key] ?? ''}
                      onChange={(event) =>
                        updateConfig((config) => ({
                          config: {
                            ...config,
                            settings: { ...config.settings, [key]: event.target.value },
                          },
                          routes: draft.routes,
                        }))
                      }
                    />
                  </label>
                ))}
              </div>
              <div className={styles.panelSubheading}>
                <strong>备用线路</strong>
                <span>遇到临时上游故障时按顺序使用。</span>
              </div>
              {(['decision', 'vision'] as const).map((role) => (
                <RouteCandidateEditor
                  key={role}
                  role={role}
                  routes={draft.routes}
                  options={role === 'decision' ? decisionModelOptions : visionModelOptions}
                  onChange={(routes) => updateConfig((config) => ({ config, routes }))}
                />
              ))}
            </fieldset>
            {draftDirty && (
              <p className={styles.warningText}>草稿有未保存改动。保存后才能校验和发布。</p>
            )}
            <div className={styles.formActions}>
              <button
                className={styles.secondaryButton}
                onClick={() =>
                  void save.mutateAsync(draft).catch((error) => setMessage(getErrorMessage(error)))
                }
                disabled={!draftDirty || save.isPending}
              >
                {save.isPending ? '保存中…' : '保存草稿'}
              </button>
              <button
                className={styles.secondaryButton}
                onClick={() =>
                  void validate.mutateAsync().catch((error) => setMessage(getErrorMessage(error)))
                }
                disabled={draftDirty || validate.isPending}
              >
                {validate.isPending ? '校验中…' : '校验配置'}
              </button>
              <button
                className={styles.primaryButton}
                onClick={() =>
                  void publish.mutateAsync().catch((error) => setMessage(getErrorMessage(error)))
                }
                disabled={!validation?.valid || draftDirty || publish.isPending}
              >
                {publish.isPending ? '发布中…' : '发布版本'}
              </button>
            </div>
            {validation && <ValidationResult result={validation} />}
          </>
        ) : (
          <div className={styles.emptyState}>
            <strong>目前没有配置草稿</strong>
            <span>从已生效版本复制，或导入现有 JSON 为新草稿。</span>
            <button
              className={styles.primaryButton}
              onClick={() =>
                void create.mutateAsync().catch((error) => setMessage(getErrorMessage(error)))
              }
              disabled={create.isPending}
            >
              {create.isPending ? '创建中…' : '从当前版本创建草稿'}
            </button>
          </div>
        )}
      </section>

      <section className={styles.panel}>
        <div className={styles.panelHeading}>
          <div>
            <h2>导入与导出</h2>
            <p>导入创建草稿；导出配置会移除凭据。</p>
          </div>
          <button
            className={styles.secondaryButton}
            onClick={() =>
              void exportConfig.mutateAsync().catch((error) => setMessage(getErrorMessage(error)))
            }
            disabled={exportConfig.isPending}
          >
            {exportConfig.isPending ? '准备中…' : '导出脱敏配置'}
          </button>
        </div>
        <form
          className={styles.importForm}
          onSubmit={(event) => {
            event.preventDefault();
            void importConfig.mutateAsync().catch((error) => setMessage(getErrorMessage(error)));
          }}
        >
          <label className={styles.field}>
            <span>导入配置 JSON</span>
            <textarea
              rows={6}
              value={importText}
              onChange={(event) => setImportText(event.target.value)}
              placeholder="粘贴 config.json 内容"
            />
          </label>
          <button
            className={styles.secondaryButton}
            type="submit"
            disabled={!importText || importConfig.isPending}
          >
            {importConfig.isPending ? '导入中…' : '导入为草稿'}
          </button>
        </form>
      </section>

      <section className={styles.panel}>
        <div className={styles.panelHeading}>
          <div>
            <h2>版本历史</h2>
            <p>回滚会基于旧版新建并发布一条版本。</p>
          </div>
        </div>
        {history.isPending ? (
          <div className={styles.tableState}>正在读取版本历史…</div>
        ) : history.error ? (
          <div className={styles.tableStateError}>
            版本历史加载失败 <button onClick={() => void history.refetch()}>重试</button>
          </div>
        ) : history.data.revisions.length === 0 ? (
          <EmptyState title="还没有配置历史" detail="发布后的版本会记录在这里。" />
        ) : (
          history.data.revisions.map((revision) => (
            <div className={styles.historyRow} key={revision.id}>
              <div>
                <strong>版本 {revision.id}</strong>
                <span>
                  {formatDateTime(revision.createdAt)} · {revision.source}
                </span>
              </div>
              {active?.revision?.id === revision.id ? (
                <span className={styles.statusPill}>当前生效</span>
              ) : (
                <button
                  className={styles.ghostButton}
                  disabled={rollback.isPending}
                  onClick={() => {
                    if (
                      window.confirm(
                        `回滚到版本 ${revision.id}？这会新建一个配置版本。${draftDirty ? '本页未保存的编辑将被丢弃。' : ''}`
                      )
                    )
                      void rollback
                        .mutateAsync(revision.id)
                        .catch((error) => setMessage(getErrorMessage(error)));
                  }}
                >
                  回滚此版本
                </button>
              )}
            </div>
          ))
        )}
      </section>
    </div>
  );
}

function ValidationResult({
  result,
}: {
  result: { valid: boolean; errors: string[]; warnings: string[] };
}) {
  return (
    <div className={result.valid ? styles.validationOk : styles.validationError} role="status">
      <strong>{result.valid ? '校验通过' : `发现 ${result.errors.length} 个问题`}</strong>
      {[...result.errors, ...result.warnings].map((item, index) => (
        <span key={`${index}-${item}`}>{item}</span>
      ))}
    </div>
  );
}

function RouteCard({
  label,
  value,
  candidates,
}: {
  label: string;
  value?: string;
  candidates: string[];
}) {
  const route = value ? splitModelRoute(value) : null;
  return (
    <div className={styles.routeCard}>
      <span>{label}</span>
      <strong>{route?.modelId || '未设置'}</strong>
      <small>{route?.providerId || '等待配置'}</small>
      <div className={styles.candidateList}>
        {candidates.slice(1).length ? (
          candidates.slice(1).map((candidate, index) => (
            <span key={candidate}>
              {index + 1}. {candidate}
            </span>
          ))
        ) : (
          <span>没有备用线路</span>
        )}
      </div>
    </div>
  );
}

function RouteCandidateEditor({
  role,
  routes,
  options,
  onChange,
}: {
  role: 'decision' | 'vision';
  routes: AdminConfigDraft['routes'];
  options: Array<{ value: string; label: string }>;
  onChange: (routes: AdminConfigDraft['routes']) => void;
}) {
  const [selected, setSelected] = useState('');
  const current = routes[role];
  const available = options.filter((option) => !current.includes(option.value));
  return (
    <div className={styles.routeCandidateEditor}>
      <div className={styles.routeCandidateHeader}>
        <strong>{role === 'decision' ? '决策备用线路' : '视觉备用线路'}</strong>
        <span>
          {role === 'vision'
            ? '首位模型用于该版本视觉；工具开始执行后，同一任务不会切换模型。'
            : '选项只包含具备对应能力的模型；顺序就是故障切换顺序。'}
        </span>
      </div>
      {current.slice(1).map((route, index) => (
        <div className={styles.routeCandidateRow} key={`${role}-${route}`}>
          <span>{index + 1}</span>
          <strong>{options.find((option) => option.value === route)?.label ?? route}</strong>
          <button
            type="button"
            className={styles.ghostButton}
            aria-label={`上移 ${route}`}
            disabled={index === 0}
            onClick={() => onChange(moveBackupRoute(routes, role, index, -1))}
          >
            上移
          </button>
          <button
            type="button"
            className={styles.ghostButton}
            aria-label={`下移 ${route}`}
            disabled={index === current.length - 2}
            onClick={() => onChange(moveBackupRoute(routes, role, index, 1))}
          >
            下移
          </button>
          <button
            type="button"
            className={styles.ghostButton}
            aria-label={`移除 ${route}`}
            onClick={() => onChange(removeBackupRoute(routes, role, index))}
          >
            移除
          </button>
        </div>
      ))}
      <div className={styles.routeCandidateAdd}>
        <label className={styles.field}>
          <span>添加备用模型</span>
          <select value={selected} onChange={(event) => setSelected(event.target.value)}>
            <option value="">请选择模型</option>
            {available.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className={styles.secondaryButton}
          disabled={!selected}
          onClick={() => {
            onChange(addBackupRoute(routes, role, selected));
            setSelected('');
          }}
        >
          添加线路
        </button>
        {available.length === 0 && <span className={styles.formHint}>没有其他可用模型。</span>}
      </div>
    </div>
  );
}

function SummaryCard({
  label,
  value,
}: {
  label: string;
  value: number | string | null | undefined;
}) {
  return (
    <div className={styles.summaryCard}>
      <span>{label}</span>
      <strong>{value == null ? '—' : value}</strong>
    </div>
  );
}

function SettingValue({
  label,
  value,
  suffix,
}: {
  label: string;
  value: string | number | undefined;
  suffix?: string;
}) {
  return (
    <div className={styles.settingValue}>
      <span>{label}</span>
      <strong>
        {value == null ? '—' : `${value.toLocaleString('zh-CN')}${suffix ? ` ${suffix}` : ''}`}
      </strong>
    </div>
  );
}

function SectionState({
  title,
  detail,
  onRetry,
}: {
  title: string;
  detail?: string;
  onRetry?: () => void;
}) {
  return (
    <section className={styles.panel} role="status">
      <h2>{title}</h2>
      {detail && <p>{detail}</p>}
      {onRetry && (
        <button type="button" className={styles.secondaryButton} onClick={onRetry}>
          重试
        </button>
      )}
    </section>
  );
}

function EmptyState({
  title,
  detail,
  children,
}: {
  title: string;
  detail: string;
  children?: React.ReactNode;
}) {
  return (
    <div className={styles.emptyState}>
      <strong>{title}</strong>
      <span>{detail}</span>
      {children}
    </div>
  );
}

function settingLabel(key: string): string {
  const names: Record<string, string> = {
    timeout: '单步超时（毫秒）',
    maxRetries: '最大重试次数',
    maxTokens: '最大输出 Token',
    contextWindowTokens: '上下文长度（Token）',
    temperature: '温度',
  };
  return names[key] ?? key;
}

function formatTokens(value: number | null | undefined): string {
  if (value == null) return '—';
  return new Intl.NumberFormat('zh-CN', {
    notation: value > 9_999 ? 'compact' : 'standard',
    maximumFractionDigits: 1,
  }).format(value);
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : '操作失败，请重试。';
}
