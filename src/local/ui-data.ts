import type { Observation } from './observe.js';
import { CACHE_LOW_SAMPLE_TOKENS, analyzeCacheStats, cooldownCounts, poolCardMeta, poolMeta } from './ui-format.js';
import type { UiCacheStats, UiCooldownCounts, UiTone } from './ui-format.js';
import { aggregateDiagnosticMetrics, diagnosticMetricsNeedSummary, emptyDiagnosticTokens, parseDiagnosticMetrics } from './diagnostic-metrics.js';
import type { DiagnosticTimeBucket as UiTimeBucket, DiagnosticTokenCounts as UiTokenCounts } from './diagnostic-metrics.js';
import { providerQuotaPolicy, scheduledQuotaRefill } from './quota-policy.js';
import { buildRemainingUsage, requiredPolicyWindowStart } from './quota-usage.js';
import type { RemainingUsage } from './quota-usage.js';
import { fetchBoundedJson, fetchObservation, isStatusRouteRoutable, parseStatus, providerDisplayName, resolvePoolState } from './daemon-client.js';
import type { PoolSnapshot, PoolState, SourceSnapshot, SourceState } from './source-status.js';

export type UiWindow = '1h' | '24h' | '7d' | '30d';
export type UiPoolState = PoolState;

// A daemon observation is untrusted wire data: treat a missing or malformed list as empty.
const listOf = <T>(value: T[] | undefined): T[] => Array.isArray(value) ? value : [];

export const UI_WINDOWS: Record<UiWindow, number> = {
  '1h': 3600000,
  '24h': 24 * 3600000,
  '7d': 7 * 24 * 3600000,
  '30d': 30 * 24 * 3600000
};

export function parseUiWindow(raw: string | undefined): UiWindow {
  if (raw === '1h' || raw === '24h' || raw === '7d' || raw === '30d') return raw;
  return '24h';
}

export type UiRemainingUsage = RemainingUsage;

export interface UiRouteView {
  id: string;
  name: string;
  state: SourceState;
  model: string | null;
  active: number;
  routable: boolean;
  probeFresh: boolean;
  checkedAgoSeconds: number | null;
  supportsFunctionTools: boolean;
  lastReplyMs: number | null;
  lastSuccessAt: number | null;
  errorCode: string | null;
  detail: string;
  retired: boolean;
  retryAt: number | null;
  comesBackAt: number | null;
  comesBackKind: 'cooldown' | 'quota_window' | 'scheduled_refill' | 'manual' | 'ready' | 'policy' | 'disabled';
  resetCadence: string;
  actionCommand: string | null;
  remaining: UiRemainingUsage;
  tokens: UiTokenCounts;
  cacheSummary: UiCacheStats;
  maintenance: SourceSnapshot['maintenance'] | null;
  policyDetail: string | null;
}

export interface UiRequestAttempt {
  id: string;
  provider: string | null;
  model: string | null;
  account: string | null;
  outcome: string | null;
  durationMs: number | null;
  httpStatus: number | null;
  errorCode: string | null;
  errorText: string | null;
  tokens: { input: number | null; cachedInput: number | null; uncachedInput: number | null; output: number | null; reasoning: number | null };
}

export interface UiRequestView {
  id: string;
  live: boolean;
  caller: string | null;
  endpoint: string | null;
  state: string | null;
  outcome: string | null;
  selectedRoute: string | null;
  startedAt: number | null;
  endedAt: number | null;
  durationMs: number | null;
  promptBytes: number | null;
  responseBytes: number | null;
  queuePosition: number | null;
  errorText: string | null;
  tokens: { input: number | null; cachedInput: number | null; uncachedInput: number | null; output: number | null; reasoning: number | null };
  attempts: UiRequestAttempt[];
}

export interface UiSnapshot {
  version: 1;
  observedAt: number;
  window: UiWindow;
  daemonPort: number;
  daemonReachable: boolean;
  daemonError: string | null;
  daemonVersion: string | null;
  daemonUptimeMs: number | null;
  daemonReadiness: string | null;
  poolState: UiPoolState;
  poolReason: string;
  activeRequests: number;
  routableCount: number;
  limitedCount: number;
  coolingDownCount: number;
  quotaLimitedCount: number;
  erroredCooldownCount: number;
  earliestResetAt: number | null;
  earliestResetRoute: string | null;
  totals: UiTokenCounts & { requests: number; requestsPassed: number; requestsFailed: number; requestsCancelled: number; failovers: number; medianLatencyMs: number | null };
  metricsAvailable: boolean;
  history: UiTimeBucket[];
  routes: UiRouteView[];
  inFlight: UiRequestView[];
  completed: UiRequestView[];
  /** Derived once here so the live dashboard and the static snapshot agree. */
  cacheSummary: UiCacheStats;
  cooldownSummary: UiCooldownCounts;
  poolSummary: UiTone;
}

export type UiSnapshotData = Omit<UiSnapshot, 'cacheSummary' | 'cooldownSummary' | 'poolSummary'>;
export function withSummaries(snapshot: UiSnapshotData): UiSnapshot {
  return {
    ...snapshot,
    cacheSummary: analyzeCacheStats(snapshot.totals, CACHE_LOW_SAMPLE_TOKENS),
    cooldownSummary: cooldownCounts(snapshot),
    poolSummary: poolCardMeta(snapshot, poolMeta)
  };
}

function displayName(id: string): string {
  const name = providerDisplayName(id);
  return name !== id ? name : id.replace(/(^|-)([a-z])/g, (_, sep: string, ch: string) => `${sep ? ' ' : ''}${ch.toUpperCase()}`);
}

const REFILL_LABELS: Record<string, string> = {
  'utc-daily': 'UTC daily (00:00 UTC)',
  'utc-monthly': 'UTC monthly (1st)',
  daily: 'Daily (provider clock)',
  monday: 'Weekly (Mondays)',
  monthly: 'Monthly (1st)',
  rolling: 'Rolling window',
  'account-window': 'Account window',
  earned: 'Earned balance',
  'provider-reported': 'Provider-reported',
  unpublished: 'Unpublished',
  disabled: 'Disabled'
};

function actionCommandFor(source: SourceSnapshot): string | null {
  if (source.state === 'approval') {
    return source.detail?.includes('npx usegrunt setup') ? 'npx usegrunt setup' : `usegrunt add ${source.id}`;
  }
  if (source.errorCode === 'logged_out' || source.errorCode === 'not_installed') return `usegrunt add ${source.id}`;
  if (source.state === 'unavailable' && source.errorCode !== 'refused') return `usegrunt add ${source.id}`;
  return null;
}

function mapObservedRequest(req: Observation['inFlight'][number], live: boolean): UiRequestView {
  return {
    id: req.id,
    live,
    caller: req.caller,
    endpoint: req.endpoint,
    state: req.state,
    outcome: req.outcome,
    selectedRoute: req.selectedRoute,
    startedAt: req.startedAt,
    endedAt: req.endedAt,
    durationMs: req.durationMs,
    promptBytes: req.promptBytes,
    responseBytes: req.responseBytes,
    queuePosition: req.queuePosition,
    errorText: req.errorText,
    tokens: {
      input: req.tokens.input,
      cachedInput: req.tokens.cachedInput ?? null,
      uncachedInput: req.tokens.uncachedInput ?? null,
      output: req.tokens.output,
      reasoning: req.tokens.reasoning
    },
    attempts: req.attempts.map(a => ({
      id: a.id,
      provider: a.provider,
      model: a.model,
      account: a.account,
      outcome: a.outcome,
      durationMs: a.durationMs,
      httpStatus: a.httpStatus,
      errorCode: a.errorCode,
      errorText: a.errorText,
      tokens: {
        input: a.tokens.input,
        cachedInput: a.tokens.cachedInput ?? null,
        uncachedInput: a.tokens.uncachedInput ?? null,
        output: a.tokens.output,
        reasoning: a.tokens.reasoning
      }
    }))
  };
}

export async function collectUiSnapshot(options: {
  daemonPort: number;
  window: UiWindow;
  fetcher?: typeof fetch;
  now?: () => number;
  signal?: AbortSignal;
}): Promise<UiSnapshot> {
  const fetcher = options.fetcher ?? fetch;
  const now = (options.now ?? Date.now)();
  const base = `http://127.0.0.1:${options.daemonPort}`;
  const spanMs = UI_WINDOWS[options.window];
  const since = Math.max(0, now - spanMs);

  let parsedStatus: PoolSnapshot;
  try {
    const raw = await fetchBoundedJson(`${base}/v1/status`, fetcher, 512 * 1024, options.signal);
    parsedStatus = parseStatus(raw);
  } catch (error) {
    return withSummaries({
      version: 1,
      observedAt: now,
      window: options.window,
      daemonPort: options.daemonPort,
      daemonReachable: false,
      daemonError: error instanceof Error ? error.message : 'Local Grunt daemon unreachable. Run usegrunt setup if the daemon is stopped.',
      daemonVersion: null,
      daemonUptimeMs: null,
      daemonReadiness: null,
      poolState: 'idle',
      poolReason: `Local Grunt daemon unreachable on 127.0.0.1:${options.daemonPort}. Run usegrunt setup if the daemon is stopped.`,
      activeRequests: 0,
      routableCount: 0,
      limitedCount: 0,
      coolingDownCount: 0,
      quotaLimitedCount: 0,
      erroredCooldownCount: 0,
      earliestResetAt: null,
      earliestResetRoute: null,
      totals: aggregateDiagnosticMetrics(null).totals,
      metricsAvailable: false,
      history: [],
      routes: [],
      inFlight: [],
      completed: []
    });
  }

  // Determine whether any route needs a wider metrics window than the selected display window
  // so quota policy estimates never depend on the chosen chart/summary display span.
  let earliestPolicySince: number | null = null;
  for (const source of parsedStatus.sources) {
    const reqStart = requiredPolicyWindowStart(source, source.quotaObserved, now);
    if (reqStart !== null && (earliestPolicySince === null || reqStart < earliestPolicySince)) {
      earliestPolicySince = reqStart;
    }
  }
  const needSeparateQuotaMetrics = earliestPolicySince !== null && earliestPolicySince < since;

  const [observeRes, metricsRes, quotaMetricsRes] = await Promise.allSettled([
    fetchObservation({ port: options.daemonPort, limit: 25, fetcher, signal: options.signal, maxBytes: 2 * 1024 * 1024 }) as Promise<Partial<Observation>>,
    fetchBoundedJson(`${base}/v1/diagnostics/metrics?since=${since}&until=${now}`, fetcher, 8 * 1024 * 1024, options.signal),
    needSeparateQuotaMetrics
      ? fetchBoundedJson(`${base}/v1/diagnostics/metrics?since=${earliestPolicySince}&until=${now}`, fetcher, 8 * 1024 * 1024, options.signal)
      : Promise.resolve(null)
  ]);

  const observed = observeRes.status === 'fulfilled' ? observeRes.value : null;
  const observation = observed && { ...observed, routes: listOf(observed.routes), inFlight: listOf(observed.inFlight), completed: listOf(observed.completed) };
  const metrics = parseDiagnosticMetrics(metricsRes.status === 'fulfilled' ? metricsRes.value : null, now);
  const summary = diagnosticMetricsNeedSummary(metrics)
    ? await fetchBoundedJson(`${base}/v1/diagnostics/summary?since=${since}`, fetcher, 2 * 1024 * 1024, options.signal).catch(() => null)
    : null;
  const display = aggregateDiagnosticMetrics(metrics, summary);
  const quota = needSeparateQuotaMetrics
    ? aggregateDiagnosticMetrics(parseDiagnosticMetrics(quotaMetricsRes.status === 'fulfilled' ? quotaMetricsRes.value : null, now))
    : display;

  const obsRouteMap = new Map<string, Observation['routes'][number]>();
  for (const r of observation?.routes ?? []) obsRouteMap.set(r.id, r);

  const routes: UiRouteView[] = parsedStatus.sources.map(source => {
    const obs = obsRouteMap.get(source.id);
    const policy = source.quotaPolicy ?? providerQuotaPolicy(source.id);
    const cooldownUntil = obs?.cooldown?.until ?? null;
    const retryAt = source.retryAt ?? (cooldownUntil && cooldownUntil > now ? cooldownUntil : null);
    const quotaResetAt = source.quotaWindow?.resetAt ?? source.scheduledQuotaRefillAt ?? scheduledQuotaRefill(source.id, now) ?? null;
    const actionCmd = actionCommandFor(source);

    const retired = obs?.retired ?? false;
    const routable = isStatusRouteRoutable(source, parsedStatus.updatedAt, obs);
    const checkedAgo = source.checkedAgoSeconds ?? null;
    const probeFresh = source.probeFresh !== undefined
      ? source.probeFresh
      : (checkedAgo !== null && checkedAgo <= 30);

    let comesBackAt: number | null = null;
    let comesBackKind: UiRouteView['comesBackKind'] = 'policy';
    if (source.state === 'disabled' || retired) {
      comesBackKind = 'disabled';
    } else if (retryAt !== null && retryAt > now) {
      comesBackAt = retryAt;
      comesBackKind = 'cooldown';
    } else if (actionCmd !== null) {
      comesBackKind = 'manual';
    } else if (routable) {
      comesBackAt = quotaResetAt && quotaResetAt > now ? quotaResetAt : null;
      comesBackKind = 'ready';
    } else if (source.quotaWindow?.resetAt && source.quotaWindow.resetAt > now) {
      comesBackAt = source.quotaWindow.resetAt;
      comesBackKind = 'quota_window';
    } else if (quotaResetAt && quotaResetAt > now) {
      comesBackAt = quotaResetAt;
      comesBackKind = 'scheduled_refill';
    }

    const routeTokens = display.routeTokens.get(source.id) ?? emptyDiagnosticTokens();
    return {
      id: source.id,
      name: displayName(source.id),
      state: source.state,
      model: source.model ?? null,
      active: source.active,
      routable,
      probeFresh,
      checkedAgoSeconds: checkedAgo,
      supportsFunctionTools: Boolean(source.supportsFunctionTools ?? obs?.supportsFunctionTools),
      lastReplyMs: source.lastReplyMs ?? null,
      lastSuccessAt: source.lastSuccessAt ?? null,
      errorCode: source.errorCode ?? null,
      detail: source.detail ?? 'No runtime activity observed yet',
      retired,
      retryAt: retryAt && retryAt > now ? retryAt : null,
      comesBackAt,
      comesBackKind,
      resetCadence: policy ? (REFILL_LABELS[policy.refill] ?? policy.refill) : 'Unpublished',
      actionCommand: actionCmd,
      remaining: buildRemainingUsage(source, source.quotaObserved, quota, now),
      tokens: routeTokens,
      cacheSummary: analyzeCacheStats(routeTokens, CACHE_LOW_SAMPLE_TOKENS),
      maintenance: source.maintenance ?? null,
      policyDetail: policy?.detail ?? null
    };
  });

  const inFlight = (observation?.inFlight ?? []).map(req => mapObservedRequest(req, true));
  const completed = (observation?.completed ?? []).map(req => mapObservedRequest(req, false));
  const pool = resolvePoolState(parsedStatus, observation as Observation | null);

  const waiting = routes
    .filter(r => r.retryAt !== null && r.retryAt > now)
    .sort((a, b) => a.retryAt! - b.retryAt!);

  const quotaLimitedCount = routes.filter(r => r.state === 'limited').length;
  const erroredCooldownCount = routes.filter(r => r.state !== 'limited' && r.retryAt !== null && r.retryAt > now).length;
  const coolingDownCount = quotaLimitedCount + erroredCooldownCount;

  return withSummaries({
    version: 1,
    observedAt: now,
    window: options.window,
    daemonPort: options.daemonPort,
    daemonReachable: true,
    daemonError: null,
    daemonVersion: observation?.daemon?.version ?? null,
    daemonUptimeMs: observation?.daemon?.uptimeMs ?? null,
    daemonReadiness: observation?.daemon?.readiness ?? null,
    poolState: pool.state,
    poolReason: pool.detail.trim() || pool.state.replaceAll('_', ' '),
    activeRequests: parsedStatus.activeRequests,
    routableCount: routes.filter(r => r.routable).length,
    limitedCount: coolingDownCount,
    coolingDownCount,
    quotaLimitedCount,
    erroredCooldownCount,
    earliestResetAt: waiting[0]?.retryAt ?? null,
    earliestResetRoute: waiting[0]?.name ?? null,
    totals: display.totals,
    metricsAvailable: display.metricsAvailable,
    history: display.history,
    routes,
    inFlight,
    completed
  });
}
