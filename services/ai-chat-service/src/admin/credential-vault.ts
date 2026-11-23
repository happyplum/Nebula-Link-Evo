import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const RECORD_VERSION = 1;

export interface CredentialRef {
  kind: 'vault';
  id: string;
  version: number;
}

export function encodeCredentialReference(reference: CredentialRef): string {
  return JSON.stringify({ vault: { id: reference.id, version: reference.version } });
}

export function decodeCredentialReference(value: string): CredentialRef | undefined {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== 'object' || !('vault' in parsed)) return undefined;
    const vault = parsed.vault;
    if (
      !vault ||
      typeof vault !== 'object' ||
      !('id' in vault) ||
      typeof vault.id !== 'string' ||
      !/^[0-9a-f-]{36}$/iu.test(vault.id) ||
      !('version' in vault) ||
      typeof vault.version !== 'number' ||
      !Number.isSafeInteger(vault.version) ||
      vault.version < 1
    ) {
      return undefined;
    }
    return { kind: 'vault', id: vault.id, version: vault.version };
  } catch {
    return undefined;
  }
}

export type CredentialStatus =
  'available' | 'missing' | 'unavailable' | 'origin_mismatch' | 'revoked';

export interface CredentialProtector {
  protect(plaintext: string): string;
  unprotect(ciphertext: string): string;
}

interface CredentialRecord {
  recordVersion: number;
  id: string;
  version: number;
  providerId: string;
  origin: string;
  headerName?: string;
  ciphertext: string | null;
  revoked: boolean;
}

interface DeploymentSnapshotRecord {
  recordVersion: number;
  purpose: 'deployment-snapshot';
  id: string;
  ciphertext: string;
}

/** Stores immutable, origin-bound credential versions encrypted for the current Windows user. */
export class CredentialVault {
  private readonly root: string;
  private readonly protector: CredentialProtector;

  constructor(
    root = process.env.AI_CHAT_CREDENTIAL_VAULT_PATH ?? './data/ai-chat-service/credentials',
    protector?: CredentialProtector
  ) {
    this.root = resolve(process.cwd(), root);
    mkdirSync(this.root, { recursive: true });
    this.protector = protector ?? new WindowsCurrentUserProtector();
  }

  put(
    providerId: string,
    origin: string,
    plaintext: string,
    headerName = 'Authorization'
  ): CredentialRef {
    if (!providerId.trim()) throw new Error('Credential provider id is required');
    if (!plaintext) throw new Error('Credential value is required');
    if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u.test(headerName)) {
      throw new Error('Credential header name is invalid');
    }

    const normalizedOrigin = normalizeOrigin(origin);
    const id = randomUUID();
    const version = this.nextVersion(providerId);
    const record: CredentialRecord = {
      recordVersion: RECORD_VERSION,
      id,
      version,
      providerId,
      origin: normalizedOrigin,
      headerName,
      ciphertext: this.protector.protect(plaintext),
      revoked: false,
    };
    this.writeRecord(record);
    return { kind: 'vault', id, version };
  }

  get(reference: CredentialRef, providerId: string, origin: string): string | undefined {
    const record = this.readRecord(reference);
    if (!record || record.revoked || record.providerId !== providerId) return undefined;
    if (record.origin !== normalizeOrigin(origin)) return undefined;
    if (record.ciphertext === null) return undefined;
    try {
      return this.protector.unprotect(record.ciphertext);
    } catch {
      return undefined;
    }
  }

  getHeader(
    reference: CredentialRef,
    providerId: string,
    origin: string
  ): { headerName: string; value: string } | undefined {
    const record = this.readRecord(reference);
    if (!record || record.revoked || record.providerId !== providerId) return undefined;
    if (record.origin !== normalizeOrigin(origin) || record.ciphertext === null) return undefined;
    try {
      return {
        headerName: record.headerName ?? 'Authorization',
        value: this.protector.unprotect(record.ciphertext),
      };
    } catch {
      return undefined;
    }
  }

  status(reference: CredentialRef, providerId: string, origin: string): CredentialStatus {
    const record = this.readRecord(reference);
    if (!record) return 'missing';
    if (record.revoked) return 'revoked';
    if (record.providerId !== providerId) return 'unavailable';
    if (record.origin !== normalizeOrigin(origin)) return 'origin_mismatch';
    if (record.ciphertext === null) return 'unavailable';
    try {
      this.protector.unprotect(record.ciphertext);
      return 'available';
    } catch {
      return 'unavailable';
    }
  }

  revoke(reference: CredentialRef): void {
    const record = this.readRecord(reference);
    if (!record || record.revoked) return;
    this.writeRecord({ ...record, ciphertext: null, revoked: true });
  }

  putDeploymentSnapshot(snapshotJson: string): string {
    let snapshot: unknown;
    try {
      snapshot = JSON.parse(snapshotJson) as unknown;
    } catch {
      throw new Error('Deployment snapshot must be valid JSON');
    }
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
      throw new Error('Deployment snapshot must be a JSON object');
    }

    const id = randomUUID();
    const record: DeploymentSnapshotRecord = {
      recordVersion: RECORD_VERSION,
      purpose: 'deployment-snapshot',
      id,
      ciphertext: this.protector.protect(snapshotJson),
    };
    this.writeDeploymentSnapshot(record);
    return id;
  }

  getDeploymentSnapshot(reference: string): string | undefined {
    if (!/^[0-9a-f-]{36}$/iu.test(reference)) return undefined;
    try {
      const record = JSON.parse(
        readFileSync(join(this.root, `${reference}.snapshot.json`), 'utf8')
      ) as DeploymentSnapshotRecord;
      if (
        record.recordVersion !== RECORD_VERSION ||
        record.purpose !== 'deployment-snapshot' ||
        record.id !== reference ||
        typeof record.ciphertext !== 'string'
      ) {
        return undefined;
      }
      const snapshot = this.protector.unprotect(record.ciphertext);
      const parsed: unknown = JSON.parse(snapshot);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? snapshot : undefined;
    } catch {
      return undefined;
    }
  }

  private nextVersion(providerId: string): number {
    let latest = 0;
    for (const name of readdirSync(this.root)) {
      if (!name.endsWith('.json')) continue;
      try {
        const record = JSON.parse(readFileSync(join(this.root, name), 'utf8')) as CredentialRecord;
        if (record.providerId === providerId && Number.isSafeInteger(record.version)) {
          latest = Math.max(latest, record.version);
        }
      } catch {
        // Ignore unrelated and incomplete files while allocating the next provider version.
      }
    }
    return latest + 1;
  }

  private readRecord(reference: CredentialRef): CredentialRecord | undefined {
    if (
      reference.kind !== 'vault' ||
      !/^[0-9a-f-]{36}$/iu.test(reference.id) ||
      !Number.isSafeInteger(reference.version)
    ) {
      return undefined;
    }
    try {
      const record = JSON.parse(
        readFileSync(join(this.root, `${reference.id}.json`), 'utf8')
      ) as CredentialRecord;
      if (
        record.recordVersion !== RECORD_VERSION ||
        record.id !== reference.id ||
        record.version !== reference.version ||
        typeof record.providerId !== 'string' ||
        typeof record.origin !== 'string' ||
        typeof record.revoked !== 'boolean'
      ) {
        return undefined;
      }
      return record;
    } catch {
      return undefined;
    }
  }

  private writeRecord(record: CredentialRecord): void {
    const target = join(this.root, `${record.id}.json`);
    const temporary = `${target}.${randomUUID()}.tmp`;
    writeFileSync(temporary, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
    try {
      renameSync(temporary, target);
    } catch (error) {
      rmSync(temporary, { force: true });
      throw error;
    }
  }

  private writeDeploymentSnapshot(record: DeploymentSnapshotRecord): void {
    const target = join(this.root, `${record.id}.snapshot.json`);
    const temporary = `${target}.${randomUUID()}.tmp`;
    writeFileSync(temporary, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
    try {
      renameSync(temporary, target);
    } catch (error) {
      rmSync(temporary, { force: true });
      throw error;
    }
  }
}

class WindowsCurrentUserProtector implements CredentialProtector {
  protect(plaintext: string): string {
    return runPowerShell(encodeBase64, plaintext);
  }

  unprotect(ciphertext: string): string {
    return runPowerShell(decodeBase64, ciphertext);
  }
}

const encodeBase64 = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
[void][System.Reflection.Assembly]::LoadWithPartialName('System.Security')
$payload = [Console]::In.ReadToEnd() | ConvertFrom-Json
$bytes = [System.Text.Encoding]::UTF8.GetBytes($payload.value)
$protected = [Security.Cryptography.ProtectedData]::Protect(
  $bytes,
  $null,
  [Security.Cryptography.DataProtectionScope]::CurrentUser
)
[Console]::Out.Write([Convert]::ToBase64String($protected))
`;

const decodeBase64 = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
[void][System.Reflection.Assembly]::LoadWithPartialName('System.Security')
$payload = [Console]::In.ReadToEnd() | ConvertFrom-Json
$ciphertext = [Convert]::FromBase64String($payload.value)
$plaintext = [Security.Cryptography.ProtectedData]::Unprotect(
  $ciphertext,
  $null,
  [Security.Cryptography.DataProtectionScope]::CurrentUser
)
[Console]::Out.Write([System.Text.Encoding]::UTF8.GetString($plaintext))
`;

function runPowerShell(script: string, value: string): string {
  if (process.platform !== 'win32')
    throw new Error('Credential vault requires Windows current-user encryption');
  const result = spawnSync(
    'powershell.exe',
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
    {
      input: JSON.stringify({ value }),
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15_000,
      maxBuffer: 1024 * 1024,
    }
  );
  if (result.error || result.status !== 0 || !result.stdout) {
    const failureId = result.stderr?.match(/FullyQualifiedErrorId:\s*([^\r\n]+)/u)?.[1];
    const processErrorCode =
      result.error && 'code' in result.error && typeof result.error.code === 'string'
        ? result.error.code
        : undefined;
    const reason =
      processErrorCode ?? failureId ?? `PowerShell exited with code ${result.status ?? 'unknown'}`;
    throw new Error(`Windows current-user credential protection failed: ${reason}`);
  }
  return result.stdout;
}

function normalizeOrigin(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Credential origin must be an absolute HTTP or HTTPS URL');
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) {
    throw new Error(
      'Credential origin must be an HTTP or HTTPS origin without embedded credentials'
    );
  }
  return url.origin;
}
