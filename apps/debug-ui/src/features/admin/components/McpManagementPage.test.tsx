import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { McpManagementPage } from './McpManagementPage.js';

const discoverySha256 = 'a'.repeat(64);

const discoveredServer = {
  id: 'mcp-1',
  name: 'Calendar',
  url: 'https://calendar.example.test/mcp',
  status: 'discovered',
  tools: [
    {
      name: 'list_events',
      description: 'List calendar events',
      inputSchema: { type: 'object', properties: {} },
    },
  ],
  discoveredSha256: discoverySha256,
  pendingRestart: false,
  credentialConfigured: true,
  credentialStatus: 'available',
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('McpManagementPage API contract', () => {
  it('renders the discovered server and approves the exact displayed digest', async () => {
    let currentServer: Record<string, unknown> = discoveredServer;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';

      if (url === '/api/v1/admin/session') return jsonResponse({ token: 'local-admin-test-token' });
      if (url === '/api/v1/admin/mcp' && method === 'GET') {
        return jsonResponse({ servers: [currentServer] });
      }
      if (url === '/api/v1/admin/mcp/mcp-1/approve' && method === 'POST') {
        expect(new Headers(init?.headers).get('x-nebula-admin-token')).toBe(
          'local-admin-test-token'
        );
        expect(JSON.parse(String(init?.body))).toEqual({ discoverySha256 });
        currentServer = {
          ...discoveredServer,
          status: 'pending_restart',
          approvedSha256: discoverySha256,
          pendingRestart: true,
        };
        return jsonResponse({ server: currentServer });
      }

      throw new Error(`Unexpected request: ${method} ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <McpManagementPage />
      </QueryClientProvider>
    );

    expect(await screen.findByRole('heading', { name: 'Calendar' })).toBeTruthy();
    expect(screen.getByText(discoverySha256)).toBeTruthy();
    expect(screen.getByText('List calendar events')).toBeTruthy();
    expect(screen.getByText('凭据配置：已配置；状态：可用')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '批准当前工具' }));

    await waitFor(() => expect(screen.getByText('等待重启')).toBeTruthy());
    expect(screen.getByText('变更将在服务重启后生效。')).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/v1/admin/mcp/mcp-1/approve',
      expect.objectContaining({ method: 'POST' })
    );
  });
});
