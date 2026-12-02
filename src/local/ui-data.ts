import type { DiagnosticMetrics, DiagnosticSummary } from './diagnostics.js';
import type { Observation } from './observe.js';
import { DIAGNOSTIC_LATENCY_BOUNDS_MS } from './diagnostic-metrics.js';
import { providerQuotaPolicy, scheduledQuotaRefill } from './quota-policy.js';
import { buildRemainingUsage, requiredPolicyWindowStart } from './quota-usage.js';
import type { RemainingUsage } from './quota-usage.js';
import { fetchBoundedJson, OBSERVATION_PATH, parseStatus, PROVIDER_DISPLAY_NAMES } from './daemon-client.js';
import type { PoolSnapshot, PoolState, SourceSnapshot, SourceState } from './source-status.js';

export type UiWindow = '1h' | '24h' | '7d' | '30d';
export type UiPoolState = PoolState;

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

export interface UiTokenCounts {
  input: number;
  cachedInput: number;
  uncachedInput: number;
  output: number;
  reasoning: number;
  unknownInput: number;
  unknownCachedInput: number;
  unknownOutput: number;
  unknownReasoning: number;
  attempts: number;
  succeeded: number;
  failed: number;
  cancelled: number;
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
  trialInProgress: boolean;
  retryAt: number | null;
  comesBackAt: number | null;
  comesBackKind: 'cooldown' | 'quota_window' | 'scheduled_refill' | 'manual' | 'ready' | 'policy' | 'disabled';
  resetCadence: string;
  actionCommand: string | null;
  remaining: UiRemainingUsage;
  tokens: UiTokenCounts;
  maintenance: SourceSnapshot['maintenance'] | null;
  policyDetail: string | null;
}

export interface UiTimeBucket {
  hour: number;
  input: number;
  cachedInput: number;
  uncachedInput: number;
  output: number;
  reasoning: number;
  attempts: number;
  unknownCachedInput: number;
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
}

function displayName(id: string): string {
  return PROVIDER_DISPLAY_NAMES[id] ?? id.replace(/(^|-)([a-z])/g, (_, sep: string, ch: string) => `${sep ? ' ' : ''}${ch.toUpperCase()}`);
}

const emptyTokens = (): UiTokenCounts => ({
  input: 0, cachedInput: 0, uncachedInput: 0, output: 0, reasoning: 0,
  unknownInput: 0, unknownCachedInput: 0, unknownOutput: 0, unknownReasoning: 0,
  attempts: 0, succeeded: 0, failed: 0, cancelled: 0
});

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

function medianFromHistogram(histogram: readonly number[]): number | null {
  const total = histogram.reduce((sum, count) => sum + count, 0);
  if (total <= 0) return null;
  const target = total / 2;
  let seen = 0;
  for (let i = 0; i < histogram.length; i++) {
    seen += histogram[i] ?? 0;
    if (seen >= target) {
      return i < DIAGNOSTIC_LATENCY_BOUNDS_MS.length ? DIAGNOSTIC_LATENCY_BOUNDS_MS[i]! : DIAGNOSTIC_LATENCY_BOUNDS_MS.at(-1)!;
    }
  }
  return null;
}

function actionCommandFor(source: SourceSnapshot): string | null {
  if (source.state === 'approval') return `usegrunt add ${source.id}`;
  if (source.errorCode === 'logged_out' || source.errorCode === 'not_installed') return `usegrunt add ${source.id}`;
  if (source.state === 'unavailable' && source.errorCode !== 'refused') return `usegrunt add ${source.id}`;
  return null;
}

function derivePoolState(
  parsedStatus: PoolSnapshot,
  routes: readonly UiRouteView[],
  inFlight: readonly UiRequestView[],
  activeRequests: number
): { poolState: UiPoolState; reason: string } {
  if (parsedStatus.poolState) {
    const detail = parsedStatus.pool?.detail?.trim();
    const reason = detail || `${parsedStatus.poolState.replace(/_/g, ' ')}`;
    return { poolState: parsedStatus.poolState, reason };
  }

  const enabled = routes.filter(r => r.state !== 'disabled');
  const routable = enabled.filter(r => r.routable);
  const limited = enabled.filter(r => r.state === 'limited');
  const errored = enabled.filter(r => r.state === 'error' && r.retryAt !== null);

  if (enabled.length > 0 && routable.length === 0) {
    return { poolState: 'globally_exhausted', reason: `0 of ${enabled.length} configured routes are routable right now` };
  }
  if (inFlight.some(req => req.attempts.length > 1 || req.state === 'routing')) {
    return { poolState: 'switching', reason: 'Failover in progress across healthy providers' };
  }
  if (errored.length > 0 && activeRequests > 0) {
    return { poolState: 'transient_error', reason: `${errored.length} route${errored.length === 1 ? '' : 's'} cooling down from transient errors; ${routable.length} still routable` };
  }
  const limitedNote = limited.length > 0 ? `; ${limited.length} route${limited.length === 1 ? '' : 's'} hit quota limits` : '';
  if (activeRequests > 0) {
    return { poolState: 'working', reason: `${activeRequests} active request${activeRequests === 1 ? '' : 's'} across ${routable.length} routable provider${routable.length === 1 ? '' : 's'}${limitedNote}` };
  }
  return { poolState: 'idle', reason: routable.length ? `${routable.length} routable provider${routable.length === 1 ? '' : 's'} ready${limitedNote}` : 'No routes configured yet' };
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
    return {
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
      totals: { ...emptyTokens(), requests: 0, requestsPassed: 0, requestsFailed: 0, requestsCancelled: 0, failovers: 0, medianLatencyMs: null },
      metricsAvailable: false,
      history: [],
      routes: [],
      inFlight: [],
      completed: []
    };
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

  // Fetch observe + display metrics (and independent policy-window metrics when wider) in parallel.
  // Only fall back to /v1/diagnostics/summary when metrics are unavailable or lack hourly reasoning fields.
  const [observeRes, metricsRes, quotaMetricsRes] = await Promise.allSettled([
    fetchBoundedJson(`${base}${OBSERVATION_PATH}?limit=25`, fetcher, 2 * 1024 * 1024, options.signal) as Promise<Observation>,
    fetchBoundedJson(`${base}/v1/diagnostics/metrics?since=${since}&until=${now}`, fetcher, 8 * 1024 * 1024, options.signal) as Promise<DiagnosticMetrics>,
    needSeparateQuotaMetrics
      ? fetchBoundedJson(`${base}/v1/diagnostics/metrics?since=${earliestPolicySince}&until=${now}`, fetcher, 8 * 1024 * 1024, options.signal) as Promise<DiagnosticMetrics>
      : Promise.resolve(null)
  ]);

  const validMetrics = (value: DiagnosticMetrics | null | undefined): DiagnosticMetrics | null =>
    value?.version === 1 && typeof value.coverage === 'object' && value.coverage !== null && Array.isArray(value.buckets)
      ? value : null;
  const observation = observeRes.status === 'fulfilled' ? observeRes.value : null;
  const metrics = metricsRes.status === 'fulfilled' ? validMetrics(metricsRes.value) : null;
  const quotaMetrics = needSeparateQuotaMetrics
    ? (quotaMetricsRes.status === 'fulfilled' ? validMetrics(quotaMetricsRes.value) : null)
    : metrics;
  const attemptBuckets = metrics?.coverage.available
    ? metrics.buckets.filter(bucket => bucket?.dimensions?.type === 'attempt.finish')
    : [];
  const missingHourlyReasoning = attemptBuckets.length > 0 && attemptBuckets.every(
    bucket => typeof bucket.reasoningTokens !== 'number' && typeof bucket.unknownReasoning !== 'number'
  );
  const missingHourlyCached = attemptBuckets.length > 0 && attemptBuckets.every(
    bucket => typeof bucket.cachedInputTokens !== 'number'
      && typeof bucket.uncachedInputTokens !== 'number'
      && typeof bucket.unknownCachedInput !== 'number'
  );
  const metricsNeedSummary = !metrics?.coverage.available || missingHourlyReasoning || missingHourlyCached;
  const summary = metricsNeedSummary
    ? await (fetchBoundedJson(`${base}/v1/diagnostics/summary?since=${since}`, fetcher, 2 * 1024 * 1024, options.signal) as Promise<DiagnosticSummary>).catch(() => null)
    : null;

  const obsRouteMap = new Map<string, Observation['routes'][number]>();
  for (const r of observation?.routes ?? []) obsRouteMap.set(r.id, r);

  // Aggregate tokens & attempts by route and by hour from metrics (falling back to summary).
  const routeTokens = new Map<string, UiTokenCounts>();
  const hourMap = new Map<number, UiTimeBucket>();
  const totals = {
    ...emptyTokens(),
    requests: 0,
    requestsPassed: 0,
    requestsFailed: 0,
    requestsCancelled: 0,
    failovers: 0,
    medianLatencyMs: null as number | null
  };
  const combinedHistogram = Array.from({ length: DIAGNOSTIC_LATENCY_BOUNDS_MS.length + 1 }, () => 0);

  if (metrics?.coverage.available) {
    let sawAttemptBucket = false;
    let hasHourlyReasoning = false;
    let hasHourlyCached = false;
    for (const bucket of metrics.buckets) {
      if (bucket.dimensions.type === 'request.finish' && bucket.dimensions.outcome !== 'skipped') {
        totals.requests += bucket.count;
        if (bucket.dimensions.outcome === 'passed') totals.requestsPassed += bucket.count;
        else if (bucket.dimensions.outcome === 'cancelled') totals.requestsCancelled += bucket.count;
        else totals.requestsFailed += bucket.count;
        for (let i = 0; i < combinedHistogram.length; i++) {
          combinedHistogram[i] = combinedHistogram[i]! + (bucket.durationHistogram[i] ?? 0);
        }
      }
      if (bucket.dimensions.type === 'attempt.finish') {
        sawAttemptBucket = true;
        if (typeof bucket.reasoningTokens === 'number' || typeof bucket.unknownReasoning === 'number') {
          hasHourlyReasoning = true;
        }
        const hasBucketCached = typeof bucket.cachedInputTokens === 'number'
          || typeof bucket.uncachedInputTokens === 'number'
          || typeof bucket.unknownCachedInput === 'number';
        if (hasBucketCached) hasHourlyCached = true;
        const cachedIn = typeof bucket.cachedInputTokens === 'number' ? bucket.cachedInputTokens : 0;
        const uncachedIn = typeof bucket.uncachedInputTokens === 'number' ? bucket.uncachedInputTokens : 0;
        const unkCached = typeof bucket.unknownCachedInput === 'number' ? bucket.unknownCachedInput : bucket.count;
        const rsn = typeof bucket.reasoningTokens === 'number' ? bucket.reasoningTokens : 0;
        const unkRsn = typeof bucket.unknownReasoning === 'number' ? bucket.unknownReasoning : 0;
        const src = bucket.dimensions.source ?? 'unknown';
        let agg = routeTokens.get(src);
        if (!agg) { agg = emptyTokens(); routeTokens.set(src, agg); }
        for (const target of [agg, totals]) {
          target.attempts += bucket.count;
          if (bucket.dimensions.outcome === 'passed') target.succeeded += bucket.count;
          else if (bucket.dimensions.outcome === 'cancelled') target.cancelled += bucket.count;
          else target.failed += bucket.count;
          target.input += bucket.inputTokens;
          target.cachedInput += cachedIn;
          target.uncachedInput += uncachedIn;
          target.output += bucket.outputTokens;
          target.reasoning += rsn;
          target.unknownInput += bucket.unknownInput;
          target.unknownCachedInput += unkCached;
          target.unknownOutput += bucket.unknownOutput;
          target.unknownReasoning += unkRsn;
        }
        let h = hourMap.get(bucket.hour);
        if (!h) { h = { hour: bucket.hour, input: 0, cachedInput: 0, uncachedInput: 0, output: 0, reasoning: 0, attempts: 0, unknownCachedInput: 0 }; hourMap.set(bucket.hour, h); }
        h.input += bucket.inputTokens;
        h.cachedInput += cachedIn;
        h.uncachedInput += uncachedIn;
        h.output += bucket.outputTokens;
        h.reasoning += rsn;
        h.attempts += bucket.count;
        h.unknownCachedInput += unkCached;
      }
    }
    totals.medianLatencyMs = medianFromHistogram(combinedHistogram);
    // Fallback for older daemons whose hourly metrics buckets do not yet expose reasoning/cache counters.
    if (sawAttemptBucket && !hasHourlyReasoning && summary) {
      totals.reasoning = summary.attempts.reasoningTokens ?? 0;
      totals.unknownReasoning = summary.attempts.unknownReasoning ?? 0;
      for (const p of summary.providers) {
        let agg = routeTokens.get(p.source);
        if (!agg) { agg = emptyTokens(); routeTokens.set(p.source, agg); }
        agg.reasoning = p.reasoningTokens ?? 0;
        agg.unknownReasoning = p.unknownReasoning ?? 0;
      }
    }
    const hasCompleteCached = (entry: { cachedInputTokens?: unknown; uncachedInputTokens?: unknown; unknownCachedInput?: unknown }) =>
      typeof entry.cachedInputTokens === 'number'
      && typeof entry.uncachedInputTokens === 'number'
      && typeof entry.unknownCachedInput === 'number';
    if (sawAttemptBucket && !hasHourlyCached && summary) {
      // Only adopt raw summary cache counts when the summary covers the exact same
      // attempt population as the hourly buckets; otherwise leave coverage unknown.
      if (hasCompleteCached(summary.attempts)
        && summary.attempts.total === totals.attempts
        && summary.attempts.inputTokens === totals.input
        && summary.attempts.unknownInput === totals.unknownInput) {
        totals.cachedInput = summary.attempts.cachedInputTokens;
        totals.uncachedInput = summary.attempts.uncachedInputTokens;
        totals.unknownCachedInput = summary.attempts.unknownCachedInput;
      }
      for (const p of summary.providers) {
        const agg = routeTokens.get(p.source);
        if (!agg || !hasCompleteCached(p)) continue;
        if (p.total === agg.attempts && p.inputTokens === agg.input && p.unknownInput === agg.unknownInput) {
          agg.cachedInput = p.cachedInputTokens;
          agg.uncachedInput = p.uncachedInputTokens;
          agg.unknownCachedInput = p.unknownCachedInput;
        }
      }
    }
  } else if (summary) {
    const hasSummaryCached = typeof summary.attempts.cachedInputTokens === 'number'
      && typeof summary.attempts.uncachedInputTokens === 'number'
      && typeof summary.attempts.unknownCachedInput === 'number';
    totals.requests = summary.requests.total;
    totals.requestsPassed = summary.requests.succeeded;
    totals.requestsFailed = summary.requests.failed;
    totals.requestsCancelled = summary.requests.cancelled;
    totals.attempts = summary.attempts.total;
    totals.succeeded = summary.attempts.succeeded;
    totals.failed = summary.attempts.failed;
    totals.cancelled = summary.attempts.cancelled;
    totals.input = summary.attempts.inputTokens;
    totals.cachedInput = hasSummaryCached ? summary.attempts.cachedInputTokens : 0;
    totals.uncachedInput = hasSummaryCached ? summary.attempts.uncachedInputTokens : 0;
    totals.output = summary.attempts.outputTokens;
    totals.reasoning = summary.attempts.reasoningTokens ?? 0;
    totals.unknownInput = summary.attempts.unknownInput;
    totals.unknownCachedInput = hasSummaryCached ? summary.attempts.unknownCachedInput : summary.attempts.total;
    totals.unknownOutput = summary.attempts.unknownOutput;
    totals.unknownReasoning = summary.attempts.unknownReasoning ?? 0;
    for (const p of summary.providers) {
      const hasProviderCached = typeof p.cachedInputTokens === 'number'
        && typeof p.uncachedInputTokens === 'number'
        && typeof p.unknownCachedInput === 'number';
      routeTokens.set(p.source, {
        attempts: p.total,
        succeeded: p.succeeded,
        failed: p.failed,
        cancelled: p.cancelled,
        input: p.inputTokens,
        cachedInput: hasProviderCached ? p.cachedInputTokens : 0,
        uncachedInput: hasProviderCached ? p.uncachedInputTokens : 0,
        output: p.outputTokens,
        reasoning: p.reasoningTokens ?? 0,
        unknownInput: p.unknownInput,
        unknownCachedInput: hasProviderCached ? p.unknownCachedInput : p.total,
        unknownOutput: p.unknownOutput,
        unknownReasoning: p.unknownReasoning ?? 0
      });
    }
  }

  totals.failovers = Math.max(0, totals.attempts - totals.requests);

  const routes: UiRouteView[] = parsedStatus.sources.map(source => {
    const obs = obsRouteMap.get(source.id);
    const policy = source.quotaPolicy ?? providerQuotaPolicy(source.id);
    const cooldownUntil = obs?.cooldown?.until ?? null;
    const retryAt = source.retryAt ?? (cooldownUntil && cooldownUntil > now ? cooldownUntil : null);
    const quotaResetAt = source.quotaWindow?.resetAt ?? source.scheduledQuotaRefillAt ?? scheduledQuotaRefill(source.id, now) ?? null;
    const actionCmd = actionCommandFor(source);

    // Derive routable faithfully whether running on new or older daemon snapshots.
    const retired = obs?.retired ?? false;
    const stateAllowsRoute = source.state === 'ready' || source.state === 'available' || source.state === 'answering';
    const routable = source.routable !== undefined && stateAllowsRoute
      ? (source.routable || (source.probeFresh === undefined && !retired))
      : stateAllowsRoute && !retired && (retryAt === null || retryAt <= now);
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
      trialInProgress: obs?.trialInProgress ?? false,
      retryAt: retryAt && retryAt > now ? retryAt : null,
      comesBackAt,
      comesBackKind,
      resetCadence: policy ? (REFILL_LABELS[policy.refill] ?? policy.refill) : 'Unpublished',
      actionCommand: actionCmd,
      remaining: buildRemainingUsage(source, source.quotaObserved, quotaMetrics, now),
      tokens: routeTokens.get(source.id) ?? emptyTokens(),
      maintenance: source.maintenance ?? null,
      policyDetail: policy?.detail ?? null
    };
  });

  const inFlight = (observation?.inFlight ?? []).map(req => mapObservedRequest(req, true));
  const completed = (observation?.completed ?? []).map(req => mapObservedRequest(req, false));
  const { poolState, reason } = derivePoolState(parsedStatus, routes, inFlight, parsedStatus.activeRequests);

  const waiting = routes
    .filter(r => r.retryAt !== null && r.retryAt > now)
    .sort((a, b) => a.retryAt! - b.retryAt!);

  const quotaLimitedCount = routes.filter(r => r.state === 'limited').length;
  const erroredCooldownCount = routes.filter(r => r.state !== 'limited' && r.retryAt !== null && r.retryAt > now).length;
  const coolingDownCount = quotaLimitedCount + erroredCooldownCount;

  const history = [...hourMap.values()].sort((a, b) => a.hour - b.hour);

  return {
    version: 1,
    observedAt: now,
    window: options.window,
    daemonPort: options.daemonPort,
    daemonReachable: true,
    daemonError: null,
    daemonVersion: observation?.daemon.version ?? null,
    daemonUptimeMs: observation?.daemon.uptimeMs ?? null,
    daemonReadiness: observation?.daemon.readiness ?? null,
    poolState,
    poolReason: reason,
    activeRequests: parsedStatus.activeRequests,
    routableCount: routes.filter(r => r.routable).length,
    limitedCount: coolingDownCount,
    coolingDownCount,
    quotaLimitedCount,
    erroredCooldownCount,
    earliestResetAt: waiting[0]?.retryAt ?? null,
    earliestResetRoute: waiting[0]?.name ?? null,
    totals,
    metricsAvailable: Boolean(metrics?.coverage.available || summary),
    history,
    routes,
    inFlight,
    completed
  };
}
