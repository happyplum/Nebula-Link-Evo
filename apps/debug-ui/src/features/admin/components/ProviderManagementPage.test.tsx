import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AdminConfigDraft, AdminProvider } from '../types.js';
import { ProviderManagementPage } from './ProviderManagementPage.js';

let draft: AdminConfigDraft;
const providerStatus: AdminProvider = {
  id: 'alpha',
  name: 'Alpha',
  enabled: true,
  baseUrl: 'https://old.example.test/v1',
  status: 'configured',
  credential: { source: 'vault', status: 'available' },
  runtimeError: null,
  models: [{ id: 'gpt/main', type: 'decision', capabilities: ['decision'] }],
  lastProbe: null,
};

function resetDraft() {
  draft = {
    id: 'draft-1',
    baseRevisionId: 1,
    updatedAt: '2026-11-23T00:00:00.000Z',
    config: {
      version: '1',
      providers: {
        alpha: {
          name: 'Alpha',
          enabled: true,
          apiKey: '',
          baseUrl: 'https://old.example.test/v1',
          models: { 'gpt/main': { type: 'decision', capabilities: ['decision'] } },
        },
      },
      defaults: { mode: 'unified', decision: 'alpha/gpt/main' },
      settings: { timeout: 30000, maxRetries: 1, temperature: 0.2, maxTokens: 4096, maxSteps: 10 },
      mcp: { enabled: true, servers: {} },
    },
    routes: { decision: ['alpha/gpt/main'], vision: [] },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function renderPage() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <MemoryRouter>
      <QueryClientProvider client={queryClient}>
        <ProviderManagementPage />
      </QueryClientProvider>
    </MemoryRouter>
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('ProviderManagementPage', () => {
  it('keeps same-origin URL edits local and saves without an extra credential DELETE', async () => {
    resetDraft();
    const requests: Array<{
      url: string;
      method: string;
      body?: Record<string, unknown>;
      headers: Headers;
    }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = init?.body
        ? (JSON.parse(String(init.body)) as Record<string, unknown>)
        : undefined;
      requests.push({ url, method, body, headers: new Headers(init?.headers) });

      if (url === '/api/v1/admin/session') return jsonResponse({ token: 'test-admin-token' });
      if (url === '/api/v1/admin/config/active')
        return jsonResponse({ revision: { id: 1 }, config: draft.config, routes: draft.routes });
      if (url === '/api/v1/admin/config/draft') return jsonResponse({ draft });
      if (url === '/api/v1/admin/providers') return jsonResponse({ providers: [providerStatus] });
      if (url === '/api/v1/admin/providers?draftId=draft-1')
        return jsonResponse({
          providers: [{ ...providerStatus, baseUrl: draft.config.providers.alpha?.baseUrl ?? '' }],
        });
      if (url === '/api/v1/admin/config/draft/draft-1' && method === 'PUT') {
        expect(body?.expectedUpdatedAt).toBe(draft.updatedAt);
        draft = {
          ...draft,
          updatedAt: '2026-11-23T00:01:00.000Z',
          config: body?.config as AdminConfigDraft['config'],
          routes: body?.routes as AdminConfigDraft['routes'],
        };
        return jsonResponse({ draft });
      }
      if (url === '/api/v1/admin/providers/alpha/probe' && method === 'POST') {
        expect(body).toEqual({ draftId: 'draft-1', model: 'gpt/main', role: 'decision' });
        return jsonResponse({
          ok: true,
          provider: 'alpha',
          model: 'gpt/main',
          role: 'decision',
          latencyMs: 42,
          tokenUsage: null,
          credentialStatus: 'available',
        });
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    renderPage();
    const providerCard = await screen.findByTestId('admin-provider-alpha');
    fireEvent.change(within(providerCard).getByLabelText('API 地址'), {
      target: { value: 'https://old.example.test/v2' },
    });
    const addModelForm = within(providerCard).getByTestId('admin-add-model-form-alpha');
    fireEvent.change(within(addModelForm).getByLabelText('新增模型 ID'), {
      target: { value: 'vision/large' },
    });
    fireEvent.click(within(addModelForm).getByLabelText('视觉'));
    fireEvent.click(within(addModelForm).getByRole('button', { name: '加入本页草稿' }));

    expect(
      requests.some((request) => request.method === 'PUT' || request.method === 'DELETE')
    ).toBe(false);
    expect(screen.getByText('有尚未保存的草稿改动')).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button', { name: '保存草稿' })[0]!);

    await waitFor(() => expect(requests.some((request) => request.method === 'PUT')).toBe(true));
    const saved = requests.find((request) => request.method === 'PUT');
    expect(
      (saved?.body?.config as AdminConfigDraft['config']).providers.alpha?.models
    ).toHaveProperty('vision/large');
    expect((saved?.body?.config as AdminConfigDraft['config']).providers.alpha?.baseUrl).toBe(
      'https://old.example.test/v2'
    );
    expect(saved?.headers.get('x-nebula-admin-token')).toBeTruthy();
    expect(requests.some((request) => request.method === 'DELETE')).toBe(false);
    expect(await screen.findByText('草稿已保存。')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '测试决策线路' }));
    await waitFor(() =>
      expect(
        requests.some((request) => request.method === 'POST' && request.url.endsWith('/probe'))
      ).toBe(true)
    );
    expect(screen.getByText('连接成功 · 42 毫秒')).toBeTruthy();
  });

  it('saves a cross-origin URL change once and tells the user to rebind credentials', async () => {
    resetDraft();
    const requests: Array<{ url: string; method: string }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      requests.push({ url, method });
      if (url === '/api/v1/admin/config/active')
        return jsonResponse({ revision: { id: 1 }, config: draft.config, routes: draft.routes });
      if (url === '/api/v1/admin/config/draft') return jsonResponse({ draft });
      if (url === '/api/v1/admin/providers?draftId=draft-1')
        return jsonResponse({ providers: [providerStatus] });
      if (url === '/api/v1/admin/providers') return jsonResponse({ providers: [providerStatus] });
      if (url === '/api/v1/admin/config/draft/draft-1' && method === 'PUT') {
        draft = {
          ...draft,
          updatedAt: '2026-11-23T00:01:00.000Z',
          config: JSON.parse(String(init?.body)).config,
        };
        return jsonResponse({ draft });
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    renderPage();
    const providerCard = await screen.findByTestId('admin-provider-alpha');
    fireEvent.change(within(providerCard).getByLabelText('API 地址'), {
      target: { value: 'https://new.example.test/v1' },
    });
    fireEvent.click(screen.getAllByRole('button', { name: '保存草稿' })[0]!);

    expect(
      await screen.findByText('草稿已保存。alpha 的上游地址已跨源变更，请重新录入凭据。')
    ).toBeTruthy();
    expect(requests.filter((request) => request.method === 'PUT')).toHaveLength(1);
    expect(requests.some((request) => request.method === 'DELETE')).toBe(false);
  });

  it('shows active suppliers without a draft and creates an edit draft directly', async () => {
    resetDraft();
    const requests: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = init?.body
        ? (JSON.parse(String(init.body)) as Record<string, unknown>)
        : undefined;
      requests.push({ url, method, body });
      if (url === '/api/v1/admin/config/active')
        return jsonResponse({ revision: { id: 1 }, config: draft.config, routes: draft.routes });
      if (url === '/api/v1/admin/config/draft' && method === 'GET')
        return jsonResponse({ draft: null });
      if (url === '/api/v1/admin/providers')
        return jsonResponse({
          providers: [
            { ...providerStatus, lastProbe: { ok: true, checkedAt: '2026-11-23T01:00:00.000Z' } },
          ],
        });
      if (url === '/api/v1/admin/session') return jsonResponse({ token: 'test-admin-token' });
      if (url === '/api/v1/admin/config/draft' && method === 'POST') {
        expect(body).toEqual({ baseRevisionId: 1 });
        return jsonResponse({ draft });
      }
      if (url === '/api/v1/admin/providers?draftId=draft-1')
        return jsonResponse({ providers: [providerStatus] });
      throw new Error(`Unexpected request: ${method} ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    renderPage();
    expect(await screen.findByText('当前生效供应商')).toBeTruthy();
    expect(screen.getByText('Alpha')).toBeTruthy();
    expect(screen.getByText('gpt/main')).toBeTruthy();
    expect(screen.getByText('凭据可用')).toBeTruthy();
    expect(screen.getByRole('link', { name: '前往配置管理' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '创建编辑草稿' }));
    expect(await screen.findByText('配置草稿已同步')).toBeTruthy();
    expect(requests.some((request) => request.method === 'POST')).toBe(true);
  });

  it('does not overwrite an existing provider when the ID is reused', async () => {
    resetDraft();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/api/v1/admin/config/draft') return jsonResponse({ draft });
        if (url === '/api/v1/admin/providers?draftId=draft-1')
          return jsonResponse({ providers: [providerStatus] });
        throw new Error(`Unexpected request: ${url}`);
      })
    );
    renderPage();
    const form = await screen.findByTestId('admin-add-provider-form');
    fireEvent.change(within(form).getByLabelText('供应商 ID'), { target: { value: 'alpha' } });
    fireEvent.change(within(form).getByLabelText('显示名称'), { target: { value: 'Overwritten' } });
    fireEvent.change(within(form).getByLabelText('API 地址'), {
      target: { value: 'https://overwrite.example.test' },
    });
    fireEvent.click(within(form).getByRole('button', { name: '加入本页草稿' }));

    expect(await screen.findByText('供应商 ID 不能为空或已存在')).toBeTruthy();
    expect(
      within(screen.getByTestId('admin-provider-alpha')).getByLabelText('显示名称')
    ).toHaveProperty('value', 'Alpha');
    expect(screen.getByText('配置草稿已同步')).toBeTruthy();
  });
});
