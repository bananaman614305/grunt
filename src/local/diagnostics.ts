import { hasOwnerMode, openPrivateFile } from './private-file.js';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Client, InValue, Transaction } from '@libsql/client';
import { backfillDiagnosticMetricUsage, diagnosticMetricSchema, pruneDiagnosticMetrics, readDiagnosticLosses, readDiagnosticMetrics, recordDiagnosticMetrics } from './diagnostic-metrics.js';
import type { DiagnosticUsageSnapshot } from './diagnostic-metrics.js';
export type { DiagnosticMetrics, DiagnosticMetricBucket } from './diagnostic-metrics.js';
import { addUsageCounts } from './source-contract.js';
import {
  currentDiagnosticContext,
  detailTypes,
  diagnosticIdentifier,
  diagnosticRuntimeVersion,
  diagnosticUuid,
  observationTypes,
  sanitizeDiagnosticEvent,
  traceDetailTypes
} from './diagnostic-types.js';
import type { AttemptUsageCounts, DiagnosticEvent, DiagnosticHealth, StoredDiagnosticEvent } from './diagnostic-types.js';
export * from './diagnostic-types.js';

const integer = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0;
const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= Number.MAX_SAFE_INTEGER;
const member = <T extends string>(values: readonly T[], n: unknown): n is T => typeof n === 'string' && values.includes(n as T);
const uuid = diagnosticUuid;
const identifier = diagnosticIdentifier;
const runtimeVersion = diagnosticRuntimeVersion;
export interface DiagnosticListOptions { after?: string; limit?: number; source?: string; requestId?: string; outcome?: DiagnosticEvent['outcome']; includeDetails?: boolean }
export interface DiagnosticList { events: StoredDiagnosticEvent[]; nextCursor: string | null; streamId: string | null }
export interface DiagnosticAttemptSummary {
  total: number; succeeded: number; failed: number; cancelled: number;
  inputTokens: number; cachedInputTokens: number; uncachedInputTokens: number;
  outputTokens: number; reasoningTokens: number;
  unknownInput: number; unknownCachedInput: number; unknownOutput: number; unknownReasoning: number;
}
export interface DiagnosticSummary {
  streamId: string | null;
  window: { since: number; until: number };
  requests: { total: number; succeeded: number; failed: number; cancelled: number };
  attempts: DiagnosticAttemptSummary;
  providers: (DiagnosticAttemptSummary & { source: string })[];
  health: DiagnosticHealth;
}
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
  inputTokens: 0, cachedInputTokens: 0, uncachedInputTokens: 0,
  outputTokens: 0, reasoningTokens: 0,
  unknownInput: 0, unknownCachedInput: 0, unknownOutput: 0, unknownReasoning: 0
});

const evictionPriority = "CASE WHEN incident=1 THEN 2 WHEN type='route.skip' THEN 0 ELSE 1 END";
const requestLifecycleMarkers = "type IN ('request.start','request.finish')";
const userAttemptMarkers = `type IN ('attempt.start','attempt.finish') AND CASE WHEN json_valid(data)
  THEN json_extract(data,'$.kind')='user' AND json_extract(data,'$.attemptId') IS NOT NULL END`;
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
  if (rows.some(row => row.name === 'incident')) return;
  // Backfill the existing journal without changing its cursor or metrics.
  await tx.executeMultiple(`
    ALTER TABLE diagnostic_events ADD COLUMN incident INTEGER NOT NULL DEFAULT 0;
    UPDATE diagnostic_events SET incident=1 WHERE request_id IN (
      SELECT request_id FROM diagnostic_events GROUP BY request_id
      HAVING max(outcome='failed' OR type='attempt.failure'
        OR (CASE WHEN json_valid(data) THEN json_extract(data,'$.failureReason') END)='length')
        OR sum(type='attempt.start')>1
    );
    CREATE INDEX diagnostic_events_eviction ON diagnostic_events(${evictionPriority},seq);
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

async function pruneDiagnosticEvents(tx: Transaction, cutoff: number, maxEvents: number) {
  await tx.execute({ sql: 'DELETE FROM diagnostic_events WHERE at<?', args: [cutoff] });
  // Keep recent starts and finishes even when older incidents fill the raw
  // cap. Give user attempts their own reserve so request markers and
  // maintenance churn cannot evict all of their attempt records.
  const lifecycleReserve = Math.min(1024, Math.max(0, maxEvents - 1), Math.max(2, Math.floor(maxEvents / 10)));
  const attemptReserve = Math.min(lifecycleReserve, Math.max(0, maxEvents - lifecycleReserve - 1));
  await tx.execute({ sql: `
    DELETE FROM diagnostic_events WHERE seq IN (
      SELECT seq FROM diagnostic_events WHERE seq NOT IN (
        SELECT seq FROM diagnostic_events WHERE ${requestLifecycleMarkers} ORDER BY seq DESC LIMIT ?
      )
      AND seq NOT IN (
        SELECT seq FROM diagnostic_events WHERE ${userAttemptMarkers} ORDER BY seq DESC LIMIT ?
      )
      ORDER BY ${evictionPriority},seq
      LIMIT max(0,(SELECT count(*) FROM diagnostic_events)-?)
    )
  `, args: [lifecycleReserve, attemptReserve, maxEvents] });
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
  private constructor(private db: Client | undefined, private options: { maxEvents: number; maxAgeMs: number; now: () => number; runtimeVersion?: string }, private streamId: string | null = null, private writerKey?: string) {
    if (!db) this.error = 'storage_unavailable';
  }
  async adoptionConsentSince(): Promise<number | undefined> {
    const result = await this.db?.execute("SELECT value FROM diagnostic_meta WHERE key='adoption_since'");
    const since = Number(result?.rows[0]?.value);
    return Number.isSafeInteger(since) && since > 0 ? since : undefined;
  }
  static async open(options: { directory: string; adoptionConsent?: boolean; maxEvents?: number; maxAgeMs?: number; now?: () => number; runtimeVersion?: string }) {
    if (options.runtimeVersion !== undefined && !runtimeVersion.test(options.runtimeVersion)) throw new Error('Invalid runtime version');
    const limits = { maxEvents: Math.min(100000, Math.max(0, Math.floor(options.maxEvents ?? 50000))), maxAgeMs: Math.min(90 * 86400000, Math.max(60000, options.maxAgeMs ?? 30 * 86400000)), now: options.now ?? Date.now, ...(options.runtimeVersion ? { runtimeVersion: options.runtimeVersion } : {}) };
    let db: Client | undefined;
    try {
      await mkdir(options.directory, { recursive: true, mode: 0o700 });
      const dir = await lstat(options.directory);
      if (!dir.isDirectory() || dir.isSymbolicLink() || !hasOwnerMode(dir, 0o700)) throw new Error('private_storage_required');
      const canonical = await realpath(options.directory), configured = resolve(options.directory);
      if (process.platform === 'win32' ? canonical.toLowerCase() !== configured.toLowerCase() : canonical !== configured) throw new Error('private_storage_required');
      const path = join(canonical, 'diagnostics.db');
      try { const file = await openPrivateFile(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); await file.close(); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || !hasOwnerMode(info, 0o600) || info.size > 256 * 1024 * 1024) throw new Error('private_storage_required');
      for (const suffix of ['-wal', '-shm']) {
        try { const sidecar = await lstat(path + suffix); if (!sidecar.isFile() || sidecar.isSymbolicLink() || !hasOwnerMode(sidecar, 0o600)) throw new Error('private_storage_required'); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      }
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
          CREATE INDEX IF NOT EXISTS diagnostic_events_request_lifecycle ON diagnostic_events(seq) WHERE ${requestLifecycleMarkers};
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
        // Only daemon startup supplies a consent decision. Other journal readers leave it intact.
        if (options.adoptionConsent === true) {
          await db!.execute({ sql: "INSERT OR IGNORE INTO diagnostic_meta(key,value) VALUES('adoption_since',?)", args: [String(limits.now())] });
        } else if (options.adoptionConsent === false) {
          await db!.execute("DELETE FROM diagnostic_meta WHERE key='adoption_since'");
        }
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
    // Version identifies this trusted runtime, never a model-supplied event field.
    const event = sanitizeDiagnosticEvent({ ...input, ...actor, runtimeVersion: this.options.runtimeVersion });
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
  private schedule() {
    if (!this.draining) {
      this.draining = true;
      this.queue = serializeDiagnosticWriter(this.writerKey!, () => this.drain());
    }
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
                if (previous === event.runtimeVersion) continue;
                await tx.execute({ sql: "INSERT INTO diagnostic_metric_meta(key,value) VALUES('runtime_version',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", args: [event.runtimeVersion] });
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
    await this.queue; if (this.writerKey) await diagnosticWriters.get(this.writerKey);
  }
  private async rows(sql: string, args: InValue[]): Promise<StoredDiagnosticEvent[]> {
    await this.flush();
    if (!this.db || this.closed) return [];
    try {
      return (await this.db.execute({ sql, args })).rows.flatMap(row => {
        try { const event = sanitizeDiagnosticEvent(JSON.parse(String(row.data))); const seq = Number(row.seq); return event && integer(seq) && seq > 0 ? [{ ...event, seq }] : []; }
        catch { return []; }
      });
    } catch { this.error = 'write_failed'; return []; }
  }
  async list(options: DiagnosticListOptions = {}): Promise<DiagnosticList> {
    const after = options.after === undefined ? 0 : /^\d{1,16}$/.test(options.after) ? Number(options.after) : NaN;
    if (!integer(after) || (options.source !== undefined && !identifier.test(options.source)) || (options.requestId !== undefined && !uuid.test(options.requestId))) throw new Error('Invalid diagnostic filter');
    const limit = options.limit ?? 200;
    if (!integer(limit) || limit < 1 || limit > 500 || (options.outcome !== undefined && !member(['passed', 'failed', 'cancelled', 'skipped'] as const, options.outcome))) throw new Error('Invalid diagnostic filter');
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
      if (error instanceof Error && error.message === 'Invalid diagnostic metrics window') throw error;
      this.error = 'write_failed'; return attachHealth(await readDiagnosticMetrics(undefined, this.streamId, options, this.options.now()));
    }
  }
  async summary(options: { since?: number } = {}): Promise<DiagnosticSummary> {
    const until = this.options.now(), since = options.since ?? until - 86400000;
    if (!finite(since) || since > until) throw new Error('Invalid diagnostic time');
    const rows = await this.rows('SELECT seq,data FROM diagnostic_events WHERE at>=? AND at<=? ORDER BY seq ASC LIMIT ?', [Math.max(since, until - this.options.maxAgeMs), until, this.options.maxEvents]);
    const result: DiagnosticSummary = { streamId: this.streamId, window: { since, until }, requests: { total: 0, succeeded: 0, failed: 0, cancelled: 0 }, attempts: attemptSummary(), providers: [], health: this.health() };
    const providers = new Map<string, DiagnosticAttemptSummary>();
    for (const row of rows) {
      if (row.type === 'request.finish' && row.outcome !== 'skipped') { result.requests.total++; if (row.outcome === 'passed') result.requests.succeeded++; else if (row.outcome === 'cancelled') result.requests.cancelled++; else result.requests.failed++; }
      if (row.type !== 'attempt.finish') continue;
      const source = row.source ?? 'unknown'; let provider = providers.get(source); if (!provider) { provider = attemptSummary(); providers.set(source, provider); }
      for (const summary of [result.attempts, provider]) {
        summary.total++; if (row.outcome === 'passed') summary.succeeded++; else if (row.outcome === 'cancelled') summary.cancelled++; else summary.failed++;
        if (row.inputTokens === undefined) summary.unknownInput++; else summary.inputTokens += row.inputTokens;
        if (row.inputTokens !== undefined && row.cachedInputTokens !== undefined && row.cachedInputTokens <= row.inputTokens) {
          summary.cachedInputTokens += row.cachedInputTokens;
          summary.uncachedInputTokens += row.inputTokens - row.cachedInputTokens;
        } else {
          summary.unknownCachedInput++;
        }
        if (row.outputTokens === undefined) summary.unknownOutput++; else summary.outputTokens += row.outputTokens;
        if (row.reasoningTokens === undefined) summary.unknownReasoning++; else summary.reasoningTokens += row.reasoningTokens;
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
