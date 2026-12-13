import {
  disabledAdapters,
  isDeclarativeAdapter,
  isDeclarativeAppAdapter,
  isRegistryRetired,
  isSupportedAdapter,
  knownAdapters,
  localOptInAdapterIds,
  resolveRegistryMigrations,
  scoutRetired
} from '../registry.js';
import type { Adapter, Registry } from '../registry.js';

export interface CandidateOrderOptions {
  /** Include Kilo in the anonymous-first group (default true). Set false when Kilo must run as an account signup. */
  allowAnonymousKilo?: boolean;
  /** Optional caller-specific precedence among non-anonymous candidates (preserving registry order for the rest). */
  preferredOrder?: readonly string[];
}

/** True when a registry adapter is supported by this client and active (not disabled, retiring, or expired). */
export function isEligibleRegistryAdapter(adapter: Adapter, now = Date.now()): boolean {
  return isSupportedAdapter(adapter) && !scoutRetired(adapter, now);
}

/** Active, supported registry adapters in registry order. */
export function eligibleRegistryAdapters(registry: Registry, now = Date.now()): Adapter[] {
  return registry.adapters.filter(adapter => isEligibleRegistryAdapter(adapter, now));
}

/** Active, supported provider IDs derived from the effective registry in registry order. */
export function eligibleProviderIds(registry: Registry, now = Date.now()): string[] {
  return eligibleRegistryAdapters(registry, now).map(adapter => adapter.id);
}

/** True when `id` is listed in `registry` as an active, supported provider. */
export function isEligibleRegistryProvider(registry: Registry, id: string, now = Date.now()): boolean {
  const adapter = registry.adapters.find(entry => entry.id === id);
  return !!adapter && isEligibleRegistryAdapter(adapter, now);
}

/** All provider IDs that `usegrunt add <provider>` recognizes for the given registry. */
export function supportedAddProviderIds(registry: Registry): string[] {
  return [
    ...new Set([
      ...[...knownAdapters].filter(id => !disabledAdapters.has(id)),
      ...[...localOptInAdapterIds].filter(id => !disabledAdapters.has(id)),
      ...registry.adapters.filter(isSupportedAdapter).map(adapter => adapter.id)
    ])
  ];
}

/** Keep non-empty, non-disabled, non-retired IDs from a saved provider list without reordering them. */
export function filterActiveSavedProviderIds(
  ids: readonly string[],
  registry: Registry,
  now = Date.now(),
  options: { preserveIds?: ReadonlySet<string> } = {}
): string[] {
  return [...new Set(ids)].filter(id =>
    Boolean(id)
    && !disabledAdapters.has(id)
    && (!isRegistryRetired(registry, id, now) || options.preserveIds?.has(id) === true)
  );
}

function isAnonymousAdapter(id: string, adapter: Adapter | undefined, allowAnonymousKilo: boolean): boolean {
  if (id === 'kilo') return allowAnonymousKilo;
  if (id === 'opencode') return true;
  if (isDeclarativeAdapter(adapter) && adapter.declarative.anonymousGateway !== undefined) return true;
  if (isDeclarativeAppAdapter(adapter) && adapter.declarativeApp.auth.type === 'none') return true;
  return false;
}

/** True when a provider can serve without an account signup flow. */
export function isAnonymousProvider(
  id: string,
  registry?: Registry,
  options: CandidateOrderOptions = {}
): boolean {
  const allowAnonymousKilo = options.allowAnonymousKilo !== false;
  if (id === 'kilo') return allowAnonymousKilo;
  if (id === 'opencode') return true;
  if (!registry) return false;
  const resolved = resolveRegistryMigrations(registry);
  const adapter = resolved.adapters.find(entry => entry.id === id);
  return isAnonymousAdapter(id, adapter, allowAnonymousKilo);
}

/**
 * Order a caller's candidate list anonymous-first while preserving relative order
 * within the anonymous and account-based groups and without dropping any requested ID.
 */
export function orderProviderCandidates(
  ids: readonly string[],
  registry?: Registry,
  options: CandidateOrderOptions = {}
): string[] {
  const unique = [...new Set(ids)];
  const allowAnonymousKilo = options.allowAnonymousKilo !== false;
  const resolved = registry ? resolveRegistryMigrations(registry) : undefined;
  const byId = resolved ? new Map(resolved.adapters.map(adapter => [adapter.id, adapter])) : undefined;
  const anonymous: string[] = [];
  const account: string[] = [];
  for (const id of unique) {
    if (isAnonymousAdapter(id, byId?.get(id), allowAnonymousKilo)) anonymous.push(id);
    else account.push(id);
  }
  if (!options.preferredOrder?.length) return [...anonymous, ...account];
  const accountSet = new Set(account);
  const prioritized = [...new Set(options.preferredOrder)].filter(id => accountSet.has(id));
  const prioritizedSet = new Set(prioritized);
  const rest = account.filter(id => !prioritizedSet.has(id));
  return [...anonymous, ...prioritized, ...rest];
}
