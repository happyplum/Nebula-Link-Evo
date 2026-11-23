import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '@/shared/api/client.js';
import { CallUsagePage } from './CallUsagePage.js';

vi.mock('@/shared/api/client.js', () => ({ apiClient: { get: vi.fn() } }));

const knownAttempt = {
  id: 'attempt-1',
  requestId: 'request-1',
  source: 'chat',
  role: 'decision',
  provider: 'openai',
  model: 'gpt-main',
  sessionId: 'session-1',
  attemptIndex: 1,
  configRevision: 7,
  startedAt: '2026-11-23T10:00:00.000Z',
  status: 'succeeded',
  finishedAt: '2026-11-23T10:00:01.000Z',
  durationMs: 1000,
  tokens: {
    inputTokens: 12,
    outputTokens: 8,
    cacheReadTokens: 2,
    cacheWriteTokens: 1,
    reasoningTokens: 3,
  },
  usageKnown: true,
  providerRequestId: 'provider-request-1',
  actualModel: 'gpt-live',
  errorCode: null,
  errorMessage: null,
};

const runAttempt = {
  ...knownAttempt,
  id: 'attempt-2',
  requestId: 'request-2',
  source: 'agent_task',
  role: 'vision',
  sessionId: undefined,
  projectId: 'project-2',
  runId: 'run-2',
  attemptIndex: 2,
};

const authoringAttempt = {
  ...knownAttempt,
  id: 'attempt-3',
  requestId: 'request-3',
  source: 'generate',
  sessionId: undefined,
  projectId: 'project-3',
  businessVersionId: 'version-3',
  authoringJobId: 'job-3',
  usageKnown: false,
  tokens: {
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    reasoningTokens: null,
  },
};

const callsResult = { items: [knownAttempt, runAttempt, authoringAttempt], total: 3 };
const usageResult = {
  logicalRequestCount: 3,
  totalRequests: 3,
  successCount: 3,
  failedCount: 0,
  unknownUsageCount: 1,
  usage: {
    inputTokens: 12,
    outputTokens: 8,
    cacheReadTokens: 2,
    cacheWriteTokens: 1,
    reasoningTokens: 3,
  },
  bySource: [
    {
      source: 'chat',
      count: 1,
      usage: {
        inputTokens: null,
        outputTokens: null,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        reasoningTokens: null,
      },
    },
  ],
  byModel: [
    {
      provider: 'openai',
      model: 'gpt-main',
      count: 3,
      usage: {
        inputTokens: null,
        outputTokens: null,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        reasoningTokens: null,
      },
    },
  ],
};

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="current-search">{location.search}</output>;
}

function setup(initialEntry = '/calls') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <CallUsagePage />
        <LocationProbe />
      </MemoryRouter>
    </QueryClientProvider>
  );
}

describe('CallUsagePage', () => {
  beforeEach(() => {
    vi.mocked(apiClient.get).mockReset();
    vi.mocked(apiClient.get).mockImplementation((async (path: string) => {
      return path.endsWith('/calls') ? callsResult : usageResult;
    }) as typeof apiClient.get);
  });

  it('applies run and authoring deep links to both APIs and renders chat/E2E backlinks plus unknown usage', async () => {
    setup('/calls?runId=run-filter&authoringJobId=job-filter');

    expect(await screen.findByText('供应商未返回用量')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '会话' })).toHaveAttribute(
      'href',
      '#/chat?sessionId=session-1'
    );
    expect(screen.getByRole('link', { name: '项目运行' })).toHaveAttribute(
      'href',
      '/ai-e2e/#/semantic/project-2/runs/run-2'
    );
    expect(screen.getByRole('link', { name: '编写任务' })).toHaveAttribute(
      'href',
      '/ai-e2e/#/semantic/project-3/authoring/version-3?job=job-3'
    );
    expect(screen.getByText('逻辑请求').nextElementSibling).toHaveTextContent('3');

    await waitFor(() => {
      const callsRequest = vi
        .mocked(apiClient.get)
        .mock.calls.find(([path]) => path.endsWith('/calls'));
      const usageRequest = vi
        .mocked(apiClient.get)
        .mock.calls.find(([path]) => path.endsWith('/usage'));
      expect(callsRequest?.[1]).toMatchObject({
        runId: 'run-filter',
        authoringJobId: 'job-filter',
      });
      expect(usageRequest?.[1]).toMatchObject({
        runId: 'run-filter',
        authoringJobId: 'job-filter',
      });
    });
  });

  it('keeps pagination in the URL and requests the next page', async () => {
    vi.mocked(apiClient.get).mockImplementation((async (path: string) => {
      if (path.endsWith('/calls')) return { ...callsResult, total: 30 };
      return usageResult;
    }) as typeof apiClient.get);
    setup('/calls?provider=openai');
    const next = await screen.findByRole('button', { name: '下一页' });
    fireEvent.click(next);

    await waitFor(() => {
      const callsRequest = vi
        .mocked(apiClient.get)
        .mock.calls.find(([, params]) => params?.offset === '25');
      expect(callsRequest?.[1]).toMatchObject({ provider: 'openai', offset: '25', limit: '25' });
    });
    expect(screen.getByTestId('current-search')).toHaveTextContent('provider=openai');
    expect(screen.getByTestId('current-search')).toHaveTextContent('offset=25');
  });

  it('updates URL and sends the same applied filters to calls and usage', async () => {
    setup();
    await screen.findByText('供应商未返回用量');
    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'openai' } });
    fireEvent.change(screen.getByLabelText('模型'), { target: { value: 'gpt-live' } });
    fireEvent.click(screen.getByRole('button', { name: '筛选' }));

    await waitFor(() => {
      const callsRequest = vi
        .mocked(apiClient.get)
        .mock.calls.find(
          ([path, params]) => path.endsWith('/calls') && params?.model === 'gpt-live'
        );
      const usageRequest = vi
        .mocked(apiClient.get)
        .mock.calls.find(
          ([path, params]) => path.endsWith('/usage') && params?.model === 'gpt-live'
        );
      expect(callsRequest?.[1]).toMatchObject({ provider: 'openai', model: 'gpt-live' });
      expect(usageRequest?.[1]).toMatchObject({ provider: 'openai', model: 'gpt-live' });
    });
    expect(screen.getByTestId('current-search')).toHaveTextContent('provider=openai');
    expect(screen.getByTestId('current-search')).toHaveTextContent('model=gpt-live');
  });

  it('does not show a zero total when call loading fails', async () => {
    vi.mocked(apiClient.get).mockImplementation((async (path: string) => {
      if (path.endsWith('/calls')) throw new Error('offline');
      return usageResult;
    }) as typeof apiClient.get);
    setup();
    expect(await screen.findByRole('alert')).toHaveTextContent('加载失败：offline');
    expect(screen.getByText('记录总数待加载')).toBeInTheDocument();
    expect(screen.queryByText('共 0 条')).not.toBeInTheDocument();
  });
});
