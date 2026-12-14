import { diagnosticErrors } from './diagnostic-types.js';
import { ensurePrivateDirectory, hasOwnerMode, openPrivateFile, readPrivateJson, writeAtomicPrivateFileUnlocked } from './private-file.js';
import { constants } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Client } from '@libsql/client';
import { ID_PATTERN } from '../registry.js';

export const MAINTENANCE_INTERVAL = 24 * 60 * 60 * 1000;
export const MAINTENANCE_GAP = 60000;
export const MAINTENANCE_JITTER = 30000;
// The runtime bounds its source check with this signal deadline and still
// awaits native cleanup. A crash reservation covers that bound plus the gap.
export const MAINTENANCE_CHECK_TIMEOUT = 180000;
const CRASH_RESERVATION = MAINTENANCE_CHECK_TIMEOUT + MAINTENANCE_GAP + MAINTENANCE_JITTER;
const DEFER_INTERVAL = 5 * 60000;
const outcomes = new Set(['passed', 'failed', 'deferred']);
const evidence = new Set(['reply', 'metadata', 'local']);
const codes = new Set<string>([...diagnosticErrors, 'busy', 'foreground', 'consent']);
export type MaintenanceCode = typeof diagnosticErrors[number] | 'busy' | 'foreground' | 'consent';
export interface MaintenanceResult {
  outcome: 'passed' | 'failed' | 'deferred';
  evidence?: 'reply' | 'metadata' | 'local';
  code?: MaintenanceCode;
  retryAt?: number;
  lastSuccessAt?: number;
}
export interface MaintenanceEntry {
  lastAttemptAt?: number;
  lastCheckedAt?: number;
  nextCheckAt: number;
  outcome?: MaintenanceResult['outcome'];
  evidence?: MaintenanceResult['evidence'];
  code?: MaintenanceCode;
}
interface MaintenanceOptions {
  directory: string;
  providers: () => readonly string[];
  check: (id: string, signal: AbortSignal) => Promise<MaintenanceResult>;
  now?: () => number;
  random?: () => number;
  notify?: (message: string) => void;
}
const time = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 8640000000000000;
const unsafeStateMessage = 'Provider maintenance requires private local state';
const unsafeState = () => new Error(unsafeStateMessage);

export function parseMaintenanceEntry(value: unknown, options?: { strict?: boolean }): MaintenanceEntry | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const strict = options?.strict === true;
  const item = value as Record<string, unknown>;
  if (!time(item.nextCheckAt)) return undefined;
  const entry: MaintenanceEntry = { nextCheckAt: item.nextCheckAt };
  for (const key of ['lastAttemptAt', 'lastCheckedAt'] as const) {
    if (item[key] !== undefined) {
      if (time(item[key])) entry[key] = item[key];
      else if (strict) return undefined;
    }
  }
  if (item.outcome !== undefined) {
    if (typeof item.outcome === 'string' && outcomes.has(item.outcome)) entry.outcome = item.outcome as MaintenanceResult['outcome'];
    else if (strict) return undefined;
  }
  if (item.evidence !== undefined) {
    if (typeof item.evidence === 'string' && evidence.has(item.evidence)) entry.evidence = item.evidence as MaintenanceResult['evidence'];
    else if (strict) return undefined;
  }
  if (item.code !== undefined) {
    if (typeof item.code === 'string' && codes.has(item.code)) entry.code = item.code as MaintenanceCode;
    else if (strict) return undefined;
  }
  return entry;
}

/** Independent from onboarding: one owned check, followed by a quiet gap. */
export class DailyMaintenance {
  private entries = new Map<string, MaintenanceEntry>();
  private recoveries = new Map<string, number>();
  scheduleRecovery(id: string, at: number) {
    if (this.closed || !time(at) || !this.ids().includes(id)) return;
    this.recoveries.set(id, at);
    if (this.coordination) this.schedule();
  }
  private recoveryAt(id: string) {
    const at = this.recoveries.get(id);
    if (at === undefined) return Infinity;
    // Another daemon may already have checked this deadline under the shared lock.
    if ((this.entries.get(id)?.lastAttemptAt ?? -1) >= at) {
      this.recoveries.delete(id);
      return Infinity;
    }
    return at;
  }
  private nextStartAt = 0;
  private contentionUntil = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private initialization: Promise<void> | undefined;
  private active: Promise<void> | undefined;
  private closed = false;
  private controller = new AbortController();
  // A separate database supplies an OS-owned lock, released even if its owner
  // crashes. Never lock the diagnostics database or wait on a sibling's probe.
  private coordination: Client | undefined;
  constructor(private options: MaintenanceOptions) {}
  private now() { return (this.options.now ?? Date.now)(); }
  private gap() {
    const random = (this.options.random ?? Math.random)();
    return MAINTENANCE_GAP + Math.floor(Math.max(0, Math.min(1, Number.isFinite(random) ? random : 0)) * MAINTENANCE_JITTER);
  }
  private ids() {
    return [...new Set(this.options.providers().filter(id => ID_PATTERN.test(id)))].slice(0, 100);
  }
  private reconcile() {
    const ids = this.ids();
    // Sibling runtimes may serve different provider subsets. Keep their durable
    // history; snapshot() and dispatch still expose only this runtime's sources.
    for (const id of ids) if (!this.entries.has(id)) {
      if (this.entries.size >= 100) throw unsafeState();
      this.entries.set(id, { nextCheckAt: this.now() });
    }
    return ids;
  }
  snapshot(): Record<string, MaintenanceEntry> {
    return Object.fromEntries(this.ids().flatMap(id => {
      const entry = this.entries.get(id);
      return entry ? [[id, { ...entry }]] : [];
    }));
  }
  start(): Promise<void> {
    return this.initialization ??= (async () => {
      await this.load();
      if (this.closed) return;
      await this.openCoordination();
      await this.exclusive(async () => { await this.load(); this.reconcile(); await this.persist(); });
      this.schedule();
    })();
  }
  private directory() {
    return ensurePrivateDirectory(this.options.directory, { create: true, message: unsafeStateMessage });
  }
  private async load() {
    await this.directory();
    this.entries.clear();
    let value: unknown;
    try {
      value = await readPrivateJson(join(this.options.directory, 'maintenance.json'), {
        maxBytes: 65536,
        message: unsafeStateMessage
      });
    } catch (error) {
      if (error instanceof SyntaxError) {
        this.nextStartAt = this.now() + MAINTENANCE_GAP;
        return;
      }
      throw error;
    }
    if (value === undefined) {
      this.nextStartAt = this.now();
      return;
    }
    const saved = value as { version?: unknown; nextStartAt?: unknown; entries?: unknown } | null;
    if (!saved || saved.version !== 1 || !time(saved.nextStartAt) || !saved.entries || typeof saved.entries !== 'object' || Array.isArray(saved.entries)
      || Object.keys(saved.entries).length > 100) { this.nextStartAt = this.now() + MAINTENANCE_GAP; return; }
    this.nextStartAt = Math.min(saved.nextStartAt, this.now() + CRASH_RESERVATION);
    for (const [id, raw] of Object.entries(saved.entries)) {
      if (!ID_PATTERN.test(id)) continue;
      const entry = parseMaintenanceEntry(raw);
      if (entry) this.entries.set(id, entry);
    }
  }
  private async openCoordination() {
    const path = join(this.options.directory, 'maintenance-lock.db');
    try {
      const file = await openPrivateFile(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      await file.close();
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw unsafeState(); }
    try {
      const file = await openPrivateFile(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = await file.stat();
        if (!stat.isFile() || !hasOwnerMode(stat, 0o600)) throw unsafeState();
      } finally { await file.close(); }
    } catch { throw unsafeState(); }
    const { createClient } = await import('@libsql/client');
    this.coordination = createClient({ url: pathToFileURL(path).href });
    await this.coordination.execute('PRAGMA busy_timeout=0');
  }
  private async exclusive(work: () => Promise<void>) {
    let transaction;
    try { transaction = await this.coordination!.transaction('write'); }
    catch (error) {
      // Contention is expected, not a maintenance/storage failure. A later
      // timer reads the latest schedule after the current owner releases it.
      if (['SQLITE_BUSY', 'SQLITE_LOCKED'].includes(String((error as { code?: unknown }).code))) {
        this.contentionUntil = this.now() + MAINTENANCE_GAP;
        return;
      }
      throw error;
    }
    this.contentionUntil = 0;
    try { await work(); }
    finally { try { await transaction.rollback(); } finally { transaction.close(); } }
  }
  private async persist() {
    await this.directory();
    await writeAtomicPrivateFileUnlocked(
      join(this.options.directory, 'maintenance.json'),
      JSON.stringify({ version: 1, nextStartAt: this.nextStartAt, entries: Object.fromEntries(this.entries) }),
      { createDirectory: false }
    );
  }
  private schedule() {
    if (this.closed || this.active) return;
    if (this.timer) clearTimeout(this.timer);
    this.reconcile();
    const due = Math.min(...this.ids().map(id => Math.min(this.entries.get(id)?.nextCheckAt ?? this.now(), this.recoveryAt(id))));
    // Revisit the provider list at least every minute, even if all current
    // providers are checked for today, so registry additions do not wait a day.
    const delay = Math.min(MAINTENANCE_GAP, Math.max(0, Math.max(this.nextStartAt, this.contentionUntil, due) - this.now()));
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.active = this.tick().catch(() => {
        this.closed = true;
        this.controller.abort();
        try { this.options.notify?.('Provider maintenance paused; private state could not be updated'); } catch { /* Reporting cannot restart a failed queue. */ }
      }).finally(() => { this.active = undefined; this.schedule(); });
    }, delay);
    this.timer.unref();
  }
  private async tick() {
    if (this.closed) return;
    await this.exclusive(async () => {
      // Every write and check starts from the latest sibling state under the
      // same lock. Retain it through callback cleanup, even beyond its deadline.
      await this.load();
      if (this.closed || this.nextStartAt > this.now()) return;
      await this.checkNext();
    });
  }
  private async checkNext() {
    const ids = this.reconcile();
    const recovery = ids.filter(id => this.recoveryAt(id) <= this.now())
      .sort((a, b) => this.recoveryAt(a) - this.recoveryAt(b))[0];
    const id = recovery ?? ids.filter(id => this.entries.get(id)!.nextCheckAt <= this.now())
      .sort((a, b) => this.entries.get(a)!.nextCheckAt - this.entries.get(b)!.nextCheckAt)[0];
    if (!id) return;
    const entry = this.entries.get(id)!;
    if (recovery) this.recoveries.delete(id);
    entry.lastAttemptAt = this.now();
    // A crash during a check does not replay it immediately on the next boot.
    entry.nextCheckAt = this.now() + DEFER_INTERVAL;
    this.nextStartAt = this.now() + CRASH_RESERVATION;
    await this.persist();
    if (this.closed) return;
    let result: MaintenanceResult;
    try { result = await this.options.check(id, this.controller.signal); }
    catch { result = { outcome: 'failed', code: 'upstream' }; }
    if (this.closed || this.controller.signal.aborted) {
      // close() awaits this write too: the callback may have needed its full
      // cancellation cleanup, so a restart must measure the gap from now.
      this.nextStartAt = this.now() + this.gap();
      await this.persist();
      return;
    }
    const outcome = outcomes.has(result?.outcome) ? result.outcome : 'failed';
    entry.outcome = outcome;
    delete entry.evidence; delete entry.code;
    if (typeof result?.evidence === 'string' && evidence.has(result.evidence)) entry.evidence = result.evidence;
    if (typeof result?.code === 'string' && codes.has(result.code)) entry.code = result.code;
    if (outcome !== 'deferred') entry.lastCheckedAt = this.now();
    const successAt = outcome === 'passed' && result.evidence === 'reply' && time(result.lastSuccessAt)
      && result.lastSuccessAt <= this.now() && result.lastSuccessAt > this.now() - MAINTENANCE_INTERVAL ? result.lastSuccessAt : this.now();
    entry.nextCheckAt = outcome === 'deferred' ? this.now() + DEFER_INTERVAL : successAt + MAINTENANCE_INTERVAL;
    if (time(result?.retryAt)) entry.nextCheckAt = recovery ? result.retryAt : Math.max(entry.nextCheckAt, result.retryAt);
    if (recovery && outcome === 'deferred') this.recoveries.set(id, entry.nextCheckAt);
    this.nextStartAt = this.now() + this.gap();
    await this.persist();
  }
  async close() {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.controller.abort();
    await this.initialization?.catch(() => {});
    // Do not race a timeout against a native process: a new check cannot start
    // until the callback actually settles and its resource cleanup finishes.
    await this.active;
    this.coordination?.close();
  }
}
