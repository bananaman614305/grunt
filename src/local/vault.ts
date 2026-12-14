import { AsyncLocalStorage } from 'node:async_hooks';
import { ensurePrivateDirectory, readPrivateJson, withSqliteLockFile, writeAtomicPrivateFileUnlocked } from './private-file.js';
import { configRoot, gruntEnv } from '../brand.js';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { isSquireEgressEndpoint, SQUIRE_EGRESS_ORIGIN } from '../registry.js';
import type { DeclarativeAppInstaller } from '../registry.js';
import { isRecord } from './plain-object.js';

const MAX_VAULT_BYTES = 512 * 1024;
const VAULT_LOCK_TIMEOUT_MS = 10_000;
const TOKEN_PATTERN = /^[\x21-\x7e]{1,16384}$/;
const SHA256_HEX = /^[a-f0-9]{64}$/;

/**
 * Exact pinned HTTPS origins each provider's local vault key is allowed to call
 * for inference. Keeping this allowlist strict prevents a misconfigured or
 * tampered grant from sending a provider API key to an untrusted host.
 */
interface VaultProviderOrigins {
  origins: readonly string[];
  legacyOrigins?: readonly string[];
  requireEnvOrigin?: boolean;
}

const vaultProviders = {
  beatapi: { origins: ['https://api.beatapi.io'] },
  pollinations: { origins: ['https://gen.pollinations.ai'] },
  zro: { origins: ['https://zro.moonmath.ai'] },
  tokenharbor: { origins: ['https://tokenharbor.ai'] },
  runcrate: { origins: ['https://api.runcrate.ai'] },
  nvidia: { origins: ['https://integrate.api.nvidia.com'] },
  kilo: { origins: ['https://api.kilo.ai', 'https://ai-gateway.kilo.ai'] },
  kenari: { origins: ['https://kenari.id'] },
  numes: { origins: ['https://api.numes.ai'] },
  goedel: { origins: ['https://api.goedelmachines.com'] },
  crowllm: { origins: ['https://crowllm.com'] },
  fikra: { origins: ['https://api.fikraapi.co.ke'] },
  openference: { origins: ['https://api.openference.com'] },
  // Old entries remain listable and replaceable. Grants require the current origin.
  darus: { origins: ['https://gtw.ai.id'], legacyOrigins: ['https://gateway.darusalfatah.id'], requireEnvOrigin: true },
  'aperture-ai': { origins: ['https://www.aperture-ai.run', 'https://aperture-ai.run'] },
  millionseek: { origins: ['https://100milionseek.top'] },
  ifm: { origins: ['https://api.ifm.ai'] },
  cloudflare: { origins: ['https://api.cloudflare.com'] },
  gemini: { origins: ['https://generativelanguage.googleapis.com'] },
  groq: { origins: ['https://api.groq.com'] },
  cerebras: { origins: ['https://api.cerebras.ai'] },
  ccode: { origins: ['https://api.ccode.si'] }
} as const satisfies Record<string, VaultProviderOrigins>;

export type VaultProvider = keyof typeof vaultProviders;
const providerOrigins: Readonly<Record<VaultProvider, VaultProviderOrigins>> = vaultProviders;
export const PROVIDER_DIRECT_ORIGINS = Object.fromEntries<readonly string[]>(
  Object.entries(vaultProviders).map(([provider, config]) => [provider, config.origins])
) as Readonly<Record<VaultProvider, readonly string[]>>;

// A downloaded registry can describe the sign-in screen. These local pins
// control which exact CLI package versions can receive an existing vault key.
const terminalVaultPackages: Readonly<Partial<Record<VaultProvider, { package: string; bin: string; version: string }>>> = {
  ccode: { package: '@ccode-si/cli', bin: 'ccode', version: '1.12.3' }
};

function isLegacyOrigin(provider: VaultProvider, origin: string | undefined): boolean {
  return origin !== undefined && providerOrigins[provider].legacyOrigins?.includes(origin) === true;
}

/**
 * Exact pinned HTTPS origins a provider's local vault key is allowed to call
 * for read-only billing/account verification when the provider hosts its
 * billing API on a dedicated first-party origin separate from its inference
 * host (for example, Runcrate's Infrastructure/Billing API at
 * https://www.runcrate.ai/api/v1 per https://www.runcrate.ai/openapi.json,
 * authenticated with the same ApiKeyAuth Bearer rc_live_* token).
 */
export const PROVIDER_VERIFICATION_ORIGINS: Partial<Record<VaultProvider, readonly string[]>> = {
  runcrate: ['https://www.runcrate.ai']
};

export type VaultEntrySource = 'local' | 'squire' | 'import';

export interface VaultEntry {
  api_key: string;
  origin: string;
  source: VaultEntrySource;
  updated_at: string;
}

export interface VaultEntrySummary {
  provider: VaultProvider;
  origin: string;
  source: VaultEntrySource | 'env';
  updated_at?: string;
}

export interface DirectVaultGrant {
  base_url: string;
  token: string;
  source: VaultEntrySource | 'env';
}

interface VaultStore {
  version: 1;
  providers: Partial<Record<VaultProvider, VaultEntry>>;
}

export function isVaultProvider(value: string): value is VaultProvider {
  return Object.hasOwn(vaultProviders, value);
}

export function assertVaultProvider(value: string): VaultProvider {
  if (!isVaultProvider(value)) throw new Error('Unsupported local vault provider');
  return value;
}

export function providerDirectOrigins(provider: VaultProvider): readonly string[] {
  return providerOrigins[assertVaultProvider(provider)].origins;
}

export function providerVerificationOrigins(provider: VaultProvider): readonly string[] {
  return PROVIDER_VERIFICATION_ORIGINS[assertVaultProvider(provider)] ?? [];
}

export function providerAllowedRequestOrigins(provider: VaultProvider): readonly string[] {
  const id = assertVaultProvider(provider);
  return [...new Set([...providerDirectOrigins(id), ...providerVerificationOrigins(id)])];
}

export function defaultProviderOrigin(provider: VaultProvider): string {
  return providerDirectOrigins(provider)[0]!;
}

export function vaultPath(directory = configRoot()): string {
  return join(directory, 'vault.json');
}

export function vaultLockPath(directory = configRoot()): string {
  return join(directory, '.vault-lock.db');
}

export function isCredentialFingerprint(value: unknown): value is string {
  return typeof value === 'string' && SHA256_HEX.test(value);
}

export function credentialFingerprint(grant: { base_url: string; token: string }): string {
  return createHash('sha256')
    .update(`${grant.base_url.replace(/\/$/, '')}\0${grant.token}`)
    .digest('hex');
}

const envSlug = (provider: VaultProvider) => provider.toUpperCase().replace(/-/g, '_');

export function vaultEnvKeyName(provider: VaultProvider): string {
  return `GRUNT_VAULT_${envSlug(assertVaultProvider(provider))}_KEY`;
}

export function validateVaultToken(value: unknown): string {
  if (typeof value !== 'string' || !TOKEN_PATTERN.test(value)) {
    throw new Error('Invalid local vault API key');
  }
  return value;
}

function directHttpsOrigin(baseUrl: string): string | undefined {
  if (typeof baseUrl !== 'string' || /[?#]/.test(baseUrl)) return undefined;
  let url: URL;
  try { url = new URL(baseUrl); } catch { return undefined; }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash
    || (url.pathname !== '' && url.pathname !== '/')) return undefined;
  return url.origin;
}

export function validateDirectOrigin(provider: VaultProvider, baseUrl: string): string {
  const allowed = providerDirectOrigins(provider);
  const origin = directHttpsOrigin(baseUrl);
  if (!origin || !allowed.includes(origin)) {
    throw new Error(`Untrusted direct HTTPS origin for ${provider}`);
  }
  return origin;
}

export function validateVerificationOrigin(provider: VaultProvider, baseUrl: string): string {
  const allowed = providerVerificationOrigins(provider);
  const origin = directHttpsOrigin(baseUrl);
  if (!origin || !allowed.includes(origin)) {
    throw new Error(`Untrusted verification HTTPS origin for ${provider}`);
  }
  return origin;
}

export function validateProviderRequestUrl(
  provider: VaultProvider,
  rawUrl: string,
  scope: 'direct' | 'verification'
): string {
  if (typeof rawUrl !== 'string' || /#/.test(rawUrl)) {
    throw new Error(`Untrusted ${scope} request URL for ${provider}`);
  }
  let url: URL;
  try { url = new URL(rawUrl); } catch { throw new Error(`Untrusted ${scope} request URL for ${provider}`); }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
    throw new Error(`Untrusted ${scope} request URL for ${provider}`);
  }
  if (scope === 'direct') validateDirectOrigin(provider, url.origin);
  else validateVerificationOrigin(provider, url.origin);
  return url.href;
}

export function validateProviderEndpoint(
  provider: VaultProvider,
  baseUrl: string,
  options: { strictEgressLength?: boolean } = {}
): { base_url: string; transport: 'direct' | 'egress' } {
  const strictLength = options.strictEgressLength ?? true;
  if (typeof baseUrl !== 'string' || /[?#]/.test(baseUrl)) {
    throw new Error(`Invalid endpoint for ${provider}`);
  }
  let url: URL;
  try { url = new URL(baseUrl); } catch { throw new Error(`Invalid endpoint for ${provider}`); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error(`Invalid endpoint for ${provider}`);
  }
  if (url.origin === SQUIRE_EGRESS_ORIGIN) {
    if (!isSquireEgressEndpoint(url, strictLength)) throw new Error(`Invalid egress endpoint for ${provider}`);
    return { base_url: url.href.replace(/\/$/, ''), transport: 'egress' };
  }
  return { base_url: validateDirectOrigin(provider, baseUrl), transport: 'direct' };
}

function assertPrivateDirectory(directory: string, create = false): Promise<void> {
  return ensurePrivateDirectory(directory, { create, message: 'Unsafe local vault directory' });
}

function parseVaultEntry(provider: VaultProvider, value: unknown): VaultEntry {
  if (!isRecord(value)) throw new Error('Invalid local vault entry');
  const api_key = validateVaultToken(value.api_key);
  const storedOrigin = typeof value.origin === 'string' ? value.origin : '';
  const origin = isLegacyOrigin(provider, storedOrigin)
    ? storedOrigin : validateDirectOrigin(provider, storedOrigin);
  const source = value.source;
  if (source !== 'local' && source !== 'squire' && source !== 'import') {
    throw new Error('Invalid local vault entry');
  }
  const updated_at = value.updated_at;
  if (typeof updated_at !== 'string' || !Number.isFinite(Date.parse(updated_at))) {
    throw new Error('Invalid local vault entry');
  }
  return { api_key, origin, source, updated_at };
}

async function readVaultStore(directory = configRoot()): Promise<VaultStore | undefined> {
  let raw: unknown;
  let directoryChecked = false;
  try {
    raw = await readPrivateJson(vaultPath(directory), {
      maxBytes: MAX_VAULT_BYTES,
      message: 'Unsafe local vault file',
      // An existing vault is trusted only inside a private directory.
      afterOpen: async () => { await assertPrivateDirectory(directory, false); directoryChecked = true; }
    });
  } catch (error) {
    if (!directoryChecked || error instanceof Error && error.message === 'Unsafe local vault file') throw error;
    throw new Error('Invalid local vault format');
  }
  if (raw === undefined) return undefined;
  try {
    if (!isRecord(raw) || raw.version !== 1 || !isRecord(raw.providers)) {
      throw new Error('Invalid local vault format');
    }
    const providers: Partial<Record<VaultProvider, VaultEntry>> = {};
    for (const [key, entry] of Object.entries(raw.providers)) {
      if (!isVaultProvider(key)) throw new Error('Invalid local vault format');
      providers[key] = parseVaultEntry(key, entry);
    }
    return { version: 1, providers };
  } catch (error) {
    if (error instanceof Error && (error.message.startsWith('Unsafe local vault') || error.message.startsWith('Invalid local vault') || error.message.startsWith('Untrusted direct'))) {
      throw error;
    }
    throw new Error('Invalid local vault format');
  }
}

async function withVaultFileLock<T>(
  directory: string,
  lockPath: string,
  work: () => Promise<T>,
  options: { timeoutMs?: number | undefined; signal?: AbortSignal | undefined } = {}
): Promise<T> {
  options.signal?.throwIfAborted();
  await assertPrivateDirectory(directory, true);
  return withSqliteLockFile(lockPath, work, {
    signal: options.signal,
    timeoutMs: options.timeoutMs ?? VAULT_LOCK_TIMEOUT_MS,
    timeoutMessage: 'Timed out waiting for local Grunt vault lock',
    unsafeMessage: 'Unsafe local vault lockfile'
  });
}

/**
 * A separate OS-released lock database for a multi-step update that itself
 * writes the vault (so it cannot hold the vault lock).
 */
export function withNamedLock<T>(
  directory: string,
  name: string,
  work: () => Promise<T>,
  options: { timeoutMs?: number; signal?: AbortSignal | undefined } = {}
): Promise<T> {
  if (!/^[a-z0-9-]+$/.test(name)) throw new Error('Invalid lock name');
  return withVaultFileLock(directory, join(directory, `.${name}-lock.db`), work, options);
}

export function withVaultLock<T>(
  directory: string,
  work: () => Promise<T>,
  options: { timeoutMs?: number; signal?: AbortSignal | undefined } = {}
): Promise<T> {
  return withVaultFileLock(directory, vaultLockPath(directory), work, options);
}

async function persistVaultStore(store: VaultStore, directory: string): Promise<void> {
  await assertPrivateDirectory(directory, true);
  await writeAtomicPrivateFileUnlocked(vaultPath(directory), JSON.stringify(store, null, 2));
}

export function readVaultEnvGrant(
  provider: VaultProvider,
  env: NodeJS.ProcessEnv = process.env
): DirectVaultGrant | undefined {
  const id = assertVaultProvider(provider);
  const slug = envSlug(id);
  const rawKey = gruntEnv(`VAULT_${slug}_KEY`, env);
  if (rawKey === undefined || rawKey === '') return undefined;
  const rawOrigin = gruntEnv(`VAULT_${slug}_ORIGIN`, env);
  if (rawOrigin ? isLegacyOrigin(id, directHttpsOrigin(rawOrigin)) : providerOrigins[id].requireEnvOrigin) return undefined;
  const token = validateVaultToken(rawKey);
  const base_url = validateDirectOrigin(id, rawOrigin || defaultProviderOrigin(id));
  return { base_url, token, source: 'env' };
}

export async function readVaultEntry(
  provider: VaultProvider,
  directory = configRoot()
): Promise<VaultEntry | undefined> {
  const id = assertVaultProvider(provider);
  const store = await readVaultStore(directory);
  return store?.providers[id];
}

export async function readTerminalVaultKey(
  id: string, key: string, installer: DeclarativeAppInstaller, directory: string
): Promise<string | undefined> {
  const trusted = isVaultProvider(id) ? terminalVaultPackages[id] : undefined;
  if (key !== id || !trusted || installer.type !== 'npm' || installer.package !== trusted.package
    || installer.bin !== trusted.bin || installer.version !== trusted.version || installer.allowPostinstall) {
    throw new Error(`${id} is not authorized to use a local vault key in its terminal`);
  }
  return (await readVaultEntry(assertVaultProvider(id), directory))?.api_key;
}

export async function readVaultGrant(
  provider: VaultProvider,
  directory = configRoot(),
  env: NodeJS.ProcessEnv = process.env
): Promise<DirectVaultGrant | undefined> {
  const id = assertVaultProvider(provider);
  const fromEnv = readVaultEnvGrant(id, env);
  if (fromEnv) return fromEnv;
  const entry = await readVaultEntry(id, directory);
  if (!entry || isLegacyOrigin(id, entry.origin)) return undefined;
  return { base_url: entry.origin, token: entry.api_key, source: entry.source };
}

export interface VaultMutation {
  provider: VaultProvider;
  directory: string;
  prior: VaultEntry | undefined;
  written: VaultEntry | undefined;
}

export type VaultMutationObserver = (change: VaultMutation) => void;
const vaultMutationStorage = new AsyncLocalStorage<VaultMutationObserver>();

export function withVaultMutationObserver<T>(
  observer: VaultMutationObserver,
  work: () => Promise<T>
): Promise<T> {
  return vaultMutationStorage.run(observer, work);
}

export function sameVaultEntryValue(a: VaultEntry | undefined, b: VaultEntry | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.api_key === b.api_key && a.origin === b.origin && a.source === b.source && a.updated_at === b.updated_at;
}

export async function writeVaultEntry(
  provider: VaultProvider,
  input: { api_key: string; origin?: string; source?: VaultEntrySource },
  directory = configRoot()
): Promise<VaultEntrySummary> {
  const id = assertVaultProvider(provider);
  const api_key = validateVaultToken(input.api_key);
  const origin = validateDirectOrigin(id, input.origin ?? defaultProviderOrigin(id));
  const source: VaultEntrySource = input.source ?? 'local';
  const updated_at = new Date().toISOString();
  await withVaultLock(directory, async () => {
    await assertPrivateDirectory(directory, true);
    const store = (await readVaultStore(directory)) ?? { version: 1 as const, providers: {} };
    const prior = store.providers[id] ? { ...store.providers[id]! } : undefined;
    const written: VaultEntry = { api_key, origin, source, updated_at };
    store.providers[id] = written;
    await persistVaultStore(store, directory);
    vaultMutationStorage.getStore()?.({ provider: id, directory, prior, written: { ...written } });
  });
  return { provider: id, origin, source, updated_at };
}

export async function deleteVaultEntry(
  provider: VaultProvider,
  directory = configRoot()
): Promise<boolean> {
  const id = assertVaultProvider(provider);
  return withVaultLock(directory, async () => {
    const store = await readVaultStore(directory);
    if (!store || !store.providers[id]) return false;
    const prior = { ...store.providers[id]! };
    delete store.providers[id];
    await persistVaultStore(store, directory);
    vaultMutationStorage.getStore()?.({ provider: id, directory, prior, written: undefined });
    return true;
  });
}

export async function restoreVaultEntryIfCurrent(
  provider: VaultProvider,
  expectedWritten: VaultEntry | undefined,
  prior: VaultEntry | undefined,
  directory = configRoot()
): Promise<boolean> {
  const id = assertVaultProvider(provider);
  return withVaultLock(directory, async () => {
    const store = await readVaultStore(directory);
    const current = store?.providers[id];
    if (!sameVaultEntryValue(current, expectedWritten)) return false;
    if (prior) {
      await assertPrivateDirectory(directory, true);
      const next = store ?? { version: 1 as const, providers: {} };
      next.providers[id] = { ...prior };
      await persistVaultStore(next, directory);
      return true;
    }
    if (!store?.providers[id]) return false;
    delete store.providers[id];
    await persistVaultStore(store, directory);
    return true;
  });
}

export async function listVaultEntries(
  directory = configRoot(),
  env: NodeJS.ProcessEnv = process.env
): Promise<VaultEntrySummary[]> {
  const store = await readVaultStore(directory);
  const summaries = new Map<VaultProvider, VaultEntrySummary>();
  for (const [key, entry] of Object.entries(store?.providers ?? {})) {
    if (!isVaultProvider(key) || !entry) continue;
    summaries.set(key, {
      provider: key,
      origin: entry.origin,
      source: entry.source,
      updated_at: entry.updated_at
    });
  }
  for (const provider of Object.keys(vaultProviders) as VaultProvider[]) {
    const fromEnv = readVaultEnvGrant(provider, env);
    if (fromEnv) {
      summaries.set(provider, {
        provider,
        origin: fromEnv.base_url,
        source: 'env'
      });
    }
  }
  return [...summaries.values()].sort((a, b) => a.provider.localeCompare(b.provider));
}

const API_KEY_FIELD_NAMES = new Set(['apikey', 'key', 'token', 'value', 'secret', 'apitoken', 'accesstoken']);

export function isApiKeyFieldName(field: string, provider: string): boolean {
  if (typeof field !== 'string') return false;
  const prefix = provider.toLowerCase().replace(/[^a-z0-9]/g, '');
  const normalized = field.toLowerCase().replace(/[^a-z0-9]/g, '');
  const stripped = prefix && normalized.startsWith(prefix) ? normalized.slice(prefix.length) : normalized;
  return API_KEY_FIELD_NAMES.has(stripped);
}

export function extractCredentialSecret(
  fields: Record<string, unknown>,
  provider: string
): string | undefined {
  const entries = Object.entries(fields).filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string' && TOKEN_PATTERN.test(entry[1])
  );
  const match = entries.find(([field]) => isApiKeyFieldName(field, provider));
  if (match) return match[1];
  return entries.length === 1 ? entries[0]![1] : undefined;
}

export function redactVaultSecrets(text: string, secrets: readonly string[] = []): string {
  let sanitized = text;
  const literal = [...new Set(secrets.filter(value => typeof value === 'string' && value.length >= 4))]
    .sort((a, b) => b.length - a.length);
  for (const secret of literal) {
    sanitized = sanitized.split(secret).join('[redacted]');
  }
  return sanitized
    .replace(/\b(?:Bearer|Basic)\s+\S+/gi, '[redacted]')
    .replace(/(https?:\/\/)[^/\s@]+@/gi, '$1[redacted]@')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|sk_[A-Za-z0-9_-]{8,}|gsk_[A-Za-z0-9_-]{8,}|nvapi-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_-]{8,}|eyJ[A-Za-z0-9_+/.=-]{16,})/g, '[redacted]');
}
