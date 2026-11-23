import type { Context } from '@deepseek-ai/cordis';
import { assertObjectJsonSchema, type ToolDefinition } from '@deepseek-ai/dsh-tools';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { publicMcpToolName } from '../harness/mcp-tool-name.js';
import {
  assertManagedMcpCatalog,
  hashTools,
  McpAdminError,
  type ApprovedManagedMcp,
  type ManagedMcpTool,
} from './mcp-admin.js';

const TOOL_CALL_TIMEOUT_MS = 30_000;

export interface ManagedMcpBridgeResult {
  readonly activeServerNames: readonly string[];
  readonly activeToolNames: readonly string[];
  readonly quarantinedServerNames: readonly string[];
  dispose(): Promise<void>;
}

/** Connects only approved schemas and never follows MCP tools/list_changed updates. */
export async function connectApprovedMcpServers(
  context: Context,
  approvedServers: readonly ApprovedManagedMcp[],
  onStartupResult?: (serverName: string, active: boolean, reason?: string) => void
): Promise<ManagedMcpBridgeResult> {
  const registrations: Array<() => void> = [];
  const clients: Client[] = [];
  const activeServerNames: string[] = [];
  const activeToolNames: string[] = [];
  const quarantinedServerNames: string[] = [];

  for (const approved of approvedServers) {
    if (hashTools(approved.tools) !== approved.toolsSha256) {
      const reason = 'Frozen MCP catalog digest does not match the approved digest';
      onStartupResult?.(approved.config.serverName, false, reason);
      quarantinedServerNames.push(approved.config.serverName);
      continue;
    }
    const client = new Client({ name: 'nebula-link-evo-managed-mcp', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(approved.config.url), {
      requestInit: { headers: approved.config.headers },
      fetch: (input, init) => fetch(input, { ...init, redirect: 'manual' }),
      reconnectionOptions: {
        maxRetries: 0,
        maxReconnectionDelay: 0,
        initialReconnectionDelay: 0,
        reconnectionDelayGrowFactor: 1,
      },
    });
    const serverRegistrations: Array<() => void> = [];

    try {
      await client.connect(transport, { timeout: 10_000 });
      const response = await client.listTools(undefined, { timeout: 10_000 });
      const liveTools = normalizeTools(response.tools);
      assertManagedMcpCatalog(approved.tools, liveTools);
      for (const tool of approved.tools) {
        serverRegistrations.push(context.tools.register(toDshTool(client, approved, tool)));
      }
      registrations.push(...serverRegistrations);
      clients.push(client);
      activeServerNames.push(approved.config.serverName);
      activeToolNames.push(
        ...approved.tools.map((tool) => publicMcpToolName(approved.config.serverName, tool.name))
      );
      onStartupResult?.(approved.config.serverName, true);
    } catch (error) {
      for (const dispose of serverRegistrations) dispose();
      await client.close().catch(() => undefined);
      await transport.close().catch(() => undefined);
      const reason =
        error instanceof McpAdminError
          ? error.message
          : 'Approved MCP catalog could not be verified';
      onStartupResult?.(approved.config.serverName, false, reason);
      quarantinedServerNames.push(approved.config.serverName);
    }
  }

  return {
    activeServerNames: Object.freeze(activeServerNames),
    activeToolNames: Object.freeze(activeToolNames),
    quarantinedServerNames: Object.freeze(quarantinedServerNames),
    async dispose() {
      for (const dispose of registrations.splice(0)) dispose();
      await Promise.allSettled(clients.splice(0).map((client) => client.close()));
    },
  };
}

function normalizeTools(
  tools: readonly { name: string; description?: string; inputSchema?: unknown }[]
): ManagedMcpTool[] {
  return tools
    .map((tool) => ({
      name: tool.name,
      ...(tool.description ? { description: tool.description } : {}),
      inputSchema: tool.inputSchema as Record<string, unknown>,
    }))
    .sort((left, right) => left.name.localeCompare(right.name));
}

function toDshTool(
  client: Client,
  approved: ApprovedManagedMcp,
  tool: ManagedMcpTool
): ToolDefinition {
  assertObjectJsonSchema(tool.inputSchema);
  return {
    name: publicMcpToolName(approved.config.serverName, tool.name),
    description: tool.description ?? '',
    parameters: tool.inputSchema,
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    timeoutMs: TOOL_CALL_TIMEOUT_MS,
    execute: async (args, execution) => {
      const result = await client.callTool(
        { name: tool.name, arguments: args as Record<string, unknown> },
        undefined,
        { timeout: TOOL_CALL_TIMEOUT_MS, signal: execution.signal }
      );
      if (result.isError) throw new Error(`Managed MCP tool ${tool.name} failed`);
      return JSON.stringify(result);
    },
  };
}
