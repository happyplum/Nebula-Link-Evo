import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Context } from '@deepseek-ai/cordis';
import { connectApprovedMcpServers } from './managed-mcp-bridge.js';
import { hashTools, type ApprovedManagedMcp, type ManagedMcpTool } from './mcp-admin.js';

const mocks = vi.hoisted(() => ({
  connect: vi.fn(),
  listTools: vi.fn(),
  callTool: vi.fn(),
  close: vi.fn(),
  notificationHandler: vi.fn(),
  transportOptions: undefined as { fetch?: typeof fetch } | undefined,
}));

vi.mock('@modelcontextprotocol/sdk/client/streamableHttp.js', () => ({
  StreamableHTTPClientTransport: class {
    close = vi.fn().mockResolvedValue(undefined);
    constructor(_url: URL, options: { fetch?: typeof fetch }) {
      mocks.transportOptions = options;
    }
  },
}));

vi.mock('@modelcontextprotocol/sdk/client/index.js', () => ({
  Client: class {
    connect = mocks.connect;
    listTools = mocks.listTools;
    callTool = mocks.callTool;
    close = mocks.close;
    setNotificationHandler = mocks.notificationHandler;
  },
}));

const frozenTool: ManagedMcpTool = {
  name: 'search',
  description: 'Search docs',
  inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
};

describe('approved managed MCP bridge', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.connect.mockResolvedValue(undefined);
    mocks.listTools.mockResolvedValue({ tools: [frozenTool] });
    mocks.close.mockResolvedValue(undefined);
  });

  it('uses one startup listing, registers only the frozen catalog, and records active', async () => {
    const register = vi.fn(() => vi.fn());
    const context = { tools: { register } } as unknown as Context;
    const onStartupResult = vi.fn();
    const bridge = await connectApprovedMcpServers(context, [approved()], onStartupResult);

    expect(mocks.connect).toHaveBeenCalledTimes(1);
    expect(mocks.listTools).toHaveBeenCalledTimes(1);
    expect(register).toHaveBeenCalledTimes(1);
    expect(bridge.activeServerNames).toEqual(['docs']);
    expect(bridge.quarantinedServerNames).toEqual([]);
    expect(onStartupResult).toHaveBeenCalledWith('docs', true);
    expect(mocks.notificationHandler).not.toHaveBeenCalled();
    const transportFetch = mocks.transportOptions?.fetch;
    expect(transportFetch).toBeTypeOf('function');
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 302 }));
    if (!transportFetch) throw new Error('Transport fetch was not configured');
    await transportFetch('https://mcp.example.test/mcp');
    expect(fetchMock.mock.calls.at(-1)?.[1]?.redirect).toBe('manual');
    fetchMock.mockRestore();

    await bridge.dispose();
  });

  it('registers nothing and quarantines on an actual catalog mismatch', async () => {
    mocks.listTools.mockResolvedValue({
      tools: [frozenTool, { name: 'delete', inputSchema: { type: 'object' } }],
    });
    const register = vi.fn(() => vi.fn());
    const context = { tools: { register } } as unknown as Context;
    const onStartupResult = vi.fn();
    const bridge = await connectApprovedMcpServers(context, [approved()], onStartupResult);

    expect(register).not.toHaveBeenCalled();
    expect(bridge.activeServerNames).toEqual([]);
    expect(bridge.quarantinedServerNames).toEqual(['docs']);
    expect(onStartupResult).toHaveBeenCalledWith('docs', false, expect.any(String));
    expect(mocks.close).toHaveBeenCalledTimes(1);

    await bridge.dispose();
  });

  it('quarantines a frozen catalog whose in-memory digest no longer matches approval', async () => {
    const context = { tools: { register: vi.fn(() => vi.fn()) } } as unknown as Context;
    const onStartupResult = vi.fn();
    const frozen = approved();
    frozen.toolsSha256 = '0'.repeat(64);
    const bridge = await connectApprovedMcpServers(context, [frozen], onStartupResult);

    expect(mocks.connect).not.toHaveBeenCalled();
    expect(mocks.listTools).not.toHaveBeenCalled();
    expect(bridge.quarantinedServerNames).toEqual(['docs']);
    expect(onStartupResult).toHaveBeenCalledWith('docs', false, expect.any(String));
    await bridge.dispose();
  });
});

function approved(): ApprovedManagedMcp {
  return {
    config: {
      transport: 'streamable-http',
      serverName: 'docs',
      url: 'https://mcp.example.test/mcp',
      headers: {},
      toolCallTimeoutMs: 30_000,
      failOnStartupError: false,
      reconnect: { enabled: false, maxAttempts: 0, initialDelayMs: 1_000, maxDelayMs: 30_000 },
    },
    tools: [frozenTool],
    toolsSha256: hashTools([frozenTool]),
  };
}
