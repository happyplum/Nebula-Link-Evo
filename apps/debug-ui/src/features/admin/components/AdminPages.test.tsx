import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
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
  it('keeps browser, E2E and attention status visible when the AI gateway is unavailable', async () => {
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
      if (url.includes('/api/v1/admin/e2e/attention'))
        return jsonResponse({ data: { items: [], total: 0, limit: 1, offset: 0 }, meta: {} });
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
        expect(screen.getByText('目前没有待处理事项')).toBeTruthy();
      },
      { timeout: 5000 }
    );
  });
});
