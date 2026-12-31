import { ensurePrivateDirectory, ensurePrivateSqliteFile } from './private-file.js';
import { randomUUID } from 'node:crypto';
import { chmod } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Client, InValue, Transaction } from '@libsql/client';
import { DIAGNOSTIC_METRIC_HOUR_MS, backfillDiagnosticMetricUsage, diagnosticMetricSchema, pruneDiagnosticMetrics, readDiagnosticLosses, readDiagnosticMetricBuckets, readDiagnosticMetrics, recordDiagnosticMetrics } from './diagnostic-metrics.js';
export type { DiagnosticMetrics, DiagnosticMetricBucket } from './diagnostic-metrics.js';
import { addUsageCounts } from './source-contract.js';
import {
  DiagnosticInputError,
  applyDiagnosticUsage,
  currentDiagnosticContext,
  detailTypes,
  diagnosticIdentifier,
  diagnosticOutcomes,
  diagnosticRoutingPolicies,
  diagnosticRuntimeBuild,
  diagnosticRuntimeVersion,
  diagnosticUuid,
  emptyDiagnosticUsageCounters,
  isDiagnosticFinite as finite,
  isDiagnosticInteger as integer,
  isDiagnosticMember as member,
  observationTypes,
  sanitizeDiagnosticEvent,
  traceDetailTypes
} from './diagnostic-types.js';
import type { AttemptUsageCounts, DiagnosticAttemptSummary, DiagnosticEvent, DiagnosticHealth, DiagnosticSummary, DiagnosticUsageSnapshot, StoredDiagnosticEvent } from './diagnostic-types.js';
export type { DiagnosticEvent } from './diagnostic-types.js';

const uuid = diagnosticUuid;
const identifier = diagnosticIdentifier;
const runtimeVersion = diagnosticRuntimeVersion;
export interface DiagnosticListOptions { after?: string; limit?: number; source?: string; requestId?: string; outcome?: DiagnosticEvent['outcome']; includeDetails?: boolean }
export interface DiagnosticList { events: StoredDiagnosticEvent[]; nextCursor: string | null; streamId: string | null }
// Explicit SQLite transactions yield between statements. Serialize sibling stores in
// this process to avoid blocking the event loop on each other's write locks.
const diagnosticWriters = new Map<string, Promise<void>>();
function serializeDiagnosticWriter(key: string, write: () => Promise<void>) {
  const pending = (diagnosticWriters.get(key) ?? Promise.resolve()).catch(() => {}).then(write);
  diagnosticWriters.set(key, pending);
  void pending.finally(() => { if (diagnosticWriters.get(key) === pending) diagnosticWriters.delete(key); }).catch(() => {});
  return pending;
}
const attemptSummary = (): DiagnosticAttemptSummary => ({
  total: 0, succeeded: 0, failed: 0, cancelled: 0,
  ...emptyDiagnosticUsageCounters()
});

const evictionPriority = "CASE WHEN incident=1 THEN 2 WHEN type='route.skip' THEN 0 ELSE 1 END";
const userRequestLifecycleMarkers = `type IN ('request.start','request.finish') AND CASE WHEN json_valid(data)
  THEN json_extract(data,'$.kind')='user' END`;
const userAttemptMarkers = `type IN ('attempt.start','attempt.finish') AND CASE WHEN json_valid(data)
  THEN json_extract(data,'$.kind')='user' AND json_extract(data,'$.attemptId') IS NOT NULL END`;
const lifecycleGroup = `CASE WHEN ${userRequestLifecycleMarkers} THEN 1 WHEN ${userAttemptMarkers} THEN 2 ELSE 0 END`;
const maintenanceSkippedMarkers = `incident=0 AND outcome='skipped' AND CASE WHEN json_valid(data)
  THEN json_extract(data,'$.kind')='maintenance' END`;
const diagnosticBatchSize = 64;
const maxInFlightRequests = 64;
const maxInFlightEvents = 64;

function isIncidentEvent(event: DiagnosticEvent) {
  return event.outcome === 'failed' || event.type === 'attempt.failure' || event.failureReason === 'length';
}

function insertDiagnosticEvents(tx: Transaction, events: DiagnosticEvent[], incident = 0) {
  return tx.execute({ sql: 'INSERT OR IGNORE INTO diagnostic_events(id,at,request_id,source,type,outcome,data,incident) VALUES '
    + events.map(() => '(?,?,?,?,?,?,?,?)').join(',') + ' RETURNING id',
    args: events.flatMap(event => [event.id, event.at, event.requestId, event.source ?? null, event.type,
      event.outcome ?? null, JSON.stringify(event), incident]) });
}

async function initializeIncidentRetention(tx: Transaction) {
  const { rows } = await tx.execute('PRAGMA table_info(diagnostic_events)');
  if (!rows.some(row => row.name === 'incident')) {
    // Backfill the existing journal without changing its cursor or metrics.
    await tx.executeMultiple(`
      ALTER TABLE diagnostic_events ADD COLUMN incident INTEGER NOT NULL DEFAULT 0;
      UPDATE diagnostic_events SET incident=1 WHERE request_id IN (
        SELECT request_id FROM diagnostic_events GROUP BY request_id
        HAVING max(outcome='failed' OR type='attempt.failure'
          OR (CASE WHEN json_valid(data) THEN json_extract(data,'$.failureReason') END)='length')
          OR sum(type='attempt.start')>1
      );
      CREATE INDEX diagnostic_events_incidents ON diagnostic_events(request_id) WHERE incident=1;
      CREATE TRIGGER diagnostic_events_mark_incident AFTER INSERT ON diagnostic_events
      WHEN NEW.outcome='failed' OR NEW.type='attempt.failure' OR json_extract(NEW.data,'$.failureReason')='length'
        OR EXISTS (SELECT 1 FROM diagnostic_events WHERE request_id=NEW.request_id AND incident=1)
        OR (NEW.type='attempt.start' AND EXISTS (
          SELECT 1 FROM diagnostic_events WHERE request_id=NEW.request_id AND type='attempt.start' AND seq<NEW.seq
        ))
      BEGIN
        UPDATE diagnostic_events SET incident=1 WHERE request_id=NEW.request_id AND incident=0;
      END;
    `);
  }
  // Keep the existing eviction order. Store the marker group after seq so
  // a full journal does not reparse thousands of JSON records per flush.
  // Upgrade the old two-part index once, inside the same write transaction.
  const eviction = await tx.execute('PRAGMA index_info(diagnostic_events_eviction)');
  if (eviction.rows.length === 2) await tx.execute('DROP INDEX diagnostic_events_eviction');
  await tx.executeMultiple(`
    CREATE INDEX IF NOT EXISTS diagnostic_events_eviction ON diagnostic_events(${evictionPriority},seq,${lifecycleGroup});
    CREATE INDEX IF NOT EXISTS diagnostic_events_maintenance_skipped ON diagnostic_events(seq,request_id) WHERE ${maintenanceSkippedMarkers};
    DROP INDEX IF EXISTS diagnostic_events_request_lifecycle;
    DROP INDEX IF EXISTS diagnostic_events_eviction_v2;
  `);
}

async function pruneDiagnosticEvents(tx: Transaction, cutoff: number, maxEvents: number) {
  await tx.execute({ sql: 'DELETE FROM diagnostic_events WHERE at<?', args: [cutoff] });
  const total = Number((await tx.execute('SELECT count(*) AS count FROM diagnostic_events')).rows[0]?.count ?? 0);
  const excess = total - maxEvents;
  if (excess <= 0) return;

  // Evict lowest-priority churn first (route.skip, skipped maintenance probes,
  // and their matching request.start markers) in FIFO order, leaving successful
  // maintenance probes and passed user traces at normal priority.
  const removed = await tx.execute({ sql: `
    DELETE FROM diagnostic_events WHERE seq IN (
      SELECT seq FROM (
        SELECT seq FROM (SELECT seq FROM diagnostic_events WHERE ${evictionPriority}=0 ORDER BY seq LIMIT ?)
        UNION
        SELECT seq FROM (SELECT seq FROM diagnostic_events WHERE ${maintenanceSkippedMarkers} ORDER BY seq LIMIT ?)
        UNION
        SELECT start.seq FROM (
          SELECT request_id FROM diagnostic_events
          WHERE ${maintenanceSkippedMarkers} AND type='request.finish'
          ORDER BY seq LIMIT ?
        ) AS skipped
        JOIN diagnostic_events AS start
          ON start.request_id=skipped.request_id
          AND start.type='request.start'
          AND start.incident=0
          AND CASE WHEN json_valid(start.data) THEN json_extract(start.data,'$.kind')='maintenance' END
      )
      ORDER BY seq
      LIMIT ?
    )
  `, args: [excess, excess, excess, excess] });

  const remaining = total - removed.rowsAffected;
  if (remaining <= maxEvents) return;

  // Keep recent user request and attempt lifecycle markers even when older
  // incidents fill the raw cap, so maintenance churn cannot evict user passes
  // or split user request and attempt chains.
  const lifecycleReserve = Math.min(4096, Math.max(0, maxEvents - 1), Math.max(2, Math.floor(maxEvents / 10)));
  const attemptReserve = Math.min(lifecycleReserve, Math.max(0, maxEvents - lifecycleReserve - 1));
  // A marker can be evicted at or below its group's first unreserved seq.
  // If the partial index has no such row, the NULL cutoff protects all
  // markers in that group. A zero reserve makes every marker eligible.
  await tx.execute({ sql: `
    DELETE FROM diagnostic_events WHERE seq IN (
      SELECT seq FROM diagnostic_events INDEXED BY diagnostic_events_eviction
      WHERE CASE ${lifecycleGroup}
        WHEN 1 THEN seq <= (
          SELECT seq FROM diagnostic_events WHERE ${userRequestLifecycleMarkers} ORDER BY seq DESC LIMIT 1 OFFSET ?
        )
        WHEN 2 THEN seq <= (
          SELECT seq FROM diagnostic_events WHERE ${userAttemptMarkers} ORDER BY seq DESC LIMIT 1 OFFSET ?
        )
        ELSE 1
      END
      ORDER BY ${evictionPriority},seq
      LIMIT ?
    )
  `, args: [lifecycleReserve, attemptReserve, remaining - maxEvents] });
}

export class DiagnosticsStore {
  private queue: Promise<void> = Promise.resolve();
  private queued = 0;
  private droppedEvents = 0;
  private lastWriteAt: number | undefined;
  private error: DiagnosticHealth['error'];
  private closed = false;
  private pending: DiagnosticEvent[] = [];
  private writing: DiagnosticEvent[] = [];
  private pendingUsageUpdates: { requestId: string; attemptId: string; id: string; usage: AttemptUsageCounts }[] = [];
  private writingUsageUpdates = 0;
  private pendingAttemptUsage = new Map<string, { id: string; usage: AttemptUsageCounts }[]>();
  private seenUsageIds = new Set<string>();
  private consumedPreFinishUsage = new Set<string>();
  private pendingLoss = 0;
  private draining = false;
  // Only requests started by this process can be live. A shared journal can
  // contain unfinished traces from other processes or an earlier daemon.
  private active = new Map<string, { events: DiagnosticEvent[]; positions: Map<string, () => number | null>; progress: Map<string, number> }>();
  // Keep the earliest committed events until the finish drains, even if
  // SQLite prunes them before a later batch reveals the request is an incident.
  private inFlight = new Map<string, DiagnosticEvent[]>();
  private constructor(private db: Client | undefined, private options: { maxEvents: number; maxAgeMs: number; now: () => number; runtimeVersion?: string; runtimeBuild?: string; routingPolicy?: DiagnosticEvent['routingPolicy'] }, private streamId: string | null = null, private writerKey?: string) {
    if (!db) this.error = 'storage_unavailable';
  }
  static async open(options: { directory: string; maxEvents?: number; maxAgeMs?: number; now?: () => number; runtimeVersion?: string; runtimeBuild?: string; routingPolicy?: DiagnosticEvent['routingPolicy'] }) {
    if (options.runtimeVersion !== undefined && !runtimeVersion.test(options.runtimeVersion)) throw new Error('Invalid runtime version');
    if (options.runtimeBuild !== undefined && !diagnosticRuntimeBuild.test(options.runtimeBuild)) throw new Error('Invalid runtime build');
    if (options.routingPolicy !== undefined && !member(diagnosticRoutingPolicies, options.routingPolicy)) throw new Error('Invalid routing policy');
    const limits = { maxEvents: Math.min(100000, Math.max(0, Math.floor(options.maxEvents ?? 50000))), maxAgeMs: Math.min(90 * 86400000, Math.max(60000, options.maxAgeMs ?? 30 * 86400000)), now: options.now ?? Date.now,
      ...(options.runtimeVersion ? { runtimeVersion: options.runtimeVersion } : {}), ...(options.runtimeBuild ? { runtimeBuild: options.runtimeBuild } : {}),
      ...(options.routingPolicy ? { routingPolicy: options.routingPolicy } : {}) };
    let db: Client | undefined;
    try {
      await ensurePrivateDirectory(options.directory, { create: true, canonical: true, message: 'private_storage_required' });
      const path = join(resolve(options.directory), 'diagnostics.db');
      await ensurePrivateSqliteFile(path, { maxBytes: 256 * 1024 * 1024, message: 'private_storage_required' });
      // Passive runtime imports and isolated provider probes do not enable
      // diagnostics storage or need the SQLite driver's runtime dependencies.
      const { createClient } = await import('@libsql/client');
      db = createClient({ url: pathToFileURL(path).href });
      // Sibling Grunt processes share this stream. Brief writer contention
      // must not permanently disable the process that opens the store second.
      let streamId: string | null = null;
      await serializeDiagnosticWriter(path, async () => {
        await db!.execute('PRAGMA busy_timeout=1000');
        await db!.executeMultiple(`PRAGMA journal_mode=WAL;
          CREATE TABLE IF NOT EXISTS diagnostic_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS diagnostic_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, at INTEGER NOT NULL, request_id TEXT NOT NULL, source TEXT, type TEXT NOT NULL, outcome TEXT, data TEXT NOT NULL);
          CREATE INDEX IF NOT EXISTS diagnostic_events_request ON diagnostic_events(request_id,seq);
          CREATE INDEX IF NOT EXISTS diagnostic_events_time ON diagnostic_events(at);
          CREATE INDEX IF NOT EXISTS diagnostic_events_source ON diagnostic_events(source,seq);
          CREATE INDEX IF NOT EXISTS diagnostic_events_user_request_lifecycle ON diagnostic_events(seq) WHERE ${userRequestLifecycleMarkers};
          CREATE INDEX IF NOT EXISTS diagnostic_events_user_attempt_lifecycle ON diagnostic_events(seq) WHERE ${userAttemptMarkers};
          ${diagnosticMetricSchema}`);
        const tx = await db!.transaction('write');
        try {
          await initializeIncidentRetention(tx);
          await pruneDiagnosticEvents(tx, limits.now() - limits.maxAgeMs, limits.maxEvents);
          await tx.commit();
        } catch (error) { await tx.rollback(); throw error; }
        finally { tx.close(); }
        await chmod(path, 0o600);
        await db!.execute({ sql: 'INSERT OR IGNORE INTO diagnostic_meta(key,value) VALUES(?,?)', args: ['stream_id', randomUUID()] });
        streamId = String((await db!.execute("SELECT value FROM diagnostic_meta WHERE key='stream_id'")).rows[0]?.value);
        if (!uuid.test(streamId)) throw new Error('invalid_diagnostic_identity');
        await db!.execute({ sql: 'INSERT OR IGNORE INTO diagnostic_metric_meta(key,value) VALUES(?,?)', args: ['started_at', String(limits.now())] });
      });
      const value = new DiagnosticsStore(db, limits, streamId, path);
      if (limits.runtimeVersion) value.record({ version: 1, id: randomUUID(), requestId: randomUUID(), at: limits.now(), type: 'release.marker', kind: 'diagnostic' });
      return value;
    } catch { db?.close(); return new DiagnosticsStore(undefined, limits); }
  }
  health(): DiagnosticHealth {
    return { enabled: true, available: !!this.db && !this.error && !this.closed, queued: this.queued + this.pendingUsageUpdates.length + this.writingUsageUpdates, droppedEvents: this.droppedEvents,
      ...(this.lastWriteAt === undefined ? {} : { lastWriteAt: this.lastWriteAt }), ...(this.error ? { error: this.error } : {}) };
  }
  record(input: DiagnosticEvent) {
    const current = currentDiagnosticContext();
    // Context is trusted local routing metadata. Only the matching request may
    // inherit it; unrelated asynchronous writes keep their own attribution.
    const actor = current?.requestId === input.requestId && current.actor !== undefined
      ? { actor: current.actor, workerId: current.actor === 'worker' ? current.workerId : undefined } : {};
    // Identity comes from trusted daemon configuration.
    const { runtimeVersion, runtimeBuild, routingPolicy } = this.options;
    const event = sanitizeDiagnosticEvent({ ...input, ...actor, runtimeVersion, runtimeBuild, routingPolicy });
    if (!event || this.closed) { this.recordDropped(); return; }
    if (event.type === 'attempt.finish' && event.attemptId && event.outcome === 'passed') {
      const key = `${event.requestId}:${event.attemptId}`;
      const late = this.pendingAttemptUsage.get(key);
      if (late?.length) {
        this.pendingAttemptUsage.delete(key);
        for (const item of late) {
          this.addAttemptUsage(event, item.usage);
          if (this.consumedPreFinishUsage.size >= 4096) this.consumedPreFinishUsage.delete(this.consumedPreFinishUsage.keys().next().value!);
          this.consumedPreFinishUsage.add(`${key}:${item.id}`);
        }
      }
    }
    if (event.type === 'request.start') this.active.set(event.requestId, { events: [], positions: new Map(), progress: new Map() });
    const active = this.active.get(event.requestId);
    if (active) {
      active.events.push(event);
      if (event.attemptId && ['attempt.dequeue', 'attempt.dispatch', 'attempt.finish'].includes(event.type)) active.positions.delete(event.attemptId);
      if (event.attemptId && event.type === 'attempt.finish') active.progress.delete(event.attemptId);
      if (event.type === 'request.finish') this.active.delete(event.requestId);
    }
    if (!this.db) { this.recordDropped(); return; }
    if (this.queued >= 1000) { this.recordDropped(); this.error = 'queue_full'; return; }
    this.queued++; this.pending.push(event); this.schedule();
  }
  setQueuePosition(requestId: string, attemptId: string, position: () => number | null) {
    this.active.get(requestId)?.positions.set(attemptId, position);
  }
  setAttemptProgress(requestId: string, attemptId: string, at: number) {
    this.active.get(requestId)?.progress.set(attemptId, at);
  }
  private addAttemptUsage(event: DiagnosticEvent, usage: AttemptUsageCounts): boolean {
    if (event.type !== 'attempt.finish' || event.outcome !== 'passed') return false;
    const existing = event.inputTokens !== undefined && event.outputTokens !== undefined
      ? {
        inputTokens: event.inputTokens,
        outputTokens: event.outputTokens,
        ...(event.cachedInputTokens !== undefined ? { cachedInputTokens: event.cachedInputTokens } : {}),
        ...(event.reasoningTokens !== undefined ? { reasoningTokens: event.reasoningTokens } : {})
      }
      : undefined;
    const merged = addUsageCounts(existing, usage);
    event.inputTokens = merged.inputTokens;
    event.outputTokens = merged.outputTokens;
    if (merged.cachedInputTokens !== undefined && merged.cachedInputTokens <= merged.inputTokens) {
      event.cachedInputTokens = merged.cachedInputTokens;
    } else {
      delete event.cachedInputTokens;
    }
    if (merged.reasoningTokens !== undefined) event.reasoningTokens = merged.reasoningTokens;
    else delete event.reasoningTokens;
    return true;
  }
  private syncAttemptUsage(updated: DiagnosticEvent) {
    const match = (event: DiagnosticEvent) => event.type === 'attempt.finish' && event.requestId === updated.requestId && event.attemptId === updated.attemptId;
    const copy = (target: DiagnosticEvent) => {
      if (updated.inputTokens !== undefined) target.inputTokens = updated.inputTokens;
      if (updated.outputTokens !== undefined) target.outputTokens = updated.outputTokens;
      if (updated.cachedInputTokens !== undefined) target.cachedInputTokens = updated.cachedInputTokens;
      else delete target.cachedInputTokens;
      if (updated.reasoningTokens !== undefined) target.reasoningTokens = updated.reasoningTokens;
      else delete target.reasoningTokens;
    };
    const activeEvents = this.active.get(updated.requestId)?.events;
    if (activeEvents) for (const event of activeEvents) if (match(event)) copy(event);
    const trace = this.inFlight.get(updated.requestId);
    if (trace) for (const event of trace) if (match(event)) copy(event);
  }
  recordAttemptUsage(requestId: string, attemptId: string, usage: AttemptUsageCounts, contributionId?: string) {
    if (this.closed || !integer(usage.inputTokens) || !integer(usage.outputTokens)) return;
    const id = contributionId && contributionId.length <= 128 ? contributionId : randomUUID();
    const key = `${requestId}:${attemptId}`;
    const dedupKey = `${key}:${id}`;
    if (this.seenUsageIds.has(dedupKey)) return;
    if (this.seenUsageIds.size >= 4096) this.seenUsageIds.delete(this.seenUsageIds.keys().next().value!);
    this.seenUsageIds.add(dedupKey);
    const cached = usage.cachedInputTokens !== undefined && integer(usage.cachedInputTokens) && usage.cachedInputTokens <= usage.inputTokens
      ? usage.cachedInputTokens : undefined;
    const reasoning = usage.reasoningTokens !== undefined && integer(usage.reasoningTokens) ? usage.reasoningTokens : undefined;
    const valid: AttemptUsageCounts = {
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      ...(cached === undefined ? {} : { cachedInputTokens: cached }),
      ...(reasoning === undefined ? {} : { reasoningTokens: reasoning })
    };
    const match = (event: DiagnosticEvent) => event.type === 'attempt.finish' && event.requestId === requestId && event.attemptId === attemptId;
    const queued = this.pending.find(match);
    if (queued) {
      if (this.addAttemptUsage(queued, valid)) this.syncAttemptUsage(queued);
      return;
    }
    const inWriting = this.writing.some(match);
    if (!inWriting) {
      const list = this.pendingAttemptUsage.get(key) ?? [];
      if (!this.pendingAttemptUsage.has(key) && this.pendingAttemptUsage.size >= 256) {
        this.pendingAttemptUsage.delete(this.pendingAttemptUsage.keys().next().value!);
      }
      if (list.length < 64) {
        list.push({ id, usage: valid });
        this.pendingAttemptUsage.set(key, list);
      }
    }
    if (this.db && this.pendingUsageUpdates.length < 1000) {
      this.pendingUsageUpdates.push({ requestId, attemptId, id, usage: valid });
      this.schedule();
    }
  }
  async observation(limit: number) {
    if (!integer(limit)) throw new Error('Invalid observation limit');
    // Read the journal and the current write queue. A stalled or contended
    // writer must not hold up live diagnostics or hide a just-completed turn.
    const at = this.options.now();
    const inFlight = [...this.active.values()].map(({ events, positions, progress }) => ({
      events: [...events], positions: new Map([...positions].map(([id, read]) => [id, read()])), progress: new Map(progress)
    }));
    const health = this.health();
    const losses = { persistentDroppedEvents: null as number | null, droppedLateEvents: null as number | null, overflowEvents: null as number | null };
    if (!this.db || this.closed) return { at, inFlight, recent: [], health, losses, historyAvailable: false };
    try {
      const oldest = at - this.options.maxAgeMs;
      const buffered = [...this.writing, ...this.pending].filter(event => event.at >= oldest);
      const finishing = new Set(buffered.filter(event => event.type === 'request.finish').map(event => event.requestId));
      const result = limit ? await this.db.execute({ sql: `
        WITH recent AS (
          SELECT request_id FROM diagnostic_events
          WHERE type='request.finish' AND at>=?
          ORDER BY at DESC, seq DESC LIMIT ?
        ), selected AS (
          SELECT request_id FROM recent UNION SELECT value FROM json_each(?)
        )
        SELECT event.data FROM selected JOIN diagnostic_events AS event
          ON event.request_id=selected.request_id AND event.at>=?
        ORDER BY event.seq
      `, args: [oldest, limit, JSON.stringify([...finishing]), oldest] }) : undefined;
      const recent = (result?.rows ?? []).flatMap(row => {
        try { const event = sanitizeDiagnosticEvent(JSON.parse(String(row.data))); return event ? [event] : []; }
        catch { return []; }
      });
      const known = new Set(recent.map(event => event.id));
      if (limit) for (const event of buffered) if (finishing.has(event.requestId) && !known.has(event.id)) recent.push(event);
      Object.assign(losses, await readDiagnosticLosses(this.db));
      return { at, inFlight, recent, health, losses, historyAvailable: true };
    } catch { return { at, inFlight, recent: [], health, losses, historyAvailable: false }; }
  }
  /** Record observation loss without manufacturing an invalid diagnostic event. */
  recordDropped(count = 1) {
    if (!Number.isSafeInteger(count) || count < 0 || count > 1000000) throw new Error('Invalid diagnostic loss count');
    this.droppedEvents += count; this.pendingLoss += count;
    if (count && this.db && !this.closed) this.schedule();
  }
  private startBatch: (() => void) | undefined;
  private schedule() {
    if (!this.draining) {
      this.draining = true;
      // Coalesce events from one turn of the event loop before taking the
      // write lock. Register with sibling stores immediately to preserve order.
      const ready = new Promise<void>(resolve => {
        const timer = setImmediate(() => this.startBatch?.());
        this.startBatch = () => {
          clearImmediate(timer);
          this.startBatch = undefined;
          resolve();
        };
      });
      this.queue = serializeDiagnosticWriter(this.writerKey!, async () => {
        await ready;
        await this.drain();
      });
    }
    if (this.pending.length + this.pendingUsageUpdates.length >= diagnosticBatchSize) this.startBatch?.();
  }
  private rememberFlushedEvents(accepted: DiagnosticEvent[], fresh: DiagnosticEvent[]) {
    const inserted = new Set(fresh);
    for (const event of accepted) {
      const { requestId, type } = event;
      if (type === 'request.finish') {
        this.inFlight.delete(requestId);
        continue;
      }
      if (!inserted.delete(event)) continue;
      if (type === 'request.start' && !this.inFlight.has(requestId)) {
        if (this.inFlight.size >= maxInFlightRequests) this.inFlight.delete(this.inFlight.keys().next().value!);
        this.inFlight.set(requestId, []);
      }
      const trace = this.inFlight.get(requestId);
      if (trace && trace.length < maxInFlightEvents && !trace.some(previous => previous.id === event.id)) trace.push(event);
    }
  }
  private async restoreIncidentEvents(tx: Transaction, accepted: DiagnosticEvent[], cutoff: number) {
    const candidates = new Map<string, DiagnosticEvent[]>();
    for (const event of accepted) {
      if (!this.inFlight.has(event.requestId) || (event.type !== 'attempt.start' && !isIncidentEvent(event))) continue;
      const events = candidates.get(event.requestId) ?? [];
      events.push(event);
      candidates.set(event.requestId, events);
    }
    for (const [requestId, incoming] of candidates) {
      const prior = this.inFlight.get(requestId)!.filter(event => event.at >= cutoff);
      if (!prior.length) continue;
      const { rows } = await tx.execute({
        sql: `SELECT id,type FROM diagnostic_events WHERE request_id=?
          AND (type='attempt.start' OR id IN (SELECT value FROM json_each(?)))`,
        args: [requestId, JSON.stringify(prior.map(event => event.id))]
      });
      const retained = new Set(rows.map(row => String(row.id)));
      const firstMissing = prior.findIndex(event => !retained.has(event.id));
      if (firstMissing < 0) continue;
      if (!incoming.some(isIncidentEvent)) {
        const starts = new Set([...prior, ...incoming, ...rows].filter(event => event.type === 'attempt.start').map(event => String(event.id)));
        if (starts.size < 2) continue;
      }
      // Reinsert any surviving rows after the gap so the restored prefix and
      // the new batch retain their causal order in the ascending cursor.
      const restore = prior.slice(firstMissing);
      const surviving = restore.filter(event => retained.has(event.id));
      if (surviving.length) {
        await tx.execute({ sql: 'DELETE FROM diagnostic_events WHERE id IN (SELECT value FROM json_each(?))',
          args: [JSON.stringify(surviving.map(event => event.id))] });
      }
      // The retention trigger promotes the remaining rows for this request.
      await insertDiagnosticEvents(tx, restore, 1);
    }
  }
  private async drain() {
    try {
      while (this.pending.length || this.pendingLoss || this.pendingUsageUpdates.length) {
        const batch = this.pending.splice(0, diagnosticBatchSize), loss = this.pendingLoss; this.pendingLoss = 0;
        const usageUpdates = this.pendingUsageUpdates.splice(0, diagnosticBatchSize);
        this.writing = batch;
        this.writingUsageUpdates = usageUpdates.length;
        try {
          const tx = await this.db!.transaction('write');
          const updatedAttempts: DiagnosticEvent[] = [];
          try {
            if (loss) await tx.execute({ sql: "INSERT INTO diagnostic_metric_meta(key,value) VALUES('dropped_events',?) ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+CAST(excluded.value AS INTEGER)", args: [String(loss)] });
            const accepted: DiagnosticEvent[] = [];
            for (const event of batch) {
              if (event.type === 'release.marker' && event.runtimeVersion) {
                const previous = (await tx.execute("SELECT value FROM diagnostic_metric_meta WHERE key='runtime_version'")).rows[0]?.value;
                const fingerprint = event.runtimeBuild || event.routingPolicy ? `${event.runtimeVersion}/${event.runtimeBuild ?? ''}/${event.routingPolicy ?? ''}` : event.runtimeVersion;
                if (previous === fingerprint) continue;
                await tx.execute({ sql: "INSERT INTO diagnostic_metric_meta(key,value) VALUES('runtime_version',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", args: [fingerprint] });
              }
              accepted.push(event);
            }
            const cutoff = this.options.now() - this.options.maxAgeMs;
            let fresh: DiagnosticEvent[] = [];
            if (accepted.length) {
              await this.restoreIncidentEvents(tx, accepted, cutoff);
              // Restored rows already entered metrics in an earlier flush.
              const inserted = await insertDiagnosticEvents(tx, accepted);
              const ids = new Set(inserted.rows.map(row => String(row.id)));
              fresh = accepted.filter(event => ids.delete(event.id));
              await recordDiagnosticMetrics(tx, fresh.filter(event => !traceDetailTypes.has(event.type) && event.type !== 'attempt.usage'), this.options.now());
            }
            for (const update of usageUpdates) {
              const key = `${update.requestId}:${update.attemptId}`;
              if (this.consumedPreFinishUsage.delete(`${key}:${update.id}`)) continue;
              const found = await tx.execute({
                sql: "SELECT seq, data FROM diagnostic_events WHERE request_id=? AND type='attempt.finish' ORDER BY seq DESC LIMIT 16",
                args: [update.requestId]
              });
              for (const row of found.rows) {
                let parsed: DiagnosticEvent | null | undefined;
                try { parsed = sanitizeDiagnosticEvent(JSON.parse(String(row.data))); } catch { continue; }
                if (!parsed || parsed.attemptId !== update.attemptId) continue;
                const before: DiagnosticUsageSnapshot = {
                  ...(parsed.inputTokens !== undefined ? { inputTokens: parsed.inputTokens } : {}),
                  ...(parsed.outputTokens !== undefined ? { outputTokens: parsed.outputTokens } : {}),
                  ...(parsed.cachedInputTokens !== undefined ? { cachedInputTokens: parsed.cachedInputTokens } : {}),
                  ...(parsed.reasoningTokens !== undefined ? { reasoningTokens: parsed.reasoningTokens } : {})
                };
                if (this.addAttemptUsage(parsed, update.usage)) {
                  await tx.execute({ sql: 'UPDATE diagnostic_events SET data=? WHERE seq=?', args: [JSON.stringify(parsed), Number(row.seq)] });
                  await backfillDiagnosticMetricUsage(tx, parsed, before, parsed);
                  // Append a cursor-visible attempt.usage event carrying the attempt's cumulative totals.
                  const correction = sanitizeDiagnosticEvent({
                    version: 1,
                    id: randomUUID(),
                    at: parsed.at,
                    type: 'attempt.usage',
                    requestId: parsed.requestId,
                    kind: parsed.kind,
                    attemptId: parsed.attemptId,
                    ...(parsed.actor ? { actor: parsed.actor } : {}),
                    ...(parsed.workerId ? { workerId: parsed.workerId } : {}),
                    ...(parsed.runtimeVersion ? { runtimeVersion: parsed.runtimeVersion } : {}),
                    ...(parsed.runtimeBuild ? { runtimeBuild: parsed.runtimeBuild } : {}),
                    ...(parsed.routingPolicy ? { routingPolicy: parsed.routingPolicy } : {}),
                    ...(parsed.source ? { source: parsed.source } : {}),
                    ...(parsed.model ? { model: parsed.model } : {}),
                    outcome: 'passed',
                    ...(parsed.inputTokens !== undefined ? { inputTokens: parsed.inputTokens } : {}),
                    ...(parsed.cachedInputTokens !== undefined ? { cachedInputTokens: parsed.cachedInputTokens } : {}),
                    ...(parsed.outputTokens !== undefined ? { outputTokens: parsed.outputTokens } : {}),
                    ...(parsed.reasoningTokens !== undefined ? { reasoningTokens: parsed.reasoningTokens } : {})
                  });
                  if (correction) await insertDiagnosticEvents(tx, [correction]);
                  const pendingList = this.pendingAttemptUsage.get(key);
                  if (pendingList) {
                    const remaining = pendingList.filter(item => item.id !== update.id);
                    if (remaining.length) this.pendingAttemptUsage.set(key, remaining);
                    else this.pendingAttemptUsage.delete(key);
                  }
                  updatedAttempts.push(parsed);
                }
                break;
              }
            }
            await pruneDiagnosticEvents(tx, cutoff, this.options.maxEvents);
            await pruneDiagnosticMetrics(tx, this.options.now());
            await tx.commit();
            for (const updated of updatedAttempts) this.syncAttemptUsage(updated);
            this.rememberFlushedEvents(accepted, fresh);
            this.lastWriteAt = this.options.now(); this.error = undefined;
          } catch (error) { await tx.rollback(); throw error; }
          finally { tx.close(); }
        } catch {
          this.error = 'write_failed';
          const discarded = this.pending.splice(0); this.queued -= discarded.length;
          this.rememberFlushedEvents([...batch, ...discarded], []);
          this.droppedEvents += batch.length + discarded.length; this.pendingLoss += loss + batch.length + discarded.length;
          break; // Keep the loss count for the next successful write; never spin on a broken database.
        }
        finally { this.queued -= batch.length; this.writing = []; this.writingUsageUpdates = 0; }
      }
    } finally { this.draining = false; }
  }
  async flush() {
    if ((this.pendingLoss || this.pendingUsageUpdates.length) && !this.draining && this.db && !this.closed) this.schedule();
    this.startBatch?.();
    await this.queue; if (this.writerKey) await diagnosticWriters.get(this.writerKey);
  }
  private async rows(sql: string, args: InValue[]): Promise<StoredDiagnosticEvent[]> {
    await this.flush();
    if (!this.db || this.closed) throw new Error('Diagnostics unavailable');
    try {
      return (await this.db.execute({ sql, args })).rows.flatMap(row => {
        try { const event = sanitizeDiagnosticEvent(JSON.parse(String(row.data))); const seq = Number(row.seq); return event && integer(seq) && seq > 0 ? [{ ...event, seq }] : []; }
        catch { return []; }
      });
    } catch (error) { this.error = 'storage_unavailable'; throw error; }
  }
  async list(options: DiagnosticListOptions = {}): Promise<DiagnosticList> {
    const after = options.after === undefined ? 0 : /^\d{1,16}$/.test(options.after) ? Number(options.after) : NaN;
    if (!integer(after) || (options.source !== undefined && !identifier.test(options.source)) || (options.requestId !== undefined && !uuid.test(options.requestId))) throw new DiagnosticInputError('Invalid diagnostic filter');
    const limit = options.limit ?? 200;
    if (!integer(limit) || limit < 1 || limit > 500 || (options.outcome !== undefined && !member(diagnosticOutcomes, options.outcome))) throw new DiagnosticInputError('Invalid diagnostic filter');
    const where = ['seq>?', 'at>=?'], args: InValue[] = [after, this.options.now() - this.options.maxAgeMs];
    for (const [key, value] of [['source', options.source], ['request_id', options.requestId], ['outcome', options.outcome]] as const) if (value !== undefined) { where.push(key + '=?'); args.push(value); }
    const excluded = options.includeDetails === false ? [...observationTypes, ...detailTypes] : observationTypes;
    where.push('type NOT IN (' + excluded.map(() => '?').join(',') + ')');
    args.push(...excluded);
    args.push(limit);
    const events = await this.rows('SELECT seq,data FROM diagnostic_events WHERE ' + where.join(' AND ') + ' ORDER BY seq ASC LIMIT ?', args);
    return { events, nextCursor: events.length ? String(events.at(-1)!.seq) : options.after ?? null, streamId: this.streamId };
  }
  async trace(requestId: string) { return this.list({ requestId, limit: 500 }); }
  async metrics(options: { since?: number; until?: number } = {}) {
    await this.flush();
    // coverage.retainedFrom is the first aggregate hour. Raw event retention
    // is selective and can leave gaps after the oldest surviving event.
    const attachHealth = (result: Awaited<ReturnType<typeof readDiagnosticMetrics>>) => {
      result.ingestionHealth = this.health(); result.coverage.droppedEvents += this.pendingLoss;
      result.coverage.available = result.coverage.available && result.ingestionHealth.available;
      return result;
    };
    try { return attachHealth(await readDiagnosticMetrics(this.closed ? undefined : this.db, this.streamId, options, this.options.now())); }
    catch (error) {
      if (error instanceof DiagnosticInputError) throw error;
      this.error = 'write_failed'; return attachHealth(await readDiagnosticMetrics(undefined, this.streamId, options, this.options.now()));
    }
  }
  async summary(options: { since?: number } = {}): Promise<DiagnosticSummary> {
    const until = this.options.now(), since = options.since ?? until - 86400000;
    if (!finite(since) || since > until) throw new DiagnosticInputError('Invalid diagnostic time');
    await this.flush();
    if (!this.db || this.closed) throw new Error('Diagnostics unavailable');
    const effectiveSince = Math.max(since, until - this.options.maxAgeMs);
    const coverage = { complete: true, incompleteBoundaryHours: false, overflowHours: false };
    const result: DiagnosticSummary = { streamId: this.streamId, window: { since, until }, requests: { total: 0, succeeded: 0, failed: 0, cancelled: 0 }, attempts: attemptSummary(), providers: [], health: this.health(), coverage };
    const providers = new Map<string, DiagnosticAttemptSummary>();
    const providerFor = (source: string) => {
      let provider = providers.get(source);
      if (!provider) { provider = attemptSummary(); providers.set(source, provider); }
      return provider;
    };
    const addProbeUsage = (target: DiagnosticAttemptSummary, row: StoredDiagnosticEvent) => {
      if (row.inputTokens !== undefined) {
        target.probeAttempts = (target.probeAttempts ?? 0) + 1;
        target.inputTokens += row.inputTokens;
        if (row.cachedInputTokens !== undefined && row.cachedInputTokens <= row.inputTokens) {
          target.cachedInputTokens += row.cachedInputTokens;
          target.uncachedInputTokens += row.inputTokens - row.cachedInputTokens;
        } else {
          target.unknownCachedInput += 1;
        }
      }
      if (row.outputTokens !== undefined) target.outputTokens += row.outputTokens;
      if (row.reasoningTokens !== undefined) target.reasoningTokens += row.reasoningTokens;
    };
    const addRawRows = (rows: StoredDiagnosticEvent[]) => {
      for (const row of rows) {
        if (row.kind === 'user' && row.type === 'request.finish' && row.outcome !== 'skipped') {
          result.requests.total++;
          if (row.outcome === 'passed') result.requests.succeeded++;
          else if (row.outcome === 'cancelled') result.requests.cancelled++;
          else result.requests.failed++;
        }
        if (row.type !== 'attempt.finish') continue;
        const hasMeteredSpend = row.inputTokens !== undefined || (row.outputTokens ?? 0) > 0 || (row.reasoningTokens ?? 0) > 0;
        if (row.kind === 'user') {
          const provider = providerFor(row.source ?? 'unknown');
          for (const summary of [result.attempts, provider]) {
            summary.total++;
            if (row.outcome === 'passed') summary.succeeded++;
            else if (row.outcome === 'cancelled') summary.cancelled++;
            else summary.failed++;
            applyDiagnosticUsage(summary, row);
          }
        } else if (hasMeteredSpend) {
          const provider = providerFor(row.source ?? 'unknown');
          for (const summary of [result.attempts, provider]) {
            addProbeUsage(summary, row);
          }
        }
      }
    };
    const addRollupBuckets = (buckets: Awaited<ReturnType<typeof readDiagnosticMetricBuckets>>) => {
      for (const bucket of buckets) {
        if (bucket.dimensions.kind === 'user' && bucket.dimensions.type === 'request.finish' && bucket.dimensions.outcome !== 'skipped') {
          result.requests.total += bucket.count;
          if (bucket.dimensions.outcome === 'passed') result.requests.succeeded += bucket.count;
          else if (bucket.dimensions.outcome === 'cancelled') result.requests.cancelled += bucket.count;
          else result.requests.failed += bucket.count;
        }
        if (bucket.dimensions.type !== 'attempt.finish') continue;
        const inputMetered = Math.max(0, bucket.count - bucket.unknownInput);
        const hasMeteredSpend = inputMetered > 0 || bucket.outputTokens > 0 || bucket.reasoningTokens > 0;
        if (bucket.dimensions.kind === 'user') {
          const provider = providerFor(bucket.dimensions.source ?? 'unknown');
          for (const summary of [result.attempts, provider]) {
            summary.total += bucket.count;
            if (bucket.dimensions.outcome === 'passed') summary.succeeded += bucket.count;
            else if (bucket.dimensions.outcome === 'cancelled') summary.cancelled += bucket.count;
            else summary.failed += bucket.count;
            summary.inputTokens += bucket.inputTokens;
            summary.cachedInputTokens += bucket.cachedInputTokens;
            summary.uncachedInputTokens += bucket.uncachedInputTokens;
            summary.outputTokens += bucket.outputTokens;
            summary.reasoningTokens += bucket.reasoningTokens;
            summary.unknownInput += bucket.unknownInput;
            summary.unknownCachedInput += bucket.unknownCachedInput;
            summary.unknownOutput += bucket.unknownOutput;
            summary.unknownReasoning += bucket.unknownReasoning;
          }
        } else if (hasMeteredSpend) {
          const missingCache = Math.min(inputMetered, Math.max(0, bucket.unknownCachedInput - bucket.unknownInput));
          const provider = providerFor(bucket.dimensions.source ?? 'unknown');
          for (const summary of [result.attempts, provider]) {
            if (inputMetered > 0) summary.probeAttempts = (summary.probeAttempts ?? 0) + inputMetered;
            summary.inputTokens += bucket.inputTokens;
            summary.cachedInputTokens += bucket.cachedInputTokens;
            summary.uncachedInputTokens += bucket.uncachedInputTokens;
            summary.outputTokens += bucket.outputTokens;
            summary.reasoningTokens += bucket.reasoningTokens;
            summary.unknownCachedInput += missingCache;
          }
        }
      }
    };

    const H = DIAGNOSTIC_METRIC_HOUR_MS;
    const firstHour = Math.floor(effectiveSince / H) * H;
    const lastHour = Math.floor(until / H) * H;
    let floor = 0;
    let startedAt: number | null = null;
    let prunedHours = new Set<number>();
    try {
      const metaRows = (await this.db.execute("SELECT key,value FROM diagnostic_metric_meta WHERE key IN ('deduplication_floor','started_at')")).rows;
      const meta = new Map(metaRows.map(row => [String(row.key), Number(row.value)]));
      floor = meta.get('deduplication_floor') ?? 0;
      startedAt = meta.has('started_at') ? meta.get('started_at')! : null;
      const prunedRows = (await this.db.execute({
        sql: `SELECT DISTINCT (s.at / ${H}) * ${H} AS hour
          FROM diagnostic_metric_seen s
          WHERE s.at>=? AND s.at<=?
            AND NOT EXISTS (SELECT 1 FROM diagnostic_events e WHERE e.id=s.id)`,
        args: [effectiveSince, until]
      })).rows;
      prunedHours = new Set(prunedRows.map(row => Number(row.hour)));
    } catch (error) { this.error = 'storage_unavailable'; throw error; }

    const anyPruned = prunedHours.size > 0 || floor > effectiveSince;
    if (!anyPruned) {
      addRawRows(await this.rows(
        "SELECT seq,data FROM diagnostic_events WHERE at>=? AND at<=? AND type IN ('request.finish','attempt.finish') ORDER BY seq ASC LIMIT ?",
        [effectiveSince, until, this.options.maxEvents]
      ));
      result.providers = [...providers].map(([source, stats]) => ({ source, ...stats }));
      return result;
    }

    const rawRanges: [number, number][] = [];
    const unseenRawRanges: [number, number][] = [];
    const pushRange = (ranges: [number, number][], start: number, end: number) => {
      const previous = ranges.at(-1);
      if (previous && previous[1] + 1 === start) previous[1] = end;
      else ranges.push([start, end]);
    };

    try {
      const firstHourRow = (await this.db.execute('SELECT min(hour) AS hour FROM diagnostic_metric_hours')).rows[0]?.hour;
      const retainedFrom = firstHourRow === null || firstHourRow === undefined ? null : Number(firstHourRow);
      const allBuckets = retainedFrom !== null
        ? await readDiagnosticMetricBuckets(this.db, Math.max(firstHour, retainedFrom), lastHour + H)
        : [];
      const bucketsByHour = new Map<number, typeof allBuckets>();
      const overflowHours = new Set<number>();
      for (const bucket of allBuckets) {
        if (bucket.dimensions.type === 'overflow') overflowHours.add(bucket.hour);
        const list = bucketsByHour.get(bucket.hour);
        if (list) list.push(bucket);
        else bucketsByHour.set(bucket.hour, [bucket]);
      }

      const hasLeadingOutOfWindow = effectiveSince > firstHour && (floor > firstHour || (await this.db.execute({
        sql: 'SELECT 1 FROM diagnostic_metric_seen WHERE at>=? AND at<? LIMIT 1',
        args: [firstHour, effectiveSince]
      })).rows.length > 0);
      const hasTrailingOutOfWindow = until < lastHour + H - 1 && (floor > until + 1 || (await this.db.execute({
        sql: 'SELECT 1 FROM diagnostic_metric_seen WHERE at>? AND at<? LIMIT 1',
        args: [until, lastHour + H]
      })).rows.length > 0);

      for (let h = firstHour; h <= lastHour; h += H) {
        const hourStart = Math.max(h, effectiveSince);
        const hourEnd = Math.min(h + H - 1, until);
        const isPruned = prunedHours.has(h) || floor > hourStart;
        const hasRollup = retainedFrom !== null && h >= retainedFrom;
        const hasOverflow = overflowHours.has(h);
        const outsideWindow = (h === firstHour && effectiveSince > firstHour && hasLeadingOutOfWindow)
          || (h === lastHour && until < lastHour + H - 1 && hasTrailingOutOfWindow);
        if (!isPruned) {
          pushRange(rawRanges, hourStart, hourEnd);
        } else if (hasOverflow) {
          coverage.overflowHours = true;
          coverage.complete = false;
          pushRange(rawRanges, hourStart, hourEnd);
        } else if (!hasRollup) {
          coverage.complete = false;
          pushRange(rawRanges, hourStart, hourEnd);
        } else if (outsideWindow) {
          coverage.incompleteBoundaryHours = true;
          coverage.complete = false;
          pushRange(rawRanges, hourStart, hourEnd);
        } else {
          addRollupBuckets(bucketsByHour.get(h) ?? []);
          if (startedAt === null || startedAt > hourStart) coverage.complete = false;
          const unseenStart = Math.max(hourStart, floor);
          if (unseenStart <= hourEnd) pushRange(unseenRawRanges, unseenStart, hourEnd);
        }
      }
    } catch (error) { this.error = 'storage_unavailable'; throw error; }

    for (const [rangeStart, rangeEnd] of rawRanges) {
      addRawRows(await this.rows(
        "SELECT seq,data FROM diagnostic_events WHERE at>=? AND at<=? AND type IN ('request.finish','attempt.finish') ORDER BY seq ASC LIMIT ?",
        [rangeStart, rangeEnd, this.options.maxEvents]
      ));
    }
    for (const [rangeStart, rangeEnd] of unseenRawRanges) {
      const unseen = await this.rows(
        `SELECT e.seq,e.data FROM diagnostic_events e
         WHERE e.at>=? AND e.at<=?
           AND e.type IN ('request.finish','attempt.finish')
           AND NOT EXISTS (SELECT 1 FROM diagnostic_metric_seen s WHERE s.id=e.id)
         ORDER BY e.seq ASC LIMIT ?`,
        [rangeStart, rangeEnd, this.options.maxEvents]
      );
      if (unseen.length > 0) {
        coverage.complete = false;
        addRawRows(unseen);
      }
    }
    result.providers = [...providers].map(([source, stats]) => ({ source, ...stats }));
    return result;
  }
  async close() {
    if (this.closed) return;
    await this.flush();
    if (this.pendingLoss) await this.flush(); // One loss-only persistence attempt, never an unbounded retry.
    this.closed = true; this.active.clear(); this.inFlight.clear(); this.db?.close();
  }
}
