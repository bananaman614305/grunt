import type { DiagnosticTokenCounts } from './diagnostic-metrics.js';

interface UiSnapshotFields {
  poolState: string;
  poolReason: string;
  activeRequests: number;
  routableCount: number;
  coolingDownCount: number;
  quotaLimitedCount: number;
  erroredCooldownCount: number;
  earliestResetAt: number | null;
  earliestResetRoute: string | null;
}

// The dashboard script runs these same functions in the browser: ui-assets.ts
// embeds them with Function.prototype.toString. Each one must therefore stay
// self-contained and use only its parameters and JavaScript globals. A bundler
// may rename module-level names, so pass any other helper in as an argument.

export function fmtNum(n: unknown): string {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '—';
  if (n >= 1000000) return (n / 1000000).toFixed(n >= 10000000 ? 1 : 2) + 'M';
  if (n >= 1000) return (n / 1000).toFixed(n >= 100000 ? 0 : 1) + 'K';
  return String(Math.round(n));
}

export function fmtExactInt(n: unknown): string {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '—';
  return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

export function fmtCountdown(epochMs: number | null | undefined, nowMs: number): string {
  if (!epochMs) return '—';
  const rem = Math.max(0, Math.ceil((epochMs - nowMs) / 1000));
  if (rem <= 0) return 'Due now';
  const d = Math.floor(rem / 86400);
  const h = Math.floor((rem % 86400) / 3600);
  const m = Math.floor((rem % 3600) / 60);
  const s = rem % 60;
  const p = (x: number) => String(x).padStart(2, '0');
  if (d > 0) return d + 'd ' + h + 'h ' + p(m) + 'm';
  if (h > 0) return h + 'h ' + p(m) + 'm ' + p(s) + 's';
  if (m > 0) return m + 'm ' + p(s) + 's';
  return s + 's';
}

export function fmtUtc(epochMs: number | null | undefined): string {
  if (!epochMs) return '—';
  return new Date(epochMs).toISOString().slice(11, 16) + ' UTC';
}

export const CACHE_LOW_SAMPLE_TOKENS = 1000;

export interface UiTone { tone: string; label: string }

export function poolMeta(poolState: string | null | undefined): UiTone {
  switch (poolState) {
    case 'working': return { tone: 'activity', label: 'Working' };
    case 'idle': return { tone: 'success', label: 'Idle' };
    case 'switching': return { tone: 'warning', label: 'Switching' };
    case 'transient_error': return { tone: 'warning', label: 'Transient error' };
    case 'provider_exhausted': return { tone: 'warning', label: 'Provider exhausted' };
    case 'globally_exhausted': return { tone: 'failure', label: 'Globally exhausted' };
    default: return { tone: 'neutral', label: String(poolState || 'Unknown') };
  }
}

export function routeMeta(route: { state: string; errorCode?: string | null | undefined }): UiTone {
  switch (route.state) {
    case 'answering': return { tone: 'activity', label: 'Answering' };
    case 'ready': return { tone: 'success', label: 'Ready' };
    case 'available': return { tone: 'success', label: 'Available' };
    case 'connecting': return { tone: 'activity', label: 'Connecting' };
    case 'verifying': return { tone: 'activity', label: 'Verifying' };
    case 'limited': return { tone: 'warning', label: 'Limited' };
    case 'approval': return { tone: 'warning', label: 'Approval needed' };
    case 'error': return { tone: 'failure', label: route.errorCode === 'logged_out' ? 'Auth expired' : 'Error' };
    case 'unavailable': return { tone: 'neutral', label: route.errorCode === 'logged_out' ? 'Auth expired' : 'Unavailable' };
    case 'disabled': return { tone: 'neutral', label: 'Disabled' };
    default: return { tone: 'neutral', label: 'Unknown' };
  }
}

export function formatLatency(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—';
  return ms < 1000 ? Math.round(ms) + 'ms' : (ms / 1000).toFixed(2) + 's';
}

export interface UiCacheStats {
  kind: 'none' | 'unreported' | 'low_sample' | 'measured';
  attempts: number;
  cached: number;
  uncached: number;
  paired: number;
  measured: number;
  /** Attempts that did not report a cached/uncached split. */
  unknown: number;
  unmeasuredInput: number;
  pctExact: string;
  pctRounded: string;
}

type CacheTokens = Pick<DiagnosticTokenCounts, 'attempts' | 'input' | 'cachedInput' | 'uncachedInput' | 'unknownCachedInput'> & {
  probeAttempts?: number;
};

export function analyzeCacheStats(t: CacheTokens, lowSampleTokens: number): UiCacheStats {
  const attempts = (t.attempts || 0) + (typeof t.probeAttempts === 'number' ? t.probeAttempts : 0);
  const unknown = typeof t.unknownCachedInput === 'number' ? t.unknownCachedInput : attempts;
  if (attempts <= 0) return { kind: 'none', attempts: 0, cached: 0, uncached: 0, paired: 0, measured: 0, unknown, unmeasuredInput: 0, pctExact: '0.0', pctRounded: '0' };
  const cached = t.cachedInput || 0;
  const uncached = t.uncachedInput || 0;
  const paired = cached + uncached;
  const measured = Math.max(0, attempts - unknown);
  const unmeasuredInput = Math.max(0, (t.input || 0) - paired);
  if (measured <= 0) {
    return { kind: 'unreported', attempts, cached, uncached, paired, measured: 0, unknown, unmeasuredInput, pctExact: '0.0', pctRounded: '0' };
  }
  if (paired < lowSampleTokens) {
    return { kind: 'low_sample', attempts, cached, uncached, paired, measured, unknown, unmeasuredInput, pctExact: '0.0', pctRounded: '0' };
  }
  const ratio = (cached / paired) * 100;
  return { kind: 'measured', attempts, cached, uncached, paired, measured, unknown, unmeasuredInput, pctExact: ratio.toFixed(1), pctRounded: String(Math.round(ratio)) };
}

/** Display text for a cache summary, shared by the live client and the static snapshot. */
export interface UiCacheView {
  pill?: { text: string; low: boolean };
  value?: string;
  meta?: string;
}

export function fmtTokenSplit(t: { input: number; output: number; reasoning: number }, num: (n: unknown) => string): string {
  return 'In ' + num(t.input) + ' · Out ' + num(t.output) + (t.reasoning > 0 ? ' (incl. ' + num(t.reasoning) + ' rsn)' : '');
}

export function fmtCompactTokens(input: number, output: number, reasoning: number, num: (n: unknown) => string): string {
  return num(input) + 'i · ' + num(output) + 'o' + (reasoning > 0 ? ' (' + num(reasoning) + 'r)' : '');
}

export function fmtQuotaRemaining(
  q: { tier: string; remaining?: number | null | undefined; limit?: number | null | undefined; unit?: string | null | undefined },
  num: (n: unknown) => string,
  shortUnit = true
): string {
  if (q.tier === 'verified') {
    const unit = shortUnit ? (q.unit === 'tokens' ? 'tok' : q.unit || '') : (q.unit || '');
    const hasLimit = typeof q.limit === 'number' && q.limit > 0;
    const amount = hasLimit ? num(q.remaining ?? 0) + ' / ' + num(q.limit) : num(q.remaining ?? 0);
    return (amount + ' ' + unit).trim();
  }
  if (q.tier === 'estimate') {
    const unit = shortUnit ? (q.unit === 'tokens' ? 'tok' : 'req') : (q.unit || '');
    return ('~' + num(q.remaining ?? 0) + ' / ' + num(q.limit ?? 0) + ' ' + unit).trim();
  }
  return 'Not reported';
}

export function cacheCardView(cs: UiCacheStats, num: (n: unknown) => string, exact: (n: unknown) => string): UiCacheView {
  if (cs.kind === 'none') return { meta: 'No attempts in window' };
  if (cs.kind === 'unreported') return { meta: 'Cache split unreported (0/' + num(cs.attempts) + ' attempts)' };
  const meta = num(cs.measured) + '/' + num(cs.attempts) + ' attempts reported cache'
    + (cs.unmeasuredInput > 0 ? ' · ' + num(cs.unmeasuredInput) + ' older/unreported' : '');
  if (cs.kind === 'low_sample') {
    return { pill: { text: 'Low sample', low: true }, value: exact(cs.cached) + ' / ' + exact(cs.paired) + ' tok measured', meta };
  }
  return { pill: { text: cs.pctExact + '% cache hit', low: false }, value: exact(cs.cached) + ' / ' + exact(cs.paired) + ' measured', meta };
}

export function cacheRouteView(cs: UiCacheStats, num: (n: unknown) => string, exact: (n: unknown) => string): UiCacheView {
  if (cs.kind === 'none') return {};
  if (cs.kind === 'unreported') return { meta: 'Cache unreported (0/' + cs.attempts + ' att)' };
  const attempts = ' (' + num(cs.measured) + '/' + num(cs.attempts) + ' att)';
  if (cs.kind === 'low_sample') {
    return { pill: { text: 'Low sample', low: true }, value: exact(cs.cached) + ' / ' + exact(cs.paired) + ' tok measured' + attempts };
  }
  return { pill: { text: cs.pctRounded + '% hit', low: false }, value: exact(cs.cached) + ' / ' + exact(cs.paired) + ' measured' + attempts };
}

export function cacheChartView(cs: UiCacheStats, num: (n: unknown) => string, exact: (n: unknown) => string): UiCacheView {
  if (cs.kind === 'none') return {};
  if (cs.kind === 'unreported') return { meta: '· Cache unreported (0/' + cs.attempts + ' att)' };
  const suffix = ' (' + num(cs.measured) + '/' + num(cs.attempts) + ' att)'
    + (cs.unmeasuredInput > 0 ? ' · ' + num(cs.unmeasuredInput) + ' older/unreported' : '');
  if (cs.kind === 'low_sample') {
    return { pill: { text: 'Low sample', low: true }, value: exact(cs.cached) + ' / ' + exact(cs.paired) + ' tok measured' + suffix };
  }
  return { pill: { text: cs.pctExact + '% hit', low: false }, value: exact(cs.cached) + ' / ' + exact(cs.paired) + ' measured' + suffix };
}

export interface UiCooldownCounts {
  total: number;
  quotaLimited: number;
  errored: number;
  /** "N limited, M errored" when both kinds are cooling down, else empty. */
  breakdown: string;
}

export function cooldownCounts(snap: Pick<UiSnapshotFields, 'coolingDownCount' | 'quotaLimitedCount' | 'erroredCooldownCount'>): UiCooldownCounts {
  const quotaLimited = snap.quotaLimitedCount || 0;
  const errored = snap.erroredCooldownCount || 0;
  return {
    total: snap.coolingDownCount || 0,
    quotaLimited,
    errored,
    breakdown: quotaLimited > 0 && errored > 0 ? quotaLimited + ' limited, ' + errored + ' errored' : ''
  };
}

type PoolCardSnapshot = Pick<UiSnapshotFields, 'poolState' | 'poolReason' | 'routableCount' | 'activeRequests' | 'earliestResetAt'>;

export function poolCardMeta(snap: Pick<UiSnapshotFields, 'poolState' | 'routableCount'>, poolMetaFor: (state: string) => UiTone): UiTone {
  if (snap.poolState === 'idle' && snap.routableCount > 0) return { tone: 'success', label: 'Ready' };
  return poolMetaFor(snap.poolState);
}

export function poolCardSub(
  snap: PoolCardSnapshot,
  cc: UiCooldownCounts,
  now: number,
  countdown: (epochMs: number, nowMs: number) => string
): string {
  const breakdownParen = cc.breakdown ? ' (' + cc.breakdown + ')' : '';
  const readyNow = snap.routableCount + ' route' + (snap.routableCount === 1 ? '' : 's') + ' ready now';
  if (snap.poolState === 'idle' && snap.routableCount > 0) {
    return cc.total > 0
      ? readyNow + ' · ' + cc.total + ' cooling down' + breakdownParen + '.'
      : readyNow + ' · 0 cooling down.';
  }
  if (snap.poolState === 'globally_exhausted' || (snap.routableCount === 0 && cc.total > 0)) {
    if (cc.total > 0) {
      const resumePart = snap.earliestResetAt ? ' · pool resumes in ' + countdown(snap.earliestResetAt, now) : '';
      return '0 routes ready · ' + cc.total + ' cooling down' + breakdownParen + resumePart + '.';
    }
    return snap.poolReason;
  }
  if (snap.poolState === 'working' && cc.total > 0) {
    return snap.activeRequests + ' active · ' + snap.routableCount + ' ready · ' + cc.total + ' cooling down' + breakdownParen + '.';
  }
  if (snap.poolState === 'transient_error' && snap.routableCount > 0 && cc.total > 0) {
    return readyNow + ' · ' + cc.total + ' cooling down' + breakdownParen + '.';
  }
  if (snap.poolState === 'provider_exhausted' && cc.total > 0) {
    return snap.routableCount + ' ready · ' + cc.total + ' cooling down' + breakdownParen + '.';
  }
  return snap.poolReason;
}

/** One run of text in a card. `at` marks a countdown to that time. */
export interface UiTextPart { text: string; cls?: string; at?: number }

export interface UiCooldownCard {
  title: string;
  pillCls: string;
  pillTone: string;
  pillText: string;
  mainCls: string;
  main: UiTextPart;
  sub: UiTextPart[];
  meta: string;
}

export function cooldownCard(
  snap: Pick<UiSnapshotFields, 'routableCount' | 'earliestResetAt' | 'earliestResetRoute'>,
  cc: UiCooldownCounts,
  now: number,
  countdown: (epochMs: number, nowMs: number) => string,
  utc: (epochMs: number) => string
): UiCooldownCard {
  const routes = (n: number) => n + ' ' + (n === 1 ? 'route' : 'routes');
  const reset = snap.earliestResetAt;
  const route = snap.earliestResetRoute || 'Route';
  if (snap.routableCount > 0) {
    return {
      title: 'Cooling down', pillCls: 'ready-pill', pillTone: 'success', pillText: snap.routableCount + ' ready',
      mainCls: 'summary-v mono', main: { text: routes(cc.total) },
      sub: reset
        ? [{ text: 'Next back: ' }, { text: route, cls: 'mono text-fg' }, { text: ' in ' },
          { text: countdown(reset, now), cls: 'mono text-warn fw-700', at: reset }, { text: ' ' }, { text: '(' + utc(reset) + ')', cls: 'mono' }]
        : [{ text: cc.total > 0 ? 'No automatic reset timer reported' : 'No routes waiting on cooldown' }],
      meta: cc.breakdown
    };
  }
  if (reset || cc.total > 0) {
    return {
      title: 'Pool resumes in', pillCls: 'exhaust-pill', pillTone: 'failure', pillText: '0 ready',
      mainCls: 'summary-v mono text-fail',
      main: reset ? { text: countdown(reset, now), at: reset } : { text: routes(cc.total) },
      sub: reset
        ? [{ text: 'Earliest route: ' }, { text: route, cls: 'mono text-fg' }, { text: ' · ' }, { text: utc(reset), cls: 'mono' }]
        : [{ text: 'Waiting · no automatic reset timer reported' }],
      meta: cc.total > 0 ? cc.total + ' cooling down' + (cc.breakdown ? ' (' + cc.breakdown + ')' : '') : ''
    };
  }
  return {
    title: 'Cooling down', pillCls: 'exhaust-pill', pillTone: 'failure', pillText: '0 ready',
    mainCls: 'summary-v mono', main: { text: '0 routes' },
    sub: [{ text: 'No routes ready or waiting on cooldown' }],
    meta: ''
  };
}
