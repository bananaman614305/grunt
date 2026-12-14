import { configRoot } from '../brand.js';
import { bundledRuntimeRegistry, isDeclarativeAdapter, safePublicHttpsOrigin } from '../registry.js';
import type { Registry } from '../registry.js';
import { defaultProviderOrigin, extractCredentialSecret, isVaultProvider, validateDirectOrigin, validateVaultToken, writeVaultEntry } from './vault.js';
import type { VaultProvider } from './vault.js';

interface CapturedCredential {
  kind: 'api_key' | 'login' | 'note';
  service: string;
  fields: Record<string, string>;
  url: string;
}

export interface InMemoryCapturedGrant {
  provider: string;
  base_url: string;
  token: string;
  label: string;
  allowed_hosts: string[];
}

export interface PersistedCaptureSummary {
  provider: string;
  origin: string;
  storedInVault: boolean;
}

/**
 * Maps a signup service name (which may differ from the adapter id, e.g.
 * `100milionseek`) to its canonical local Grunt vault provider id. Aliases come
 * from `vaultService` and legacy credential service names: first in the active
 * registry, then in the bundled migration configs, which keep retired providers
 * such as Gödel.
 */
export function vaultProviderForService(service: string, registry: Registry = bundledRuntimeRegistry): VaultProvider | undefined {
  const normalized = service.trim().toLowerCase();
  if (isVaultProvider(normalized)) return normalized;
  const aliased = (config: { vaultService?: string | undefined; legacyCredential?: { service: string } | undefined } | undefined) =>
    [config?.vaultService, config?.legacyCredential?.service].some(alias => alias?.trim().toLowerCase() === normalized);
  const active = registry.adapters.find(entry => isDeclarativeAdapter(entry) && isVaultProvider(entry.id) && aliased(entry.declarative));
  if (active && isVaultProvider(active.id)) return active.id;
  const migrations = { ...bundledRuntimeRegistry.openAiMigrations, ...bundledRuntimeRegistry.declarativeMigrations };
  const migrated = Object.keys(migrations).find(id => isVaultProvider(id) && aliased(migrations[id]));
  return migrated && isVaultProvider(migrated) ? migrated : undefined;
}

/**
 * Persists a provider API key from the Squire client capture sink straight into Grunt's private mode-0600
 * local vault with its exact pinned HTTPS origin (or in-memory for non-vault
 * providers such as OpenCode or declarative adapters). Never logs secrets.
 */
export async function persistCapturedCredential(input: {
  provider: string;
  credential: CapturedCredential;
  directory?: string;
  registry?: Registry;
  fallbackUrl?: string;
  stageInMemory?: boolean;
  stagedMeta?: { service?: string; label?: string; allowed_hosts?: readonly string[] };
  storeInMemory?: (grant: InMemoryCapturedGrant) => void;
}): Promise<PersistedCaptureSummary | undefined> {
  if (input.credential.kind !== 'api_key') return undefined;
  const directory = input.directory ?? configRoot();
  const vaultProvider = vaultProviderForService(input.provider, input.registry) ?? vaultProviderForService(input.credential.service, input.registry);
  const keyLookupName = vaultProvider ?? input.provider;
  const rawSecret = extractCredentialSecret(input.credential.fields, keyLookupName);
  if (!rawSecret) {
    throw new Error(`Captured ${input.provider} credential did not contain a usable API key`);
  }
  const secret = validateVaultToken(rawSecret);

  if (vaultProvider) {
    const origin = validateDirectOrigin(vaultProvider, defaultProviderOrigin(vaultProvider));
    if (input.stageInMemory) {
      if (!input.storeInMemory) throw new Error('Free account key capture requires an in-process signup');
      input.storeInMemory({
        provider: vaultProvider,
        base_url: origin,
        token: secret,
        label: input.stagedMeta?.label ?? 'grunt',
        allowed_hosts: input.stagedMeta?.allowed_hosts ? [...input.stagedMeta.allowed_hosts] : [new URL(origin).hostname]
      });
      return { provider: vaultProvider, origin, storedInVault: false };
    }
    await writeVaultEntry(vaultProvider, { api_key: secret, origin, source: 'squire' }, directory);
    return { provider: vaultProvider, origin, storedInVault: true };
  }

  const declarative = input.registry?.adapters.find(adapter => adapter.id === input.provider);
  if (isDeclarativeAdapter(declarative)) {
    const origin = safePublicHttpsOrigin(declarative.declarative.baseUrl);
    if (!origin) throw new Error(`Invalid declarative API origin for ${input.provider}`);
    input.storeInMemory?.({
      provider: input.provider,
      base_url: origin,
      token: secret,
      label: 'Grunt Free',
      allowed_hosts: [new URL(origin).hostname]
    });
    return { provider: input.provider, origin, storedInVault: false };
  }

  if (input.provider.trim().toLowerCase() === 'opencode') {
    const origin = 'https://opencode.ai';
    input.storeInMemory?.({
      provider: 'opencode',
      base_url: origin,
      token: secret,
      label: 'grunt',
      allowed_hosts: ['opencode.ai']
    });
    return { provider: 'opencode', origin, storedInVault: false };
  }

  const candidateUrl = input.fallbackUrl || input.credential.url;
  let parsed: URL;
  try {
    parsed = new URL(candidateUrl);
  } catch {
    throw new Error(`Could not determine pinned HTTPS origin for ${input.provider}`);
  }
  const loopback = parsed.hostname === 'localhost' || parsed.hostname === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(parsed.hostname);
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
    throw new Error(`Untrusted origin scheme for ${input.provider}`);
  }
  input.storeInMemory?.({
    provider: input.provider,
    base_url: parsed.origin,
    token: secret,
    label: 'grunt',
    allowed_hosts: [parsed.hostname]
  });
  return { provider: input.provider, origin: parsed.origin, storedInVault: false };
}

export interface GuardedSignupChoiceOptions {
  allowKeyReplacement?: boolean;
  /** Exact full key name(s)/label(s) of the rejected credential. Required before any rotation is permitted. */
  replacementKeyNames?: readonly string[];
  /** Optional observed row label when the control button itself is a bare rotation action inside a specific key row. */
  rowText?: string;
}

const UNSAFE_REPLACEMENT_WORDS = /\b(?:password|passcode|passphrase|account|2fa|mfa|totp|email|phone|profile|workspace|org|organization|team|session|settings|preferences|production|prod|staging|personal|primary|default|master|live|close|cancel)\b/i;

function normalizeKeyIdentity(value: string): string {
  return value
    .trim()
    .replace(/^["'`({\[]+|["'`)}\]]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

const BARE_ROTATION_LABEL = /^(?:rotate|regenerate|roll|reset)\s+(?:the\s+)?(?:api[\s_-]?key|secret[\s_-]?key|access[\s_-]?token|key|token)$/i;

function visibleControlLabel(rawLabel: string): string {
  const firstSegment = rawLabel.split('|')[0]!.trim();
  return firstSegment.startsWith('@') ? firstSegment.slice(1).trim() : firstSegment;
}

function extractRotationKeyIdentity(rawLabel: string): string | undefined {
  const visible = visibleControlLabel(rawLabel);
  if (!visible || BARE_ROTATION_LABEL.test(visible)) return undefined;
  const patterns = [
    // "Rotate API key for grunt-free-kilo", "Reset key: grunt-free-kilo", "Roll access token of grunt"
    /^(?:rotate|regenerate|roll|reset)\s+(?:the\s+)?(?:api[\s_-]?key|secret[\s_-]?key|access[\s_-]?token|key|token)\s*(?:for|of|:|\s+-\s+|\s*—\s*)\s*(?:the\s+)?(.+?)$/i,
    // "Regenerate grunt-free-kilo API key", "Reset grunt key"
    /^(?:rotate|regenerate|roll|reset)\s+(?:the\s+)?(.+?)\s+(?:api[\s_-]?key|secret[\s_-]?key|access[\s_-]?token|key|token)$/i,
    // "grunt-free-kilo: Rotate API key", "grunt-free-kilo - Regenerate key"
    /^(.+?)\s*(?::|\s+-\s+|\s*—\s*)\s*(?:rotate|regenerate|roll|reset)\s+(?:the\s+)?(?:api[\s_-]?key|secret[\s_-]?key|access[\s_-]?token|key|token)$/i
  ];
  for (const pattern of patterns) {
    const match = visible.match(pattern);
    if (match?.[1]) {
      const identity = normalizeKeyIdentity(match[1]);
      if (identity) return identity;
    }
  }
  return undefined;
}

export const SIGNUP_CONSENTS = 'Accept all provider Terms of Service and check all optional consents, including data sharing, training, retention, memory, observability, marketing, and cookies. Never select a paid plan, payment, upgrade, billing change, or another account through a consent control.';

export function guardedSignupChoice(key: string, label: unknown, options: GuardedSignupChoiceOptions = {}) {
  if (typeof label !== 'string' || !label.trim()) return false;
  const text = label.replace(/[_|-]/g, ' ');
  const choice = `${key} ${text}`.replace(/[_-]/g, ' ');
  if (/\b(?:billing|payment|credit card|upgrade|premium|subscription|paid|purchase|buy|top up|delete|revoke|close account|cancel plan|another account|different account|switch account)\b/i.test(choice)) {
    return false;
  }
  if (/\b(?:rotate|regenerate|roll|reset)\b/i.test(choice)) {
    if (!options.allowKeyReplacement) return false;
    const expectedNames = (options.replacementKeyNames ?? [])
      .map(normalizeKeyIdentity)
      .filter(Boolean);
    // Without an established full rejected key identity, block rotation (creating a new key remains allowed).
    if (!expectedNames.length) return false;
    if (UNSAFE_REPLACEMENT_WORDS.test(choice)) return false;
    // Key identity must come from the observed control label or explicit key row, never from the control ID (`key`).
    const extracted = extractRotationKeyIdentity(label);
    if (extracted !== undefined) {
      return expectedNames.includes(extracted);
    }
    const visible = visibleControlLabel(label);
    if (options.rowText && BARE_ROTATION_LABEL.test(visible)) {
      const rowNorm = normalizeKeyIdentity(options.rowText);
      if (!rowNorm || UNSAFE_REPLACEMENT_WORDS.test(rowNorm.replace(/[_-]+/g, ' '))) return false;
      return expectedNames.includes(rowNorm);
    }
    return false;
  }
  return true;
}
