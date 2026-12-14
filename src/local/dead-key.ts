import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { hashFileBuffer, modifyPrivateFileAtomic, readPrivateFileHash } from './private-file.js';
import { SourceError } from './source-contract.js';
import { credentialFingerprint, isVaultProvider, readVaultGrant } from './vault.js';

const DIRECTORY = 'dead-keys';
const MAX_TRACKED = 16;
const staleAuthRejections = new WeakSet<object>();
const sentCredentialFingerprints = new WeakMap<object, string>();

export function attachCredentialFingerprint<T extends object>(
  error: T,
  grantOrFingerprint: { base_url: string; token: string } | string
): T {
  const fp = typeof grantOrFingerprint === 'string' ? grantOrFingerprint : credentialFingerprint(grantOrFingerprint);
  sentCredentialFingerprints.set(error, fp);
  return error;
}

export function getCredentialFingerprint(error: unknown): string | undefined {
  return error && typeof error === 'object' ? sentCredentialFingerprints.get(error) : undefined;
}

export function markStaleAuthRejection(error: unknown): void {
  if (error && typeof error === 'object') staleAuthRejections.add(error);
}

export function isStaleAuthRejection(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && staleAuthRejections.has(error));
}

export function isAuthRejectionText(message: string): boolean {
  return /\b(?:invalid|expired|revoked|unauthorized)\b[\s\S]{0,40}\b(?:api[ _-]?key|token|credentials?|auth(?:entication)?)\b|\b(?:api[ _-]?key|token|credentials?)\b[\s\S]{0,40}\b(?:invalid|expired|revoked|unauthorized)\b|\b(?:invalid_api_key|auth(?:entication)?[ _-](?:failed|invalid))\b/i.test(message);
}

export interface DeadKeyRecord {
  fingerprints: string[];
  references: string[];
  http_status?: number;
  rejected_at: string;
  reason?: string;
  revision?: string;
}

export const deadKeyMarkerPath = (directory: string, provider: string) => {
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(provider) || provider.includes('..')) throw new Error('Invalid provider id');
  return join(directory, DIRECTORY, `${provider}.json`);
};
const markerPath = deadKeyMarkerPath;

/**
 * Only auth rejections of a saved key (HTTP 401, or HTTP 403 explicitly
 * classified as auth_invalid / logged_out) mark a key dead. Transient 5xx,
 * timeouts, quota 429s, and account-ban 403 refusals never mark a key dead.
 */
export function isKeyAuthRejection(error: unknown): boolean {
  if (!(error instanceof SourceError)) return false;
  if (error.failureCause === 'unconfigured' || error.failureCause === 'banned') return false;
  const status = error.diagnostics?.httpStatus;
  if (status === 401) return true;
  if (status === 403) return error.code === 'logged_out' || error.failureCause === 'auth_invalid';
  return error.code === 'logged_out' && status === undefined;
}

function parseRecord(raw: unknown): DeadKeyRecord | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const record = raw as Partial<DeadKeyRecord>;
  const fingerprints = Array.isArray(record.fingerprints)
    ? record.fingerprints.filter((item): item is string => typeof item === 'string' && /^[a-f0-9]{64}$/.test(item))
    : [];
  const references = Array.isArray(record.references)
    ? record.references.filter((item): item is string => typeof item === 'string' && item.length > 0 && item.length <= 256)
    : [];
  if (!fingerprints.length && !references.length) return undefined;
  return {
    fingerprints,
    references,
    ...(typeof record.http_status === 'number' && Number.isSafeInteger(record.http_status) ? { http_status: record.http_status } : {}),
    rejected_at: typeof record.rejected_at === 'string' ? record.rejected_at : new Date(0).toISOString(),
    ...(typeof record.reason === 'string' && record.reason.length <= 240 ? { reason: record.reason } : {}),
    ...(typeof record.revision === 'string' && record.revision.length > 0 && record.revision.length <= 128 ? { revision: record.revision } : {})
  };
}

export function parseDeadKeyBuffer(buf: Buffer | undefined): DeadKeyRecord | undefined {
  if (!buf) return undefined;
  try { return parseRecord(JSON.parse(buf.toString('utf8'))); }
  catch { return undefined; }
}

export async function readDeadKeyHash(directory: string, provider: string): Promise<string | undefined> {
  return readPrivateFileHash(markerPath(directory, provider));
}

export function activeDeadKeysSync(directory: string, provider: string): DeadKeyRecord | undefined {
  const path = markerPath(directory, provider);
  if (!existsSync(path)) return undefined;
  try { return parseRecord(JSON.parse(readFileSync(path, 'utf8'))); }
  catch { return undefined; }
}

export async function readDeadKeys(directory: string, provider: string): Promise<DeadKeyRecord | undefined> {
  let raw: string;
  try { raw = await readFile(markerPath(directory, provider), 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  return parseRecord(JSON.parse(raw));
}

export function hasDeadKeySync(directory: string, provider: string): boolean {
  return activeDeadKeysSync(directory, provider) !== undefined;
}

export async function hasDeadKey(directory: string, provider: string): Promise<boolean> {
  return (await readDeadKeys(directory, provider)) !== undefined;
}

export async function recordDeadKey(
  directory: string,
  provider: string,
  info: {
    grant?: { base_url: string; token: string };
    reference?: string;
    httpStatus?: number;
    reason?: string;
  }
): Promise<DeadKeyRecord> {
  return modifyPrivateFileAtomic(markerPath(directory, provider), current => {
    const existing = current ? (() => { try { return parseRecord(JSON.parse(current.toString('utf8'))); } catch { return undefined; } })() : undefined;
    const fingerprints = [...(existing?.fingerprints ?? [])];
    const references = [...(existing?.references ?? [])];
    if (info.grant) {
      const fp = credentialFingerprint(info.grant);
      const index = fingerprints.indexOf(fp);
      if (index !== -1) fingerprints.splice(index, 1);
      fingerprints.push(fp);
      if (fingerprints.length > MAX_TRACKED) fingerprints.splice(0, fingerprints.length - MAX_TRACKED);
    }
    if (info.reference && info.reference.trim()) {
      const ref = info.reference.trim();
      const index = references.indexOf(ref);
      if (index !== -1) references.splice(index, 1);
      references.push(ref);
      if (references.length > MAX_TRACKED) references.splice(0, references.length - MAX_TRACKED);
    }
    const record: DeadKeyRecord = {
      fingerprints,
      references,
      ...(info.httpStatus !== undefined ? { http_status: info.httpStatus } : existing?.http_status !== undefined ? { http_status: existing.http_status } : {}),
      rejected_at: new Date().toISOString(),
      ...(info.reason ? { reason: info.reason.slice(0, 240) } : {}),
      revision: randomUUID()
    };
    return { next: JSON.stringify(record), result: record };
  });
}

export function isDeadGrantSync(directory: string, provider: string, grant: { base_url: string; token: string }): boolean {
  const record = activeDeadKeysSync(directory, provider);
  if (!record?.fingerprints.length) return false;
  return record.fingerprints.includes(credentialFingerprint(grant));
}

export async function isDeadGrant(directory: string, provider: string, grant: { base_url: string; token: string }): Promise<boolean> {
  const record = await readDeadKeys(directory, provider);
  if (!record?.fingerprints.length) return false;
  return record.fingerprints.includes(credentialFingerprint(grant));
}

export async function isDeadReference(
  directory: string,
  provider: string,
  reference: string,
  options: { localVaultPrefix?: string; stagedGrant?: { base_url: string; token: string } | undefined } = {}
): Promise<boolean> {
  const record = await readDeadKeys(directory, provider);
  if (!record) return false;
  const prefix = options.localVaultPrefix ?? 'vault://grunt-local/';
  if (reference.startsWith(prefix)) {
    if (options.stagedGrant) return record.fingerprints.includes(credentialFingerprint(options.stagedGrant));
    if (isVaultProvider(provider)) {
      const vaulted = await readVaultGrant(provider, directory).catch(() => undefined);
      if (vaulted) return record.fingerprints.includes(credentialFingerprint(vaulted));
    }
  }
  return record.references.includes(reference);
}

/**
 * Records the credential actually sent by a failed request as dead when a live
 * request receives a 401/403 auth rejection. Never falls back to reading a
 * newer key from disk when the sent credential is unknown, and returns false
 * without marking dead if a different replacement key is already installed.
 */
export async function recordCurrentKeyDead(
  directory: string,
  provider: string,
  error: unknown,
  sentGrant: { base_url: string; token: string } | string | undefined,
  // Fingerprint of the key installed now (installedCredentialFingerprint in provider-grant.ts).
  installedFingerprint: string | undefined
): Promise<boolean> {
  if (!isKeyAuthRejection(error)) return false;
  const sent = getCredentialFingerprint(error) ?? sentGrant;
  if (sent === undefined) return false;
  const sentFp = typeof sent === 'string' ? sent : credentialFingerprint(sent);
  if (installedFingerprint && installedFingerprint !== sentFp) {
    // A newer replacement key was installed before this late rejection arrived.
    return false;
  }
  const status = error instanceof SourceError ? error.diagnostics?.httpStatus : undefined;
  if (typeof sent === 'string') {
    await modifyPrivateFileAtomic(markerPath(directory, provider), current => {
      const existing = current ? (() => { try { return parseRecord(JSON.parse(current.toString('utf8'))); } catch { return undefined; } })() : undefined;
      const fingerprints = [...(existing?.fingerprints ?? [])];
      const idx = fingerprints.indexOf(sentFp);
      if (idx !== -1) fingerprints.splice(idx, 1);
      fingerprints.push(sentFp);
      if (fingerprints.length > MAX_TRACKED) fingerprints.splice(0, fingerprints.length - MAX_TRACKED);
      const record: DeadKeyRecord = {
        fingerprints,
        references: [...(existing?.references ?? [])],
        ...(status !== undefined ? { http_status: status } : existing?.http_status !== undefined ? { http_status: existing.http_status } : {}),
        rejected_at: new Date().toISOString(),
        ...(error instanceof Error ? { reason: error.message.slice(0, 240) } : {}),
        revision: randomUUID()
      };
      return { next: JSON.stringify(record), result: true };
    });
    return true;
  }
  await recordDeadKey(directory, provider, {
    grant: sent,
    ...(status !== undefined ? { httpStatus: status } : {}),
    reason: error instanceof Error ? error.message : 'key rejected'
  });
  return true;
}

const deferredDeadKeyClearStorage = new AsyncLocalStorage<(clear: () => Promise<boolean>) => void>();

export function withDeferredDeadKeyClear<T>(
  defer: (clear: () => Promise<boolean>) => void,
  work: () => Promise<T>
): Promise<T> {
  return deferredDeadKeyClearStorage.run(defer, work);
}

async function clearDeadKeysNow(directory: string, provider: string): Promise<boolean> {
  return modifyPrivateFileAtomic(markerPath(directory, provider), current => (
    current === undefined
      ? { unchanged: true, result: false }
      : { next: undefined, result: true }
  ), { createDir: false });
}

function sameDeadKeyVersion(a: DeadKeyRecord, b: DeadKeyRecord): boolean {
  if (a.revision !== b.revision) return false;
  if (a.rejected_at !== b.rejected_at) return false;
  if (a.fingerprints.length !== b.fingerprints.length || a.references.length !== b.references.length) return false;
  for (let i = 0; i < a.fingerprints.length; i++) if (a.fingerprints[i] !== b.fingerprints[i]) return false;
  for (let i = 0; i < a.references.length; i++) if (a.references[i] !== b.references[i]) return false;
  return true;
}

/**
 * Clears the dead-key marker only when its exact on-disk byte hash still
 * matches `expectedHash`, retaining the entire current record whenever a newer
 * or renewed rejection has been written since the snapshot.
 */
export async function clearDeadKeysIfUnchanged(
  directory: string,
  provider: string,
  expectedHash: string | undefined
): Promise<boolean> {
  if (expectedHash === undefined) return false;
  return modifyPrivateFileAtomic(markerPath(directory, provider), current => {
    if (current === undefined) return { unchanged: true, result: false };
    if (hashFileBuffer(current) !== expectedHash) return { unchanged: true, result: false };
    return { next: undefined, result: true };
  }, { createDir: false });
}

/**
 * Clears the dead-key marker only when the on-disk record still matches the
 * exact `superseded` version (including revision and timestamp). Any newer or
 * renewed rejection — even re-recording the same Squire reference — causes the
 * current record to be retained intact.
 */
export async function clearSupersededDeadKeys(
  directory: string,
  provider: string,
  superseded: DeadKeyRecord | undefined
): Promise<boolean> {
  if (!superseded || (!superseded.fingerprints.length && !superseded.references.length)) return false;
  return modifyPrivateFileAtomic(markerPath(directory, provider), current => {
    if (current === undefined) return { unchanged: true, result: false };
    const record = parseDeadKeyBuffer(current);
    if (!record) return { unchanged: true, result: false };
    if (!sameDeadKeyVersion(record, superseded)) return { unchanged: true, result: false };
    return { next: undefined, result: true };
  }, { createDir: false });
}

export async function clearDeadKeys(directory: string, provider: string): Promise<boolean> {
  const defer = deferredDeadKeyClearStorage.getStore();
  if (defer) {
    const expectedHash = await readDeadKeyHash(directory, provider).catch(() => undefined);
    defer(() => clearDeadKeysIfUnchanged(directory, provider, expectedHash));
    return true;
  }
  return clearDeadKeysNow(directory, provider);
}
