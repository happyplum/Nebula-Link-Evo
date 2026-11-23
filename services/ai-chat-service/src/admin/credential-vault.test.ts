import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CredentialVault,
  decodeCredentialReference,
  encodeCredentialReference,
  type CredentialProtector,
  type CredentialRef,
} from './credential-vault.js';

const protector: CredentialProtector = {
  protect: (plaintext) => Buffer.from(plaintext, 'utf8').toString('base64'),
  unprotect: (ciphertext) => Buffer.from(ciphertext, 'base64').toString('utf8'),
};

describe('CredentialVault', () => {
  let root: string;
  let vault: CredentialVault;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'nebula-credential-vault-'));
    vault = new CredentialVault(root, protector);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('stores immutable versions and resolves them only for the same provider and origin', () => {
    const first = vault.put(
      'openai',
      'https://api.example.test/v1/chat/completions',
      'first-secret'
    );
    const second = vault.put('openai', 'https://api.example.test', 'second-secret');

    expect(first).toMatchObject({ kind: 'vault', version: 1 });
    expect(second).toMatchObject({ kind: 'vault', version: 2 });
    expect(vault.get(first, 'openai', 'https://api.example.test')).toBe('first-secret');
    expect(vault.get(first, 'other-provider', 'https://api.example.test')).toBeUndefined();
    expect(vault.get(first, 'openai', 'https://other.example.test')).toBeUndefined();
    expect(vault.status(first, 'openai', 'https://other.example.test')).toBe('origin_mismatch');
  });

  it('persists encrypted credentials across vault instances without writing plaintext', () => {
    const reference = vault.put('openai', 'https://api.example.test', 'private-key-value');
    const persisted = new CredentialVault(root, protector);

    expect(persisted.status(reference, 'openai', 'https://api.example.test')).toBe('available');
    expect(persisted.get(reference, 'openai', 'https://api.example.test')).toBe(
      'private-key-value'
    );
    const stored = requireRecord(root, reference);
    expect(JSON.stringify(stored)).not.toContain('private-key-value');
  });

  it('marks credentials from another machine or user as unavailable', () => {
    const reference = vault.put('openai', 'https://api.example.test', 'private-key-value');
    const unavailableProtector: CredentialProtector = {
      protect: () => 'machine-bound-ciphertext',
      unprotect: () => {
        throw new Error('decryption failed');
      },
    };

    expect(
      new CredentialVault(root, unavailableProtector).status(
        reference,
        'openai',
        'https://api.example.test'
      )
    ).toBe('unavailable');
  });

  it('revokes a version without affecting earlier references to other versions', () => {
    const oldReference = vault.put('openai', 'https://api.example.test', 'old-secret');
    const newReference = vault.put('openai', 'https://api.example.test', 'new-secret');
    vault.revoke(oldReference);

    expect(vault.status(oldReference, 'openai', 'https://api.example.test')).toBe('revoked');
    expect(vault.get(oldReference, 'openai', 'https://api.example.test')).toBeUndefined();
    expect(vault.get(newReference, 'openai', 'https://api.example.test')).toBe('new-secret');
    expect(vault.status(newReference, 'openai', 'https://api.example.test')).toBe('available');
  });

  it('rejects embedded credentials and unsupported URL schemes', () => {
    expect(() => vault.put('openai', 'https://user:password@api.example.test', 'key')).toThrow(
      'Credential origin must be an HTTP or HTTPS origin without embedded credentials'
    );
    expect(() => vault.put('openai', 'file:///key', 'key')).toThrow(
      'Credential origin must be an HTTP or HTTPS origin without embedded credentials'
    );
  });

  it('supports origin-bound custom HTTP header credentials', () => {
    const reference = vault.put(
      'mcp:docs',
      'https://docs.example.test/mcp',
      'bearer-token',
      'X-API-Key'
    );

    expect(vault.getHeader(reference, 'mcp:docs', 'https://docs.example.test')).toEqual({
      headerName: 'X-API-Key',
      value: 'bearer-token',
    });
    expect(() =>
      vault.put('mcp:docs', 'https://docs.example.test', 'token', 'X-API-Key\r\n')
    ).toThrow('Credential header name is invalid');
  });

  it('encodes vault references in the provider config string field', () => {
    const reference = vault.put('openai', 'https://api.example.test', 'private-key-value');
    const encoded = encodeCredentialReference(reference);

    expect(encoded).toBe(
      JSON.stringify({ vault: { id: reference.id, version: reference.version } })
    );
    expect(decodeCredentialReference(encoded)).toEqual(reference);
    expect(decodeCredentialReference('{OPENAI_API_KEY}')).toBeUndefined();
    expect(decodeCredentialReference('{"vault":{"id":"bad","version":1}}')).toBeUndefined();
  });

  it('stores complete deployment snapshots encrypted outside the configuration database', () => {
    const snapshot = JSON.stringify({
      mcp: {
        servers: {
          privateServer: {
            url: 'https://mcp.example.test',
            headers: { Authorization: 'inline-mcp-secret' },
            env: { PRIVATE_ENV: 'inline-env-secret' },
          },
        },
      },
      providers: { openai: { apiKey: '{OPENAI_API_KEY}' } },
    });
    const reference = vault.putDeploymentSnapshot(snapshot);
    const persisted = new CredentialVault(root, protector);
    const stored = readFileSync(join(root, `${reference}.snapshot.json`), 'utf8');

    expect(persisted.getDeploymentSnapshot(reference)).toBe(snapshot);
    expect(stored).not.toContain('inline-mcp-secret');
    expect(stored).not.toContain('inline-env-secret');
    expect(persisted.getDeploymentSnapshot('../invalid')).toBeUndefined();
  });

  it('treats missing snapshots and snapshots bound to another Windows user as unavailable', () => {
    const reference = vault.putDeploymentSnapshot(JSON.stringify({ mcp: { servers: {} } }));
    const unavailableProtector: CredentialProtector = {
      protect: () => 'machine-bound-ciphertext',
      unprotect: () => {
        throw new Error('decryption failed');
      },
    };

    expect(vault.getDeploymentSnapshot('00000000-0000-0000-0000-000000000000')).toBeUndefined();
    expect(
      new CredentialVault(root, unavailableProtector).getDeploymentSnapshot(reference)
    ).toBeUndefined();
    expect(() => vault.putDeploymentSnapshot('not-json')).toThrow(
      'Deployment snapshot must be valid JSON'
    );
    expect(() => vault.putDeploymentSnapshot('[]')).toThrow(
      'Deployment snapshot must be a JSON object'
    );
  });

  it('reports missing references and treats malformed references as missing', () => {
    const missing: CredentialRef = {
      kind: 'vault',
      id: '00000000-0000-0000-0000-000000000000',
      version: 1,
    };

    expect(vault.status(missing, 'openai', 'https://api.example.test')).toBe('missing');
    expect(vault.status({ ...missing, id: '../other' }, 'openai', 'https://api.example.test')).toBe(
      'missing'
    );
  });

  it.runIf(process.platform === 'win32')(
    'uses current-user Windows encryption without placing the plaintext in the record',
    () => {
      const windowsVault = new CredentialVault(root);
      const reference = windowsVault.put(
        'openai',
        'https://api.example.test',
        'unicode-private-value-星'
      );

      expect(windowsVault.get(reference, 'openai', 'https://api.example.test')).toBe(
        'unicode-private-value-星'
      );
      expect(readFileSync(join(root, `${reference.id}.json`), 'utf8')).not.toContain(
        'unicode-private-value-星'
      );
    },
    35_000
  );

  it.runIf(process.platform === 'win32')(
    'round-trips a deployment snapshot through current-user Windows encryption',
    () => {
      const windowsVault = new CredentialVault(root);
      const snapshot = JSON.stringify({ secret: 'private-snapshot-value-雪' });
      const reference = windowsVault.putDeploymentSnapshot(snapshot);

      expect(windowsVault.getDeploymentSnapshot(reference)).toBe(snapshot);
      expect(readFileSync(join(root, `${reference}.snapshot.json`), 'utf8')).not.toContain(
        'private-snapshot-value-雪'
      );
    },
    35_000
  );
});

function requireRecord(root: string, reference: CredentialRef): unknown {
  return JSON.parse(readFileSync(join(root, `${reference.id}.json`), 'utf8')) as unknown;
}
