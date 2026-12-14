import {
  bundledRuntimeRegistry,
  disabledAdapters,
  hasShippedAppMigration,
  hybridAnonymousAdapters,
  isDeclarativeAdapter,
  isDeclarativeAppAdapter,
  isRegistryRetired,
  isSupportedAdapter,
  knownAdapters,
  localOptInAdapterIds,
  publicContextAdapters,
  scoutRetired
} from '../registry.js';
import type { Adapter, Registry } from '../registry.js';

export interface CandidateOrderOptions {
  /** Include Kilo in the anonymous-first group (default true). Set false when Kilo must run as an account signup. */
  allowAnonymousKilo?: boolean;
  /** Optional caller-specific precedence among non-anonymous candidates (preserving registry order for the rest). */
  preferredOrder?: readonly string[];
}

export function isEligibleRegistryAdapter(adapter: Adapter, now = Date.now()): boolean {
  return isSupportedAdapter(adapter) && !scoutRetired(adapter, now);
}

export function eligibleRegistryAdapters(registry: Registry, now = Date.now()): Adapter[] {
  return registry.adapters.filter(adapter => isEligibleRegistryAdapter(adapter, now));
}

export function eligibleProviderIds(registry: Registry, now = Date.now()): string[] {
  return eligibleRegistryAdapters(registry, now).map(adapter => adapter.id);
}

export function isEligibleRegistryProvider(registry: Registry, id: string, now = Date.now()): boolean {
  const adapter = registry.adapters.find(entry => entry.id === id);
  return !!adapter && isEligibleRegistryAdapter(adapter, now);
}

export function supportedAddProviderIds(registry: Registry): string[] {
  return [
    ...new Set([
      ...[...knownAdapters].filter(id => !disabledAdapters.has(id)),
      ...[...localOptInAdapterIds].filter(id => !disabledAdapters.has(id)),
      ...registry.adapters.filter(isSupportedAdapter).map(adapter => adapter.id)
    ])
  ];
}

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

export function isHybridAnonymousProvider(id: string): boolean {
  return hybridAnonymousAdapters.has(id);
}

export function isPublicContextProvider(id: string, registry: Registry): boolean {
  if (publicContextAdapters.has(id)) return true;
  const entry = registry.adapters.find(adapter => adapter.id === id);
  return isDeclarativeAdapter(entry) && entry.declarative.publicContextOnly === true;
}

function isAnonymousAdapter(id: string, adapter: Adapter | undefined, allowAnonymousHybrid: boolean): boolean {
  if (isHybridAnonymousProvider(id)) return allowAnonymousHybrid;
  if (isDeclarativeAdapter(adapter) && adapter.declarative.anonymousGateway !== undefined) return true;
  const app = !isDeclarativeAppAdapter(adapter) && hasShippedAppMigration(id)
    ? bundledRuntimeRegistry.adapters.find(entry => entry.id === id) : adapter;
  return isDeclarativeAppAdapter(app) && app.declarativeApp.auth.type === 'none';
}

export function isAnonymousProvider(
  id: string,
  registry?: Registry,
  options: CandidateOrderOptions = {}
): boolean {
  return isAnonymousAdapter(id, registry?.adapters.find(entry => entry.id === id), options.allowAnonymousKilo !== false);
}

export function orderProviderCandidates(
  ids: readonly string[],
  registry?: Registry,
  options: CandidateOrderOptions = {}
): string[] {
  const unique = [...new Set(ids)];
  const allowAnonymousHybrid = options.allowAnonymousKilo !== false;
  const byId = registry ? new Map(registry.adapters.map(adapter => [adapter.id, adapter])) : undefined;
  const anonymous: string[] = [];
  const account: string[] = [];
  for (const id of unique) {
    if (isAnonymousAdapter(id, byId?.get(id), allowAnonymousHybrid)) anonymous.push(id);
    else account.push(id);
  }
  if (!options.preferredOrder?.length) return [...anonymous, ...account];
  const accountSet = new Set(account);
  const prioritized = [...new Set(options.preferredOrder)].filter(id => accountSet.has(id));
  const prioritizedSet = new Set(prioritized);
  const rest = account.filter(id => !prioritizedSet.has(id));
  return [...anonymous, ...prioritized, ...rest];
}
