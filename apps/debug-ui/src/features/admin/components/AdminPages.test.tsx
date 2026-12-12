import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AdminLayout, AdminPage } from './AdminPages.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

afterEach(() => vi.unstubAllGlobals());

describe('management overview', () => {
  it('keeps browser and E2E visible and refreshes the attention count and list together when AI is down', async () => {
    const decision = {
      kind: 'open_decision',
      contextType: 'authoring',
      contextId: 'job1',
      decisionId: 'decision1',
      projectName: '订单中心',
      title: '是否扩大测试范围？',
      question: '是否扩大测试范围？',
      createdAt: '2026-11-23T00:00:00.000Z',
      workspaceUrl: '/ai-e2e/#/semantic/p1/authoring/v1?job=job1',
      modelCallsUrl: '/debug/#/calls?authoringJobId=job1',
    };
    let items = [decision];
    const attentionRequests: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/v1/admin/overview') return jsonResponse({ error: 'AI offline' }, 503);
      if (url === '/api/v1/health')
        return jsonResponse({ status: 'healthy', services: { playwright: 'error' } });
      if (url === '/api/v1/capabilities')
        return jsonResponse({
          data: {
            service: 'ai-e2e',
            serviceVersion: '1.0.0',
            generatedAt: '2026-11-23T00:00:00.000Z',
          },
          meta: {},
        });
      if (url.includes('/api/v1/admin/e2e/attention')) {
        attentionRequests.push(url);
        return jsonResponse({
          data: { items, total: items.length, limit: 6, offset: 0 },
          meta: {},
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <MemoryRouter initialEntries={['/overview']}>
        <QueryClientProvider client={queryClient}>
          <Routes>
            <Route element={<AdminLayout />}>
              <Route path="/overview" element={<AdminPage page="overview" />} />
            </Route>
          </Routes>
        </QueryClientProvider>
      </MemoryRouter>
    );

    await waitFor(() => expect(screen.getByText('AI 模型网关')).toBeTruthy(), { timeout: 5000 });
    expect(screen.getByText('浏览器代理')).toBeTruthy();
    await waitFor(
      () => {
        expect(screen.getByText('无法连接')).toBeTruthy();
        expect(screen.getAllByText('E2E 工作台')).toHaveLength(2);
        expect(screen.getByText('服务在线，浏览器引擎异常')).toBeTruthy();
        expect(screen.getByText('运行正常')).toBeTruthy();
        expect(screen.getByText(decision.question)).toBeTruthy();
      },
      { timeout: 5000 }
    );
    expect(attentionRequests).toHaveLength(1);
    expect(screen.getByRole('link', { name: '处理决策' }).getAttribute('href')).toBe(
      decision.workspaceUrl
    );
    items = [];
    fireEvent.click(screen.getByRole('button', { name: '刷新状态' }));
    expect(await screen.findByText('目前没有待处理事项')).toBeTruthy();
    expect(screen.getByText('待处理事项').parentElement?.textContent).toBe('待处理事项0');
    expect(screen.queryByText(decision.question)).toBeNull();
    expect(attentionRequests).toHaveLength(2);
  });
});
