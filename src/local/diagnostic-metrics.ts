import { DiagnosticInputError } from './diagnostic-types.js';
import type { Client, InValue, Transaction } from '@libsql/client';
import type { DiagnosticAttemptSummary, DiagnosticEvent, DiagnosticHealth, DiagnosticSummary } from './diagnostic-types.js';

export const DIAGNOSTIC_METRIC_HOUR_MS = 3600000;
/** Non-cumulative bucket upper bounds. The last bucket represents > 1 hour. */
export const DIAGNOSTIC_LATENCY_BOUNDS_MS = [1, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000, 180000, 600000, 3600000] as const;
export const DIAGNOSTIC_METRIC_MAX_ROWS = 50000;
export const DIAGNOSTIC_METRIC_MAX_SERIES_PER_HOUR = 256;
export const DIAGNOSTIC_METRIC_MAX_SEEN = 200000;
const retentionMs = 30 * 86400000;
const hour = (at: number) => Math.floor(at / DIAGNOSTIC_METRIC_HOUR_MS) * DIAGNOSTIC_METRIC_HOUR_MS;
export interface DiagnosticMetricDimensions {
  type: DiagnosticEvent['type'] | 'overflow'; kind?: DiagnosticEvent['kind']; actor?: DiagnosticEvent['actor'];
  runtimeVersion?: string; source?: string; outcome?: DiagnosticEvent['outcome']; errorCode?: DiagnosticEvent['errorCode'];
  stage?: DiagnosticEvent['stage']; workDisposition?: DiagnosticEvent['workDisposition']; failureReason?: DiagnosticEvent['failureReason'];
}
export interface DiagnosticMetricBucket {
  hour: number; dimensions: DiagnosticMetricDimensions; count: number;
  durationCount: number; durationSumMs: number; durationMaxMs: number; durationHistogram: number[];
  inputTokens: number; cachedInputTokens: number; uncachedInputTokens: number; outputTokens: number; reasoningTokens: number;
  unknownInput: number; unknownCachedInput: number; unknownOutput: number; unknownReasoning: number;
}
export interface DiagnosticMetrics {
  version: 1; streamId: string | null; window: { since: number; until: number; alignedSince: number; alignedUntil: number };
  coverage: { startedAt: number | null; retainedFrom: number | null; deduplicationFloor: number; droppedLateEvents: number; overflowEvents: number; available: boolean; droppedEvents: number; persistentDroppedEvents: number };
  ingestionHealth: DiagnosticHealth;
  histogram: { upperBoundsMs: readonly number[]; overflowBucket: true; cumulative: false };
  buckets: DiagnosticMetricBucket[];
  limits: { retentionDays: 30; maxRows: number; maxSeriesPerHour: number; maxSeenEventIds: number };
}
export const diagnosticMetricSchema = `
  CREATE TABLE IF NOT EXISTS diagnostic_metric_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS diagnostic_metric_hours (hour INTEGER NOT NULL, series TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(hour,series));
  CREATE TABLE IF NOT EXISTS diagnostic_metric_seen (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, at INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS diagnostic_metric_seen_time ON diagnostic_metric_seen(at);`;
const getMeta = async (db: Pick<Client, 'execute'> | Transaction, key: string) => (await db.execute({ sql: 'SELECT value FROM diagnostic_metric_meta WHERE key=?', args: [key] })).rows[0]?.value;
const setMeta = (db: Pick<Client, 'execute'> | Transaction, key: string, value: number | string) => db.execute({ sql: 'INSERT INTO diagnostic_metric_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', args: [key, String(value)] });

/** Raw insertion, ID admission and aggregate upserts share one write transaction. */
export async function recordDiagnosticMetrics(tx: Transaction, events: DiagnosticEvent[], now: number): Promise<void> {
  const cutoff = Number(await getMeta(tx, 'deduplication_floor') ?? 0);
  const eligible = events.filter(event => event.at >= cutoff && event.at >= now - retentionMs && event.at <= now + 60000);
  if (eligible.length !== events.length) await setMeta(tx, 'dropped_late_events', Number(await getMeta(tx, 'dropped_late_events') ?? 0) + events.length - eligible.length);
  if (!eligible.length) return;
  const admitted = await tx.execute({ sql: 'INSERT OR IGNORE INTO diagnostic_metric_seen(id,at) VALUES ' + eligible.map(() => '(?,?)').join(',') + ' RETURNING id', args: eligible.flatMap(event => [event.id, event.at]) });
  const ids = new Set(admitted.rows.map(row => String(row.id)));
  const grouped = new Map<string, DiagnosticMetricBucket>();
  const seriesByHour = new Map<number, Set<string>>();
  let overflowEvents = 0;
  for (const event of eligible) {
    if (!ids.delete(event.id)) continue;
    let dimensions: DiagnosticMetricDimensions = { type: event.type };
    for (const key of ['kind', 'actor', 'runtimeVersion', 'source', 'outcome', 'errorCode', 'stage', 'workDisposition', 'failureReason'] as const) {
      if (event[key] !== undefined) Object.assign(dimensions, { [key]: event[key] });
    }
    const atHour = hour(event.at);
    let series = JSON.stringify(dimensions), known = seriesByHour.get(atHour);
    if (!known) {
      known = new Set((await tx.execute({ sql: 'SELECT series FROM diagnostic_metric_hours WHERE hour=?', args: [atHour] })).rows.map(row => String(row.series)));
      seriesByHour.set(atHour, known);
    }
    if (!known.has(series) && known.size >= DIAGNOSTIC_METRIC_MAX_SERIES_PER_HOUR - 1) {
      dimensions = { type: 'overflow' }; series = JSON.stringify(dimensions); overflowEvents++;
    }
    known.add(series);
    const key = atHour + ':' + series;
    let bucket = grouped.get(key);
    if (!bucket) {
      bucket = { hour: atHour, dimensions, count: 0, durationCount: 0, durationSumMs: 0, durationMaxMs: 0,
        durationHistogram: Array.from({ length: DIAGNOSTIC_LATENCY_BOUNDS_MS.length + 1 }, () => 0),
        inputTokens: 0, cachedInputTokens: 0, uncachedInputTokens: 0, outputTokens: 0, reasoningTokens: 0,
        unknownInput: 0, unknownCachedInput: 0, unknownOutput: 0, unknownReasoning: 0 };
      grouped.set(key, bucket);
    }
    bucket.count++;
    if (event.durationMs !== undefined) {
      bucket.durationCount++; bucket.durationSumMs += event.durationMs; bucket.durationMaxMs = Math.max(bucket.durationMaxMs, event.durationMs);
      const index = DIAGNOSTIC_LATENCY_BOUNDS_MS.findIndex(bound => event.durationMs! <= bound);
      bucket.durationHistogram[index < 0 ? DIAGNOSTIC_LATENCY_BOUNDS_MS.length : index]!++;
    }
    if (event.type === 'attempt.finish') {
      if (event.inputTokens === undefined) bucket.unknownInput++; else bucket.inputTokens += event.inputTokens;
      if (event.inputTokens !== undefined && event.cachedInputTokens !== undefined && event.cachedInputTokens <= event.inputTokens) {
        bucket.cachedInputTokens += event.cachedInputTokens;
        bucket.uncachedInputTokens += event.inputTokens - event.cachedInputTokens;
      } else {
        bucket.unknownCachedInput++;
      }
      if (event.outputTokens === undefined) bucket.unknownOutput++; else bucket.outputTokens += event.outputTokens;
      if (event.reasoningTokens === undefined) bucket.unknownReasoning++; else bucket.reasoningTokens += event.reasoningTokens;
    }
  }
  if (overflowEvents) await setMeta(tx, 'overflow_events', Number(await getMeta(tx, 'overflow_events') ?? 0) + overflowEvents);
  for (const bucket of grouped.values()) await tx.execute({ sql: aggregateUpsert, args: [bucket.hour, JSON.stringify(bucket.dimensions), JSON.stringify(bucket)] });
}

export type DiagnosticUsageSnapshot = Pick<DiagnosticEvent, 'inputTokens' | 'outputTokens' | 'cachedInputTokens' | 'reasoningTokens'>;

export async function backfillDiagnosticMetricUsage(
  tx: Transaction,
  event: DiagnosticEvent,
  before: DiagnosticUsageSnapshot,
  after: DiagnosticUsageSnapshot
): Promise<void> {
  if (event.type !== 'attempt.finish') return;
  const dimensions: DiagnosticMetricDimensions = { type: event.type };
  for (const key of ['kind', 'actor', 'runtimeVersion', 'source', 'outcome', 'errorCode', 'stage', 'workDisposition', 'failureReason'] as const) {
    if (event[key] !== undefined) Object.assign(dimensions, { [key]: event[key] });
  }
  const atHour = hour(event.at);
  const series = JSON.stringify(dimensions);
  const existing = (await tx.execute({ sql: 'SELECT data FROM diagnostic_metric_hours WHERE hour=? AND series=?', args: [atHour, series] })).rows[0]?.data;
  if (existing === undefined || existing === null) return;
  let bucket: DiagnosticMetricBucket;
  try { bucket = JSON.parse(String(existing)) as DiagnosticMetricBucket; } catch { return; }

  if (before.inputTokens === undefined && after.inputTokens !== undefined) {
    bucket.inputTokens = (bucket.inputTokens ?? 0) + after.inputTokens;
    bucket.unknownInput = Math.max(0, (bucket.unknownInput ?? 0) - 1);
  } else if (before.inputTokens !== undefined && after.inputTokens !== undefined) {
    bucket.inputTokens = Math.max(0, (bucket.inputTokens ?? 0) + (after.inputTokens - before.inputTokens));
  }

  if (before.outputTokens === undefined && after.outputTokens !== undefined) {
    bucket.outputTokens = (bucket.outputTokens ?? 0) + after.outputTokens;
    bucket.unknownOutput = Math.max(0, (bucket.unknownOutput ?? 0) - 1);
  } else if (before.outputTokens !== undefined && after.outputTokens !== undefined) {
    bucket.outputTokens = Math.max(0, (bucket.outputTokens ?? 0) + (after.outputTokens - before.outputTokens));
  }

  const beforeHasCached = before.inputTokens !== undefined && before.cachedInputTokens !== undefined && before.cachedInputTokens <= before.inputTokens;
  const afterHasCached = after.inputTokens !== undefined && after.cachedInputTokens !== undefined && after.cachedInputTokens <= after.inputTokens;
  if (!beforeHasCached && afterHasCached) {
    bucket.cachedInputTokens = (bucket.cachedInputTokens ?? 0) + after.cachedInputTokens!;
    bucket.uncachedInputTokens = (bucket.uncachedInputTokens ?? 0) + (after.inputTokens! - after.cachedInputTokens!);
    bucket.unknownCachedInput = Math.max(0, (bucket.unknownCachedInput ?? 0) - 1);
  } else if (beforeHasCached && afterHasCached) {
    bucket.cachedInputTokens = Math.max(0, (bucket.cachedInputTokens ?? 0) + (after.cachedInputTokens! - before.cachedInputTokens!));
    const beforeUncached = before.inputTokens! - before.cachedInputTokens!;
    const afterUncached = after.inputTokens! - after.cachedInputTokens!;
    bucket.uncachedInputTokens = Math.max(0, (bucket.uncachedInputTokens ?? 0) + (afterUncached - beforeUncached));
  } else if (beforeHasCached && !afterHasCached) {
    bucket.cachedInputTokens = Math.max(0, (bucket.cachedInputTokens ?? 0) - before.cachedInputTokens!);
    bucket.uncachedInputTokens = Math.max(0, (bucket.uncachedInputTokens ?? 0) - (before.inputTokens! - before.cachedInputTokens!));
    bucket.unknownCachedInput = (bucket.unknownCachedInput ?? 0) + 1;
  }

  if (before.reasoningTokens === undefined && after.reasoningTokens !== undefined) {
    bucket.reasoningTokens = (bucket.reasoningTokens ?? 0) + after.reasoningTokens;
    bucket.unknownReasoning = Math.max(0, (bucket.unknownReasoning ?? 0) - 1);
  } else if (before.reasoningTokens !== undefined && after.reasoningTokens !== undefined) {
    bucket.reasoningTokens = Math.max(0, (bucket.reasoningTokens ?? 0) + (after.reasoningTokens - before.reasoningTokens));
  } else if (before.reasoningTokens !== undefined && after.reasoningTokens === undefined) {
    bucket.reasoningTokens = Math.max(0, (bucket.reasoningTokens ?? 0) - before.reasoningTokens);
    bucket.unknownReasoning = (bucket.unknownReasoning ?? 0) + 1;
  }

  await tx.execute({ sql: 'UPDATE diagnostic_metric_hours SET data=? WHERE hour=? AND series=?', args: [JSON.stringify(bucket), atHour, series] });
}
const sums = ['count', 'durationCount', 'durationSumMs', 'inputTokens', 'cachedInputTokens', 'uncachedInputTokens', 'outputTokens', 'reasoningTokens', 'unknownInput', 'unknownOutput'];
const legacyUnknownAttemptExpr = "CASE WHEN json_extract(data,'$.dimensions.type')='attempt.finish' THEN coalesce(json_extract(data,'$.count'),0) ELSE 0 END";
const updates = [
  ...sums.map(key => "'$." + key + "',coalesce(json_extract(data,'$." + key + "'),0)+coalesce(json_extract(excluded.data,'$." + key + "'),0)"),
  "'$.unknownReasoning',coalesce(json_extract(data,'$.unknownReasoning')," + legacyUnknownAttemptExpr + ")+coalesce(json_extract(excluded.data,'$.unknownReasoning'),0)",
  "'$.unknownCachedInput',coalesce(json_extract(data,'$.unknownCachedInput')," + legacyUnknownAttemptExpr + ")+coalesce(json_extract(excluded.data,'$.unknownCachedInput'),0)",
  "'$.durationMaxMs',max(coalesce(json_extract(data,'$.durationMaxMs'),0),coalesce(json_extract(excluded.data,'$.durationMaxMs'),0))",
  ...Array.from({ length: DIAGNOSTIC_LATENCY_BOUNDS_MS.length + 1 }, (_, i) => "'$.durationHistogram[" + i + "]',coalesce(json_extract(data,'$.durationHistogram[" + i + "]'),0)+coalesce(json_extract(excluded.data,'$.durationHistogram[" + i + "]'),0)"),
];
const aggregateUpsert = 'INSERT INTO diagnostic_metric_hours(hour,series,data) VALUES(?,?,?) ON CONFLICT(hour,series) DO UPDATE SET data=json_set(data,' + updates.join(',') + ')';

/** Prune entire hours, so retained hours are never silently partial. */
export async function pruneDiagnosticMetrics(tx: Transaction, now: number) {
  await tx.execute({ sql: 'DELETE FROM diagnostic_metric_hours WHERE hour<?', args: [hour(now - retentionMs)] });
  const overflow = (await tx.execute({ sql: 'SELECT hour FROM diagnostic_metric_hours ORDER BY hour DESC LIMIT 1 OFFSET ?', args: [DIAGNOSTIC_METRIC_MAX_ROWS] })).rows[0];
  if (overflow) await tx.execute({ sql: 'DELETE FROM diagnostic_metric_hours WHERE hour<=?', args: [Number(overflow.hour)] });
  const stale = (await tx.execute({ sql: 'SELECT max(at) AS at FROM diagnostic_metric_seen WHERE at<? OR seq <= (SELECT coalesce(max(seq),0)-? FROM diagnostic_metric_seen)', args: [now - retentionMs, DIAGNOSTIC_METRIC_MAX_SEEN] })).rows[0]?.at;
  if (stale !== null && stale !== undefined) {
    const floor = Math.max(Number(await getMeta(tx, 'deduplication_floor') ?? 0), Number(stale) + 1);
    await setMeta(tx, 'deduplication_floor', floor);
    await tx.execute({ sql: 'DELETE FROM diagnostic_metric_seen WHERE at<?', args: [floor] });
  }
}

function diagnosticLosses(metadata: ReadonlyMap<string, string>) {
  return { persistentDroppedEvents: Number(metadata.get('dropped_events') ?? 0),
    droppedLateEvents: Number(metadata.get('dropped_late_events') ?? 0), overflowEvents: Number(metadata.get('overflow_events') ?? 0) };
}

export async function readDiagnosticLosses(db: Client) {
  const result = await db.execute("SELECT key,value FROM diagnostic_metric_meta WHERE key IN ('dropped_events','dropped_late_events','overflow_events')");
  return diagnosticLosses(new Map(result.rows.map(row => [String(row.key), String(row.value)])));
}

export async function readDiagnosticMetrics(db: Client | undefined, streamId: string | null, options: { since?: number; until?: number }, now: number): Promise<DiagnosticMetrics> {
  const until = options.until ?? now, since = options.since ?? until - 86400000;
  if (!Number.isSafeInteger(since) || !Number.isSafeInteger(until) || since < 0 || since > until || until > now) throw new DiagnosticInputError('Invalid diagnostic metrics window');
  const alignedSince = hour(since), alignedUntil = Math.ceil(until / DIAGNOSTIC_METRIC_HOUR_MS) * DIAGNOSTIC_METRIC_HOUR_MS;
  const result: DiagnosticMetrics = { version: 1, streamId, window: { since, until, alignedSince, alignedUntil },
    coverage: { startedAt: null, retainedFrom: null, deduplicationFloor: 0, droppedLateEvents: 0, overflowEvents: 0, available: !!db, droppedEvents: 0, persistentDroppedEvents: 0 },
    ingestionHealth: { enabled: true, available: !!db, queued: 0, droppedEvents: 0 },
    histogram: { upperBoundsMs: DIAGNOSTIC_LATENCY_BOUNDS_MS, overflowBucket: true, cumulative: false }, buckets: [],
    limits: { retentionDays: 30, maxRows: DIAGNOSTIC_METRIC_MAX_ROWS, maxSeriesPerHour: DIAGNOSTIC_METRIC_MAX_SERIES_PER_HOUR, maxSeenEventIds: DIAGNOSTIC_METRIC_MAX_SEEN } };
  if (!db) return result;
  const metadata = new Map((await db.execute('SELECT key,value FROM diagnostic_metric_meta')).rows.map(row => [String(row.key), String(row.value)]));
  result.coverage.startedAt = metadata.has('started_at') ? Number(metadata.get('started_at')) : null;
  result.coverage.deduplicationFloor = Number(metadata.get('deduplication_floor') ?? 0);
  Object.assign(result.coverage, diagnosticLosses(metadata));
  result.coverage.droppedEvents = result.coverage.persistentDroppedEvents;
  const first = (await db.execute('SELECT min(hour) AS hour FROM diagnostic_metric_hours')).rows[0]?.hour;
  result.coverage.retainedFrom = first === null || first === undefined ? null : Number(first);
  const args: InValue[] = [Math.max(alignedSince, hour(now - retentionMs)), until];
  result.buckets = (await db.execute({ sql: 'SELECT data FROM diagnostic_metric_hours WHERE hour>=? AND hour<? ORDER BY hour,series', args })).rows.map(row => {
    const parsed = JSON.parse(String(row.data)) as Partial<DiagnosticMetricBucket>;
    const legacyUnknownAttempts = parsed.dimensions?.type === 'attempt.finish' && typeof parsed.count === 'number' ? parsed.count : 0;
    return {
      ...parsed,
      cachedInputTokens: typeof parsed.cachedInputTokens === 'number' ? parsed.cachedInputTokens : 0,
      uncachedInputTokens: typeof parsed.uncachedInputTokens === 'number' ? parsed.uncachedInputTokens : 0,
      unknownCachedInput: typeof parsed.unknownCachedInput === 'number' ? parsed.unknownCachedInput : legacyUnknownAttempts,
      reasoningTokens: typeof parsed.reasoningTokens === 'number' ? parsed.reasoningTokens : 0,
      unknownReasoning: typeof parsed.unknownReasoning === 'number' ? parsed.unknownReasoning : legacyUnknownAttempts
    } as DiagnosticMetricBucket;
  });
  return result;
}

export interface DiagnosticTokenCounts {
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

export interface DiagnosticTimeBucket {
  hour: number;
  input: number;
  cachedInput: number;
  uncachedInput: number;
  output: number;
  reasoning: number;
  attempts: number;
  unknownCachedInput: number;
}

export const emptyDiagnosticTokens = (): DiagnosticTokenCounts => ({
  input: 0, cachedInput: 0, uncachedInput: 0, output: 0, reasoning: 0,
  unknownInput: 0, unknownCachedInput: 0, unknownOutput: 0, unknownReasoning: 0,
  attempts: 0, succeeded: 0, failed: 0, cancelled: 0
});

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

type OptionalTokenCounter = 'cachedInputTokens' | 'uncachedInputTokens' | 'unknownCachedInput' | 'reasoningTokens' | 'unknownReasoning';
type LegacyTokenCounters = Partial<Pick<DiagnosticMetricBucket, OptionalTokenCounter>>;
type ReadableMetricBucket = Omit<DiagnosticMetricBucket, OptionalTokenCounter> & LegacyTokenCounters;
type ReadableDiagnosticMetrics = Omit<DiagnosticMetrics, 'buckets'> & { buckets: ReadableMetricBucket[] };
type ReadableAttemptSummary = Omit<DiagnosticAttemptSummary, OptionalTokenCounter> & LegacyTokenCounters;
type ReadableDiagnosticSummary = {
  requests: DiagnosticSummary['requests'];
  attempts: ReadableAttemptSummary;
  providers: (ReadableAttemptSummary & { source: string })[];
};

function nonNegativeCounter(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function hasInputOutputCounts(value: Pick<DiagnosticMetricBucket, 'inputTokens' | 'outputTokens' | 'unknownInput' | 'unknownOutput'>) {
  return [value.inputTokens, value.outputTokens, value.unknownInput, value.unknownOutput].every(nonNegativeCounter);
}

export function parseDiagnosticMetrics(value: unknown, until: number): ReadableDiagnosticMetrics | null {
  const metrics = value as ReadableDiagnosticMetrics | null;
  if (metrics?.version !== 1 || metrics.coverage?.available !== true || metrics.window?.until !== until
    || !Array.isArray(metrics.buckets)) return null;
  const { startedAt, deduplicationFloor, droppedEvents, droppedLateEvents, overflowEvents } = metrics.coverage;
  if ((startedAt !== null && !nonNegativeCounter(startedAt))
    || ![deduplicationFloor, droppedEvents, droppedLateEvents, overflowEvents,
      metrics.window.alignedSince, metrics.limits?.retentionDays].every(nonNegativeCounter)) return null;
  for (const bucket of metrics.buckets) {
    if (typeof bucket?.dimensions?.type !== 'string' || !nonNegativeCounter(bucket.hour) || !nonNegativeCounter(bucket.count)) return null;
    if (bucket.dimensions.type === 'attempt.finish' && !hasInputOutputCounts(bucket)) return null;
    if (bucket.dimensions.type === 'request.finish' && (!Array.isArray(bucket.durationHistogram)
      || !bucket.durationHistogram.every(nonNegativeCounter))) return null;
  }
  return metrics;
}

function parseDiagnosticSummary(value: unknown): ReadableDiagnosticSummary | null {
  const summary = value as ReadableDiagnosticSummary | null;
  const isCounted = (entry: ReadableDiagnosticSummary['requests'] | undefined) =>
    entry && [entry.total, entry.succeeded, entry.failed, entry.cancelled].every(nonNegativeCounter);
  if (!isCounted(summary?.requests) || !summary?.attempts || !isCounted(summary.attempts) || !hasInputOutputCounts(summary.attempts)
    || !Array.isArray(summary.providers) || !summary.providers.every(provider => typeof provider?.source === 'string'
      && isCounted(provider) && hasInputOutputCounts(provider))) return null;
  return summary;
}

function hasHourlyCache(entry: LegacyTokenCounters) {
  return nonNegativeCounter(entry.cachedInputTokens) || nonNegativeCounter(entry.uncachedInputTokens) || nonNegativeCounter(entry.unknownCachedInput);
}

function hasHourlyReasoning(entry: LegacyTokenCounters) {
  return nonNegativeCounter(entry.reasoningTokens) || nonNegativeCounter(entry.unknownReasoning);
}

function legacySummaryFields(metrics: ReadableDiagnosticMetrics | null) {
  const attempts = metrics?.buckets.filter(bucket => bucket.dimensions.type === 'attempt.finish') ?? [];
  return {
    cache: attempts.length > 0 && !attempts.some(hasHourlyCache),
    reasoning: attempts.length > 0 && !attempts.some(hasHourlyReasoning)
  };
}

export function diagnosticMetricsNeedSummary(metrics: ReadableDiagnosticMetrics | null): boolean {
  if (!metrics) return true;
  const { cache, reasoning } = legacySummaryFields(metrics);
  return cache || reasoning;
}

function tokenCounters(entry: LegacyTokenCounters, count: number) {
  const { cachedInputTokens, uncachedInputTokens, unknownCachedInput, reasoningTokens, unknownReasoning } = entry;
  const hasCache = nonNegativeCounter(cachedInputTokens) && nonNegativeCounter(uncachedInputTokens) && nonNegativeCounter(unknownCachedInput);
  return {
    cachedInput: hasCache ? cachedInputTokens : 0,
    uncachedInput: hasCache ? uncachedInputTokens : 0,
    unknownCachedInput: hasCache ? unknownCachedInput : count,
    reasoning: nonNegativeCounter(reasoningTokens) ? reasoningTokens : 0,
    unknownReasoning: nonNegativeCounter(unknownReasoning) ? unknownReasoning : count
  };
}

function matchesAttemptCohort(target: DiagnosticTokenCounts, entry: ReadableAttemptSummary): boolean {
  return entry.total === target.attempts && entry.inputTokens === target.input && entry.unknownInput === target.unknownInput;
}

function mergeLegacyTokenCounters(target: DiagnosticTokenCounts, entry: ReadableAttemptSummary, fields: ReturnType<typeof legacySummaryFields>) {
  // Summary rows can have been pruned or received a delayed usage update.
  if (!matchesAttemptCohort(target, entry)) return;
  const counters = tokenCounters(entry, entry.total);
  if (fields.cache) {
    target.cachedInput = counters.cachedInput;
    target.uncachedInput = counters.uncachedInput;
    target.unknownCachedInput = counters.unknownCachedInput;
  }
  if (fields.reasoning) {
    target.reasoning = counters.reasoning;
    target.unknownReasoning = counters.unknownReasoning;
  }
}

function summaryTokens(entry: ReadableAttemptSummary): DiagnosticTokenCounts {
  return {
    ...tokenCounters(entry, entry.total),
    attempts: entry.total, succeeded: entry.succeeded, failed: entry.failed, cancelled: entry.cancelled,
    input: entry.inputTokens, output: entry.outputTokens, unknownInput: entry.unknownInput, unknownOutput: entry.unknownOutput
  };
}

function addAttempt(target: DiagnosticTokenCounts, bucket: ReadableMetricBucket, counters: ReturnType<typeof tokenCounters>) {
  target.attempts += bucket.count;
  if (bucket.dimensions.outcome === 'passed') target.succeeded += bucket.count;
  else if (bucket.dimensions.outcome === 'cancelled') target.cancelled += bucket.count;
  else target.failed += bucket.count;
  target.input += bucket.inputTokens;
  target.output += bucket.outputTokens;
  target.unknownInput += bucket.unknownInput;
  target.unknownOutput += bucket.unknownOutput;
  target.cachedInput += counters.cachedInput;
  target.uncachedInput += counters.uncachedInput;
  target.unknownCachedInput += counters.unknownCachedInput;
  target.reasoning += counters.reasoning;
  target.unknownReasoning += counters.unknownReasoning;
}

function tokensFor<K>(map: Map<K, DiagnosticTokenCounts>, key: K): DiagnosticTokenCounts {
  let counts = map.get(key);
  if (!counts) {
    counts = emptyDiagnosticTokens();
    map.set(key, counts);
  }
  return counts;
}

export function aggregateDiagnosticMetrics(metrics: ReadableDiagnosticMetrics | null, rawSummary?: unknown) {
  const summary = parseDiagnosticSummary(rawSummary);
  const routeTokens = new Map<string, DiagnosticTokenCounts>();
  const routeHours = new Map<string, Map<number, DiagnosticTokenCounts>>();
  const hourMap = new Map<number, DiagnosticTokenCounts>();
  const totals = {
    ...emptyDiagnosticTokens(),
    requests: 0, requestsPassed: 0, requestsFailed: 0, requestsCancelled: 0,
    failovers: 0, medianLatencyMs: null as number | null
  };
  if (metrics) {
    const histogram = Array.from({ length: DIAGNOSTIC_LATENCY_BOUNDS_MS.length + 1 }, () => 0);
    for (const bucket of metrics.buckets) {
      if (bucket.dimensions.type === 'request.finish' && bucket.dimensions.outcome !== 'skipped') {
        totals.requests += bucket.count;
        if (bucket.dimensions.outcome === 'passed') totals.requestsPassed += bucket.count;
        else if (bucket.dimensions.outcome === 'cancelled') totals.requestsCancelled += bucket.count;
        else totals.requestsFailed += bucket.count;
        for (let i = 0; i < histogram.length; i++) histogram[i]! += bucket.durationHistogram[i] ?? 0;
      }
      if (bucket.dimensions.type !== 'attempt.finish') continue;
      const source = bucket.dimensions.source;
      const counters = tokenCounters(bucket, bucket.count);
      addAttempt(totals, bucket, counters);
      addAttempt(tokensFor(routeTokens, source ?? 'unknown'), bucket, counters);
      addAttempt(tokensFor(hourMap, bucket.hour), bucket, counters);
      if (source !== undefined) {
        let hours = routeHours.get(source);
        if (!hours) {
          hours = new Map();
          routeHours.set(source, hours);
        }
        addAttempt(tokensFor(hours, bucket.hour), bucket, counters);
      }
    }
    totals.medianLatencyMs = medianFromHistogram(histogram);
    if (summary) {
      const fields = legacySummaryFields(metrics);
      const providers = new Map(summary.providers.map(provider => [provider.source, provider]));
      const matchingProviders = providers.size === summary.providers.length && providers.size === routeTokens.size
        && [...routeTokens].every(([source, counts]) => {
          const provider = providers.get(source);
          return provider !== undefined && matchesAttemptCohort(counts, provider);
        });
      if (matchingProviders) mergeLegacyTokenCounters(totals, summary.attempts, fields);
      for (const provider of summary.providers) {
        const target = routeTokens.get(provider.source);
        if (target) mergeLegacyTokenCounters(target, provider, fields);
      }
    }
  } else if (summary) {
    Object.assign(totals, summaryTokens(summary.attempts));
    totals.requests = summary.requests.total;
    totals.requestsPassed = summary.requests.succeeded;
    totals.requestsFailed = summary.requests.failed;
    totals.requestsCancelled = summary.requests.cancelled;
    for (const provider of summary.providers) routeTokens.set(provider.source, summaryTokens(provider));
  }
  totals.failovers = Math.max(0, totals.attempts - totals.requests);
  const history: DiagnosticTimeBucket[] = [...hourMap].sort(([a], [b]) => a - b).map(
    ([hour, { input, cachedInput, uncachedInput, output, reasoning, attempts, unknownCachedInput }]) =>
      ({ hour, input, cachedInput, uncachedInput, output, reasoning, attempts, unknownCachedInput })
  );
  const quotaCoverage = metrics ? { window: metrics.window, coverage: metrics.coverage, limits: metrics.limits } : null;
  return { totals, routeTokens, routeHours, history, metricsAvailable: Boolean(metrics || summary), quotaCoverage };
}

export type DiagnosticMetricsReadModel = ReturnType<typeof aggregateDiagnosticMetrics>;
