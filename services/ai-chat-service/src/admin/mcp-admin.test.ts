import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CredentialRef, CredentialVault } from './credential-vault.js';
import { McpAdminError, McpAdminService, type ManagedMcpTool } from './mcp-admin.js';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('McpAdminService', () => {
  it('requires discovery and explicit approval, then pins the approved catalog for startup', async () => {
    const service = await createService();
    const server = service.create({ name: 'docs', url: 'https://mcp.example.test/mcp' });

    expect(service.approvedServers()).toEqual([]);
    expect(() => service.approve(server.id, '')).toThrow(McpAdminError);

    const discovered = await service.discover(server.id);
    expect(discovered.status).toBe('discovered');
    expect(discovered.tools).toEqual([tool('search')]);
    expect(service.approve(server.id, discoveryDigest(discovered)).status).toBe('pending_restart');

    const approved = service.approvedServers();
    expect(approved).toHaveLength(1);
    expect(approved[0]?.config.serverName).toBe('docs');
    expect(approved[0]?.tools).toEqual([tool('search')]);

    service.markStartupResult('docs', true);
    expect(service.list()[0]?.status).toBe('active');
    expect(service.list()[0]?.pendingRestart).toBe(false);
    service.close();
  });

  it('returns the frozen approved catalog without a second discovery', async () => {
    let catalog = [tool('search')];
    let discoveryCalls = 0;
    const service = await createService({
      discoverTools: async () => {
        discoveryCalls += 1;
        return catalog;
      },
    });
    const server = service.create({ name: 'docs', url: 'https://mcp.example.test/mcp' });
    const discovered = await service.discover(server.id);
    service.approve(server.id, discoveryDigest(discovered));

    catalog = [tool('search'), tool('delete')];
    expect(service.approvedServers()).toHaveLength(1);
    expect(discoveryCalls).toBe(1);
    expect(service.list()[0]?.status).toBe('pending_restart');
    service.close();
  });

  it('stores credential references bound to the server origin without returning the value', async () => {
    const vault = createVault();
    const service = await createService({ vault });
    const secret = 'mcp-secret-that-must-not-be-stored-in-the-database';
    const server = service.create({
      name: 'docs',
      url: 'https://mcp.example.test/mcp',
      credential: { headerName: 'Authorization', value: secret },
    });

    expect(JSON.stringify(server)).not.toContain(secret);
    const rows = service.connection().prepare('SELECT * FROM managed_mcp_servers').all();
    expect(JSON.stringify(rows)).not.toContain(secret);
    const discovered = await service.discover(server.id);
    service.approve(server.id, discoveryDigest(discovered));
    expect(service.approvedServers()[0]?.config.headers.Authorization).toBe(secret);
    service.close();
  });

  it('rejects reserved names, non-HTTP URLs, URL credentials, and unsafe headers', async () => {
    const service = await createService();
    expect(() => service.create({ name: 'gateway', url: 'http://localhost/mcp' })).toThrow(
      /reserved/u
    );
    expect(() => service.create({ name: 'docs', url: 'file:///etc/passwd' })).toThrow(/HTTP/u);
    expect(() =>
      service.create({ name: 'docs', url: 'https://user:pass@example.test/mcp' })
    ).toThrow(/user information/u);
    expect(() =>
      service.create({
        name: 'docs',
        url: 'https://mcp.example.test/mcp',
        credential: { headerName: 'MCP-Session-Id', value: 'secret' },
      })
    ).toThrow(/reserved/u);
    service.close();
  });

  it('disables a server and excludes it from the approved startup set', async () => {
    const service = await createService();
    const server = service.create({ name: 'docs', url: 'https://mcp.example.test/mcp' });
    const discovered = await service.discover(server.id);
    service.approve(server.id, discoveryDigest(discovered));
    expect(service.disable(server.id).status).toBe('disabled');
    expect(service.approvedServers()).toEqual([]);
    service.close();
  });

  it('keeps an active server marked pending restart after disable until startup clears it', async () => {
    const service = await createService();
    const server = service.create({ name: 'docs', url: 'https://mcp.example.test/mcp' });
    const discovered = await service.discover(server.id);
    service.approve(server.id, discoveryDigest(discovered));
    service.markStartupResult('docs', true);

    const disabled = service.disable(server.id);
    expect(disabled.status).toBe('disabled_pending_restart');
    expect(disabled.pendingRestart).toBe(true);

    expect(service.approvedServers()).toEqual([]);
    expect(service.list()[0]?.status).toBe('disabled');
    expect(service.list()[0]?.pendingRestart).toBe(false);
    service.close();
  });

  it('requires the displayed discovery digest to still match when approving', async () => {
    let catalog = [tool('search')];
    const service = await createService({ discoverTools: async () => catalog });
    const server = service.create({ name: 'docs', url: 'https://mcp.example.test/mcp' });
    const shown = await service.discover(server.id);

    catalog = [tool('search'), tool('delete')];
    const changed = await service.discover(server.id);
    expect(changed.discoveredSha256).not.toBe(shown.discoveredSha256);
    expect(() => service.approve(server.id, discoveryDigest(shown))).toThrow(/changed/u);
    expect(service.list()[0]?.approvedSha256).toBeUndefined();
    service.close();
  });

  it('disables automatic redirects during real MCP discovery', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'nebula-mcp-admin-'));
    roots.push(dir);
    const service = new McpAdminService(dir, createVault());
    const server = service.create({ name: 'docs', url: 'https://mcp.example.test/mcp' });
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        new Response(null, { status: 302, headers: { location: 'https://other.example.test/mcp' } })
      );

    await expect(service.discover(server.id)).rejects.toThrow(McpAdminError);
    expect(fetchMock).toHaveBeenCalled();
    expect(fetchMock.mock.calls.every((call) => call[1]?.redirect === 'manual')).toBe(true);
    fetchMock.mockRestore();
    service.close();
  });
});

async function createService(
  options: {
    vault?: CredentialVault;
    discoverTools?: (
      url: string,
      headers: Readonly<Record<string, string>>
    ) => Promise<ManagedMcpTool[]>;
  } = {}
): Promise<McpAdminService> {
  const dir = await mkdtemp(join(tmpdir(), 'nebula-mcp-admin-'));
  roots.push(dir);
  const vault = options.vault ?? createVault();
  return new McpAdminService(dir, vault, {
    discoverTools: options.discoverTools ?? (async () => [tool('search')]),
  });
}

function createVault(): CredentialVault {
  const values = new Map<
    string,
    { providerId: string; origin: string; value: string; headerName: string }
  >();
  return {
    put: vi.fn(
      (providerId: string, origin: string, value: string, headerName = 'Authorization') => {
        const ref: CredentialRef = { kind: 'vault', id: randomUUID(), version: 1 };
        values.set(ref.id, { providerId, origin, value, headerName });
        return ref;
      }
    ),
    get: vi.fn(),
    getHeader: vi.fn((ref: CredentialRef, providerId: string, origin: string) => {
      const item = values.get(ref.id);
      return item?.providerId === providerId && item.origin === origin
        ? { headerName: item.headerName, value: item.value }
        : undefined;
    }),
    status: vi.fn((ref: CredentialRef, providerId: string, origin: string) => {
      const item = values.get(ref.id);
      return item?.providerId === providerId && item.origin === origin ? 'available' : 'missing';
    }),
    revoke: vi.fn(),
  } as unknown as CredentialVault;
}

function tool(name: string): ManagedMcpTool {
  return { name, description: `${name} tool`, inputSchema: { type: 'object', properties: {} } };
}

function discoveryDigest(server: { discoveredSha256?: string }): string {
  if (!server.discoveredSha256) throw new Error('Discovery did not return a digest');
  return server.discoveredSha256;
}
