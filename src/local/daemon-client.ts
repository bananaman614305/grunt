import { constants } from 'node:fs';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { configRoot } from '../brand.js';
import { hasOwnerMode, openPrivateFile } from './private-file.js';
import { observedQuota, providerQuotaPolicy, scheduledQuotaRefill, sellerQuota, TRANSIENT_RETRY_WINDOW_SECONDS } from './quota-policy.js';
import { isQuotaPolicy } from '../quota-policy-schema.js';
import { providerFailureCauses } from './source-contract.js';
import type { ProviderFailureCause } from './source-contract.js';
import type { PoolSnapshot, PoolState, PoolStateInfo, SourceSnapshot } from './source-status.js';
import { formatResetCountdown } from './provider-error.js';
import { OBSERVATION_PATH } from './observe.js';
import type { Observation } from './observe.js';
import type { MaintenanceEntry } from './maintenance.js';

export { OBSERVATION_PATH } from './observe.js';

export const PROVIDER_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  opencode: 'OpenCode',
  kilo: 'Kilo',
  zro: 'Zro',
  tokenharbor: 'TokenHarbor',
  runcrate: 'Runcrate',
  'mistral-vibe': 'Mistral Vibe',
  livekit: 'LiveKit',
  pollinations: 'Pollinations',
  beatapi: 'BeatAPI',
  perch: 'Perch',
  nous: 'Nous',
  kenari: 'Kenari',
  'aperture-ai': 'Aperture AI',
  darus: 'Darus',
  fikra: 'Fikra',
  openference: 'Openference',
  crowllm: 'CrowLLM',
  goedel: 'Goedel',
  millionseek: 'MillionSeek',
  ifm: 'IFM',
  cloudflare: 'Cloudflare Workers AI',
  gemini: 'Gemini',
  numes: 'Numes',
  freepi: 'Free-Pi',
  'antseed-vikey': 'Antseed Vikey',
  'reflection-beam': 'Reflection Beam',
  nvidia: 'NVIDIA',
  apinex: 'APInex',
  codex: 'Codex'
};

export function providerDisplayName(id: string): string {
  return PROVIDER_DISPLAY_NAMES[id] ?? id;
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

export async function installedPort(env: NodeJS.ProcessEnv): Promise<number> {
  const directory = configRoot(env);
  let file;
  try { file = await openPrivateFile(join(directory, 'installed-port.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 8788; throw new Error('Cannot read installed Grunt port; use --port explicitly'); }
  try {
    const stat = await file.stat();
    if (!stat.isFile() || !hasOwnerMode(stat, 0o600) || stat.size > 32) throw new Error('Invalid installed Grunt port');
    const raw = await file.readFile('utf8');
    if (raw.length > 32) throw new Error('Invalid installed Grunt port');
    const port: unknown = JSON.parse(raw);
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid installed Grunt port');
    return port;
  } catch { throw new Error('Invalid saved Grunt port; use --port explicitly or rerun setup'); }
  finally { await file.close(); }
}

export async function fetchBoundedJson(
  url: string,
  fetcher: typeof fetch,
  limitBytes: number,
  signal?: AbortSignal,
  options: { timeoutMs?: number; headers?: Record<string, string> } = {}
): Promise<unknown> {
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 4000);
  const combined = signal ? AbortSignal.any([timeout, signal]) : timeout;
  const response = await fetcher(url, {
    signal: combined,
    redirect: 'error',
    headers: { Accept: 'application/json', ...options.headers }
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`HTTP ${response.status}`);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > limitBytes) throw new Error('Response exceeded size bound');
      chunks.push(part.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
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

const errorCodes = new Set(['not_installed', 'logged_out', 'quota', 'timeout', 'upstream', 'refused', 'cancelled']);
const states = new Set(['unknown', 'available', 'ready', 'answering', 'connecting', 'verifying', 'limited', 'error', 'disabled', 'unavailable', 'approval']);
const poolStates = new Set<PoolState>(['idle', 'working', 'switching', 'transient_error', 'provider_exhausted', 'globally_exhausted']);
const maintenanceCodes = new Set([...errorCodes, 'busy', 'foreground', 'consent']);

function nonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function parseMaintenance(value: unknown): MaintenanceEntry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid local maintenance status');
  const entry = value as Record<string, unknown>;
  if (!nonNegativeFinite(entry.nextCheckAt) || entry.nextCheckAt > 8640000000000000) throw new Error('Invalid local maintenance status');
  const result: MaintenanceEntry = { nextCheckAt: entry.nextCheckAt };
  for (const key of ['lastAttemptAt', 'lastCheckedAt'] as const) {
    if (entry[key] !== undefined) {
      if (!nonNegativeFinite(entry[key]) || entry[key] > 8640000000000000) throw new Error('Invalid local maintenance status');
      result[key] = entry[key];
    }
  }
  if (entry.outcome !== undefined) {
    if (!['passed', 'failed', 'deferred'].includes(String(entry.outcome))) throw new Error('Invalid local maintenance status');
    result.outcome = entry.outcome as NonNullable<MaintenanceEntry['outcome']>;
  }
  if (entry.evidence !== undefined) {
    if (!['reply', 'metadata', 'local'].includes(String(entry.evidence))) throw new Error('Invalid local maintenance status');
    result.evidence = entry.evidence as NonNullable<MaintenanceEntry['evidence']>;
  }
  if (entry.code !== undefined) {
    if (typeof entry.code !== 'string' || !maintenanceCodes.has(entry.code)) throw new Error('Invalid local maintenance status');
    result.code = entry.code as NonNullable<MaintenanceEntry['code']>;
  }
  return result;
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
    const limits = source.id === 'antseed-vikey' ? sellerQuota(source.sellerQuota) : undefined;
    if (limits) result.sellerQuota = limits;
    const window = source.quotaWindow as { startedAt?: unknown; resetAt?: unknown } | null | undefined;
    if (nonNegativeFinite(window?.startedAt) && nonNegativeFinite(window?.resetAt) && window.resetAt > window.startedAt
      && window.resetAt - window.startedAt <= 31 * 86400000) result.quotaWindow = { startedAt: window.startedAt, resetAt: window.resetAt };
    const observed = observedQuota(source.quotaObserved);
    if (observed) result.quotaObserved = observed;
    if (source.maintenance !== undefined) result.maintenance = parseMaintenance(source.maintenance);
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
        if (!nonNegativeFinite(source[key]) || (key === 'lastSuccessAt' && source[key] > 8640000000000000)) throw new Error('Invalid local source status');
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
      if (!nonNegativeFinite(rawPool.earliestResetAt) || rawPool.earliestResetAt > 8640000000000000) throw new Error('Invalid local status');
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

export async function fetchStatusObservation(port: number, fetcher: typeof fetch = fetch, signal?: AbortSignal): Promise<Observation | null> {
  const report = await fetchBoundedJson(
    `http://127.0.0.1:${port}${OBSERVATION_PATH}?limit=0`, fetcher, 2 * 1024 * 1024, signal
  ).catch(() => null) as Observation | null;
  return report?.version === 1 && Array.isArray(report.inFlight) && Array.isArray(report.routes) ? report : null;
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

  const enabled = snapshot.sources.filter(source => source.state !== 'disabled');
  const observedRoutes = new Map(observation?.routes?.filter(route => route && typeof route.id === 'string')
    .map(route => [route.id, route]));
  let readyCount = 0, exhaustedCount = 0, unconfiguredCount = 0, errorCount = 0;
  let pending = false;
  let earliestResetAt: number | undefined;
  for (const source of enabled) {
    const observed = observedRoutes.get(source.id);
    if (isStatusRouteRoutable(source, updatedAt, observed)) readyCount++;
    else if (source.state === 'connecting' || source.state === 'verifying' || source.state === 'unknown') pending = true;
    else if (source.state === 'limited') exhaustedCount++;
    else if (source.state === 'error') errorCount++;
    else if (source.state === 'unavailable' || source.state === 'approval') {
      if (!source.failureCause || source.failureCause === 'unconfigured') unconfiguredCount++;
      else errorCount++;
    }
    if (source.state === 'limited' || source.state === 'error') {
      const retryAt = source.retryAt ?? observed?.cooldown?.until;
      if (typeof retryAt === 'number' && retryAt > updatedAt) {
        earliestResetAt = Math.min(earliestResetAt ?? retryAt, retryAt);
      }
    }
  }
  const counts = {
    readyCount, exhaustedCount, unconfiguredCount, errorCount,
    ...(earliestResetAt === undefined ? {} : { earliestResetAt })
  };
  if (snapshot.poolState) return { ...counts, state: snapshot.poolState, detail: snapshot.poolState.replaceAll('_', ' ') };
  if (!readyCount && !pending) {
    if (earliestResetAt !== undefined && earliestResetAt - updatedAt <= TRANSIENT_RETRY_WINDOW_SECONDS * 1000) {
      const wait = formatResetCountdown((earliestResetAt - updatedAt) / 1000);
      return { ...counts, state: 'transient_error', detail: `All routes temporarily rate-limited or recovering; next retry in ${wait}.` };
    }
    return {
      ...counts, state: 'globally_exhausted',
      detail: enabled.length ? `0 of ${enabled.length} configured routes are routable right now` : 'No routes configured yet'
    };
  }
  const active = snapshot.activeRequests;
  if (active > 0 && observation?.inFlight?.some(request => request?.kind !== 'maintenance' && Array.isArray(request?.attempts)
    && (request.attempts.length > 1 || (request.state === 'routing' && request.attempts.length > 0)))) {
    return { ...counts, state: 'switching', detail: 'Failover in progress across healthy providers' };
  }
  const limitedNote = exhaustedCount ? `; ${exhaustedCount} route${exhaustedCount === 1 ? '' : 's'} hit quota limits` : '';
  if (active > 0) {
    return {
      ...counts, state: 'working',
      detail: `${active} active request${active === 1 ? '' : 's'} across ${readyCount} routable provider${readyCount === 1 ? '' : 's'}${limitedNote}`
    };
  }
  return {
    ...counts, state: 'idle',
    detail: readyCount ? `${readyCount} routable provider${readyCount === 1 ? '' : 's'} ready${limitedNote}` : 'Idle; routes ready for requests.'
  };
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
    if (error instanceof Error && error.message === 'Response exceeded size bound') throw new Error('Local status response too large');
    throw new Error('Local Grunt status unavailable');
  }
  return parseStatus(data);
}
