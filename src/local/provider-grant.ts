import { hasOwnerMode, openPrivateFile, writePrivateFileAtomic } from './private-file.js';
import { configRoot } from '../brand.js';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { join } from 'node:path';
import { ID_PATTERN, SQUIRE_EGRESS_ORIGIN, bundledRuntimeRegistry, disabledAdapters, isDeclarativeAdapter, isSquireEgressEndpoint, knownAdapters, migratedAdapters, safePublicHttpsOrigin } from '../registry.js';
import type { DeclarativeAccountPath, DeclarativeGrantReceipt } from '../registry.js';
import type { FreeApiGrant } from './free-api.js';
import { SetupOwnerAction } from './setup-failure.js';
import { logSetupDebug } from './setup-debug.js';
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
import type { DirectVaultGrant, VaultEntrySource, VaultProvider } from './vault.js';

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
      if (saved?.grant_id && active.some(grant => grant.grant_id === saved.grant_id)) {
        return validateSquireEgressGrant(saved);
      }
      // Another installation may still be using the active grant.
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
    } catch (error) {
      options.signal?.throwIfAborted();
      // The owner must approve the export; an egress grant would bypass that choice.
      if (error instanceof SetupOwnerAction) throw error;
      // Any other export failure keeps setup going on the Squire egress grant below.
      logSetupDebug(`${provider} vault export`, error);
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
  return savedRecord(await resolveProviderCredential(provider, location, 'private', { env }));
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
  return savedRecord(await resolveProviderCredential(id, location, 'declarative'));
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
  const { grant, proof } = await resolveProviderCredential(id, location, { kind: 'receipt', config }, { env });
  return { ...grant, ...Object.fromEntries(proof!.fields.map(field => [field, true])),
    verified_at: proof!.verified_at, credential_sha256: proof!.credential_sha256 };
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
  const { grant, account } = await resolveProviderCredential(id, location, { kind: 'account', field }, { env });
  return { ...grant, [field]: account! };
}

export function accountIdentifier(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{32}$/.test(value)) throw new Error('Invalid account identifier');
  return value;
}

export type ProviderCredentialMode =
  | 'private'
  | 'declarative'
  | { kind: 'receipt'; config: DeclarativeGrantReceipt }
  // With `path`, the grant and fingerprint are scoped to the account URL that requests use.
  | { kind: 'account'; field: string; path?: Pick<DeclarativeAccountPath, 'prefix' | 'suffix'> };

export interface VerifiedGrantProof {
  fields: string[];
  verified_at: string;
  // Always the fingerprint of the active credential.
  credential_sha256: string;
  // 'previous' when an interrupted staged rotation left the receipt bound to the prior key.
  matched: 'current' | 'previous';
}

export interface ResolvedProviderCredential {
  grant: FreeApiGrant;
  origin: string;
  source: 'env' | 'vault' | 'file';
  fingerprint: string;
  proof?: VerifiedGrantProof;
  account?: string;
  // The private grant file contents when the file was read.
  saved?: unknown;
}

/**
 * The one reader for a provider's active credential. Precedence per mode:
 * private and migrated declarative use the env override or vault, else the
 * grant file; receipt uses the vault only when the receipt says so; account
 * uses an inline file token, else the env override or vault.
 */
export async function resolveProviderCredential(
  id: string,
  location: string,
  mode: ProviderCredentialMode,
  options: { env?: NodeJS.ProcessEnv | undefined } = {}
): Promise<ResolvedProviderCredential> {
  const env = options.env ?? process.env;
  if (mode === 'private') return vaultThenFile(name(id as Provider), location, env);
  const file = declarativeProviderName(id);
  if (mode === 'declarative') {
    return migratedAdapters.has(id) && isVaultProvider(id) ? vaultThenFile(id, location, env) : fromFile(file, location);
  }
  const saved = await readGrantFile(file, location) as Record<string, unknown>;
  const vault = async () => isVaultProvider(id) ? readVaultGrant(id, location, env) : undefined;
  if (mode.kind === 'account') {
    const account = accountIdentifier(saved?.[mode.field]);
    const resolved = saved?.token === undefined ? fromVault(await vault(), saved) : fromSaved(saved);
    if (!mode.path) return { ...resolved, account };
    const grant = accountScopedGrant(resolved.grant, account, mode.path);
    return { ...resolved, ...describe(grant, resolved.source), account };
  }
  return receiptCredential(id, mode.config, saved, await vault());
}

function receiptCredential(id: string, config: DeclarativeGrantReceipt, saved: Record<string, unknown>, vaulted: DirectVaultGrant | undefined) {
  if (saved?.credential_source === 'vault') {
    if (!vaulted || saved.token !== undefined || !isCredentialFingerprint(saved.credential_sha256)) {
      throw new Error(`Invalid ${id} vault-backed verification receipt`);
    }
    const current = credentialFingerprint(vaulted);
    let matched: VerifiedGrantProof['matched'] = 'current';
    if (config.allowPreviousCredential && saved.credential_sha256 !== current) {
      if (saved.previous_sha256 !== current) throw new Error(`${id} free account verification is missing`);
      matched = 'previous';
    }
    const proof = validateGrantReceipt(id, config, {
      ...saved, ...vaulted, ...(config.allowPreviousCredential ? { credential_sha256: current } : {})
    }, true);
    return { ...fromVault(vaulted, saved), proof: grantProof(config, proof, matched) };
  }
  const proof = validateGrantReceipt(id, config, saved);
  if (config.allowPreviousCredential && vaulted && credentialFingerprint(vaulted) !== proof.credential_sha256) {
    throw new Error(`${id} free account verification does not match the current credential`);
  }
  return { ...fromSaved(saved), proof: grantProof(config, proof, 'current') };
}

function grantProof(config: DeclarativeGrantReceipt, proof: { verified_at: unknown; credential_sha256: string }, matched: VerifiedGrantProof['matched']): VerifiedGrantProof {
  return { fields: [...config.requiredTrue], verified_at: proof.verified_at as string, credential_sha256: proof.credential_sha256, matched };
}

async function vaultThenFile(id: string, location: string, env: NodeJS.ProcessEnv): Promise<ResolvedProviderCredential> {
  const vaulted = isVaultProvider(id) ? await readVaultGrant(id, location, env) : undefined;
  return vaulted ? fromVault(vaulted) : fromFile(id, location);
}

async function fromFile(id: string, location: string): Promise<ResolvedProviderCredential> {
  return fromSaved(await readGrantFile(id, location));
}

function fromSaved(saved: unknown): ResolvedProviderCredential {
  return { ...describe(validateProviderGrant(saved), 'file'), saved };
}

function fromVault(vaulted: DirectVaultGrant | undefined, saved?: unknown): ResolvedProviderCredential {
  const grant = validateProviderGrant(vaulted);
  return { ...describe(grant, vaulted!.source === 'env' ? 'env' : 'vault'), ...(saved !== undefined ? { saved } : {}) };
}

function describe(grant: FreeApiGrant, source: ResolvedProviderCredential['source']) {
  return { grant, origin: new URL(grant.base_url).origin, source, fingerprint: credentialFingerprint(grant) };
}

// The raw grant file when it was the source, else only the grant.
function savedRecord(resolved: ResolvedProviderCredential): unknown {
  return resolved.source === 'file' ? resolved.saved : { base_url: resolved.grant.base_url, token: resolved.grant.token };
}

// Matches how account-path adapters build their request base URL.
export function accountScopedGrant(grant: FreeApiGrant, account: string, path: Pick<DeclarativeAccountPath, 'prefix' | 'suffix'>): FreeApiGrant {
  return { base_url: `${grant.base_url}${path.prefix}/${account}${path.suffix}`, token: grant.token };
}

let compatibleConfigs: Map<string, { receipt?: DeclarativeGrantReceipt; accountPath?: DeclarativeAccountPath }> | undefined;
function compatibleConfig(id: string) {
  compatibleConfigs ??= new Map(bundledRuntimeRegistry.adapters
    .filter(isDeclarativeAdapter)
    .map(adapter => [adapter.id, adapter.declarative.compatibleApi ?? {}]));
  return compatibleConfigs.get(id);
}

// Adapters with their own verification receipt format register their reader
// here when their module loads, which happens before their source can run.
// These adapters use a vault or env key over a saved egress grant.
// Returns where the key came from as observed by the reader's own vault lookup.
type AdapterGrantReader = (location: string, env: NodeJS.ProcessEnv) => Promise<{ grant: FreeApiGrant; source: ResolvedProviderCredential['source'] }>;
const adapterGrantReaders = new Map<string, AdapterGrantReader>();
export function registerAdapterGrantReader(id: string, reader: AdapterGrantReader): void {
  adapterGrantReaders.set(id, reader);
}

/**
 * Where a provider keeps credentials beyond its `<id>.json` grant file, and how
 * to read the version it would send. Signup attempts use this to roll back,
 * lock and re-check the credential a provider writes.
 */
export interface ProviderCredentialDescriptor {
  /** Credential files besides `<directory>/<id>.json`. */
  files?: (directory: string) => readonly string[];
  /** Secret-free version of the credential the provider would send now. */
  effectiveVersion?: (directory: string) => Promise<string | undefined>;
  /** A provider-owned lock to hold while a verified credential is committed. */
  withLock?: <T>(directory: string, work: () => Promise<T>, options: { signal?: AbortSignal | undefined }) => Promise<T>;
}
const providerCredentialDescriptors = new Map<string, ProviderCredentialDescriptor>();
export function registerProviderCredentialDescriptor(id: string, descriptor: ProviderCredentialDescriptor): void {
  providerCredentialDescriptors.set(id, descriptor);
}
export function registeredProviderCredentialDescriptors(): ReadonlyMap<string, ProviderCredentialDescriptor> {
  return providerCredentialDescriptors;
}

/**
 * The credential a provider would send right now, for callers that do not know
 * which grant mode the provider uses (dead-key and refusal tracking). The mode
 * comes from the bundled registry, or the adapter's own receipt reader.
 * Undefined when the adapter would not dispatch: nothing configured, a missing
 * or mismatched verification receipt, or a file that cannot be read safely.
 */
export async function activeProviderCredential(
  id: string,
  location: string,
  options: { env?: NodeJS.ProcessEnv | undefined } = {}
): Promise<ResolvedProviderCredential | undefined> {
  const env = options.env ?? process.env;
  try {
    const adapterReader = adapterGrantReaders.get(id);
    if (adapterReader) {
      const { grant, source } = await adapterReader(location, env);
      return describe(validateProviderGrant(grant), source);
    }
    const config = compatibleConfig(id);
    if (config?.receipt) return await resolveProviderCredential(id, location, { kind: 'receipt', config: config.receipt }, { env });
    if (config?.accountPath) {
      return await resolveProviderCredential(id, location, { kind: 'account', field: config.accountPath.field, path: config.accountPath }, { env });
    }
    // Registry-only declarative routes dispatch the grant file unless migrated to the vault.
    if (config || declarativeRoute(id)) return await resolveProviderCredential(id, location, 'declarative', { env });
    if (isPrivateProvider(id)) return await resolveProviderCredential(id, location, 'private', { env });
    return ID_PATTERN.test(id) ? await vaultThenFile(id, location, env) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Fingerprint of the key installed for a provider, even when its verification
 * receipt is still pending and the adapter would not dispatch it yet. Late auth
 * rejections compare against this so a replacement key keeps the old one from
 * being treated as current.
 */
// Whether a vault or env key takes precedence over a saved grant file for this
// provider. Receipt and account grants keep an inline file token first.
// Mirrors the precedence activeProviderCredential uses for each kind of route.
function vaultOverridesFile(id: string): boolean {
  if (adapterGrantReaders.has(id)) return true;
  const config = compatibleConfig(id);
  if (config?.receipt || config?.accountPath) return false;
  if (config || declarativeRoute(id)) return migratedAdapters.has(id) && isVaultProvider(id);
  return isVaultProvider(id);
}

function declarativeRoute(id: string): boolean {
  try { declarativeProviderName(id); return true; } catch { return false; }
}

function isPrivateProvider(id: string): boolean {
  try { name(id as Provider); return true; } catch { return false; }
}

export async function installedCredentialFingerprint(
  id: string,
  location: string,
  options: { env?: NodeJS.ProcessEnv | undefined } = {}
): Promise<string | undefined> {
  const env = options.env ?? process.env;
  const active = await activeProviderCredential(id, location, options);
  const path = compatibleConfig(id)?.accountPath;
  try {
    // Read after the active credential so a replacement written in between wins.
    const vaulted = isVaultProvider(id) ? await readVaultGrant(id, location, env).catch(() => undefined) : undefined;
    if (active) {
      if (!vaulted || active.source === 'file' && !vaultOverridesFile(id)) return active.fingerprint;
      const grant = validateProviderGrant(vaulted);
      return credentialFingerprint(path && active.account ? accountScopedGrant(grant, active.account, path) : grant);
    }
    const saved = ID_PATTERN.test(id) ? await readGrantFile(id, location).catch(() => undefined) as Record<string, unknown> | undefined : undefined;
    // Account grants prefer an inline token, as resolveProviderCredential does.
    const grant = validateProviderGrant(path && saved?.token !== undefined ? saved : vaulted ?? saved);
    if (!path) return credentialFingerprint(grant);
    return credentialFingerprint(accountScopedGrant(grant, accountIdentifier(saved?.[path.field]), path));
  } catch {
    return active?.fingerprint;
  }
}
