import { TRANSIENT_RETRY_WINDOW_SECONDS } from './quota-timing.js';

const HISTORY_MS = 15 * 60_000;
const MAX_SAMPLES_PER_ROUTE = 64;
const MAX_ROUTES = 128;
const MAX_LEARNED_GAP_MS = TRANSIENT_RETRY_WINDOW_SECONDS * 1000;
const MIN_DRAW_WEIGHT = 0.5;
const MIN_DEFERRAL_PENALTY = 0.4;

export interface CapacityAttemptTiming {
  startedAt: number;
  finishedAt: number;
  outcome: 'passed' | 'rate_limit' | 'other';
  retryAfter?: number;
}

interface ScopedUsage {
  passed: number;
  rateLimited: number;
}

/** Advisory only. The caller can always dispatch immediately. */
export class AdaptiveCapacity {
  private readonly routes = new Map<string, CapacityAttemptTiming[]>();

  record(route: string, scope: string | undefined, attempt: CapacityAttemptTiming) {
    const { startedAt, finishedAt } = attempt;
    if (!Number.isFinite(startedAt) || !Number.isFinite(finishedAt) || finishedAt < startedAt) return;
    if (attempt.outcome === 'rate_limit' && attempt.retryAfter !== undefined &&
      !(attempt.retryAfter >= 0 && attempt.retryAfter <= TRANSIENT_RETRY_WINDOW_SECONDS)) {
      attempt = { ...attempt, outcome: 'other' };
    }
    const key = `${route}:${scope ?? ''}`;
    const attempts = this.routes.get(key) ?? [];
    const recent = [...attempts.filter(sample => sample.finishedAt >= finishedAt - HISTORY_MS), attempt]
      .sort((a, b) => a.startedAt - b.startedAt).slice(-MAX_SAMPLES_PER_ROUTE);
    this.routes.delete(key);
    this.routes.set(key, recent);
    if (this.routes.size > MAX_ROUTES) this.routes.delete(this.routes.keys().next().value!);
  }

  load(route: string, scope: string | undefined, now: number, limitedOnly = false) {
    const evidence = this.routes.get(`${route}:${scope ?? ''}`);
    return evidence?.filter(attempt => attempt.finishedAt <= now && attempt.startedAt > now - 60_000 &&
      (limitedOnly ? attempt.outcome === 'rate_limit' : attempt.outcome !== 'other')).length ?? 0;
  }

  weight(route: string, scope: string | undefined, now: number, shared?: ScopedUsage) {
    return this.pressure(route, scope, now, shared)?.weight ?? 1;
  }

  deferUntil(route: string, scope: string | undefined, now: number, shared?: ScopedUsage) {
    return this.pressure(route, scope, now, shared)?.until;
  }

  pressure(route: string, scope: string | undefined, now: number, shared?: ScopedUsage) {
    const evidence = this.routes.get(`${route}:${scope ?? ''}`);
    if (!evidence) return;
    const recent = evidence.filter(attempt => attempt.finishedAt <= now && attempt.startedAt >= now - HISTORY_MS);
    const last = recent.at(-1);
    if (!last || now - last.startedAt > MAX_LEARNED_GAP_MS) return;

    const limits: number[] = [];
    const results: { gap: number; limited: boolean }[] = [];
    let successfulAt = -Infinity, limitedAt = -Infinity, resetAt = -Infinity;
    for (const [index, attempt] of recent.entries()) {
      const previous = recent[index - 1];
      // Overlapping dispatches cannot demonstrate a safe spacing.
      const gap = previous && previous.outcome !== 'other' && previous.finishedAt <= attempt.startedAt
        ? attempt.startedAt - previous.startedAt : undefined;
      if (attempt.outcome === 'passed') {
        successfulAt = Math.max(successfulAt, attempt.finishedAt);
        if (gap !== undefined) results.push({ gap, limited: false });
      }
      if (attempt.outcome !== 'rate_limit') continue;
      // Only a completed success between 429s establishes a distinct episode.
      // Parallel stragglers and requests during a provider's reset are one episode.
      if (previous?.outcome === 'passed' && gap !== undefined && gap > 0 && successfulAt > limitedAt && successfulAt <= attempt.startedAt && attempt.startedAt >= resetAt) {
        if (gap <= MAX_LEARNED_GAP_MS) limits.push(gap);
        results.push({ gap, limited: true });
      }
      limitedAt = Math.max(limitedAt, attempt.finishedAt);
      resetAt = Math.max(resetAt, attempt.finishedAt + (attempt.retryAfter ?? 0) * 1000);
    }
    if (limits.length < 2) return;
    limits.sort((left, right) => left - right);
    const learnedGap = limits[Math.max(1, Math.floor((limits.length - 1) / 2))]!;
    if (now - last.startedAt > learnedGap) return;

    let closeLimited = 0, closePassed = 0, recentClosePasses = 0, wideLimited = 0, widePassed = 0;
    for (const { gap, limited } of results) {
      if (gap <= learnedGap) {
        if (limited) {
          closeLimited++;
          recentClosePasses = 0;
        } else {
          closePassed++;
          recentClosePasses++;
        }
      } else if (gap >= learnedGap * 1.25) {
        if (limited) wideLimited++;
        else widePassed++;
      }
    }
    // Recent successes at the same spacing suggest that pressure has lifted.
    // Ambiguous gaps near the boundary do not establish the wider control.
    if (widePassed < 2 || closeLimited <= closePassed || recentClosePasses >= 2) return;
    const closeRate = (closeLimited + 1) / (closeLimited + closePassed + 2);
    const wideRate = (wideLimited + 1) / (wideLimited + widePassed + 2);
    const difference = closeRate - wideRate;
    if (difference < 0.25) return;

    // Shared minute counts cannot infer a spacing. A sufficiently large
    // scope-matched sample can only temper the locally inferred penalty.
    const sharedSamples = shared && shared.passed + shared.rateLimited;
    const confidence = shared && sharedSamples && sharedSamples >= 12
      ? Math.min(1, 0.5 + 2 * shared.rateLimited / sharedSamples) : 1;
    const penalty = confidence * Math.min(1 - MIN_DRAW_WEIGHT, difference);
    // Predict only after success, never extend a provider reset or an unrelated
    // failure. Include the observed failing millisecond, capped at one window.
    const until = last.startedAt + Math.min(MAX_LEARNED_GAP_MS, learnedGap + 1);
    return {
      weight: 1 - penalty,
      until: last.outcome === 'passed' && penalty >= MIN_DEFERRAL_PENALTY && until > now ? until : undefined
    };
  }
}
