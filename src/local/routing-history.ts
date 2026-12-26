import { ID_PATTERN, MAX_DATE_MS } from '../validation-constants.js';
import { asRecord } from './plain-object.js';
import { evidence, update, validEvidence, type Evidence, type Speed } from './bandit.js';
import { ensurePrivateDirectory, ensurePrivateSqliteFile, isSqliteBusy } from './private-file.js';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Client, Transaction } from '@libsql/client';
import { applyDiagnosticUsage, emptyDiagnosticUsageCounters, isDiagnosticInteger, sanitizeSafeDiagnosticMetadata } from './diagnostic-types.js';
import { MAX_QUOTA_DELAY_SECONDS } from './quota-timing.js';
import type { CapacityScopeKey, ErrorCode, ModelRequest, SourceError } from './source-contract.js';

// Consecutive identical failures are counted up to this cap. Only sign-in failures bar a route;
// every other failure benches it briefly (MAX_BENCH_SECONDS) and the next real request tests it.
export const RETIRE_AFTER_FAILURES = 5;
export const ROUTING_HISTORY_TTL_MS = 6 * 60 * 60 * 1000;
// Longest bench any failure without an explicit provider quota hint can set.
export const MAX_BENCH_SECONDS = 15 * 60;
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

export type { CapacityScopeKey } from './source-contract.js';
export const isCapacityScopeKey = (value: unknown): value is CapacityScopeKey =>
  typeof value === 'string' && /^(?:allowance:[0-9a-f]{64}(?::[0-9a-f]{64})?|(?:account|ip|provider):[0-9a-f]{64})$/.test(value);
// A configured allowance carries its old route digest as a suffix for mixed-version installs.
export function allowanceKey(key: CapacityScopeKey): CapacityScopeKey | undefined {
  if (key.startsWith('allowance:')) return `allowance:${key.split(':')[1]}`;
}
function quotaIdentities(source: string, key: CapacityScopeKey) {
  const allowance = allowanceKey(key);
  const legacy = allowance && key.split(':')[2];
  return { owner: allowance ? '' : source, scope: allowance ?? key, legacy: legacy ? `account:${legacy}` : null };
}
export interface CapacityUsage {
  attempts: number; passed: number; failed: number; cancelled: number; rateLimited: number;
  inputTokens: number; outputTokens: number; knownInput: number; unknownInput: number; knownOutput: number; unknownOutput: number;
}
export interface CapacityQuota { observedAt: number; resetAt: number }
export interface CapacityScope { source: string; scopeKey: CapacityScopeKey }
export interface CapacityUsageSample {
  at: number; outcome: 'passed' | 'failed' | 'cancelled'; rateLimited?: boolean; scopeKey?: CapacityScopeKey;
  inputTokens?: number; outputTokens?: number;
}
export interface CapacitySnapshot {
  /** Inclusive start of the oldest bucket counted. Boundary buckets may be partial. */
  from: number; until: number;
  /** Recorded history spans this window and its retained buckets were not evicted. */
  complete: boolean;
  providers: Map<string, CapacityUsage>;
  scopedUsage: Map<string, Map<CapacityScopeKey, CapacityUsage>>;
  quota: Map<string, Map<CapacityScopeKey, CapacityQuota>>;
}

export const CAPACITY_BUCKET_MS = 60_000;
export const CAPACITY_USAGE_TTL_MS = 2 * 60 * 60 * 1000;
const capacityUsageLimit = 4096;
export const CAPACITY_QUOTA_LIMIT = 512;
const capacityFields = [
  ['passed', 'passed'], ['failed', 'failed'], ['cancelled', 'cancelled'], ['rateLimited', 'rate_limited'],
  ['inputTokens', 'in_tokens'], ['outputTokens', 'out_tokens'], ['unknownInput', 'unknown_in'], ['unknownOutput', 'unknown_out']
] as const;
const capacityColumns = capacityFields.map(([, column]) => column).join(',');
const safeCounterMax = Number.MAX_SAFE_INTEGER;
const capacityBucket = (at: number) => Math.floor(Math.max(0, at) / CAPACITY_BUCKET_MS) * CAPACITY_BUCKET_MS;
const capacitySchema = `
  CREATE TABLE IF NOT EXISTS routing_capacity_usage (
    bucket INTEGER NOT NULL, source TEXT NOT NULL, scope TEXT NOT NULL,
    ${capacityFields.map(([, column]) => `${column} INTEGER NOT NULL`).join(',')}, PRIMARY KEY(bucket,source,scope)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS routing_capacity_meta (
    id INTEGER PRIMARY KEY CHECK(id=1), firstAt INTEGER NOT NULL, lastAt INTEGER NOT NULL, evictedThrough INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS routing_capacity_quota (
    source TEXT NOT NULL, scope TEXT NOT NULL, observedAt INTEGER NOT NULL, resetAt INTEGER NOT NULL, PRIMARY KEY(source,scope)
  ) WITHOUT ROWID;
`;
const capacityTotals = capacityFields.map(([field, column]) => `min(total(recent.${column}),${safeCounterMax}) AS ${field}`).join(',');
const capacityEmptyTotals = capacityFields.map(() => 'NULL').join(',');
const capacityRead = `
  WITH wanted AS (
    SELECT DISTINCT json_extract(value,'$[0]') AS source, json_extract(value,'$[1]') AS scope,
      json_extract(value,'$[2]') AS owner, json_extract(value,'$[3]') AS quotaScope,
      json_extract(value,'$[4]') AS legacy FROM json_each(?)
  ), recent AS (
    SELECT * FROM routing_capacity_usage WHERE bucket BETWEEN ? AND ?
  )
  SELECT 'usage' AS kind, source, '' AS scope, NULL AS observedAt, NULL AS resetAt, ${capacityTotals},
    NULL AS firstAt, NULL AS lastAt, NULL AS evictedThrough
    FROM recent GROUP BY source
  UNION ALL SELECT 'usage', recent.source, recent.scope, NULL, NULL, ${capacityTotals}, NULL, NULL, NULL
    FROM recent JOIN wanted USING(source,scope) GROUP BY recent.source,recent.scope
  UNION ALL SELECT 'quota', wanted.source, wanted.scope, q.observedAt, q.resetAt, ${capacityEmptyTotals}, NULL, NULL, NULL
    FROM routing_capacity_quota q JOIN wanted ON (
      (q.source=wanted.owner AND q.scope=wanted.quotaScope) OR (q.source=wanted.source AND q.scope=wanted.legacy)
    ) WHERE q.observedAt<=? AND q.resetAt>?
  UNION ALL SELECT 'meta', NULL, NULL, NULL, NULL, ${capacityEmptyTotals}, firstAt, lastAt, evictedThrough FROM routing_capacity_meta
`;

function capacityCounters(row: Record<string, unknown>): CapacityUsage | undefined {
  const { passed, failed, cancelled, rateLimited, inputTokens, outputTokens, unknownInput, unknownOutput } = row;
  if (!isDiagnosticInteger(passed) || !isDiagnosticInteger(failed) || !isDiagnosticInteger(cancelled) || !isDiagnosticInteger(rateLimited)
    || !isDiagnosticInteger(inputTokens) || !isDiagnosticInteger(outputTokens) || !isDiagnosticInteger(unknownInput) || !isDiagnosticInteger(unknownOutput)) return;
  const attempts = Math.min(safeCounterMax, passed + failed + cancelled);
  if (rateLimited > failed || unknownInput > attempts || unknownOutput > attempts) return;
  return { attempts, passed, failed, cancelled, rateLimited, inputTokens, outputTokens, unknownInput, unknownOutput,
    knownInput: attempts - unknownInput, knownOutput: attempts - unknownOutput };
}

function activeCapacityQuota(observedAt: unknown, resetAt: unknown, now: number): CapacityQuota | undefined {
  if (!isDiagnosticInteger(observedAt) || !validTime(observedAt) || !isDiagnosticInteger(resetAt) || !validTime(resetAt)
    || observedAt > now || resetAt <= now || resetAt <= observedAt || resetAt - observedAt > MAX_QUOTA_DELAY_SECONDS * 1000) return;
  return { observedAt, resetAt };
}

function setCapacityScope<T>(map: Map<string, Map<CapacityScopeKey, T>>, source: string, key: CapacityScopeKey, value: T) {
  let scopes = map.get(source);
  if (!scopes) { scopes = new Map(); map.set(source, scopes); }
  scopes.set(key, value);
}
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
const validTime = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_DATE_MS;
const profiles = new Set<string>(['all', ...routingWorkloads]);
const backoffCodes = new Set<ErrorCode>(['quota', 'upstream', 'timeout', 'refused']);
const object = (value: unknown): Record<string, unknown> => asRecord(value) ?? {};
const CONTENTION_RETRY_MS = 2000;
const unsafeMessage = 'Routing history requires bounded private local state';
const unsafe = () => new Error(unsafeMessage);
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
    return Math.min(provider ? MAX_QUOTA_DELAY_SECONDS : MAX_BENCH_SECONDS, hint);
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
export function nextRoutingBackoff(previous: RoutingBackoff | undefined, error: SourceError, seconds: number, adaptive: boolean, at: number, admittedAt = at): RoutingBackoff {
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
    ? Math.min(MAX_BENCH_SECONDS, OVERLOAD_RETRY_BASE_SECONDS * 2 ** (streak - 2))
    : 0;
  const baseDelay = adaptive && !upstreamRetryHint(error) ? Math.min(MAX_BENCH_SECONDS, seconds * 2 ** (streak - 1)) : seconds;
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
  if (value.v !== BACKOFF_VERSION && parsed.code === 'quota') {
    // The merged deadline is a maximum. Only a deadline beyond the quota component
    // proves a separate general hold. A nested tool hold has its own deadline.
    if (parsed.quotaUntil === undefined || parsed.until <= parsed.quotaUntil) return combineHolds(undefined, tool);
    const { quotaUntil: _quotaUntil, ...rest } = parsed;
    const kind = parsed.signature.split(':')[0];
    const independent: RoutingBackoff = { ...rest, code: kind === 'timeout' || kind === 'refused' ? kind : 'upstream' };
    return value.v === 2 ? independent : normalizedBackoff(independent);
  }
  return value.v === 2 || value.v === BACKOFF_VERSION ? parsed : normalizedBackoff(parsed);
}

const BACKOFF_VERSION = 3;
const backoffRow = (value: RoutingBackoff) => JSON.stringify({ ...value, v: BACKOFF_VERSION });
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
    await ensurePrivateDirectory(directory, { create: true, mode: 0, mask: 0o077, message: unsafeMessage });
    const path = resolve(directory, 'routing-history.db');
    await ensurePrivateSqliteFile(path, { maxBytes: 2 * 1024 * 1024, requireSingleLink: true, message: unsafeMessage });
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
      // These tables are additive so older daemons can still open the same private journal.
      await history.contended(client => client.executeMultiple(capacitySchema));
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
        if (!isSqliteBusy(error)) throw error;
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
          if (performance.now() >= deadline || !isSqliteBusy(error)) throw error;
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
  recordCapacityUsage(source: string, sample: CapacityUsageSample, now = Date.now()): Promise<void> {
    const { at, outcome, scopeKey } = sample;
    if (!ID_PATTERN.test(source) || !isDiagnosticInteger(at) || !validTime(at) || !isDiagnosticInteger(now) || !validTime(now) || at > now
      || (scopeKey !== undefined && !isCapacityScopeKey(scopeKey)) || !['passed', 'failed', 'cancelled'].includes(outcome)) return Promise.reject(unsafe());
    const cutoff = capacityBucket(now - CAPACITY_USAGE_TTL_MS);
    const bucket = capacityBucket(at);
    if (bucket < cutoff) return Promise.resolve();
    const tokens = emptyDiagnosticUsageCounters();
    applyDiagnosticUsage(tokens, {
      ...(isDiagnosticInteger(sample.inputTokens) ? { inputTokens: sample.inputTokens } : {}),
      ...(isDiagnosticInteger(sample.outputTokens) ? { outputTokens: sample.outputTokens } : {})
    });
    const counts = {
      ...tokens, passed: Number(outcome === 'passed'), failed: Number(outcome === 'failed'), cancelled: Number(outcome === 'cancelled'),
      rateLimited: Number(outcome === 'failed' && sample.rateLimited === true)
    };
    return this.run(() => this.transaction(async tx => {
      await tx.execute({ sql: 'DELETE FROM routing_capacity_usage WHERE bucket<?', args: [cutoff] });
      await tx.execute({ sql: `INSERT INTO routing_capacity_usage(bucket,source,scope,${capacityColumns})
        VALUES (?,?,?,${capacityFields.map(() => '?').join(',')}) ON CONFLICT(bucket,source,scope) DO UPDATE SET
        ${capacityFields.map(([, column]) => `${column}=min(${column}+excluded.${column},${safeCounterMax})`).join(',')}`,
      args: [bucket, source, scopeKey ?? '', ...capacityFields.map(([field]) => counts[field])] });
      const evicted = (await tx.execute({ sql: `SELECT bucket,source,scope FROM routing_capacity_usage
        ORDER BY bucket DESC,source DESC,scope DESC LIMIT 1 OFFSET ${capacityUsageLimit}`, args: [] })).rows[0];
      if (evicted && isDiagnosticInteger(evicted.bucket) && typeof evicted.source === 'string' && typeof evicted.scope === 'string') {
        await tx.execute({ sql: 'DELETE FROM routing_capacity_usage WHERE (bucket,source,scope)<=(?,?,?)', args: [evicted.bucket, evicted.source, evicted.scope] });
      }
      // Silence can be downtime or idle time. Resume coverage at the first new observation after a gap.
      await tx.execute({ sql: `INSERT INTO routing_capacity_meta(id,firstAt,lastAt,evictedThrough) VALUES (1,?,?,?)
        ON CONFLICT(id) DO UPDATE SET firstAt=CASE WHEN excluded.firstAt>lastAt+${CAPACITY_BUCKET_MS} THEN excluded.firstAt ELSE firstAt END,
        lastAt=max(lastAt,excluded.lastAt),
        evictedThrough=max(evictedThrough,excluded.evictedThrough)`, args: [at, at, evicted?.bucket ?? -1] });
    }));
  }
  recordCapacityQuota(source: string, scopeKey: CapacityScopeKey, sample: CapacityQuota, now = Date.now()): Promise<void> {
    const { observedAt, resetAt } = sample;
    if (!ID_PATTERN.test(source) || !isCapacityScopeKey(scopeKey) || !isDiagnosticInteger(now) || !validTime(now)
      || !isDiagnosticInteger(observedAt) || !validTime(observedAt) || observedAt > now || !isDiagnosticInteger(resetAt) || !validTime(resetAt)
      || resetAt <= observedAt || resetAt - observedAt > MAX_QUOTA_DELAY_SECONDS * 1000) return Promise.reject(unsafe());
    if (resetAt <= now) return Promise.resolve();
    const { owner, scope, legacy } = quotaIdentities(source, scopeKey);
    return this.run(() => this.transaction(async tx => {
      await tx.execute({ sql: 'DELETE FROM routing_capacity_quota WHERE resetAt<=?', args: [now] });
      const write = async (id: string, key: string, required: boolean) => {
        const { count } = (await tx.execute({ sql: 'SELECT count(*) AS count FROM routing_capacity_quota WHERE (source,scope)<>(?,?)', args: [id, key] })).rows[0]!;
        // Prefer the shared hold over an extra compatibility row when space runs out.
        if (Number(count) >= CAPACITY_QUOTA_LIMIT) {
          if (required) throw unsafe();
          return;
        }
        await tx.execute({ sql: `INSERT INTO routing_capacity_quota(source,scope,observedAt,resetAt) VALUES (?,?,?,?)
          ON CONFLICT(source,scope) DO UPDATE SET observedAt=excluded.observedAt,resetAt=excluded.resetAt
          WHERE excluded.resetAt>resetAt OR (excluded.resetAt=resetAt AND excluded.observedAt>observedAt)`,
        args: [id, key, observedAt, resetAt] });
      };
      await write(owner, scope, true);
      if (legacy) await write(source, legacy, false);
    }));
  }
  capacityQuota(source: string, scopeKey: CapacityScopeKey, now = Date.now()): Promise<CapacityQuota | undefined> {
    if (!ID_PATTERN.test(source) || !isCapacityScopeKey(scopeKey) || !isDiagnosticInteger(now) || !validTime(now)) return Promise.reject(unsafe());
    return this.run(async () => {
      const { owner, scope, legacy } = quotaIdentities(source, scopeKey);
      const { rows } = await this.contended(client => client.execute({ sql: `SELECT observedAt,resetAt FROM routing_capacity_quota
        WHERE ((source=? AND scope=?) OR (source=? AND scope=?)) AND observedAt<=? AND resetAt>? ORDER BY resetAt DESC`,
      args: [owner, scope, source, legacy, now, now] }));
      for (const row of rows) {
        const hold = activeCapacityQuota(row.observedAt, row.resetAt, now);
        if (hold) return hold;
      }
    });
  }
  capacitySnapshot(scopes: readonly CapacityScope[] = [], windowMs = CAPACITY_BUCKET_MS, now = Date.now()): Promise<CapacitySnapshot> {
    if (!isDiagnosticInteger(windowMs) || windowMs < 1 || windowMs > CAPACITY_USAGE_TTL_MS || !isDiagnosticInteger(now) || !validTime(now)
      || scopes.length > CAPACITY_QUOTA_LIMIT || scopes.some(({ source, scopeKey }) => !ID_PATTERN.test(source) || !isCapacityScopeKey(scopeKey))) return Promise.reject(unsafe());
    const from = capacityBucket(now - windowMs);
    const wanted = JSON.stringify(scopes.map(({ source, scopeKey }) => {
      const { owner, scope, legacy } = quotaIdentities(source, scopeKey);
      return [source, scopeKey, owner, scope, legacy];
    }));
    return this.run(async () => {
      const result: CapacitySnapshot = { from, until: now, complete: false, providers: new Map(), scopedUsage: new Map(), quota: new Map() };
      const { rows } = await this.contended(client => client.execute({ sql: capacityRead, args: [wanted, from, capacityBucket(now), now, now] }));
      for (const row of rows) {
        const { kind, source, scope, observedAt, resetAt } = row;
        if (kind === 'meta') {
          const { firstAt, lastAt, evictedThrough } = row;
          result.complete = validTime(firstAt) && firstAt <= from && validTime(lastAt) && lastAt >= Math.max(from, now - CAPACITY_BUCKET_MS) && lastAt <= now
            && typeof evictedThrough === 'number' && evictedThrough < from;
          continue;
        }
        if (typeof source !== 'string' || !ID_PATTERN.test(source)) continue;
        if (kind === 'quota') {
          const value = activeCapacityQuota(observedAt, resetAt, now);
          if (value && isCapacityScopeKey(scope) && value.resetAt > (result.quota.get(source)?.get(scope)?.resetAt ?? 0)) {
            setCapacityScope(result.quota, source, scope, value);
          }
        } else if (kind === 'usage') {
          const value = capacityCounters(row);
          if (!value) continue;
          if (scope === '') result.providers.set(source, value);
          else if (isCapacityScopeKey(scope)) setCapacityScope(result.scopedUsage, source, scope, value);
        }
      }
      return result;
    });
  }
  updateInputLimit(source: string, change: InputLimitChange, now = Date.now()) {
    if (!ID_PATTERN.test(source) || change.refusal && (!Number.isSafeInteger(change.refusal.ceiling) || change.refusal.ceiling < -1 || !change.refusal.model)) return Promise.reject(unsafe());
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
        if (typeof row.source === 'string' && ID_PATTERN.test(row.source) && typeof row.ceiling === 'number' && Number.isSafeInteger(row.ceiling)
          && row.ceiling >= -1 && typeof row.revision === 'string' && typeof row.model === 'string' && freshInputLimitAt(row.at, now)) {
          (result.inputLimits ??= []).push({ source: row.source, ceiling: row.ceiling, revision: row.revision, model: row.model, at: row.at });
        }
      }
      for (const row of (await (await this.connection()).execute({ sql: 'SELECT source,profile,value FROM routing_performance WHERE at>=? AND at<=? ORDER BY at DESC LIMIT 500', args: [cutoff, now] })).rows) {
        if (typeof row.source !== 'string' || !ID_PATTERN.test(row.source) || typeof row.profile !== 'string' || !profiles.has(row.profile)) continue;
        let value; try { value = performanceValue(JSON.parse(String(row.value))); } catch { continue; }
        if (value && value.at >= cutoff && value.at <= now) result.performance.push({ source: row.source, profile: row.profile as RoutingProfile, value });
      }
      for (const row of (await (await this.connection()).execute({ sql: 'SELECT source,value FROM routing_backoff ORDER BY at DESC LIMIT 100' })).rows) {
        if (typeof row.source !== 'string' || !ID_PATTERN.test(row.source)) continue;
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
    if (!ID_PATTERN.test(source) || !(routingWorkloads as readonly string[]).includes(profile) || !validTime(now)) return Promise.reject(unsafe());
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
  failure(source: string, error: SourceError, seconds: number, adaptive: boolean, now: number, admittedAt = now): Promise<RoutingBackoff> {
    if (!ID_PATTERN.test(source) || !backoffCodes.has(error.code) || !validTime(now) || !validTime(admittedAt) || !Number.isFinite(seconds) || seconds < 0 || seconds > 32 * 86400) return Promise.reject(unsafe());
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
      const value = nextRoutingBackoff(old, error, seconds, adaptive, now, admittedAt);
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
