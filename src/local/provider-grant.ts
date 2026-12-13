import { hasOwnerMode, openPrivateFile, writePrivateFileAtomic } from './private-file.js';
import { configRoot } from '../brand.js';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { join } from 'node:path';
import { ID_PATTERN, SQUIRE_EGRESS_ORIGIN, disabledAdapters, isSquireEgressEndpoint, knownAdapters, migratedAdapters, safePublicHttpsOrigin } from '../registry.js';
import type { DeclarativeGrantReceipt } from '../registry.js';
import type { FreeApiGrant } from './free-api.js';
import type { SquireGrantSource } from './setup-squire.js';
export { listSquireApiKeyCredentials } from './setup-squire.js';
export type { SquireApiKeyLookup, SquireGrantSource } from './setup-squire.js';
import {
  credentialFingerprint,
  defaultProviderOrigin,
  isCredentialFingerprint,
  isVaultProvider,
  readVaultGrant,
  validateDirectOrigin,
  validateProviderEndpoint,
  validateVaultToken,
  withNamedLock,
  writeVaultEntry
} from './vault.js';
import type { VaultEntrySource, VaultProvider } from './vault.js';

export const providerGrantDirectory = () => configRoot();
const SQUIRE_GRANT_LABEL = 'Grunt';

type SquireGrantCall = (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;

export async function standingSquireGrant(directory: string, reference: string, call: SquireGrantCall): Promise<FreeApiGrant> {
  const id = createHash('sha256').update(reference).digest('hex');
  const location = join(directory, 'squire-grants');
  return withNamedLock(location, id, async () => {
    const { grants } = await call('list_app_access', { active_only: true });
    if (!Array.isArray(grants)) throw new Error('Squire did not return app grant metadata');
    const active = grants.filter(grant => grant?.label === SQUIRE_GRANT_LABEL && grant.credential_ref === reference
      && grant.status === 'active' && !grant.revoked_at
      && (grant.expires_at == null || Date.parse(grant.expires_at) > Date.now()));
    if (active.length) {
      const saved = await readGrantFile(id, location).catch(error => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        return undefined;
      }) as { grant_id?: string } | undefined;
      if (!saved?.grant_id || !active.some(grant => grant.grant_id === saved.grant_id)) {
        throw new Error('The active Grunt Squire grant has no matching local token. Revoke it in Squire before creating a replacement');
      }
      return validateSquireEgressGrant(saved);
    }
    const result = await call('grant_app_access', { reference, label: SQUIRE_GRANT_LABEL });
    if (typeof result.grant_id !== 'string' || !result.grant_id) {
      throw new Error('Squire returned an invalid egress grant');
    }
    const grant = validateSquireEgressGrant(result);
    await writeGrantFile(id, { ...grant, grant_id: result.grant_id }, location);
    return grant;
  });
}

function validateSquireEgressGrant(value: unknown): FreeApiGrant {
  const grant = validateProviderGrant(value);
  if (!isSquireEgressEndpoint(new URL(grant.base_url))) throw new Error('Squire returned an invalid egress endpoint');
  return grant;
}

export const LOCAL_VAULT_REFERENCE_PREFIX = 'vault://grunt-local/';
export function localVaultReference(provider: string): string {
  return `${LOCAL_VAULT_REFERENCE_PREFIX}${provider}`;
}
export function isLocalVaultReference(reference: string): boolean {
  return reference.startsWith(LOCAL_VAULT_REFERENCE_PREFIX);
}
export function parseLocalVaultReference(reference: string): string | undefined {
  if (!isLocalVaultReference(reference)) return undefined;
  const id = reference.slice(LOCAL_VAULT_REFERENCE_PREFIX.length);
  return id.length > 0 && !id.includes('/') ? id : undefined;
}
type Provider = 'kilo' | 'goedel' | 'crowllm' | 'fikra' | 'openference' | 'darus' | 'aperture-ai' | 'millionseek' | 'ifm';
export interface ResolvedSquireGrant extends FreeApiGrant {
  transport: 'direct' | 'egress';
  storedInVault: boolean;
  // A passkey-approved export that was staged rather than written to the vault.
  exported?: boolean;
}
function name(provider: Provider) {
  if (provider !== 'kilo' && provider !== 'goedel' && provider !== 'crowllm' && provider !== 'fikra' && provider !== 'openference' && provider !== 'darus' && provider !== 'aperture-ai' && provider !== 'millionseek' && provider !== 'ifm') throw new Error('Invalid private provider');
  return provider;
}
export function validateProviderGrant(value: unknown): FreeApiGrant {
  const grant = value as Partial<FreeApiGrant> | null;
  if (!grant || typeof grant.base_url !== 'string' || typeof grant.token !== 'string' || !grant.token.trim()) throw new Error('Invalid private provider grant');
  let url: URL;
  try { url = new URL(grant.base_url); } catch { throw new Error('Invalid private provider endpoint'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new Error('Invalid private provider endpoint');
  return { base_url: grant.base_url.replace(/\/$/, ''), token: grant.token };
}
export function validatePinnedProviderGrant(
  provider: VaultProvider,
  value: unknown,
  options: { strictEgressLength?: boolean } = {}
): FreeApiGrant {
  const grant = value as Partial<FreeApiGrant> | null;
  if (!grant || typeof grant.base_url !== 'string') throw new Error('Invalid private provider grant');
  const token = validateVaultToken(grant.token);
  const endpoint = validateProviderEndpoint(provider, grant.base_url, options);
  return { base_url: endpoint.base_url, token };
}
export async function materializeDirectGrant(
  provider: VaultProvider,
  input: { token: string; origin?: string; source?: VaultEntrySource },
  location = providerGrantDirectory()
): Promise<FreeApiGrant> {
  const saved = await writeVaultEntry(provider, {
    api_key: input.token,
    origin: input.origin ?? defaultProviderOrigin(provider),
    source: input.source ?? 'local'
  }, location);
  return { base_url: saved.origin, token: validateVaultToken(input.token) };
}
function isDirectOrigin(provider: string, baseUrl: string): boolean {
  if (!isVaultProvider(provider)) return false;
  try {
    validateDirectOrigin(provider, baseUrl);
    return true;
  } catch {
    return false;
  }
}
/**
 * Resolves a captured provider credential reference into a direct local Grunt
 * vault grant when captured in-process via embedded signup, or into a legacy
 * Squire egress grant / opt-in passkey export for backwards compatibility.
 */
export async function resolveSquireGrant(
  provider: string,
  reference: string,
  squire: SquireGrantSource,
  options: {
    directory?: string;
    signal?: AbortSignal;
    background?: boolean;
    exportToVault?: boolean;
    stageExport?: boolean;
    notify?: (line: string) => void;
    onApproval?: (info: { approvalId: string; approvalUrl: string }) => Promise<void> | void;
  } = {}
): Promise<ResolvedSquireGrant> {
  options.signal?.throwIfAborted();
  if (isLocalVaultReference(reference)) {
    const staged = squire.stagedGrant?.(provider);
    if (staged) {
      return { ...validateProviderGrant(staged), transport: 'direct', storedInVault: false };
    }
    if (isVaultProvider(provider)) {
      const vaulted = await readVaultGrant(provider, options.directory ?? configRoot());
      if (!vaulted) throw new Error(`No stored local Grunt vault key for ${provider}`);
      return { base_url: vaulted.base_url, token: vaulted.token, transport: 'direct', storedInVault: true };
    }
    const grant = validateProviderGrant(await squire.credentials.grant(reference));
    return {
      ...grant,
      transport: 'direct',
      storedInVault: false
    };
  }
  if (options.exportToVault === true && isVaultProvider(provider) && typeof squire.materializeDirectVaultGrant === 'function') {
    try {
      const direct = await squire.materializeDirectVaultGrant(provider, reference, {
        ...(options.directory ? { directory: options.directory } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        waitForApproval: !options.background,
        ...(options.stageExport ? { stage: true } : {}),
        onApproval: info => {
          if (options.onApproval) return options.onApproval(info);
          options.notify?.(`${provider}: confirm Squire passkey export at ${info.approvalUrl} to store key in local Grunt vault`);
        }
      });
      return options.stageExport
        ? { base_url: direct.base_url, token: direct.token, transport: 'direct', storedInVault: false, exported: true }
        : { base_url: direct.base_url, token: direct.token, transport: 'direct', storedInVault: true };
    } catch {
      options.signal?.throwIfAborted();
    }
  }
  const grant = validateProviderGrant(await squire.credentials.grant(reference));
  return {
    ...grant,
    transport: isDirectOrigin(provider, grant.base_url) ? 'direct' : 'egress',
    storedInVault: false
  };
}
// Several vault entries can match a provider. Use the first whose grant passes the
// provider's own free-route check; undefined when none does.
export async function firstWorkingGrant<T extends FreeApiGrant>(
  references: readonly string[],
  grant: (reference: string) => Promise<T>,
  works: (grant: T) => Promise<boolean>,
  signal?: AbortSignal
): Promise<T | undefined>;
export async function firstWorkingGrant(
  references: readonly string[],
  grant: (reference: string) => Promise<unknown>,
  works: (grant: FreeApiGrant) => Promise<boolean>,
  signal?: AbortSignal
): Promise<FreeApiGrant | undefined>;
export async function firstWorkingGrant<T extends FreeApiGrant = FreeApiGrant>(
  references: readonly string[],
  grant: (reference: string) => Promise<unknown>,
  works: (grant: T) => Promise<boolean>,
  signal?: AbortSignal
): Promise<T | undefined> {
  for (const reference of references) {
    signal?.throwIfAborted();
    try {
      const raw = await grant(reference);
      const validated = validateProviderGrant(raw);
      const candidate = (raw && typeof raw === 'object' && !Array.isArray(raw)
        ? { ...(raw as Record<string, unknown>), ...validated }
        : validated) as T;
      const available = await works(candidate);
      signal?.throwIfAborted();
      if (available) return candidate;
    } catch { signal?.throwIfAborted(); }
  }
  return undefined;
}
async function readGrantFile(id: string, location: string): Promise<unknown> {
  const file = await openPrivateFile(join(location, `${id}.json`), constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || !hasOwnerMode(stat, 0o600)) throw new Error('Unsafe private provider grant file');
    return JSON.parse(await file.readFile('utf8'));
  } finally { await file.close(); }
}
export async function readPrivateProviderGrant(
  provider: Provider,
  location: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<unknown> {
  const id = name(provider);
  const vaulted = await readVaultGrant(id, location, env);
  return vaulted ? { base_url: vaulted.base_url, token: vaulted.token } : readGrantFile(id, location);
}
export async function writePrivateProviderGrant(provider: Provider, value: Record<string, unknown> | FreeApiGrant, location: string) {
  await writeGrantFile(name(provider), value, location);
}

async function writeGrantFile(id: string, value: Record<string, unknown> | FreeApiGrant, location: string) {
  await writePrivateFileAtomic(join(location, `${id}.json`), JSON.stringify(value));
}

function declarativeProviderName(id: string): string {
  if (!ID_PATTERN.test(id) || knownAdapters.has(id) && !migratedAdapters.has(id) || disabledAdapters.has(id)) throw new Error('Invalid declarative provider');
  return id;
}

export function declarativeGrantAllowed(grant: FreeApiGrant, baseUrl: string): boolean {
  const expectedOrigin = safePublicHttpsOrigin(baseUrl);
  if (!expectedOrigin) return false;
  let url: URL;
  try { url = new URL(grant.base_url); } catch { return false; }
  if (url.origin === SQUIRE_EGRESS_ORIGIN) {
    return !url.pathname.endsWith('/') && isSquireEgressEndpoint(url);
  }
  return grant.base_url === expectedOrigin;
}

export async function readDeclarativeProviderGrant(id: string, location: string): Promise<unknown> {
  const valid = declarativeProviderName(id);
  if (migratedAdapters.has(id) && isVaultProvider(id)) {
    const vaulted = await readVaultGrant(id, location);
    if (vaulted) return { base_url: vaulted.base_url, token: vaulted.token };
  }
  return readGrantFile(valid, location);
}

export async function writeDeclarativeProviderGrant(id: string, value: Record<string, unknown> | FreeApiGrant, location: string) {
  await writeGrantFile(declarativeProviderName(id), value, location);
}

export function validateGrantReceipt(id: string, config: DeclarativeGrantReceipt, value: unknown, proofRequired = false) {
  const grant = validateProviderGrant(value);
  const proof = value as Record<string, unknown>;
  const fingerprint = credentialFingerprint(grant);
  if (!config.requiredTrue.every(field => proof[field] === true)
    || typeof proof.verified_at !== 'string' || !Number.isFinite(Date.parse(proof.verified_at))) {
    throw new Error(`${id} free account verification is missing`);
  }
  if ((proofRequired || proof.credential_sha256 !== undefined) && proof.credential_sha256 !== fingerprint) {
    throw new Error(`${id} free account verification does not match the current credential`);
  }
  return { ...grant, ...Object.fromEntries(config.requiredTrue.map(field => [field, true])),
    verified_at: proof.verified_at, credential_sha256: fingerprint };
}

export async function readGrantReceipt(id: VaultProvider, config: DeclarativeGrantReceipt, location: string, env?: NodeJS.ProcessEnv) {
  const saved = await readGrantFile(declarativeProviderName(id), location) as Record<string, unknown>;
  const vaulted = await readVaultGrant(id, location, env);
  if (saved?.credential_source === 'vault') {
    if (!vaulted || saved.token !== undefined || !isCredentialFingerprint(saved.credential_sha256)) {
      throw new Error(`Invalid ${id} vault-backed verification receipt`);
    }
    const current = credentialFingerprint(vaulted);
    if (config.allowPreviousCredential) {
      if (saved.credential_sha256 !== current && saved.previous_sha256 !== current) {
        throw new Error(`${id} free account verification is missing`);
      }
      return validateGrantReceipt(id, config, { ...saved, ...vaulted, credential_sha256: current }, true);
    }
    return validateGrantReceipt(id, config, { ...saved, ...vaulted }, true);
  }
  const grant = validateGrantReceipt(id, config, saved);
  if (config.allowPreviousCredential && vaulted && credentialFingerprint(vaulted) !== grant.credential_sha256) {
    throw new Error(`${id} free account verification does not match the current credential`);
  }
  return grant;
}

export async function writeGrantReceipt(id: VaultProvider, config: DeclarativeGrantReceipt, value: unknown, location: string, options: {
  env?: NodeJS.ProcessEnv;
  replacement?: { previous?: FreeApiGrant };
} = {}) {
  const saved = validateGrantReceipt(id, config, value, true);
  const { token: _token, ...receipt } = saved;
  if (options.replacement) {
    validateDirectOrigin(id, saved.base_url);
    if (!config.allowPreviousCredential) throw new Error(`${id} does not support staged credential swaps`);
    const previous = options.replacement.previous;
    await writeDeclarativeProviderGrant(id, {
      ...receipt, credential_source: 'vault',
      ...(previous ? { previous_sha256: credentialFingerprint(previous) } : {})
    }, location);
    return;
  }
  const vaulted = isDirectOrigin(id, saved.base_url) ? await readVaultGrant(id, location, options.env).catch(() => undefined) : undefined;
  await writeDeclarativeProviderGrant(id, vaulted && credentialFingerprint(vaulted) === saved.credential_sha256
    ? { ...receipt, credential_source: 'vault' } : saved, location);
}

export async function readAccountGrant(id: VaultProvider, field: string, location: string, env?: NodeJS.ProcessEnv) {
  const saved = await readGrantFile(declarativeProviderName(id), location) as Record<string, unknown>;
  const account = accountIdentifier(saved?.[field]);
  const grant = saved?.token === undefined ? await readVaultGrant(id, location, env) : saved;
  return { ...validateProviderGrant(grant), [field]: account };
}

export function accountIdentifier(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{32}$/.test(value)) throw new Error('Invalid account identifier');
  return value;
}
