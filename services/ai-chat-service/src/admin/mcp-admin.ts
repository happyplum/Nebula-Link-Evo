import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { CredentialRef, CredentialVault } from './credential-vault.js';

const DISCOVERY_TIMEOUT_MS = 10_000;
const TOOL_CATALOG_LIMIT = 256;
const TOOL_SCHEMA_LIMIT = 256 * 1024;
const FORBIDDEN_HEADERS = new Set([
  'host',
  'content-length',
  'content-type',
  'accept',
  'origin',
  'connection',
  'mcp-session-id',
  'mcp-protocol-version',
]);

export interface ManagedMcpTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

export type ManagedMcpStatus =
  | 'disabled'
  | 'disabled_pending_restart'
  | 'draft'
  | 'discovered'
  | 'pending_restart'
  | 'active'
  | 'quarantined';

export interface ManagedMcpServer {
  id: string;
  name: string;
  url: string;
  status: ManagedMcpStatus;
  tools: ManagedMcpTool[];
  discoveredSha256?: string;
  approvedSha256?: string;
  pendingRestart: boolean;
  credentialConfigured: boolean;
  credentialStatus:
    'available' | 'missing' | 'unavailable' | 'origin_mismatch' | 'revoked' | 'unconfigured';
}

interface StoredServer {
  id: string;
  server_name: string;
  url: string;
  header_name: string | null;
  credential_ref: string | null;
  credential_version: number | null;
  discovered_tools_json: string;
  discovered_sha256: string | null;
  approved_tools_json: string | null;
  approved_sha256: string | null;
  enabled: number;
  active: number;
  quarantined: number;
}

export class McpAdminError extends Error {
  constructor(
    readonly code:
      | 'MCP_SERVER_NOT_FOUND'
      | 'MCP_SERVER_NAME_RESERVED'
      | 'MCP_SERVER_NAME_INVALID'
      | 'MCP_SERVER_URL_INVALID'
      | 'MCP_CREDENTIAL_INVALID'
      | 'MCP_DISCOVERY_FAILED'
      | 'MCP_TOOLS_CHANGED'
      | 'MCP_TOOLS_NOT_APPROVED'
      | 'MCP_APPROVAL_REQUIRED',
    message: string
  ) {
    super(message);
  }
}

export interface CreateManagedMcpInput {
  name: string;
  url: string;
  credential?: { headerName: string; value: string };
}

export interface ApprovedManagedMcp {
  config: {
    transport: 'streamable-http';
    serverName: string;
    url: string;
    headers: Record<string, string>;
    toolCallTimeoutMs: number;
    failOnStartupError: false;
    reconnect: { enabled: false; maxAttempts: 0; initialDelayMs: number; maxDelayMs: number };
  };
  tools: readonly ManagedMcpTool[];
  toolsSha256: string;
}

/** Local approval catalog for remote HTTP MCP servers. */
export class McpAdminService {
  private readonly db: DatabaseSync;

  constructor(
    dataDir: string,
    private readonly vault: Pick<CredentialVault, 'put' | 'getHeader' | 'status'>,
    private readonly options: {
      activeServerNames?: readonly string[];
      discoverTools?: (
        url: string,
        headers: Readonly<Record<string, string>>
      ) => Promise<ManagedMcpTool[]>;
    } = {}
  ) {
    mkdirSync(dataDir, { recursive: true });
    this.db = new DatabaseSync(join(dataDir, 'mcp-approvals.sqlite'));
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA foreign_keys = ON');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS managed_mcp_servers (
        id TEXT PRIMARY KEY,
        server_name TEXT NOT NULL UNIQUE,
        url TEXT NOT NULL,
        header_name TEXT,
        credential_ref TEXT,
        credential_version INTEGER,
        discovered_tools_json TEXT NOT NULL DEFAULT '[]',
        discovered_sha256 TEXT,
        approved_tools_json TEXT,
        approved_sha256 TEXT,
        enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
        active INTEGER NOT NULL DEFAULT 0 CHECK (active IN (0, 1)),
        quarantined INTEGER NOT NULL DEFAULT 0 CHECK (quarantined IN (0, 1)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
    `);
  }

  connection(): DatabaseSync {
    return this.db;
  }

  list(): ManagedMcpServer[] {
    return (
      this.db
        .prepare('SELECT * FROM managed_mcp_servers ORDER BY server_name')
        .all() as unknown as StoredServer[]
    ).map((row) => this.toPublicServer(row));
  }

  create(input: CreateManagedMcpInput): ManagedMcpServer {
    const name = normalizeServerName(input.name);
    assertNameAvailable(name);
    const url = normalizeServerUrl(input.url);
    const id = randomUUID();
    const now = new Date().toISOString();
    let headerName: string | null = null;
    let credentialRef: string | null = null;
    let credentialVersion: number | null = null;

    if (input.credential) {
      const normalizedHeaderName = validateCredentialHeader(input.credential.headerName);
      if (!input.credential.value.trim()) {
        throw new McpAdminError('MCP_CREDENTIAL_INVALID', 'Credential value is required');
      }
      const ref = this.vault.put(
        `mcp:${name}`,
        new URL(url).origin,
        input.credential.value,
        normalizedHeaderName
      );
      headerName = normalizedHeaderName;
      credentialRef = JSON.stringify(ref);
      credentialVersion = ref.version;
    }

    this.db
      .prepare(
        `
      INSERT INTO managed_mcp_servers (
        id, server_name, url, header_name, credential_ref, credential_version,
        discovered_tools_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, '[]', ?, ?)
    `
      )
      .run(id, name, url, headerName, credentialRef, credentialVersion, now, now);

    return this.requirePublicServer(id);
  }

  async discover(id: string): Promise<ManagedMcpServer> {
    const row = this.requireRow(id);
    if (!row.enabled)
      throw new McpAdminError('MCP_APPROVAL_REQUIRED', 'Disabled MCP servers cannot be discovered');
    const tools = await this.discoverTools(row);
    const toolsSha256 = hashTools(tools);
    const now = new Date().toISOString();
    this.db
      .prepare(
        `
      UPDATE managed_mcp_servers
      SET discovered_tools_json = ?, discovered_sha256 = ?, active = 0, quarantined = 0, updated_at = ?
      WHERE id = ? AND enabled = 1
    `
      )
      .run(JSON.stringify(tools), toolsSha256, now, id);
    return this.requirePublicServer(id);
  }

  approve(id: string, discoverySha256: string): ManagedMcpServer {
    const row = this.requireRow(id);
    if (!row.enabled || !row.discovered_sha256 || row.discovered_tools_json === '[]') {
      throw new McpAdminError(
        'MCP_APPROVAL_REQUIRED',
        'Discover a non-empty tool catalog before approval'
      );
    }
    const result = this.db
      .prepare(
        `
      UPDATE managed_mcp_servers
      SET approved_tools_json = discovered_tools_json,
          approved_sha256 = discovered_sha256,
          active = 0,
          quarantined = 0,
          updated_at = ?
      WHERE id = ? AND enabled = 1 AND discovered_sha256 = ? AND discovered_tools_json != '[]'
    `
      )
      .run(new Date().toISOString(), id, discoverySha256);
    if (result.changes !== 1) {
      throw new McpAdminError(
        'MCP_TOOLS_CHANGED',
        'The discovered tool catalog changed; review it again before approval'
      );
    }
    return this.requirePublicServer(id);
  }

  disable(id: string): ManagedMcpServer {
    const result = this.db
      .prepare(
        `
      UPDATE managed_mcp_servers SET enabled = 0, updated_at = ? WHERE id = ?
    `
      )
      .run(new Date().toISOString(), id);
    if (result.changes !== 1)
      throw new McpAdminError('MCP_SERVER_NOT_FOUND', 'MCP server was not found');
    return this.requirePublicServer(id);
  }

  approvedServers(): ApprovedManagedMcp[] {
    this.db.prepare('UPDATE managed_mcp_servers SET active = 0').run();
    const rows = this.db
      .prepare(
        `
      SELECT * FROM managed_mcp_servers WHERE enabled = 1 AND approved_sha256 IS NOT NULL ORDER BY server_name
    `
      )
      .all() as unknown as StoredServer[];
    const result: ApprovedManagedMcp[] = [];
    for (const row of rows) {
      if (!row.approved_tools_json || !row.approved_sha256) continue;
      const tools = parseTools(row.approved_tools_json);
      if (hashTools(tools) !== row.approved_sha256) {
        this.markQuarantined(row.id);
        continue;
      }
      const headers: Record<string, string> = {};
      if (row.credential_ref && row.header_name) {
        const ref = JSON.parse(row.credential_ref) as CredentialRef;
        const credential = this.vault.getHeader(
          ref,
          `mcp:${row.server_name}`,
          new URL(row.url).origin
        );
        if (!credential) {
          this.markQuarantined(row.id);
          continue;
        }
        if (credential.headerName !== row.header_name) {
          this.markQuarantined(row.id);
          continue;
        }
        headers[row.header_name] = credential.value;
      }
      result.push({
        config: {
          transport: 'streamable-http',
          serverName: row.server_name,
          url: row.url,
          headers,
          toolCallTimeoutMs: 30_000,
          failOnStartupError: false,
          reconnect: { enabled: false, maxAttempts: 0, initialDelayMs: 1_000, maxDelayMs: 30_000 },
        },
        tools,
        toolsSha256: row.approved_sha256,
      });
    }
    return result;
  }

  markStartupResult(serverName: string, active: boolean): void {
    this.db
      .prepare(
        `
      UPDATE managed_mcp_servers SET active = ?, quarantined = ?, updated_at = ? WHERE server_name = ?
    `
      )
      .run(active ? 1 : 0, active ? 0 : 1, new Date().toISOString(), serverName);
  }

  close(): void {
    this.db.close();
  }

  private async discoverTools(row: StoredServer): Promise<ManagedMcpTool[]> {
    const headers: Record<string, string> = {};
    if (row.credential_ref && row.header_name) {
      const ref = JSON.parse(row.credential_ref) as CredentialRef;
      const credential = this.vault.getHeader(
        ref,
        `mcp:${row.server_name}`,
        new URL(row.url).origin
      );
      if (!credential || credential.headerName !== row.header_name) {
        throw new McpAdminError(
          'MCP_CREDENTIAL_INVALID',
          'The configured credential is unavailable for this server origin'
        );
      }
      headers[row.header_name] = credential.value;
    }

    if (this.options.discoverTools) return this.options.discoverTools(row.url, headers);

    const client = new Client({ name: 'nebula-link-evo-admin', version: '1.0.0' });
    const timeoutSignal = AbortSignal.timeout(DISCOVERY_TIMEOUT_MS);
    const transport = new StreamableHTTPClientTransport(new URL(row.url), {
      requestInit: { headers },
      fetch: (input, init) =>
        fetch(input, {
          ...init,
          redirect: 'manual',
          signal: combineSignals(init?.signal, timeoutSignal),
        }),
      reconnectionOptions: {
        maxRetries: 0,
        maxReconnectionDelay: 0,
        initialReconnectionDelay: 0,
        reconnectionDelayGrowFactor: 1,
      },
    });
    try {
      await client.connect(transport, { timeout: DISCOVERY_TIMEOUT_MS });
      const response = await client.listTools(undefined, { timeout: DISCOVERY_TIMEOUT_MS });
      if (
        !Array.isArray(response.tools) ||
        response.tools.length === 0 ||
        response.tools.length > TOOL_CATALOG_LIMIT
      ) {
        throw new McpAdminError(
          'MCP_DISCOVERY_FAILED',
          `Tool catalog must contain 1-${TOOL_CATALOG_LIMIT} tools`
        );
      }
      const tools = response.tools.map((tool) => normalizeTool(tool));
      const uniqueNames = new Set(tools.map((tool) => tool.name));
      if (uniqueNames.size !== tools.length)
        throw new McpAdminError('MCP_DISCOVERY_FAILED', 'Tool catalog contains duplicate names');
      return tools.sort((left, right) => left.name.localeCompare(right.name));
    } catch (error) {
      if (error instanceof McpAdminError) throw error;
      throw new McpAdminError('MCP_DISCOVERY_FAILED', safeDiscoveryError(error));
    } finally {
      await client.close().catch(() => undefined);
      await transport.close().catch(() => undefined);
    }
  }

  private requireRow(id: string): StoredServer {
    const row = this.db.prepare('SELECT * FROM managed_mcp_servers WHERE id = ?').get(id) as
      StoredServer | undefined;
    if (!row) throw new McpAdminError('MCP_SERVER_NOT_FOUND', 'MCP server was not found');
    return row;
  }

  private requirePublicServer(id: string): ManagedMcpServer {
    return this.toPublicServer(this.requireRow(id));
  }

  private toPublicServer(row: StoredServer): ManagedMcpServer {
    const tools = row.discovered_tools_json === '[]' ? [] : parseTools(row.discovered_tools_json);
    const approved = row.approved_sha256 !== null;
    const active = row.active === 1;
    const quarantined = row.quarantined === 1;
    const pendingRestart = !row.enabled ? active : approved && !active && !quarantined;
    const changedSinceApproval = Boolean(approved && row.approved_sha256 !== row.discovered_sha256);
    return {
      id: row.id,
      name: row.server_name,
      url: row.url,
      status: !row.enabled
        ? active
          ? 'disabled_pending_restart'
          : 'disabled'
        : quarantined
          ? 'quarantined'
          : changedSinceApproval
            ? 'discovered'
            : active
              ? 'active'
              : approved
                ? 'pending_restart'
                : tools.length
                  ? 'discovered'
                  : 'draft',
      tools,
      ...(row.approved_sha256 ? { approvedSha256: row.approved_sha256 } : {}),
      ...(row.discovered_sha256 ? { discoveredSha256: row.discovered_sha256 } : {}),
      pendingRestart,
      credentialConfigured: row.credential_ref !== null,
      credentialStatus:
        row.credential_ref && row.header_name
          ? this.vault.status(
              JSON.parse(row.credential_ref) as CredentialRef,
              `mcp:${row.server_name}`,
              new URL(row.url).origin
            )
          : 'unconfigured',
    };
  }

  private markQuarantined(id: string): void {
    this.db
      .prepare(
        `UPDATE managed_mcp_servers SET active = 0, quarantined = 1, updated_at = ? WHERE id = ?`
      )
      .run(new Date().toISOString(), id);
  }
}

export function hashTools(tools: readonly ManagedMcpTool[]): string {
  const canonical = [...tools]
    .map((tool) => ({
      name: tool.name,
      ...(tool.description ? { description: tool.description } : {}),
      inputSchema: sortObject(tool.inputSchema) as Record<string, unknown>,
    }))
    .sort((left, right) => left.name.localeCompare(right.name));
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

export function assertManagedMcpCatalog(
  expected: readonly ManagedMcpTool[],
  discovered: readonly ManagedMcpTool[]
): void {
  if (hashTools(expected) !== hashTools(discovered)) {
    throw new McpAdminError(
      'MCP_TOOLS_CHANGED',
      'The approved MCP tool catalog changed after approval'
    );
  }
}

function normalizeServerName(value: string): string {
  const name = value.trim();
  if (!/^[A-Za-z][A-Za-z0-9_-]{0,31}$/u.test(name)) {
    throw new McpAdminError(
      'MCP_SERVER_NAME_INVALID',
      'Server name must start with a letter and contain at most 32 letters, digits, underscores, or hyphens'
    );
  }
  return name;
}

function assertNameAvailable(name: string): void {
  if (name === 'proxy-adapter' || name === 'gateway' || name.startsWith('nebula')) {
    throw new McpAdminError(
      'MCP_SERVER_NAME_RESERVED',
      'This server name is reserved by Nebula-Link Evo'
    );
  }
}

function normalizeServerUrl(value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new McpAdminError(
      'MCP_SERVER_URL_INVALID',
      'MCP URL must be a valid absolute HTTP or HTTPS URL'
    );
  }
  if (
    !['http:', 'https:'].includes(parsed.protocol) ||
    !parsed.hostname ||
    parsed.username ||
    parsed.password ||
    parsed.hash
  ) {
    throw new McpAdminError(
      'MCP_SERVER_URL_INVALID',
      'MCP URL must use HTTP or HTTPS and cannot contain user information or a fragment'
    );
  }
  return parsed.toString();
}

function validateCredentialHeader(value: string): string {
  const name = value.trim();
  if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u.test(name) || FORBIDDEN_HEADERS.has(name.toLowerCase())) {
    throw new McpAdminError(
      'MCP_CREDENTIAL_INVALID',
      'Credential header name is invalid or reserved'
    );
  }
  return name;
}

function normalizeTool(tool: {
  name: string;
  description?: string;
  inputSchema?: unknown;
}): ManagedMcpTool {
  if (
    !/^[A-Za-z0-9_.-]{1,128}$/u.test(tool.name) ||
    !isRecord(tool.inputSchema) ||
    (tool.description !== undefined && Buffer.byteLength(tool.description, 'utf8') > 2_000)
  ) {
    throw new McpAdminError('MCP_DISCOVERY_FAILED', 'MCP tool name or input schema is invalid');
  }
  const inputSchema = sortObject(tool.inputSchema) as Record<string, unknown>;
  if (Buffer.byteLength(JSON.stringify(inputSchema), 'utf8') > TOOL_SCHEMA_LIMIT) {
    throw new McpAdminError(
      'MCP_DISCOVERY_FAILED',
      `Tool ${tool.name} input schema exceeds the size limit`
    );
  }
  return {
    name: tool.name,
    ...(typeof tool.description === 'string'
      ? { description: tool.description.slice(0, 2_000) }
      : {}),
    inputSchema,
  };
}

function parseTools(value: string): ManagedMcpTool[] {
  const parsed: unknown = JSON.parse(value);
  if (!Array.isArray(parsed)) throw new Error('Stored MCP tool catalog is invalid');
  return parsed as ManagedMcpTool[];
}

function sortObject(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortObject);
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => [key, sortObject(item)])
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function combineSignals(first: AbortSignal | null | undefined, second: AbortSignal): AbortSignal {
  if (!first) return second;
  return AbortSignal.any([first, second]);
}

function safeDiscoveryError(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'number') {
    return `MCP server returned HTTP ${error.code}`;
  }
  return error instanceof Error ? `MCP discovery failed (${error.name})` : 'MCP discovery failed';
}
