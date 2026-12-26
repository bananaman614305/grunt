import { MAX_DATE_MS } from '../validation-constants.js';
import { diagnosticErrors, isDiagnosticInteger, providerFailureCauses, type ProviderFailureCause } from './diagnostic-types.js';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { configRoot } from '../brand.js';
import { builtinDisplayNames, bundledRuntimeRegistry } from '../registry.js';
import type { Registry } from '../registry.js';
import { readBoundedJson, ResponseTooLarge } from './http-transport.js';
import { readPrivateJson } from './private-file.js';
import { observedQuota, providerQuotaPolicy, scheduledQuotaRefill, sellerQuota } from './quota-policy.js';
import { MAX_QUOTA_DELAY_SECONDS } from './quota-timing.js';
import { isQuotaPolicy } from '../quota-policy-schema.js';
import { classifyPoolState, POOL_STATES, SOURCE_STATES, type PoolSnapshot, type PoolState, type PoolStateInfo, type SourceCapacityUsage, type SourceSnapshot } from './source-status.js';
import { OBSERVATION_PATH } from './observe.js';
import type { Observation } from './observe.js';
import { parseMaintenanceEntry } from './maintenance.js';
import { asRecord } from './plain-object.js';


export function registryDisplayNames(registry: Registry): Record<string, string> {
  return Object.fromEntries(registry.adapters.flatMap(adapter => {
    const name = adapter.declarative?.name ?? adapter.declarativeApp?.name;
    return name ? [[adapter.id, name]] : [];
  }));
}

export const PROVIDER_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  ...registryDisplayNames(bundledRuntimeRegistry),
  ...builtinDisplayNames
};

export function providerDisplayName(id: string): string {
  return Object.hasOwn(PROVIDER_DISPLAY_NAMES, id) ? PROVIDER_DISPLAY_NAMES[id]! : id;
}

export function parsePort(
  raw: string,
  options: { min?: number; max?: number; errorMessage?: string } = {}
): number {
  const min = options.min ?? 1;
  const max = options.max ?? 65535;
  const port = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(port) || port < min || port > max) {
    throw new Error(options.errorMessage ?? `Invalid Grunt port; use --port <${min}-${max}>`);
  }
  return port;
}

const MAX_INSTALLED_PORT_BYTES = 32;

export async function installedPort(env: NodeJS.ProcessEnv): Promise<number> {
  const invalidMessage = 'Invalid saved Grunt port; use --port explicitly or rerun setup';
  let opened = false;
  let port: unknown;
  try {
    port = await readPrivateJson(join(configRoot(env), 'installed-port.json'), {
      maxBytes: MAX_INSTALLED_PORT_BYTES,
      rawOpenErrors: true,
      message: invalidMessage,
      afterOpen: async () => { opened = true; }
    });
  } catch (error) {
    if (!opened) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 8788;
      throw new Error('Cannot read installed Grunt port; use --port explicitly');
    }
    throw new Error(invalidMessage);
  }
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(invalidMessage);
  }
  return port;
}

export async function fetchBoundedJson(
  url: string,
  fetcher: typeof fetch,
  limitBytes: number,
  signal?: AbortSignal,
  options: { timeoutMs?: number; headers?: Record<string, string>; empty?: 'object' | 'reject' } = {}
): Promise<unknown> {
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 4000);
  const combined = signal ? AbortSignal.any([timeout, signal]) : timeout;
  const response = await fetcher(url, {
    signal: combined,
    redirect: 'error',
    headers: { Accept: 'application/json', ...options.headers }
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw Object.assign(new Error(`HTTP ${response.status}`), { httpStatus: response.status });
  }
  if (!response.body) {
    throw new Error('Empty response body');
  }
  return readBoundedJson(response, combined, limitBytes, options.empty);
}

// Runtime status is local, but never let provider metadata control the terminal.
export function sanitizeTerminalText(value: string): string {
  // Strip OSC/DCS strings completely, including terminal-title and hyperlink controls.
  let ordinary = '';
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) === 27 && [']', 'P', '^', '_'].includes(value[i + 1] ?? '')) {
      i += 2;
      while (i < value.length && value.charCodeAt(i) !== 7 && !(value.charCodeAt(i) === 27 && value[i + 1] === '\\')) i++;
      if (value.charCodeAt(i) === 27) i++;
    } else ordinary += value[i];
  }
  return [...stripVTControlCharacters(ordinary)].filter(c => {
    const cp = c.codePointAt(0)!;
    return cp >= 32 && !(cp >= 127 && cp <= 159) && !(cp >= 0x202a && cp <= 0x202e) && !(cp >= 0x2066 && cp <= 0x2069);
  }).join('');
}

export function isSnapshotStale(snapshot: Pick<PoolSnapshot, 'updatedAt'>, now = Date.now()): boolean {
  return now - snapshot.updatedAt > 15000 || snapshot.updatedAt > now + 60000;
}

const errorCodes = new Set<string>(diagnosticErrors);
const states = new Set<string>(SOURCE_STATES);
const poolStates = new Set<PoolState>(POOL_STATES);

function nonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

const capacityCounters = ['attempts', 'passed', 'failed', 'cancelled', 'rateLimited', 'inputTokens', 'outputTokens',
  'knownInput', 'unknownInput', 'knownOutput', 'unknownOutput'] as const;
// A 60-second view may include a partial bucket at each end.
const maxCapacitySpanMs = 120_000;

function parseCapacityUsage(value: unknown): SourceCapacityUsage | undefined {
  const raw = asRecord(value);
  if (!raw) return;
  const { from, until, complete } = raw;
  if (!isDiagnosticInteger(from) || !isDiagnosticInteger(until) || until > MAX_DATE_MS || from > until
    || until - from > maxCapacitySpanMs || typeof complete !== 'boolean') return;
  const counters = {} as Record<typeof capacityCounters[number], number>;
  for (const key of capacityCounters) {
    const count = raw[key];
    if (!isDiagnosticInteger(count)) return;
    counters[key] = count;
  }
  const { attempts, passed, failed, cancelled, rateLimited, inputTokens, outputTokens, knownInput, unknownInput, knownOutput, unknownOutput } = counters;
  if (attempts !== passed + failed + cancelled || rateLimited > failed || attempts !== knownInput + unknownInput
    || attempts !== knownOutput + unknownOutput || (knownInput === 0 && inputTokens !== 0) || (knownOutput === 0 && outputTokens !== 0)) return;
  return { from, until, complete, ...counters };
}

export function parseStatus(value: unknown): PoolSnapshot {
  if (!value || typeof value !== 'object') throw new Error('Invalid local status');
  const item = value as Record<string, unknown>;
  if (item.version !== 1 || !nonNegativeFinite(item.updatedAt) || !nonNegativeFinite(item.activeRequests) || !Array.isArray(item.sources) || item.sources.length > 256) {
    throw new Error('Invalid local status');
  }
  const ids = new Set<string>();
  const sources = item.sources.map((raw: unknown): SourceSnapshot => {
    if (!raw || typeof raw !== 'object') throw new Error('Invalid local source status');
    const source = raw as Record<string, unknown>;
    if (typeof source.id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(source.id) || ids.has(source.id) || typeof source.state !== 'string' || !states.has(source.state) || !nonNegativeFinite(source.active)) {
      throw new Error('Invalid local source status');
    }
    ids.add(source.id);
    const result = { id: source.id, state: source.state, active: source.active } as SourceSnapshot;
    const policy = isQuotaPolicy(source.quotaPolicy) ? source.quotaPolicy : providerQuotaPolicy(source.id);
    if (policy) result.quotaPolicy = policy;
    const refillAt = scheduledQuotaRefill(source.id, item.updatedAt as number, policy);
    if (refillAt !== undefined) result.scheduledQuotaRefillAt = refillAt;
    const limits = sellerQuota(source.sellerQuota);
    if (limits) result.sellerQuota = limits;
    const window = source.quotaWindow as { startedAt?: unknown; resetAt?: unknown } | null | undefined;
    if (nonNegativeFinite(window?.startedAt) && nonNegativeFinite(window?.resetAt) && window.resetAt > window.startedAt
      && window.resetAt - window.startedAt <= MAX_QUOTA_DELAY_SECONDS * 1000) result.quotaWindow = { startedAt: window.startedAt, resetAt: window.resetAt };
    const observed = observedQuota(source.quotaObserved);
    if (observed) result.quotaObserved = observed;
    const capacityUsage = parseCapacityUsage(source.capacityUsage);
    if (capacityUsage) result.capacityUsage = capacityUsage;
    if (source.maintenance !== undefined) {
      const maintenance = parseMaintenanceEntry(source.maintenance, { strict: true });
      if (!maintenance) throw new Error('Invalid local maintenance status');
      result.maintenance = maintenance;
    }
    if (source.modelKind !== undefined) {
      if (source.modelKind !== 'registry') throw new Error('Invalid local source status');
      result.modelKind = 'registry';
    }
    if (source.errorCode !== undefined) {
      if (typeof source.errorCode !== 'string' || !errorCodes.has(source.errorCode)) throw new Error('Invalid local source status');
      result.errorCode = source.errorCode as NonNullable<SourceSnapshot['errorCode']>;
    }
    if (source.failureCause !== undefined) {
      if (typeof source.failureCause !== 'string' || !providerFailureCauses.has(source.failureCause as ProviderFailureCause)) throw new Error('Invalid local source status');
      result.failureCause = source.failureCause as ProviderFailureCause;
    }
    if (source.httpStatus !== undefined) {
      if (!nonNegativeFinite(source.httpStatus) || !Number.isInteger(source.httpStatus) || source.httpStatus < 100 || source.httpStatus > 599) throw new Error('Invalid local source status');
      result.httpStatus = source.httpStatus;
    }
    if (source.routable !== undefined) {
      if (typeof source.routable !== 'boolean') throw new Error('Invalid local source status');
      result.routable = source.routable;
    }
    if (source.supportsFunctionTools !== undefined) {
      if (typeof source.supportsFunctionTools !== 'boolean') throw new Error('Invalid local source status');
      result.supportsFunctionTools = source.supportsFunctionTools;
    }
    if (source.admission !== undefined) {
      const admission = source.admission as Record<string, unknown> | null;
      const legacyScore = admission?.grade === 'admitted' ? 1 : admission?.grade === 'experimental' ? 0 : undefined;
      const score = typeof admission?.score === 'number' && Number.isFinite(admission.score) ? admission.score : legacyScore;
      if (!admission || typeof admission !== 'object' || score === undefined
        || typeof admission.reason !== 'string' || admission.reason.length > 512) throw new Error('Invalid local source status');
      result.admission = { score, reason: sanitizeTerminalText(admission.reason) };
    }
    if (source.accountBanned !== undefined) {
      if (typeof source.accountBanned !== 'boolean') throw new Error('Invalid local source status');
      result.accountBanned = source.accountBanned;
    }
    if (source.accountNoCredit !== undefined) {
      if (typeof source.accountNoCredit !== 'boolean') throw new Error('Invalid local source status');
      result.accountNoCredit = source.accountNoCredit;
    }
    if (source.probeFresh !== undefined) {
      if (typeof source.probeFresh !== 'boolean') throw new Error('Invalid local source status');
      result.probeFresh = source.probeFresh;
    }
    if (source.checkedAgoSeconds !== undefined) {
      if (!nonNegativeFinite(source.checkedAgoSeconds) || !Number.isInteger(source.checkedAgoSeconds)) throw new Error('Invalid local source status');
      result.checkedAgoSeconds = source.checkedAgoSeconds;
    }
    for (const key of ['model', 'detail'] as const) {
      if (source[key] !== undefined) {
        if (typeof source[key] !== 'string' || source[key].length > 512) throw new Error('Invalid local source status');
        result[key] = sanitizeTerminalText(source[key]);
      }
    }
    for (const key of ['lastReplyMs', 'lastSuccessAt', 'retryAt'] as const) {
      if (source[key] !== undefined) {
        if (!nonNegativeFinite(source[key]) || (key === 'lastSuccessAt' && source[key] > MAX_DATE_MS)) throw new Error('Invalid local source status');
        result[key] = source[key];
      }
    }
    return result;
  });
  let poolState: PoolState | undefined;
  if (item.poolState !== undefined) {
    if (typeof item.poolState !== 'string' || !poolStates.has(item.poolState as PoolState)) throw new Error('Invalid local status');
    poolState = item.poolState as PoolState;
  }
  let pool: PoolStateInfo | undefined;
  if (item.pool !== undefined) {
    if (!item.pool || typeof item.pool !== 'object' || Array.isArray(item.pool)) throw new Error('Invalid local status');
    const rawPool = item.pool as Record<string, unknown>;
    if (typeof rawPool.state !== 'string' || !poolStates.has(rawPool.state as PoolState)
      || typeof rawPool.detail !== 'string' || rawPool.detail.length > 512
      || !nonNegativeFinite(rawPool.exhaustedCount) || !nonNegativeFinite(rawPool.readyCount)
      || !nonNegativeFinite(rawPool.unconfiguredCount) || !nonNegativeFinite(rawPool.errorCount)) {
      throw new Error('Invalid local status');
    }
    pool = {
      state: rawPool.state as PoolState,
      detail: sanitizeTerminalText(rawPool.detail),
      exhaustedCount: rawPool.exhaustedCount,
      readyCount: rawPool.readyCount,
      unconfiguredCount: rawPool.unconfiguredCount,
      errorCount: rawPool.errorCount
    };
    if (rawPool.toolReadyCount !== undefined) {
      if (!nonNegativeFinite(rawPool.toolReadyCount)) throw new Error('Invalid local status');
      pool.toolReadyCount = rawPool.toolReadyCount;
    }
    if (rawPool.earliestResetAt !== undefined) {
      if (!nonNegativeFinite(rawPool.earliestResetAt) || rawPool.earliestResetAt > MAX_DATE_MS) throw new Error('Invalid local status');
      pool.earliestResetAt = rawPool.earliestResetAt;
    }
    for (const key of ['switchingFrom', 'switchingTo'] as const) {
      if (rawPool[key] !== undefined) {
        if (typeof rawPool[key] !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(rawPool[key])) throw new Error('Invalid local status');
        pool[key] = rawPool[key];
      }
    }
  }
  const snapshot: PoolSnapshot = { version: 1, updatedAt: item.updatedAt, activeRequests: item.activeRequests, sources };
  if (pool) return { ...snapshot, poolState: pool.state, pool };
  if (poolState) return { ...snapshot, poolState, pool: resolvePoolState({ ...snapshot, poolState }) };
  // Keep absent wire state distinguishable so callers can use live failover evidence.
  return snapshot;
}

export const MAX_OBSERVATION_BYTES = 4 * 1024 * 1024;

export interface FetchObservationOptions {
  port: number;
  limit?: number | undefined;
  fetcher?: typeof fetch | undefined;
  signal?: AbortSignal | undefined;
  timeoutMs?: number | undefined;
  maxBytes?: number | undefined;
}

export async function fetchObservation(options: FetchObservationOptions): Promise<Record<string, unknown>> {
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) {
    throw new Error('Invalid Grunt port');
  }
  const limit = options.limit ?? 0;
  const payload = await fetchBoundedJson(
    `http://127.0.0.1:${options.port}${OBSERVATION_PATH}?limit=${limit}`,
    options.fetcher ?? fetch,
    options.maxBytes ?? MAX_OBSERVATION_BYTES,
    options.signal,
    {
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      empty: 'reject'
    }
  ) as Record<string, unknown>;
  if (payload.version !== 1) throw new Error('Invalid local observation');
  return payload;
}

export async function fetchStatusObservation(port: number, fetcher: typeof fetch = fetch, signal?: AbortSignal): Promise<Observation | null> {
  const report = await fetchObservation({
    port,
    limit: 0,
    fetcher,
    signal,
    maxBytes: 2 * 1024 * 1024
  }).catch(() => null) as Partial<Observation> | null;
  return report?.version === 1 && Array.isArray(report.inFlight) && Array.isArray(report.routes) ? report as Observation : null;
}

export function isStatusRouteRoutable(source: SourceSnapshot, now: number, observed?: Observation['routes'][number]): boolean {
  if (source.state !== 'ready' && source.state !== 'available' && source.state !== 'answering') return false;
  if (source.routable !== undefined) {
    return source.routable || (source.probeFresh === undefined && !observed?.retired);
  }
  const retryAt = source.retryAt ?? observed?.cooldown?.until;
  return !observed?.retired && (retryAt == null || retryAt <= now);
}

/** Legacy status has no switch metadata. Use live retry evidence when observation is available. */
export function resolvePoolState(snapshot: PoolSnapshot, observation?: Observation | null): PoolStateInfo {
  if (snapshot.pool) return snapshot.pool;

  // Observation can arrive later than the status snapshot. Classify cooldowns at snapshot time.
  const { updatedAt } = snapshot;

  const observedRoutes = new Map(observation?.routes?.filter(route => route && typeof route.id === 'string')
    .map(route => [route.id, route]));
  const sources = snapshot.sources.map(source => {
    const observed = observedRoutes.get(source.id);
    const retryAt = source.retryAt ?? observed?.cooldown?.until;
    return { ...source, routable: isStatusRouteRoutable(source, updatedAt, observed),
      ...(typeof retryAt === 'number' ? { retryAt } : {}) };
  });
  const switching = !!observation?.inFlight?.some(request => request?.kind !== 'maintenance' && Array.isArray(request?.attempts)
    && (request.attempts.length > 1 || (request.state === 'routing' && request.attempts.length > 0)));
  const active = snapshot.activeRequests;
  const pool = classifyPoolState(sources, active, updatedAt, { switching, legacy: true, legacyState: snapshot.poolState });
  if (snapshot.poolState) return pool;
  const { readyCount, exhaustedCount } = pool;
  const limitedNote = exhaustedCount ? `; ${exhaustedCount} route${exhaustedCount === 1 ? '' : 's'} hit quota limits` : '';
  switch (pool.state) {
    case 'globally_exhausted': {
      const enabled = sources.filter(source => source.state !== 'disabled').length;
      pool.detail = enabled ? `0 of ${enabled} configured routes are routable right now` : 'No routes configured yet';
      break;
    }
    case 'switching': pool.detail = 'Failover in progress across healthy providers'; break;
    case 'working':
      pool.detail = `${active} active request${active === 1 ? '' : 's'} across ${readyCount} routable provider${readyCount === 1 ? '' : 's'}${limitedNote}`;
      break;
    case 'idle':
      if (readyCount) pool.detail = `${readyCount} routable provider${readyCount === 1 ? '' : 's'} ready${limitedNote}`;
  }
  return pool;
}

export async function fetchStatus(options: { port: number; fetcher?: typeof fetch; signal?: AbortSignal; setupComplete?: boolean }): Promise<PoolSnapshot> {
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) throw new Error('Invalid Grunt port');
  const headers: Record<string, string> = {};
  if (options.setupComplete) headers['X-Grunt-Setup-Complete'] = '1';
  let data: unknown;
  try {
    data = await fetchBoundedJson(
      `http://127.0.0.1:${options.port}/v1/status`,
      options.fetcher ?? fetch,
      131072,
      options.signal,
      { timeoutMs: 3000, headers }
    );
  } catch (error) {
    if (error instanceof ResponseTooLarge) throw new Error('Local status response too large');
    throw new Error('Local Grunt status unavailable');
  }
  return parseStatus(data);
}
