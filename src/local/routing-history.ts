import { evidence, update, validEvidence, type Evidence, type Speed } from './bandit.js';
import { hasOwnerMode, openPrivateFile } from './private-file.js';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { constants } from 'node:fs';
import { lstat, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Client, Transaction } from '@libsql/client';
import { sanitizeSafeDiagnosticMetadata } from './diagnostic-types.js';
import { MAX_QUOTA_DELAY_SECONDS } from './quota-timing.js';
import type { ErrorCode, ModelRequest, SourceError } from './source-contract.js';

// Consecutive identical failures are counted up to this cap. Only sign-in failures bar a route;
// every other failure benches it briefly (MAX_BENCH_SECONDS) and the next real request tests it.
export const RETIRE_AFTER_FAILURES = 5;
export const ROUTING_HISTORY_TTL_MS = 6 * 60 * 60 * 1000;
// Longest bench any failure without an explicit provider quota hint can set.
export const MAX_BENCH_SECONDS = 15 * 60;
export const MAX_ADAPTIVE_BACKOFF_SECONDS = MAX_BENCH_SECONDS;
export const OVERLOAD_RETRY_BASE_SECONDS = 60;
export const routingWorkloads = ['interactive-text', 'interactive-tools', 'background-text', 'background-tools'] as const;
export type RoutingWorkload = typeof routingWorkloads[number];
export type RoutingProfile = RoutingWorkload | 'all';
export interface RoutingPerformance {
  bandit: Evidence;
  at: number;
  lastSuccessAt?: number;
}
interface Hold { streak: number; at: number; until: number; trials?: number }
export interface RoutingBackoff extends Hold { code: ErrorCode; signature: string; quotaUntil?: number; tool?: Hold }
export interface InputLimit { ceiling: number; revision: string; model: string; at: number }
export interface InputLimitChange { clearRevision?: string; refusal?: InputLimit }
export const inputRefusal = (ceiling: number, model: string, at: number): InputLimit => ({ ceiling, revision: randomUUID(), model, at });
export const freshInputLimitAt = (at: unknown, now: number): at is number =>
  validTime(at) && at > 0 && at >= now - ROUTING_HISTORY_TTL_MS && at <= now;

async function writeInputLimit(tx: Transaction, source: string, change: InputLimitChange, now: number) {
  if (change.clearRevision !== undefined) {
    await tx.execute({ sql: 'DELETE FROM routing_input_limit WHERE source=? AND revision=?', args: [source, change.clearRevision] });
  }
  if (change.refusal && freshInputLimitAt(change.refusal.at, now)) {
    const { ceiling, revision, model, at } = change.refusal;
    await tx.execute({ sql: `INSERT INTO routing_input_limit(source,ceiling,revision,model,at) VALUES (?,?,?,?,?)
      ON CONFLICT(source) DO UPDATE SET
        ceiling=CASE WHEN model=excluded.model AND at>0 AND at BETWEEN ? AND ? THEN min(ceiling,excluded.ceiling) ELSE excluded.ceiling END,
        revision=excluded.revision,
        model=excluded.model,
        at=CASE WHEN model=excluded.model AND at BETWEEN excluded.at AND ? THEN at ELSE excluded.at END`,
      args: [source, ceiling, revision, model, at, now - ROUTING_HISTORY_TTL_MS, now, now] });
  }
}

export interface RoutingHistorySnapshot { inputLimits?: (InputLimit & { source: string })[]; performance: { source: string; profile: RoutingProfile; value: RoutingPerformance }[]; backoff: { source: string; value: RoutingBackoff }[] }
const workloads = new AsyncLocalStorage<RoutingWorkload>();
export const activeRoutingWorkload = () => workloads.getStore();
export function badToolReply(error: SourceError) {
  const reason = error.diagnostics?.failureReason;
  return error.code === 'upstream' && error.diagnostics?.httpStatus === 200 &&
    (reason === 'response_tools' || reason === 'response_empty' || reason === 'response_content');
}
export const toolFailureSignature = (signature?: string) => signature?.split(':')[2] === 'response_tools';
export const withRoutingWorkload = <T>(workload: RoutingWorkload, run: () => T) => workloads.run(workload, run);
export function routingWorkload(request: ModelRequest, background = false): RoutingWorkload {
  return `${background ? 'background' : 'interactive'}-${request.tools.some(tool => tool.type === 'function') ? 'tools' : 'text'}`;
}
export const currentRoutingWorkload = (request: ModelRequest) => workloads.getStore() ?? routingWorkload(request);
const identifier = /^[a-z][a-z0-9-]{0,63}$/;
const validTime = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 8640000000000000;
const profiles = new Set<string>(['all', ...routingWorkloads]);
const backoffCodes = new Set<ErrorCode>(['quota', 'upstream', 'timeout', 'refused']);
const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const CONTENTION_RETRY_MS = 2000;
const unsafe = () => new Error('Routing history requires bounded private local state');
const contention = (error: unknown) => ['SQLITE_BUSY', 'SQLITE_LOCKED'].includes(String((error as { code?: unknown }).code));
// Yields instead of blocking the event loop while a sibling process holds the lock.
const pause = (attempt: number) => new Promise(resolve => setTimeout(resolve, Math.min(25, 2 ** (attempt + 1))));
async function connect(path: string): Promise<Client> {
  const { createClient } = await import('@libsql/client');
  const client = createClient({ url: pathToFileURL(path).href, concurrency: 1 });
  try { await client.execute('PRAGMA busy_timeout=0'); } catch (error) { client.close(); throw error; }
  return client;
}

export function nextRoutingPerformance(
  previous: RoutingPerformance | undefined,
  success: boolean,
  at: number,
  speed?: Speed,
  // When the successful request started. Recovery compares holds against this, so a reply to a request that
  // started before a failure never clears the hold that failure set.
  successAt = at
): RoutingPerformance {
  // Completions can queue behind a sibling captured a few milliseconds later.
  if (previous && previous.at - at > 5000) return success
    ? { ...previous, lastSuccessAt: Math.max(Math.min(successAt, previous.at), previous.lastSuccessAt ?? 0) } : previous;
  const old = previous && at - previous.at <= ROUTING_HISTORY_TTL_MS ? previous : undefined;
  const observedAt = Math.max(at, old?.at ?? at);
  return {
    bandit: update(evidence(old?.bandit, observedAt - (old?.at ?? observedAt)), success, speed),
    at: observedAt,
    ...(success ? { lastSuccessAt: Math.max(Math.min(successAt, observedAt), old?.lastSuccessAt ?? 0) } : old?.lastSuccessAt !== undefined ? { lastSuccessAt: old.lastSuccessAt } : {})
  };
}
export function sizeRefusal(error: SourceError) {
  const reason = error.diagnostics?.failureReason;
  return reason === 'request_size' || reason === 'request_context';
}
export function outputTruncation(error: SourceError) {
  return error.diagnostics?.failureReason === 'length';
}
// Only a provider's context-length error measures how many tokens fit. A body
// byte cap, an HTTP 413 or an empty reply cut at the output limit does not.
export function inputSizeRefusal(error: SourceError) {
  return error.diagnostics?.failureReason === 'request_context';
}
export function localRequestRefusal(error: SourceError) {
  return sizeRefusal(error) || sanitizeSafeDiagnosticMetadata(error.diagnostics).failureReason?.startsWith('request_') === true;
}
// A provider's quota reply (HTTP 402 or 429) may bench for as long as its retry hint says. Any other quota hint,
// including one a source derived itself (an account allowance, a daily counter, a busy lock), benches for at most
// MAX_BENCH_SECONDS.
// A provider's retry deadline is honored as sent: the parsers already bound it (MAX_QUOTA_DELAY_SECONDS),
// and stored rows allow up to 32 days.
export const MAX_PROVIDER_HINT_SECONDS = MAX_QUOTA_DELAY_SECONDS;
export function providerQuotaHint(error: SourceError) {
  return error.code === 'quota' && (error.diagnostics?.httpStatus === 429 || error.diagnostics?.httpStatus === 402 || error.rateLimited === true);
}
export function unhintedRateLimit(error: SourceError) {
  return providerQuotaHint(error) && error.diagnostics?.httpStatus !== 402 && error.retryAfter === undefined;
}
// Use the same pause in routing and status. Only a verified provider throttle
// or exhausted budget gets a default when the server supplies no deadline.
export function quotaHintSeconds(error: SourceError) {
  const hint = error.retryAfter;
  const provider = providerQuotaHint(error);
  if (hint !== undefined && Number.isFinite(hint) && hint >= 0) {
    return Math.min(provider ? MAX_PROVIDER_HINT_SECONDS : MAX_BENCH_SECONDS, hint);
  }
  if (provider) return error.diagnostics?.httpStatus === 402 ? MAX_BENCH_SECONDS : 60;
}
// A valid server retry hint supplies the delay independently of the failure class.
export function upstreamRetryHint(error: SourceError) {
  const status = error.diagnostics?.httpStatus, retry = error.retryAfter;
  return error.code === 'upstream' && status !== undefined && Number.isInteger(status) && status >= 500 && status < 600
    && retry !== undefined && Number.isFinite(retry) && retry >= 0;
}
// A failure that means a congested or slow provider rather than a refusal: gateway errors, a reset or cut
// stream, or an output deadline. Used by sources that opt into a SlowUpstreamPolicy.
export function slowUpstreamFailure(error: SourceError) {
  if (error.code === 'timeout') return true;
  if (error.code !== 'upstream') return false;
  const safe = sanitizeSafeDiagnosticMetadata(error.diagnostics);
  return [502, 503, 504, 524, 529].includes(safe.httpStatus ?? 0) || safe.networkCode === 'ECONNRESET' || safe.networkCode === 'ETIMEDOUT'
    || safe.failureReason === 'stream_read' || safe.failureReason === 'stream_incomplete';
}
export function routingFailureSignature(error: SourceError) {
  if (slowUpstreamFailure(error)) return 'outage:::';
  const safe = sanitizeSafeDiagnosticMetadata(error.diagnostics);
  return [error.code, safe.httpStatus ?? '', safe.failureReason ?? '', safe.networkCode ?? ''].join(':').toLowerCase();
}
// Parallel admitted calls can finish out of order. A quota is an absolute reset
// deadline, not a delay to restart when another failure arrives.
const TOOL_SIGNATURE = 'upstream:200:response_tools:';

function holdFields({ at, until, streak, trials }: Hold): Hold {
  return { at, until, streak, ...(trials === undefined ? {} : { trials }) };
}
export function toolHold(value?: RoutingBackoff): Hold | undefined {
  return value?.tool ?? (value && toolFailureSignature(value.signature) ? holdFields(value) : undefined);
}
export function generalHold(value?: RoutingBackoff): RoutingBackoff | undefined {
  if (!value) return;
  if (toolFailureSignature(value.signature)) return value.code === 'quota' ? quotaAfterRecovery(value) : undefined;
  if (!value.tool) return value;
  const { tool: _tool, ...general } = value;
  return general;
}
// A tool-only row keeps the original top-level shape for older readers. In a
// mixed row the top-level fields always describe the general hold.
function combineHolds(general: RoutingBackoff | undefined, tool: Hold): RoutingBackoff;
function combineHolds(general: RoutingBackoff, tool?: Hold): RoutingBackoff;
function combineHolds(general?: RoutingBackoff, tool?: Hold): RoutingBackoff | undefined;
function combineHolds(general?: RoutingBackoff, tool?: Hold): RoutingBackoff | undefined {
  if (!tool) return general;
  return { ...(general ?? { code: 'upstream', signature: TOOL_SIGNATURE, ...tool }), tool };
}
// General availability gates every probe. A later tool deadline can be
// checked separately once a text probe has cleared the general hold.
export function recoveryDeadline(value: RoutingBackoff, observedQuota = 0) {
  const general = generalHold(value);
  const quota = value.code === 'quota' ? value.quotaUntil ?? value.until : 0;
  return Math.max(general?.until ?? toolHold(value)!.until, quota, observedQuota);
}

export function mergeRoutingBackoff(previous: RoutingBackoff | undefined, incoming: RoutingBackoff): RoutingBackoff {
  const left = generalHold(previous), right = generalHold(incoming);
  const general = right ? mergeGeneral(left, right) : left;
  const old = toolHold(previous), next = toolHold(incoming);
  const tool = old && next ? { ...(old.at > next.at || old.at === next.at && old.streak > next.streak ? old : next), until: Math.max(old.until, next.until) } : old ?? next;
  return combineHolds(general, tool)!;
}
function mergeGeneral(previous: RoutingBackoff | undefined, incoming: RoutingBackoff): RoutingBackoff {
  if (!previous) return incoming;
  const until = Math.max(previous.until, incoming.until);
  const quotaUntil = Math.max(previous.code === 'quota' ? previous.quotaUntil ?? previous.until : 0,
    incoming.code === 'quota' ? incoming.quotaUntil ?? incoming.until : 0);
  const quota = quotaUntil > Math.max(previous.at, incoming.at);
  const code = quota ? 'quota' : incoming.code;
  if (incoming.at < previous.at) {
    if (incoming.code === 'quota' && quota) return { ...previous, code: 'quota', quotaUntil, until };
    return previous;
  }
  return { ...incoming, code, until, ...(quota ? { quotaUntil } : {}) };
}
export function quotaAfterRecovery(value: RoutingBackoff): RoutingBackoff {
  return { code: 'quota', at: value.at, quotaUntil: value.quotaUntil ?? value.until, until: value.quotaUntil ?? value.until, signature: 'quota:::', streak: 1 };
}
// Any real success newer than a hold clears it, a quota hold included: the provider just answered.
export function afterRoutingSuccess(value: RoutingBackoff, generalAt: number, toolsAt: number, verified = false) {
  let general = generalHold(value);
  const tool = toolHold(value);
  if (general && (verified ? generalAt >= general.at : generalAt > general.at)) general = undefined;
  return combineHolds(general, tool && (verified ? toolsAt < tool.at : toolsAt <= tool.at) ? tool : undefined);
}
export function nextRoutingBackoff(previous: RoutingBackoff | undefined, error: SourceError, seconds: number, adaptive: boolean, at: number, _toolProbe = false, admittedAt = at): RoutingBackoff {
  const general = generalHold(previous);
  const tool = toolHold(previous);
  if (toolFailureSignature(routingFailureSignature(error))) {
    const old = tool && { ...tool, code: 'upstream' as const, signature: TOOL_SIGNATURE };
    return combineHolds(general, holdFields(nextGeneral(old, error, seconds, adaptive, at, admittedAt)));
  }
  return combineHolds(nextGeneral(general, error, seconds, adaptive, at, admittedAt), tool);
}
function nextGeneral(previous: RoutingBackoff | undefined, error: SourceError, seconds: number, adaptive: boolean, at: number, admittedAt = at): RoutingBackoff {
  const hintOnly = upstreamRetryHint(error) && !slowUpstreamFailure(error);
  const effectiveAdmittedAt = Math.min(at, admittedAt);
  // Only a provider's explicit quota hint may bench longer than MAX_BENCH_SECONDS.
  if (error.code !== 'quota') seconds = Math.min(seconds, MAX_BENCH_SECONDS);
  if (hintOnly) {
    const until = at + seconds * 1000;
    return previous ? { ...previous, until: Math.max(previous.until, until) } : { code: error.code, signature: 'hint:::', streak: 1, at, until };
  }
  const isOverload = error.code === 'upstream' && error.diagnostics?.httpStatus === 529;
  const signature = routingFailureSignature(error);
  // In-flight HTTP 529 responses admitted before the active overload cooldown expired
  // belong to the same episode: keep the streak unchanged until a post-cooldown request
  // actually tests recovery, even if the late response arrives after previous.until.
  if (isOverload && previous?.signature === signature && effectiveAdmittedAt < previous.until) {
    return at < previous.until ? { ...previous, until: Math.max(previous.until, at + seconds * 1000) } : previous;
  }
  const sameFailure = previous?.signature === signature;
  if (adaptive && error.code === 'quota' && sameFailure && effectiveAdmittedAt < previous.until) return previous;
  const repeated = (error.code !== 'quota' || adaptive) && sameFailure && at >= previous.at && at - previous.at <= ROUTING_HISTORY_TTL_MS;
  const streak = repeated ? Math.min(RETIRE_AFTER_FAILURES, previous.streak + 1) : 1;
  // Explicit provider/reset hints bypass adaptive multiplication, including zero.
  // Consecutive HTTP 529 overload responses escalate from a floor so short
  // server hints (e.g. 11s) still honor a first blip without thrashing during sustained overload.
  const overloadFloor = isOverload && streak > 1
    ? Math.min(MAX_ADAPTIVE_BACKOFF_SECONDS, OVERLOAD_RETRY_BASE_SECONDS * 2 ** (streak - 2))
    : 0;
  const baseDelay = adaptive && !upstreamRetryHint(error) ? Math.min(MAX_ADAPTIVE_BACKOFF_SECONDS, seconds * 2 ** (streak - 1)) : seconds;
  const delay = error.code === 'quota' ? Math.max(baseDelay, overloadFloor) : Math.min(MAX_BENCH_SECONDS, Math.max(baseDelay, overloadFloor));
  return mergeGeneral(previous, { code: error.code, signature, streak, at, until: at + delay * 1000 });
}
function performanceValue(raw: unknown): RoutingPerformance | undefined {
  const value = object(raw);
  if (!validTime(value.at) || value.lastSuccessAt !== undefined && (!validTime(value.lastSuccessAt) || value.lastSuccessAt > value.at)) return;
  let bandit: Evidence | undefined;
  if (validEvidence(value.bandit)) {
    bandit = value.bandit;
  } else if (Number.isSafeInteger(value.samples) && Number(value.samples) >= 1 && Number(value.samples) <= 1000
    && typeof value.reliability === 'number' && Number.isFinite(value.reliability) && value.reliability >= 0 && value.reliability <= 1) {
    // Legacy rows written before Thompson bandit fields existed hydrate wins/losses without inventing speed.
    const n = Math.min(3, Number(value.samples));
    bandit = { wins: n * value.reliability, losses: n * (1 - value.reliability), speedCount: 0, logTtft: 0, logTps: 0 };
  }
  if (!bandit) return;
  return {
    bandit,
    at: value.at,
    ...(value.lastSuccessAt !== undefined ? { lastSuccessAt: value.lastSuccessAt } : {})
  };
}
function backoffValue(raw: unknown): RoutingBackoff | undefined {
  const value = object(raw);
  if (!backoffCodes.has(value.code as ErrorCode) || typeof value.signature !== 'string' || !/^[a-z0-9_:]{1,200}$/.test(value.signature)
    || !Number.isSafeInteger(value.streak) || Number(value.streak) < 1 || Number(value.streak) > RETIRE_AFTER_FAILURES
    || !validTime(value.at) || !validTime(value.until) || value.until < value.at || value.until - value.at > 32 * 86400000
    || value.quotaUntil !== undefined && (value.code !== 'quota' || !validTime(value.quotaUntil) || value.quotaUntil < value.at || value.quotaUntil > value.until)) return;
  const nested = object(value.tool);
  const tool = validTime(nested.at) && validTime(nested.until) && nested.until >= nested.at && nested.until - nested.at <= 32 * 86400000
    && Number.isSafeInteger(nested.streak) && Number(nested.streak) >= 1 && Number(nested.streak) <= RETIRE_AFTER_FAILURES
    && (nested.trials === undefined || Number.isSafeInteger(nested.trials) && Number(nested.trials) > 0 && Number(nested.trials) <= 1000)
    ? { at: nested.at, until: nested.until, streak: Number(nested.streak), ...(nested.trials === undefined ? {} : { trials: Number(nested.trials) }) } : undefined;
  const parsed: RoutingBackoff = { ...(tool ? { tool } : {}), code: value.code as ErrorCode, signature: value.signature as string, streak: Number(value.streak), at: value.at as number, until: value.until as number, ...(value.quotaUntil !== undefined ? { quotaUntil: value.quotaUntil as number } : {}), ...(Number.isSafeInteger(value.trials) && Number(value.trials) > 0 && Number(value.trials) <= 1000 ? { trials: Number(value.trials) } : {}) };
  // Earlier rows did not distinguish a provider reset from a locally invented quota delay.
  if (value.v !== BACKOFF_VERSION && parsed.code === 'quota') {
    // The merged deadline is a maximum. Only a deadline beyond the quota component
    // proves a separate general hold. A nested tool hold has its own deadline.
    if (parsed.quotaUntil === undefined || parsed.until <= parsed.quotaUntil) return combineHolds(undefined, tool);
    const { quotaUntil: _quotaUntil, ...rest } = parsed;
    const kind = parsed.signature.split(':')[0];
    const independent: RoutingBackoff = { ...rest, code: kind === 'timeout' || kind === 'refused' ? kind : 'upstream' };
    return value.v === 2 ? independent : normalizedBackoff(independent);
  }
  // Rows from before short benches carry no version and are normalized on every read.
  return value.v === 2 || value.v === BACKOFF_VERSION ? parsed : normalizedBackoff(parsed);
}

const BACKOFF_VERSION = 3;
const backoffRow = (value: RoutingBackoff) => JSON.stringify({ ...value, v: BACKOFF_VERSION });
// Rows written by older versions can hold a retirement or a bench of hours or days (for example a
// quota hold that ran to an account allowance reset). Read them as one short bench from when they
// were recorded, with no retirement trials.
export function normalizedBackoff(value: RoutingBackoff): RoutingBackoff {
  const cap = (hold: Hold): Hold => holdFields({ at: hold.at, streak: hold.streak, until: Math.min(hold.until, hold.at + MAX_BENCH_SECONDS * 1000) });
  const { trials: _trials, tool, quotaUntil, ...rest } = value;
  const general = cap(value);
  return {
    ...rest, ...general,
    ...(quotaUntil === undefined ? {} : { quotaUntil: Math.min(quotaUntil, general.until) }),
    ...(tool ? { tool: cap(tool) } : {})
  };
}

/** Only fixed source/workload IDs, bounded numbers and allowlisted failure classes. */
const localQueues = new Map<string, { pending: Promise<unknown>; users: number }>();
export class RoutingHistory {
  private pending: Promise<unknown> = Promise.resolve();
  private closed = false;
  private closing: Promise<void> | undefined;
  private serial: { pending: Promise<unknown>; users: number };
  private constructor(private client: Client | undefined, private path: string) {
    this.serial = localQueues.get(path) ?? { pending: Promise.resolve(), users: 0 };
    this.serial.users++; localQueues.set(path, this.serial);
  }
  static async open(directory: string): Promise<RoutingHistory> {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const dir = await lstat(directory);
    if (!dir.isDirectory() || dir.isSymbolicLink() || !hasOwnerMode(dir, 0, 0o077)) throw unsafe();
    const path = resolve(directory, 'routing-history.db');
    try { const file = await openPrivateFile(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); await file.close(); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw unsafe(); }
    const file = await openPrivateFile(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || !hasOwnerMode(stat, 0o600) || stat.nlink !== 1 || stat.size > 2 * 1024 * 1024) throw unsafe();
    } finally { await file.close(); }
    const history = new RoutingHistory(await connect(path), path);
    try {
      // Only idempotent statements are retried here.
      const { version, journalMode } = await history.contended(async client => {
        const mode = (await client.execute('PRAGMA journal_mode')).rows[0]?.journal_mode;
        const version = Number((await client.execute('PRAGMA user_version')).rows[0]?.user_version);
        return { version, journalMode: String(mode).toLowerCase() };
      });
      if (journalMode !== 'delete') await (await history.connection()).execute('PRAGMA journal_mode=DELETE');
      if (version !== 0 && version !== 1 && version !== 2) throw unsafe();
      if (version < 2) await (await history.connection()).batch([
        'CREATE TABLE IF NOT EXISTS routing_performance (source TEXT NOT NULL, profile TEXT NOT NULL, value TEXT NOT NULL, at REAL NOT NULL, PRIMARY KEY(source,profile))',
        'CREATE TABLE IF NOT EXISTS routing_backoff (source TEXT PRIMARY KEY, value TEXT NOT NULL, at REAL NOT NULL)',
        "DELETE FROM routing_backoff WHERE source='kilo' AND json_valid(value) AND json_extract(value,'$.code')='quota' AND (SELECT user_version FROM pragma_user_version)<2",
        'PRAGMA user_version=2'
      ], 'write');
      // A sibling process can hold the write lock briefly; these schema statements retry like the reads above.
      await history.contended(client => client.execute("CREATE TABLE IF NOT EXISTS routing_input_limit (source TEXT PRIMARY KEY, ceiling INTEGER NOT NULL, revision TEXT NOT NULL DEFAULT '', model TEXT NOT NULL DEFAULT '', at REAL NOT NULL DEFAULT 0)"));
      const inputLimitColumns = 'PRAGMA table_info(routing_input_limit)';
      const additions = [
        ['revision', "TEXT NOT NULL DEFAULT ''"],
        ['model', "TEXT NOT NULL DEFAULT ''"],
        ['at', 'REAL NOT NULL DEFAULT 0']
      ] as const;
      const columns = (await history.contended(client => client.execute(inputLimitColumns))).rows;
      if (additions.some(([name]) => !columns.some(row => row.name === name))) {
        await history.run(() => history.transaction(async tx => {
          // Another connection may have migrated the table while we waited for the write lock.
          const current = (await tx.execute(inputLimitColumns)).rows;
          for (const [name, definition] of additions) {
            if (!current.some(row => row.name === name)) await tx.execute(`ALTER TABLE routing_input_limit ADD COLUMN ${name} ${definition}`);
          }
          // A size refusal without a model and observation time cannot constrain any route.
          await tx.execute("DELETE FROM routing_input_limit WHERE model='' OR at<=0");
        }));
      }
      return history;
    } catch (error) { await history.close(); throw error; }
  }
  // Retries a statement that a sibling process's lock refuses, for up to CONTENTION_RETRY_MS.
  // SQLite keeps a statement refused at its lock step resumable and libsql never resets it.
  // A refused write such as BEGIN or CREATE TABLE IF NOT EXISTS then fails every later COMMIT
  // on that connection with "SQL statements in progress". Every refusal, including the last one
  // before the deadline, therefore replaces the connection, so later writes on this store commit.
  private async contended<T>(statement: (client: Client) => Promise<T>, deadline = performance.now() + CONTENTION_RETRY_MS): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try { return await statement(await this.connection()); }
      catch (error) {
        if (!contention(error)) throw error;
        this.client?.close(); this.client = undefined;
        // Report the lock refusal, not a failed reconnect. A store left without a connection
        // reopens one on its next operation.
        try { this.client = await connect(this.path); } catch { /* connection() retries. */ }
        if (performance.now() >= deadline) throw error;
        await pause(attempt);
      }
    }
  }
  private async connection(): Promise<Client> {
    return this.client ??= await connect(this.path);
  }
  private run<T>(work: () => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(unsafe());
    const next = this.serial.pending.catch(() => {}).then(work);
    this.serial.pending = next; this.pending = next;
    return next;
  }
  private async transaction<T>(work: (tx: Transaction) => Promise<T>): Promise<T> {
    const deadline = performance.now() + CONTENTION_RETRY_MS;
    // No work() has run before BEGIN succeeds, so a refused BEGIN is safe to retry.
    const tx = await this.contended(client => client.transaction('write'), deadline);
    try {
      const result = await work(tx);
      for (let attempt = 0; ; attempt++) {
        try {
          // libsql's commit() settles even on SQLITE_BUSY. Its prepared COMMIT
          // can also remain attached after failure. exec keeps this transaction
          // owned and cleans the failed statement so only COMMIT is retried.
          await tx.executeMultiple('COMMIT');
          return result;
        } catch (error) {
          if (performance.now() >= deadline || !contention(error)) throw error;
          // DELETE-journal readers may outlive BEGIN IMMEDIATE and block only
          // the final exclusive lock. Never replay the completed observations.
          await pause(attempt);
        }
      }
    } finally {
      try { if (!tx.closed) await tx.executeMultiple('ROLLBACK'); }
      finally { tx.close(); }
    }
  }
  updateInputLimit(source: string, change: InputLimitChange, now = Date.now()) {
    if (!identifier.test(source) || change.refusal && (!Number.isSafeInteger(change.refusal.ceiling) || change.refusal.ceiling < -1 || !change.refusal.model)) return Promise.reject(unsafe());
    return this.run(() => this.transaction(tx => writeInputLimit(tx, source, change, now)));
  }
  snapshot(now = Date.now()): Promise<RoutingHistorySnapshot> {
    return this.run(async () => {
      const cutoff = now - ROUTING_HISTORY_TTL_MS;
      const result: RoutingHistorySnapshot = { performance: [], backoff: [] };
      for (const row of (await (await this.connection()).execute({
        sql: "SELECT source,ceiling,revision,model,at FROM routing_input_limit WHERE model<>'' AND at>0 AND at BETWEEN ? AND ? ORDER BY at DESC LIMIT 500",
        args: [cutoff, now]
      })).rows) {
        if (typeof row.source === 'string' && identifier.test(row.source) && typeof row.ceiling === 'number' && Number.isSafeInteger(row.ceiling)
          && row.ceiling >= -1 && typeof row.revision === 'string' && typeof row.model === 'string' && freshInputLimitAt(row.at, now)) {
          (result.inputLimits ??= []).push({ source: row.source, ceiling: row.ceiling, revision: row.revision, model: row.model, at: row.at });
        }
      }
      for (const row of (await (await this.connection()).execute({ sql: 'SELECT source,profile,value FROM routing_performance WHERE at>=? AND at<=? ORDER BY at DESC LIMIT 500', args: [cutoff, now] })).rows) {
        if (typeof row.source !== 'string' || !identifier.test(row.source) || typeof row.profile !== 'string' || !profiles.has(row.profile)) continue;
        let value; try { value = performanceValue(JSON.parse(String(row.value))); } catch { continue; }
        if (value && value.at >= cutoff && value.at <= now) result.performance.push({ source: row.source, profile: row.profile as RoutingProfile, value });
      }
      for (const row of (await (await this.connection()).execute({ sql: 'SELECT source,value FROM routing_backoff ORDER BY at DESC LIMIT 100' })).rows) {
        if (typeof row.source !== 'string' || !identifier.test(row.source)) continue;
        let value; try { value = backoffValue(JSON.parse(String(row.value))); } catch { continue; }
        if (!value) continue;
        const general = generalHold(value), tool = toolHold(value);
        const fresh = (hold: Hold) => hold.at <= now && (hold.at >= cutoff || hold.until > now);
        const kept = combineHolds(general && fresh(general) ? general : undefined, tool && fresh(tool) ? tool : undefined);
        if (kept) result.backoff.push({ source: row.source, value: kept });
      }
      return result;
    });
  }
  record(source: string, profile: RoutingWorkload, success: boolean, now: number, speed?: Speed, limitChange?: InputLimitChange, successAt = now): Promise<RoutingHistorySnapshot['performance']> {
    if (!identifier.test(source) || !(routingWorkloads as readonly string[]).includes(profile) || !validTime(now)) return Promise.reject(unsafe());
    return this.run(() => this.transaction(async tx => {
      const result: RoutingHistorySnapshot['performance'] = [];
      for (const key of ['all', profile] as const) {
        const row = (await tx.execute({ sql: 'SELECT value FROM routing_performance WHERE source=? AND profile=?', args: [source, key] })).rows[0];
        let old; try { old = performanceValue(JSON.parse(String(row?.value))); } catch { /* Corrupt observations are not routing authority. */ }
        const value = nextRoutingPerformance(old, success, now, speed, successAt);
        await tx.execute({ sql: 'INSERT INTO routing_performance(source,profile,value,at) VALUES (?,?,?,?) ON CONFLICT(source,profile) DO UPDATE SET value=excluded.value,at=excluded.at', args: [source, key, JSON.stringify(value), value.at] });
        result.push({ source, profile: key, value });
      }
      if (limitChange) await writeInputLimit(tx, source, limitChange, now);
      if (success) await this.recover(tx, source, Math.min(successAt, now), true);
      await tx.execute({ sql: 'DELETE FROM routing_performance WHERE rowid NOT IN (SELECT rowid FROM routing_performance ORDER BY at DESC LIMIT 500)', args: [] });
      return result;
    }));
  }
  failure(source: string, error: SourceError, seconds: number, adaptive: boolean, now: number, toolProbe = false, admittedAt = now): Promise<RoutingBackoff> {
    if (!identifier.test(source) || !backoffCodes.has(error.code) || !validTime(now) || !validTime(admittedAt) || !Number.isFinite(seconds) || seconds < 0 || seconds > 32 * 86400) return Promise.reject(unsafe());
    return this.run(() => this.transaction(async tx => {
      const row = (await tx.execute({ sql: 'SELECT value FROM routing_backoff WHERE source=?', args: [source] })).rows[0];
      let old; try { old = backoffValue(JSON.parse(String(row?.value))); } catch { /* Discard corrupt advisory state. */ }
      if (error.code !== 'quota') {
        const rows = await tx.execute({ sql: "SELECT value FROM routing_performance WHERE source=? AND profile='all'", args: [source] });
        let recoveredAt = 0;
        for (const row of rows.rows) {
          try { recoveredAt = Math.max(recoveredAt, performanceValue(JSON.parse(String(row.value)))?.lastSuccessAt ?? 0); }
          catch { /* Invalid recovery is not authority. */ }
        }
        if (recoveredAt > now) {
          if (old?.code === 'quota' && old.until > now) return old;
          if (old && Math.max(old.at, toolHold(old)?.at ?? 0) >= recoveredAt) return old;
          // Report no active hold without resurrecting a late pre-recovery failure.
          return { code: error.code, signature: routingFailureSignature(error), streak: 1, at: now, until: now };
        }
      }
      const value = nextRoutingBackoff(old, error, seconds, adaptive, now, toolProbe, admittedAt);
      await tx.execute({ sql: 'INSERT INTO routing_backoff(source,value,at) VALUES (?,?,?) ON CONFLICT(source) DO UPDATE SET value=excluded.value,at=excluded.at', args: [source, backoffRow(value), Math.max(value.at, value.tool?.at ?? 0)] });
      await tx.execute('DELETE FROM routing_backoff WHERE rowid NOT IN (SELECT rowid FROM routing_backoff ORDER BY at DESC LIMIT 100)');
      return value;
    }));
  }
  private async recover(tx: Transaction, source: string, at: number, tools: boolean, verified = false) {
    const row = (await tx.execute({ sql: 'SELECT value FROM routing_backoff WHERE source=?', args: [source] })).rows[0];
    if (!row) return;
    let old; try { old = backoffValue(JSON.parse(String(row.value))); } catch { /* Ignore malformed history. */ }
    if (!old) return;
    const keep = afterRoutingSuccess(old, at, tools ? at : -1, verified);
    if (keep) await tx.execute({ sql: 'UPDATE routing_backoff SET value=?,at=? WHERE source=?', args: [backoffRow(keep), Math.max(keep.at, keep.tool?.at ?? 0), source] });
    else await tx.execute({ sql: 'DELETE FROM routing_backoff WHERE source=?', args: [source] });
  }
  // Clear holds recorded at or before `at` after a reply that started after them (same clock tick included).
  recoverHolds(source: string, at: number, tools: boolean): Promise<void> {
    return this.run(() => this.transaction(tx => this.recover(tx, source, at, tools, true)));
  }
  clear(source: string, at = Date.now(), tools = true): Promise<void> {
    return this.run(() => this.transaction(async tx => {
      await this.recover(tx, source, at, tools, true);
      // Verified recovery lifts degraded performance rows in durable storage too so
      // subsequent writes or restarts do not re-demote a freshly verified route.
      const rows = await tx.execute({ sql: 'SELECT profile,value FROM routing_performance WHERE source=?', args: [source] });
      for (const row of rows.rows) {
        if (typeof row.profile !== 'string' || !profiles.has(row.profile)) continue;
        let perf: RoutingPerformance | undefined;
        try { perf = performanceValue(JSON.parse(String(row.value))); } catch { continue; }
        if (!perf) continue;
        const lifted: RoutingPerformance = {
          bandit: evidence(perf.bandit, at - perf.at),
          at: Math.max(perf.at, at),
          lastSuccessAt: Math.max(perf.lastSuccessAt ?? 0, at)
        };
        await tx.execute({
          sql: 'UPDATE routing_performance SET value=?,at=? WHERE source=? AND profile=?',
          args: [JSON.stringify(lifted), lifted.at, source, row.profile]
        });
      }
    }));
  }
  async flush() { await this.pending.catch(() => {}); }
  close(): Promise<void> { return this.closing ??= (async () => { this.closed = true; await this.flush(); this.client?.close(); this.client = undefined; if (--this.serial.users === 0) localQueues.delete(this.path); })(); }
}
