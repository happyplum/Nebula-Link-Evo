import { useState, type FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import { apiClient } from '@/shared/api/client.js';
import { formatDateTime } from '@/shared/lib/date.js';
import styles from './CallUsagePage.module.css';

type UsageAttempt = {
  id: string;
  requestId: string;
  source: 'chat' | 'agent_task' | 'generate' | 'vision' | 'connectivity_test';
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
  startedAt: string;
  status: 'running' | 'succeeded' | 'failed' | 'cancelled';
  finishedAt: string | null;
  durationMs: number | null;
  tokens: {
    inputTokens: number | null;
    outputTokens: number | null;
    cacheReadTokens: number | null;
    cacheWriteTokens: number | null;
    reasoningTokens: number | null;
  };
  usageKnown: boolean;
  providerRequestId: string | null;
  actualModel: string | null;
  errorCode: string | null;
  errorMessage: string | null;
};

type CallsResponse = { items: UsageAttempt[]; total: number };
type UsageSummary = {
  logicalRequestCount: number;
  totalRequests: number;
  successCount: number;
  failedCount: number;
  unknownUsageCount: number;
  usage: UsageAttempt['tokens'];
  bySource: Array<{ source: string; count: number; usage: UsageAttempt['tokens'] }>;
  byModel: Array<{ provider: string; model: string; count: number; usage: UsageAttempt['tokens'] }>;
};
type Filters = {
  provider: string;
  model: string;
  source: string;
  status: string;
  sessionId: string;
  taskId: string;
  runId: string;
  authoringJobId: string;
  projectId: string;
  businessVersionId: string;
  from: string;
  to: string;
};

const EMPTY_FILTERS: Filters = {
  provider: '',
  model: '',
  source: '',
  status: '',
  sessionId: '',
  taskId: '',
  runId: '',
  authoringJobId: '',
  projectId: '',
  businessVersionId: '',
  from: '',
  to: '',
};
const PAGE_SIZE = 25;
const FILTER_FIELDS: Array<[keyof Filters, string]> = [
  ['provider', 'Provider'],
  ['model', '模型'],
  ['source', '来源'],
  ['status', '状态'],
  ['sessionId', '会话 ID'],
  ['taskId', '任务 ID'],
  ['runId', '运行 ID'],
  ['authoringJobId', '编写任务 ID'],
  ['businessVersionId', '业务版本 ID'],
  ['projectId', '项目 ID'],
];

function toQuery(filters: Filters, includePage = false, offset = 0): Record<string, string> {
  const query: Record<string, string> = {};
  for (const [key, value] of Object.entries(filters)) {
    if (!value) continue;
    query[key] = key === 'from' || key === 'to' ? new Date(value).toISOString() : value.trim();
  }
  if (includePage) {
    query.limit = String(PAGE_SIZE);
    query.offset = String(offset);
  }
  return query;
}

function formatTokens(value: number | null): string {
  return value === null ? '—' : value.toLocaleString();
}

function statusLabel(status: UsageAttempt['status']): string {
  return { running: '进行中', succeeded: '成功', failed: '失败', cancelled: '已取消' }[status];
}

function sourceLabel(source: UsageAttempt['source']): string {
  return {
    chat: 'Chat',
    agent_task: 'Agent 任务',
    generate: '独立生成',
    vision: 'Vision',
    connectivity_test: '连通性测试',
  }[source];
}

function formatDuration(value: number | null): string {
  if (value === null) return '—';
  return value < 1000 ? `${value} ms` : `${(value / 1000).toFixed(2)} s`;
}

function dateInputValue(value: string): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
  return local.toISOString().slice(0, 16);
}

export function CallUsagePage() {
  const [searchParams] = useSearchParams();
  return <CallUsagePageContent key={searchParams.toString()} />;
}

function CallUsagePageContent() {
  const [searchParams, setSearchParams] = useSearchParams();
  const urlFilters = Object.fromEntries(
    (Object.keys(EMPTY_FILTERS) as Array<keyof Filters>).map((key) => [
      key,
      searchParams.get(key) ?? '',
    ])
  ) as Filters;
  const initialFilters = {
    ...urlFilters,
    from: dateInputValue(urlFilters.from),
    to: dateInputValue(urlFilters.to),
  };
  const [draft, setDraft] = useState<Filters>(initialFilters);
  const filters = initialFilters;
  const offset = Math.max(0, Number.parseInt(searchParams.get('offset') ?? '0', 10) || 0);
  const apiFilters = toQuery(filters);
  const callsQuery = useQuery({
    queryKey: ['admin', 'calls', apiFilters, offset],
    queryFn: () =>
      apiClient.get<CallsResponse>('/api/v1/admin/calls', {
        ...apiFilters,
        limit: String(PAGE_SIZE),
        offset: String(offset),
      }),
  });
  const usageQuery = useQuery({
    queryKey: ['admin', 'usage', apiFilters],
    queryFn: () => apiClient.get<UsageSummary>('/api/v1/admin/usage', apiFilters),
  });
  const items = callsQuery.data?.items ?? [];
  const total = callsQuery.data?.total;
  const summary = usageQuery.data;
  const loading = callsQuery.isPending || callsQuery.isFetching;
  const summaryLoading = usageQuery.isPending || usageQuery.isFetching;
  const pageNumber = Math.floor(offset / PAGE_SIZE) + 1;
  const pageCount = total === undefined ? undefined : Math.max(1, Math.ceil(total / PAGE_SIZE));

  function updateUrl(nextFilters: Filters, nextOffset = 0) {
    const params = new URLSearchParams(toQuery(nextFilters));
    if (nextOffset > 0) params.set('offset', String(nextOffset));
    setSearchParams(params);
  }

  function changeDraft(key: keyof Filters, value: string) {
    setDraft((current) => ({ ...current, [key]: value }));
  }

  function applyFilters(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    updateUrl(draft);
  }

  function clearFilters() {
    updateUrl(EMPTY_FILTERS);
  }

  return (
    <div className={styles.page}>
      <section className={styles.summarySection} aria-label="用量概览">
        <h2>用量概览</h2>
        {summaryLoading ? <p className={styles.notice}>正在加载用量概览…</p> : null}
        {usageQuery.error ? (
          <div className={styles.error} role="alert">
            用量概览加载失败：{usageQuery.error.message}
            <button type="button" onClick={() => void usageQuery.refetch()}>
              重试
            </button>
          </div>
        ) : null}
        {summary ? (
          <>
            <div className={styles.metrics}>
              <Metric label="逻辑请求" value={summary.logicalRequestCount} />
              <Metric label="上游尝试" value={summary.totalRequests} />
              <Metric label="成功" value={summary.successCount} />
              <Metric label="失败" value={summary.failedCount} />
              <Metric label="用量未知" value={summary.unknownUsageCount} />
            </div>
            <div className={styles.tokens}>
              <Metric label="输入 Token" value={summary.usage.inputTokens} />
              <Metric label="输出 Token" value={summary.usage.outputTokens} />
              <Metric label="缓存读取" value={summary.usage.cacheReadTokens} />
              <Metric label="缓存写入" value={summary.usage.cacheWriteTokens} />
              <Metric label="推理 Token" value={summary.usage.reasoningTokens} />
            </div>
            <div className={styles.breakdowns}>
              <div className={styles.breakdown}>
                <h3>按来源</h3>
                {summary.bySource.length ? (
                  <ul>
                    {summary.bySource.map((entry) => (
                      <li key={entry.source}>
                        <span>{sourceLabel(entry.source as UsageAttempt['source'])}</span>
                        <strong>{entry.count}</strong>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className={styles.muted}>暂无数据</p>
                )}
              </div>
              <div className={styles.breakdown}>
                <h3>按模型</h3>
                {summary.byModel.length ? (
                  <ul>
                    {summary.byModel.map((entry) => (
                      <li key={`${entry.provider}/${entry.model}`}>
                        <span>
                          {entry.provider} / {entry.model}
                        </span>
                        <strong>{entry.count}</strong>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className={styles.muted}>暂无数据</p>
                )}
              </div>
            </div>
          </>
        ) : null}
      </section>

      <section className={styles.callsSection} aria-label="调用明细">
        <div className={styles.sectionHeading}>
          <div>
            <h2>调用明细</h2>
            <p>{total === undefined ? '记录总数待加载' : `共 ${total.toLocaleString()} 条`}</p>
          </div>
        </div>
        <form className={styles.filters} onSubmit={applyFilters}>
          {FILTER_FIELDS.map(([key, label]) => (
            <label key={key}>
              {label}
              <input
                value={draft[key]}
                onChange={(event) => changeDraft(key, event.target.value)}
              />
            </label>
          ))}
          <label>
            开始时间
            <input
              type="datetime-local"
              value={draft.from}
              onChange={(event) => changeDraft('from', event.target.value)}
            />
          </label>
          <label>
            结束时间
            <input
              type="datetime-local"
              value={draft.to}
              onChange={(event) => changeDraft('to', event.target.value)}
            />
          </label>
          <div className={styles.filterActions}>
            <button type="submit">筛选</button>
            <button className={styles.secondaryButton} type="button" onClick={clearFilters}>
              清除
            </button>
          </div>
        </form>

        {loading ? <div className={styles.notice}>正在加载调用记录…</div> : null}
        {callsQuery.error ? (
          <div className={styles.error} role="alert">
            加载失败：{callsQuery.error.message}
            <button type="button" onClick={() => void callsQuery.refetch()}>
              重试
            </button>
          </div>
        ) : null}
        {!loading && !callsQuery.error && items.length === 0 ? (
          <div className={styles.empty}>没有符合条件的调用记录。</div>
        ) : null}
        {!loading && !callsQuery.error && items.length > 0 ? (
          <>
            <div className={styles.tableWrap}>
              <table className={styles.table}>
                <thead>
                  <tr>
                    <th>时间</th>
                    <th>来源 / 角色</th>
                    <th>Provider / 模型</th>
                    <th>状态</th>
                    <th>Token 用量</th>
                    <th>耗时</th>
                    <th>关联</th>
                    <th>错误</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((item) => (
                    <tr key={item.id}>
                      <td>
                        <time dateTime={item.startedAt}>{formatDateTime(item.startedAt)}</time>
                        <small>
                          上游尝试 #{item.attemptIndex}
                          {item.configRevision === undefined
                            ? ''
                            : ` · 配置版本 ${item.configRevision}`}
                        </small>
                      </td>
                      <td>
                        {sourceLabel(item.source)}
                        {item.role ? (
                          <small>角色：{item.role === 'decision' ? '决策' : '视觉'}</small>
                        ) : null}
                      </td>
                      <td>
                        {item.provider}
                        <small>配置模型：{item.model}</small>
                        {item.actualModel && item.actualModel !== item.model ? (
                          <small>实际模型：{item.actualModel}</small>
                        ) : null}
                      </td>
                      <td>
                        <span className={`${styles.status} ${styles[`status_${item.status}`]}`}>
                          {statusLabel(item.status)}
                        </span>
                        {item.providerRequestId ? (
                          <small>请求 {item.providerRequestId}</small>
                        ) : null}
                      </td>
                      <td>
                        {item.usageKnown ? (
                          <>
                            <span>
                              入 {formatTokens(item.tokens.inputTokens)} · 出{' '}
                              {formatTokens(item.tokens.outputTokens)}
                            </span>
                            <small>
                              缓存读 {formatTokens(item.tokens.cacheReadTokens)} · 写{' '}
                              {formatTokens(item.tokens.cacheWriteTokens)} · 推理{' '}
                              {formatTokens(item.tokens.reasoningTokens)}
                            </small>
                          </>
                        ) : (
                          <span className={styles.muted}>供应商未返回用量</span>
                        )}
                      </td>
                      <td>{formatDuration(item.durationMs)}</td>
                      <td className={styles.links}>
                        {item.sessionId ? (
                          <a href={`#/chat?sessionId=${encodeURIComponent(item.sessionId)}`}>
                            会话
                          </a>
                        ) : null}
                        {item.taskId ? <span>任务 {item.taskId}</span> : null}
                        {item.projectId && item.runId ? (
                          <a
                            href={`/ai-e2e/#/semantic/${encodeURIComponent(item.projectId)}/runs/${encodeURIComponent(item.runId)}`}
                          >
                            项目运行
                          </a>
                        ) : null}
                        {item.projectId && item.businessVersionId && item.authoringJobId ? (
                          <a
                            href={`/ai-e2e/#/semantic/${encodeURIComponent(item.projectId)}/authoring/${encodeURIComponent(item.businessVersionId)}?job=${encodeURIComponent(item.authoringJobId)}`}
                          >
                            编写任务
                          </a>
                        ) : null}
                        {!item.sessionId &&
                        !item.taskId &&
                        !(
                          item.projectId &&
                          (item.runId || (item.businessVersionId && item.authoringJobId))
                        )
                          ? '—'
                          : null}
                      </td>
                      <td>
                        {item.errorMessage ? (
                          <details>
                            <summary>{item.errorCode || '查看'}</summary>
                            <span>{item.errorMessage}</span>
                          </details>
                        ) : (
                          '—'
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <nav className={styles.pagination} aria-label="调用记录分页">
              <span>
                第 {pageNumber} / {pageCount} 页
              </span>
              <button
                type="button"
                disabled={offset === 0 || loading}
                onClick={() => updateUrl(filters, Math.max(0, offset - PAGE_SIZE))}
              >
                上一页
              </button>
              <button
                type="button"
                disabled={total === undefined || offset + PAGE_SIZE >= total || loading}
                onClick={() => updateUrl(filters, offset + PAGE_SIZE)}
              >
                下一页
              </button>
            </nav>
          </>
        ) : null}
      </section>
    </div>
  );
}

function Metric({ label, value }: { label: string; value: number | null }) {
  return (
    <div className={styles.metric}>
      <span>{label}</span>
      <strong>{formatTokens(value)}</strong>
    </div>
  );
}
