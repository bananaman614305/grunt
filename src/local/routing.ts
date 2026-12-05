import { drawPosterior, type Prior } from './bandit.js';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { realpath } from 'node:fs/promises';
import { setImmediate as metadataTurn } from 'node:timers/promises';
import { taskTurns } from './harness.js';
import { requestRefusal, RequestError, SourceError, PoolExhaustedError, answeredBy, bridgedTools, canReplay, estimatedInputTokens, estimatedRequestBytes, needsFunctionTools, toolRouteBlockReason, NO_TOOL_SOURCE } from './source-contract.js';
import type { Completion, ErrorCode, ModelRequest, RouteSkip, SlowUpstreamPolicy, Source } from './source-contract.js';
import { withRoutingAttemptProgress, withStreamTextGate } from './attempt-context.js';
import { textOnlyImageHistory } from './image-input.js';
import { TRANSIENT_RETRY_WINDOW_SECONDS } from './quota-policy.js';
import { formatResetCountdown } from './provider-error.js';
import type { Adapter, Registry } from '../registry.js';
import { bundledModels, isDeclarativeAdapter, isDeclarativeAppAdapter, isRegistryRetired, knownAdapters, scoutRetired, TIER_TOTALS } from '../registry.js';
import { SourceStatus } from './source-status.js';
import type { LocalLimit } from './source-status.js';
import { ModelEvidence, routeLanes, TRIAL_SHARE, type RouteLanes } from './live-admission.js';
import { dispatchLane, findModelRecord, type DispatchLane, type LaneContext } from '../model-gate.js';
import { SourceAvailability } from './source-availability.js';
import { currentDiagnosticContext, observeRequestPhase, withDiagnosticContext } from './diagnostic-types.js';
import type { DiagnosticEvent } from './diagnostic-types.js';
import { badToolReply, MAX_BENCH_SECONDS, RETIRE_AFTER_FAILURES, quotaHintSeconds, activeRoutingWorkload, toolHold, generalHold, recoveryDeadline, sizeRefusal, localRequestRefusal, currentRoutingWorkload, slowUpstreamFailure, upstreamRetryHint, withRoutingWorkload } from './routing-history.js';
import type { RoutingWorkload } from './routing-history.js';

const exec = promisify(execFile);
const DEFAULT_FAILURE_COOLDOWN_SECONDS = MAX_BENCH_SECONDS;
const DEFAULT_SLOW_UPSTREAM = { baseSeconds: 60, maxSeconds: MAX_BENCH_SECONDS };
const BAD_SAMPLE_COOLDOWN_SECONDS = 30;
// Only a real request benches a route, never for longer than MAX_BENCH_SECONDS unless the provider
// sent an explicit quota hint, and any success clears the bench (docs/router.md).
export { RETIRE_AFTER_FAILURES, MAX_BENCH_SECONDS } from './routing-history.js';
export { scoutRetired } from '../registry.js';
// Recommend active routes by registry weight.
export function recommendedAdapters(registry: Registry, now = Date.now()) {
  return registry.adapters.filter(adapter => !scoutRetired(adapter, now))
    .sort((a, b) => b.weight - a.weight);
}

// A first draw whose ready sources are all busy waits at most this long for the admission checks of sources that
// may be idle (a fallback waits for them as long as they run). Probes take 0.1 to 2.5 s; each is bounded at 5 s.
export const FIRST_DRAW_IDLE_WAIT_MS = 3000;
// Total wall-clock budget for cold admission probes when zero sources are immediately eligible.
// Prevents a dead or exhausted pool from stalling for tens of seconds before failing fast.
export const COLD_POOL_PROBE_BUDGET_MS = 6000;
// Brief settlement grace window when a cold/fallback probe returns first while
// higher-ranked peer probes in the same batch are still running.
export const COLD_PROBE_SETTLE_MS = 350;
export const HEDGE_AFTER_MS = 10000;
export const MAX_FAILED_ATTEMPT_BUDGET_MS = 45000;
export const SESSION_IDLE_TTL_MS = 30 * 60 * 1000;
const DEGRADED_HEALTH_RANK = 1.5;
// How long a route's missing lane model keeps it out of that lane (model gate).
const LANE_MISS_MS = 60_000;
// Draw weight multipliers. A degraded route keeps a small share of traffic next to healthy peers, and an
// emulated-tool route a reduced share next to open native tool routes, so each can show it recovered.
export const DEGRADED_SHARE = 0.1;
export const EMULATED_TOOLS_SHARE = 0.25;
const compareRouteQuality = (a: Candidate, b: Candidate) =>
  a.healthRank - b.healthRank || b.weight - a.weight;
const backupUnavailable = Symbol('backup eligibility changed');
// An admission check denied the route for a reason only a real request can confirm (a quota or allowance
// read, a refused or failed metadata call). Missing setup or sign-in still keeps the route out.
const metadataOnlyDenial = (code: ErrorCode | undefined, cause: string | undefined) =>
  code !== 'logged_out' && code !== 'not_installed' && cause !== undefined && cause !== 'unconfigured' && cause !== 'auth_invalid';
const recoveryBudgetFailures = new WeakSet<SourceError>();

interface SkipCounts { limited: number; unconfigured: number; errored: number; local: number; localReason?: LocalLimit }
export interface RoutingOptions { fleetPrior?: (id: string) => Prior | undefined; fleetWeight?: (id: string, tools: boolean) => number; hedgeAfterMs?: number; failedAttemptBudgetMs?: number; coldProbeBudgetMs?: number; sessionIdleTtlMs?: number; scheduleRecovery?: (id: string, at: number) => void; registry: () => Registry; localOptIns?: ReadonlySet<string>; unrouted?: ReadonlySet<string>; random?: () => number; now?: () => number; pending?: ReadonlySet<string>; disabled?: ReadonlySet<string>; observation?: SourceStatus; attempt?: (source: Source, request: ModelRequest, signal: AbortSignal) => Promise<Completion>; observe?: (source: string, reason: NonNullable<DiagnosticEvent['reason']>, skipped?: boolean) => void; observeEligible?: (source: string, at: number) => void; dropped?: (source: string) => void }
interface Task {
  source?: string; lane?: DispatchLane | undefined; original: string; output: string; checkpoint?: string; switched: boolean; busy: boolean;
  lastUsedAt: number;
}
// metadataDenied: an admission read said no and the route has not answered a real request since its last real
// failure. Such a route stays in the draw with a small share instead of being skipped.
interface Candidate { source: Source; adapter: Adapter; weight: number; healthRank: number; metadataDenied?: boolean }
export class StickyRouter {
  private tasks = new Map<string, Task>();
  private barFailures = new Map<string, ErrorCode>();
  // The current streak of identical sign-in failures (logged_out or not_installed) per route. Any other outcome
  // resets it. The RETIRE_AFTER_FAILURES-th bars the route until a health check or a successful routed request.
  private authFailures = new Map<string, { code: ErrorCode; count: number }>();
  private observation: SourceStatus;
  private availability: SourceAvailability;
  private shutdown = new AbortController();
  constructor(private sources: Source[], private options: RoutingOptions) {
    this.observation = options.observation ?? new SourceStatus(sources.map(source => source.id), options.now);
    this.availability = new SourceAvailability(this.observation);
    const startedAt = this.now();
    for (const source of sources) if (options.pending?.has(source.id)) this.pendingWorkSince.set(source.id, startedAt);
  }
  private now() { return (this.options.now ?? Date.now)(); }
  // Degraded routes currently running their single bounded half-open recovery trial.
  private degradedTrials = new Set<string>();
  private healthRank(id: string, workload: RoutingWorkload): number {
    const health = this.observation.routeHealth(id, workload);
    if (health.state !== 'degraded') return 0;
    if (health.trialDue && !this.degradedTrials.has(id) && !this.observation.isBusy(id)) return 0;
    return DEGRADED_HEALTH_RANK;
  }
  private claimDegradedTrial(id: string, workload: RoutingWorkload): () => void {
    const health = this.observation.routeHealth(id, workload);
    if (health.state !== 'degraded' || !health.trialDue || this.degradedTrials.has(id)) return () => {};
    this.degradedTrials.add(id);
    return () => { this.degradedTrials.delete(id); };
  }
  // Tracks when a route was first observed pending setup so the
  // transient 429 exception stays bounded to TRANSIENT_RETRY_WINDOW_SECONDS instead of spinning indefinitely.
  private pendingWorkSince = new Map<string, number>();
  private pendingWithinWindow(id: string) {
    const now = this.now();
    let since = this.pendingWorkSince.get(id);
    if (since === undefined) {
      since = now;
      this.pendingWorkSince.set(id, since);
    }
    const remainingMs = TRANSIENT_RETRY_WINDOW_SECONDS * 1000 - (now - since);
    return remainingMs > 0 ? Math.ceil(remainingMs / 1000) : 0;
  }
  // Sources a task has drawn and not yet finished with. A draw claims its source in the same tick, before
  // any await (handoff) and for the whole attempt, so concurrent new tasks see it as busy and spread out.
  private reservations = new Map<string, number>();
  // True while a request is active on the source or another selection holds it. `own` discounts the
  // caller's own reservation.
  busy(id: string, own = 0) { return this.observation.isBusy(id) || (this.reservations.get(id) ?? 0) > own; }
  private reserve(id: string): () => void {
    this.reservations.set(id, (this.reservations.get(id) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.reservations.get(id) ?? 1) - 1;
      if (left > 0) this.reservations.set(id, left); else this.reservations.delete(id);
    };
  }
  private applicableTool(id: string) {
    return activeRoutingWorkload()?.endsWith('-text') ? undefined : toolHold(this.observation.routingBackoff(id));
  }
  // Failure streaks never retire a route. Only a recent provider refusal of the account (at most 15
  // minutes old, see provider-refusal.ts) keeps it out of automatic routing.
  retired(id: string) {
    return this.sources.find(source => source.id === id)?.accountRefused?.() === true;
  }
  // When a refusal bench ends without a success clearing it, one automatic request tests the route
  // and the rest wait until it settles. Named requests and other benches (overload, timeouts) are not gated.
  private trials = new Set<string>();
  private dueTrial(id: string) {
    const now = this.now();
    const general = generalHold(this.observation.routingBackoff(id));
    if (general?.code === 'refused' && general.until <= now) return true;
    // A refused routed request leaves a refusal record rather than a hold; its deadline gates recovery the same way.
    const refusal = this.sources.find(source => source.id === id)?.refusalDeadline?.();
    return refusal !== undefined && refusal <= now;
  }
  trialBusy(id: string) { return this.trials.has(id) && this.dueTrial(id); }
  // Claim the single recovery request synchronously, right before dispatch. Returns its release.
  claimTrial(id: string): () => void {
    if (!this.dueTrial(id) || this.trials.has(id)) return () => {};
    this.trials.add(id);
    if (!this.pendingWorkSince.has(id)) this.pendingWorkSince.set(id, this.now());
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.trials.delete(id);
      if (!this.options.pending?.has(id)) this.pendingWorkSince.delete(id);
    };
  }
  needsHealthCheck(id: string) { return this.barFailures.has(id); }
  healthy(id: string) { this.barFailures.delete(id); this.authFailures.delete(id); }
  // A routed request answered: sign-in works again.
  succeeded(id: string) { this.healthy(id); }
  nextRecoveryAt(id: string) {
    const hold = this.observation.routingBackoff(id);
    return hold && recoveryDeadline(hold);
  }
  private scheduleRecovery(id: string) {
    const next = this.nextRecoveryAt(id);
    if (next !== undefined) this.options.scheduleRecovery?.(id, next);
  }
  needsToolProbe(id: string) {
    const tool = toolHold(this.observation.routingBackoff(id));
    return tool !== undefined && tool.until <= this.now() || this.observation.hasToolAnomaly(id);
  }
  verified(id: string, provedTools = false) {
    this.barFailures.delete(id);
    this.authFailures.delete(id);
    this.observation.clearRoutingBackoff(id, provedTools);
    this.scheduleRecovery(id);
  }
  cooldown(id: string, _clearRecovered = true) {
    const bar = this.barFailures.get(id);
    if (bar) return { until: Infinity, code: bar };
    const general = generalHold(this.observation.routingBackoff(id));
    const tool = this.applicableTool(id);
    const until = Math.max(general?.until ?? 0, tool?.until ?? 0);
    if (general?.code === 'quota' && general.until >= until) return { until: general.until, code: 'quota' as const };
    if (general && general.until >= (tool?.until ?? 0)) return { until: general.until, code: general.code };
    if (tool) return { until: tool.until, code: 'upstream' as const };
  }
  private benched(id: string) { return this.retired(id) || (this.cooldown(id)?.until ?? 0) > this.now(); }
  // Consecutive slow upstream failures per source (SlowUpstreamPolicy). A success since the last one resets the
  // count; a failure inside the cooldown it earned (a parallel straggler) is the same episode and does not escalate.
  private slow = new Map<string, { count: number; at: number; until: number }>();
  private slowUpstreamSeconds(id: string, policy: SlowUpstreamPolicy, admittedAt = this.now()) {
    const at = this.now(), previous = this.slow.get(id);
    const fresh = !previous || (this.observation.routingRecoveryAt(id) ?? 0) > previous.at;
    if (previous && !fresh && Math.min(at, admittedAt) < previous.until) return Math.max(1, Math.ceil((previous.until - at) / 1000));
    const count = fresh ? 1 : previous.count + 1;
    const seconds = Math.min(policy.maxSeconds, policy.baseSeconds * 2 ** Math.min(count - 1, 20));
    this.slow.set(id, { count, at, until: at + seconds * 1000 });
    return seconds;
  }
  async recordFailure(id: string, failure: SourceError, toolProbe = false, admittedAt = this.now()) {
    if (!this.registered(id) || failure.code === 'cancelled') return;
    // Our own bug or the request's shape, never provider health: no retirement count, no cooldown.
    if (localRequestRefusal(failure)) return;
    // Any other provider outcome, a refusal included, ends a sign-in streak.
    if (failure.code !== 'logged_out' && failure.code !== 'not_installed') this.authFailures.delete(id);
    if (this.sources.find(source => source.id === id)?.accountRefused?.()) return;
    const wasBenched = this.benched(id);
    if (failure.code === 'quota') {
      const seconds = quotaHintSeconds(failure);
      if (!seconds) return;
      await this.observation.failureBackoff(id, failure, seconds, false, toolProbe, admittedAt);
    }
    else if (failure.code === 'logged_out' || failure.code === 'not_installed') {
      const previous = this.authFailures.get(id);
      const count = previous?.code === failure.code ? previous.count + 1 : 1;
      this.authFailures.set(id, { code: failure.code, count });
      if (count >= RETIRE_AFTER_FAILURES) this.barFailures.set(id, failure.code);
    }
    else {
      const status = failure.diagnostics?.httpStatus, retry = failure.retryAfter;
      const hasUpstreamHint = upstreamRetryHint(failure);
      // A reply that arrived but held an invalid function call is a bad
      // sample, not an outage; bench the source only briefly.
      const emptyToolReply = badToolReply(failure) && failure.diagnostics?.failureReason !== 'response_tools'
        && (toolProbe || activeRoutingWorkload()?.endsWith('-tools'));
      const holdFailure = emptyToolReply ? new SourceError('upstream', failure.message, retry, undefined,
        { ...failure.diagnostics, failureReason: 'response_tools' }) : failure;
      const badSample = holdFailure.code === 'upstream' && status === 200 && holdFailure.diagnostics?.failureReason === 'response_tools';
      const configured = hasUpstreamHint || badSample || !slowUpstreamFailure(failure) ? undefined : this.sources.find(source => source.id === id)?.slowUpstream ?? DEFAULT_SLOW_UPSTREAM;
      const policy = configured && { baseSeconds: Math.min(configured.baseSeconds, MAX_BENCH_SECONDS), maxSeconds: Math.min(configured.maxSeconds, MAX_BENCH_SECONDS) };
      const seconds = hasUpstreamHint ? Math.min(MAX_BENCH_SECONDS, Math.max(1, retry ?? 1))
        : badSample ? BAD_SAMPLE_COOLDOWN_SECONDS : policy ? this.slowUpstreamSeconds(id, policy, admittedAt) : DEFAULT_FAILURE_COOLDOWN_SECONDS;
      // The policy already scales its own delay across consecutive slow failures of any kind.
      await this.observation.failureBackoff(id, holdFailure, seconds, !hasUpstreamHint && !policy, toolProbe, admittedAt);
    }
    this.scheduleRecovery(id);
    if (!wasBenched && this.benched(id)) try { this.options.dropped?.(id); } catch { /* Signup triggers cannot change routing. */ }
  }

  auditAdapters() {
    return this.options.registry().adapters.map(({ id, tier, status, expires }) => ({ id, tier, status, expires }));
  }
  adapter(id: string): Adapter | undefined {
    return this.options.registry().adapters.find(adapter => adapter.id === id);
  }
  registered(id: string) {
    if (knownAdapters.has(id) || this.options.localOptIns?.has(id)) return true;
    const adapter = this.options.registry().adapters.find(item => item.id === id);
    return isDeclarativeAdapter(adapter) || isDeclarativeAppAdapter(adapter);
  }
  listed(id: string) { return this.registered(id) && this.options.registry().adapters.some(a => a.id === id && !scoutRetired(a, this.now())); }
  // Live outcomes of automatic dispatches, by route and served model (live-admission.ts).
  readonly modelEvidence = new ModelEvidence(() => this.now());
  // A route whose live catalog had no model in a lane is not offered that lane
  // again until this passes; a success in the lane clears it.
  private laneMisses = new Map<string, number>();
  // Model gate lanes of every configured route and model.
  lanes(): Map<string, RouteLanes> {
    const lanes = routeLanes(this.sources.map(source => source.id), this.options.registry(), this.modelEvidence);
    const now = this.now();
    for (const [key, until] of this.laneMisses) {
      if (until <= now) { this.laneMisses.delete(key); continue; }
      const [id, lane] = key.split('\n') as [string, DispatchLane];
      const entry = lanes.get(id);
      if (entry) entry[lane] = false;
    }
    return lanes;
  }
  // Runs one automatic dispatch so the source can choose only models in its lane,
  // and charges the outcome to the model the provider was asked for.
  private async dispatchInLane(id: string, lane: DispatchLane, lanes: Map<string, RouteLanes>, dispatch: () => Promise<Completion>) {
    const models = lanes.get(id)?.models ?? [];
    const known = (model: string | undefined) => model !== undefined && models.some(entry => entry.model === model) ? model : undefined;
    let requested: string | undefined, verified: string | undefined;
    const context: LaneContext = {
      lane, laneOf: (route, model) => lanes.get(route)?.models.find(entry => entry.model === model)?.lane,
      // A pool that rotates records each model it asks; the outcome belongs to the last one.
      // A new provider request starts a new identity: an earlier verification belongs to an earlier model.
      dispatched: model => { requested = model; verified = undefined; },
      served: model => { verified = model; }
    };
    // An adapter can verify the wire name of the model that answered (Perch reports
    // deepseek/deepseek-v4.1-flash for its deepseek-flash-starter). Map it to the
    // configured model in this lane that names the same record.
    const records = this.options.registry().modelFamilies ?? bundledModels;
    const configured = (wire: string | undefined) => {
      if (wire === undefined) return undefined;
      const exact = known(wire);
      if (exact) return exact;
      const record = findModelRecord(wire, records);
      const matches = record ? models.filter(entry => entry.lane === lane && findModelRecord(entry.model, records) === record) : [];
      return matches.length === 1 ? matches[0]!.model : undefined;
    };
    const key = `${id}\n${lane}`;
    try {
      const result = await dispatchLane.run(context, dispatch);
      const model = configured(verified) ?? known(requested) ?? configured(result.servedModel);
      if (model) this.modelEvidence.record(id, model, true);
      this.laneMisses.delete(key);
      return result;
    } catch (error) {
      const failure = error instanceof SourceError ? error : undefined;
      if (failure?.diagnostics?.failureReason === 'request_model') this.laneMisses.set(key, this.now() + LANE_MISS_MS);
      // Only a model the provider was asked for can fail the request, and only with
      // a provider outcome; preflight, account and catalog failures are charged to none.
      const providerFailure = failure && (failure.code === 'upstream' || failure.code === 'timeout') && !localRequestRefusal(failure);
      const model = known(requested);
      if (model && failure && providerFailure) {
        this.modelEvidence.record(id, model, false, failure.diagnostics?.failureReason === 'response_tools' || badToolReply(failure));
      }
      throw error;
    }
  }
  isCandidate(id: string) { return this.options.registry().candidates?.some(candidate => candidate.id === id) === true; }
  offerRetired(id: string) { return isRegistryRetired(this.options.registry(), id, this.now()); }
  supportsInput(id: string, imageInput = false) {
    return this.registered(id) && this.options.registry().adapters.some(adapter => adapter.id === id && adapter.modalities.includes('text') && (!imageInput || adapter.modalities.includes('image')));
  }
  // An adapter that lists image input in the current registry, whatever its state right now.
  private imageListed(id: string) {
    return this.registered(id) && this.options.registry().adapters.some(adapter => adapter.id === id && adapter.modalities.includes('text') && adapter.modalities.includes('image') && !scoutRetired(adapter, this.now()));
  }
  private async git(cwd: string, args: string[], signal: AbortSignal) {
    return (await exec('git', ['-C', cwd, ...args], { signal, timeout: 10000, maxBuffer: 1024 * 1024 })).stdout.trim();
  }
  private async createTask(request: ModelRequest, signal: AbortSignal): Promise<Task> {
    const task: Task = { original: taskTurns(request).at(-1) ?? '', output: '', switched: false, busy: false, lastUsedAt: this.now() };
    try { task.checkpoint = await this.git(request.cwd, ['stash', 'create'], signal) || await this.git(request.cwd, ['rev-parse', 'HEAD'], signal); }
    catch { /* Non-git and unborn directories use prompt/output handoff only. */ }
    return task;
  }
  private pruneExpiredTasks(now: number, ttlMs: number) {
    for (const [taskKey, entry] of this.tasks) {
      if (!entry.busy && now - entry.lastUsedAt > ttlMs) this.tasks.delete(taskKey);
    }
  }
  private async handoff(cwd: string, task: Task, signal: AbortSignal) {
    let work = '';
    if (task.checkpoint) {
      try {
        const status = await this.git(cwd, ['status', '--short'], signal);
        const diff = await this.git(cwd, ['diff', task.checkpoint, '--'], signal);
        work = `\nWorking tree status:\n${status}\nChanges since task start:\n${diff}\n`;
      } catch { work = '\nWorking tree snapshot unavailable. Inspect the current files before continuing.\n'; }
    }
    return `Original task:\n${task.original}\n${work}\nPrevious adapter output (last 4 KB):\n${Buffer.from(task.output).subarray(-4096).toString('utf8')}\nContinue this task from the current state. Do not restart.`;
  }
  private exhausted(
    toolsRequired: boolean,
    retryTimes: number[],
    refused = 0,
    transient = true,
    pendingWait?: number,
    counts: SkipCounts = { limited: 0, unconfigured: 0, errored: 0, local: 0 },
    sizeRefused = 0,
    requestRefusedRoutes: readonly string[] = []
  ) {
    const now = this.now();
    const next = Math.min(...retryTimes);
    const immediate = Number.isFinite(next) && next <= now;
    const seconds = Number.isFinite(next) && next > now ? Math.ceil((next - now) / 1000) : undefined;
    const shortRetry = immediate || (seconds !== undefined && seconds <= TRANSIENT_RETRY_WINDOW_SECONDS);
    const shortPending = pendingWait !== undefined && pendingWait > 0;
    const shortTransient = shortRetry || shortPending;
    const transientRetryAfter = shortRetry
      ? seconds
      : shortPending
        ? Math.min(seconds ?? pendingWait, pendingWait, TRANSIENT_RETRY_WINDOW_SECONDS)
        : undefined;
    const refusedRoutesOption = requestRefusedRoutes.length ? { requestRefusedRoutes } : {};
    // Every waiting route is held by Grunt's own pacing or busy guard: say so, with that reason, instead of quota or setup.
    const localOnly = counts.local > 0 && !counts.limited && !counts.errored && !counts.unconfigured && !(pendingWait && pendingWait > 0);
    const localOption = localOnly && counts.localReason ? { diagnostics: { failureReason: counts.localReason } } : {};
    const localMessage = `Every eligible ${toolsRequired ? 'tool-capable ' : ''}adapter is paced or busy in Grunt (a local limit, not provider quota); retry after the wait`;
    // Sources that refused the request's own shape never contacted a provider and are not rate limited. Say
    // so, and when nothing is merely waiting (cooling, limited, busy, pending, failed this call), answer as an
    // invalid request rather than a quota wait. Any transient source keeps the retryable error.
    if (refused) {
      const detail = `${refused} adapter${refused === 1 ? '' : 's'} refused this conversation's tool definitions or tool history locally, before any provider was contacted`;
      const retryAfter = shortTransient ? transientRetryAfter : seconds;
      return !transient
        ? new RequestError(`${detail}, and no other tool-capable adapter is available; this request cannot be served as sent`)
        : new PoolExhaustedError(`${detail}; the other tool-capable adapters are cooling down or limited; retry after the reset`, {
          terminal: !shortTransient,
          ...refusedRoutesOption,
          ...(retryAfter === undefined ? {} : { retryAfter })
        });
    }
    if (sizeRefused) {
      const detail = `${sizeRefused} adapter${sizeRefused === 1 ? '' : 's'} skipped or refused this prompt because it exceeds the route context or size limit`;
      const retryAfter = shortTransient ? transientRetryAfter : seconds;
      return !transient
        ? new RequestError(`${detail}, and no other eligible adapter is available; shorten the prompt or continue in a new conversation`)
        : new PoolExhaustedError(`${detail}; the other eligible adapters are cooling down or limited; retry after the reset`, {
          terminal: !shortTransient,
          ...refusedRoutesOption,
          ...(retryAfter === undefined ? {} : { retryAfter })
        });
    }
    if (!shortTransient) {
      const reasons: string[] = [];
      if (counts.limited) reasons.push(`${counts.limited} quota-limited${seconds !== undefined ? ` (earliest reset in ${formatResetCountdown(seconds)})` : ''}`);
      if (counts.errored) reasons.push(`${counts.errored} errored or barred`);
      if (counts.unconfigured) reasons.push(`${counts.unconfigured} unconfigured`);
      if (counts.local) reasons.push(`${counts.local} paced or busy locally in Grunt`);
      const summary = reasons.length ? ` (${reasons.join(', ')})` : '';
      const message = localOnly ? `${localMessage}${summary}.`
        : toolsRequired
        ? `Grunt pool globally exhausted: ${NO_TOOL_SOURCE}${summary}.`
        : `Grunt pool globally exhausted: No eligible adapter can serve right now${summary}. Run usegrunt status or usegrunt setup.`;
      return new PoolExhaustedError(message, {
        terminal: true,
        ...refusedRoutesOption,
        ...localOption,
        ...(seconds === undefined ? {} : { retryAfter: seconds })
      });
    }
    return new PoolExhaustedError(
      localOnly ? localMessage
        : toolsRequired ? NO_TOOL_SOURCE
        : 'No eligible adapter is available; finish setup or retry after quota resets',
      {
        terminal: false,
        ...refusedRoutesOption,
        ...localOption,
        ...(transientRetryAfter === undefined ? {} : { retryAfter: transientRetryAfter })
      }
    );
  }
  private raceAttempts(primary: Source, signal: AbortSignal, backup: () => Source | undefined,
    run: (source: Source, signal: AbortSignal, markAdmitted: () => void) => Promise<Completion>, bind: (source: Source) => void,
    releasePrimary: () => void, fail: (source: Source, failure: SourceError, admittedAt: number) => Promise<void>, hedge: boolean,
    budget?: { remainingMs: number; totalMs: number; attemptedCount: () => number }) {
    const activeBudget = budget && Number.isFinite(budget.remainingMs) && budget.remainingMs > 0 ? budget : undefined;
    if (!hedge && !activeBudget) {
      let admittedAt = this.now();
      return run(primary, signal, () => { admittedAt = this.now(); }).catch(async error => {
        signal.throwIfAborted();
        const failure = error instanceof SourceError ? error : new SourceError('upstream', 'Adapter request failed');
        await fail(primary, failure, admittedAt);
        throw failure;
      });
    }
    return new Promise<Completion>((resolve, reject) => {
      const active = new Map<Source, { controller: AbortController; release: () => void; admittedAt: number }>();
      let winner: Source | undefined;
      let replayBarrier: SourceError | undefined;
      let done = false;
      let budgetExpired = false;
      let hedgeTimer: NodeJS.Timeout | undefined;
      let budgetTimer: NodeJS.Timeout | undefined;
      const stop = (source: Source, reason?: unknown) => {
        const attempt = active.get(source);
        active.delete(source);
        attempt?.controller.abort(reason ?? (signal.aborted ? signal.reason : new SourceError('cancelled', 'Another route answered')));
        attempt?.release();
      };
      const finish = () => {
        done = true;
        clearTimeout(hedgeTimer);
        clearTimeout(budgetTimer);
        signal.removeEventListener('abort', abort);
        for (const source of active.keys()) stop(source);
      };
      const abort = () => { finish(); reject(signal.reason); };
      const launch = async (source: Source, release: () => void) => {
        const controller = new AbortController();
        const entry = { controller, release, admittedAt: this.now() };
        active.set(source, entry);
        const canCommit = () => !done && !budgetExpired && !controller.signal.aborted && active.has(source) && (!winner || winner === source);
        const commit = () => {
          if (!canCommit()) return false;
          if (!winner) {
            winner = source;
            clearTimeout(hedgeTimer);
            clearTimeout(budgetTimer);
            bind(source);
            for (const other of active.keys()) if (other !== source) stop(other);
          }
          return winner === source;
        };
        const progress = () => {
          clearTimeout(hedgeTimer);
        };
        try {
          const result = await withRoutingAttemptProgress({ commit, progress }, () => withStreamTextGate({ allow: canCommit, commit }, () => run(source, controller.signal, () => { entry.admittedAt = this.now(); })));
          if (commit()) { active.delete(source); resolve(result); finish(); }
        } catch (error) {
          if (done || budgetExpired || controller.signal.aborted) return;
          const failure = error === backupUnavailable ? new SourceError('cancelled', 'Backup eligibility changed') : error instanceof SourceError ? error : new SourceError('upstream', 'Adapter request failed');
          clearTimeout(hedgeTimer);
          active.delete(source);
          release();
          // An already dispatched sibling can finish. Keep an unsafe error to
          // prevent a new dispatch if both attempts ultimately fail.
          if (error !== backupUnavailable && !canReplay(failure)) replayBarrier ??= failure;
          const terminal = !!winner || !active.size;
          if (terminal) finish();
          try { await fail(source, failure, entry.admittedAt); }
          catch (storageError) { finish(); reject(storageError); return; }
          if (terminal) reject(replayBarrier ?? failure);
        } finally { release(); }
      };
      signal.addEventListener('abort', abort, { once: true });
      if (hedge) {
        hedgeTimer = setTimeout(() => {
          try {
            const source = backup();
            if (source) void launch(source, this.reserve(source.id));
          } catch { /* An unavailable backup leaves the primary running. */ }
        }, this.options.hedgeAfterMs ?? HEDGE_AFTER_MS);
      }
      if (activeBudget) {
        budgetTimer = setTimeout(() => {
          if (done || winner) return;
          budgetExpired = true;
          done = true;
          clearTimeout(hedgeTimer);
          clearTimeout(budgetTimer);
          signal.removeEventListener('abort', abort);
          const count = Math.max(1, activeBudget.attemptedCount());
          const budgetError = new SourceError(
            'timeout',
            `Failed-attempt recovery budget (${Math.max(1, Math.round(activeBudget.totalMs / 1000))}s) exhausted after ${count} route${count === 1 ? '' : 's'}`,
            undefined,
            undefined,
            { failureReason: 'deadline' }
          );
          budgetError.replay = 'safe';
          recoveryBudgetFailures.add(budgetError);
          const stalled = [...active.entries()];
          for (const [src] of stalled) stop(src, budgetError);
          void Promise.allSettled(stalled.map(([src, entry]) => {
            const sourceTimeout = new SourceError('timeout', `${src.id} exceeded remaining recovery budget`, undefined, undefined, { failureReason: 'deadline' });
            sourceTimeout.replay = 'safe';
            return fail(src, sourceTimeout, entry.admittedAt);
          })).finally(() => reject(replayBarrier ?? budgetError));
        }, activeBudget.remainingMs);
      }
      void launch(primary, releasePrimary);
    });
  }
  async complete(request: ModelRequest, signal: AbortSignal, fallback?: (reason: SourceError, signal: AbortSignal) => Promise<Completion>, skipped = new Map<string, RouteSkip>()): Promise<Completion> {
    return withRoutingWorkload(currentRoutingWorkload(request), () => this.route(request, signal, fallback, skipped));
  }
  private async route(request: ModelRequest, signal: AbortSignal, fallback: ((reason: SourceError, signal: AbortSignal) => Promise<Completion>) | undefined, skipped: Map<string, RouteSkip>): Promise<Completion> {
    signal = AbortSignal.any([signal, this.shutdown.signal]);
    signal.throwIfAborted();
    await this.observation.refreshRoutingHistory();
    signal.throwIfAborted();
    const workload = currentRoutingWorkload(request);
    const cwd = await realpath(request.cwd);
    const ttlMs = this.options.sessionIdleTtlMs ?? SESSION_IDLE_TTL_MS;
    const sessionId = typeof request.sessionId === 'string' && request.sessionId.trim() ? request.sessionId.trim() : undefined;
    // An explicit source selection cannot inherit an automatic binding with the
    // same session or conversation anchor (or another explicitly selected source's continuation).
    const explicit = this.sources.some(source => source.id === request.model);
    const firstTurn = request.conversationAnchor ?? taskTurns(request)[0] ?? '';
    const key = createHash('sha256').update(JSON.stringify(
      sessionId !== undefined
        ? ['session', cwd, sessionId, request.publicContext ?? false, explicit ? request.model : null]
        : ['conversation', cwd, firstTurn, request.publicContext ?? false, explicit ? request.model : null]
    )).digest('hex');
    const startedNow = this.now();
    this.pruneExpiredTasks(startedNow, ttlMs);
    let task = this.tasks.get(key);
    if (!task) {
      // Reserve the task before asynchronous checkpoint creation to avoid two bindings.
      task = { original: '', output: '', switched: false, busy: true, lastUsedAt: startedNow };
      this.tasks.set(key, task);
      Object.assign(task, await this.createTask({ ...request, cwd }, signal), { busy: true, lastUsedAt: this.now() });
    } else {
      if (task.busy) throw new SourceError('upstream', 'A request for this task is already running; retry when it finishes');
      task.busy = true;
      task.lastUsedAt = startedNow;
      const latestTurn = taskTurns(request).at(-1);
      if (latestTurn) task.original = latestTurn;
    }
    // A turn bound to a source without function-tool support switches (with handoff)
    // when the client attaches tools, unless the caller named that source explicitly.
    const toolsRequired = needsFunctionTools(request) && !explicit;
    const textRequest = textOnlyImageHistory(request);
    const imageRequired = textRequest === undefined;
    const requestFor = (id: string) => textRequest && textRequest !== request && !this.supportsInput(id, true) ? textRequest : request;
    const sizeCache = new Map<ModelRequest, number>();
    const requestBytes = (input: ModelRequest) => {
      let bytes = sizeCache.get(input);
      if (bytes === undefined) {
        bytes = estimatedRequestBytes(input);
        sizeCache.set(input, bytes);
      }
      return bytes;
    };
    const tokenCache = new Map<ModelRequest, number>();
    const requestTokens = (input: ModelRequest) => {
      let tokens = tokenCache.get(input);
      if (tokens === undefined) {
        tokens = estimatedInputTokens(input);
        tokenCache.set(input, tokens);
      }
      return tokens;
    };
    // Hard wire-body byte limits apply everywhere. Conservative token-window estimates
    // skip doomed routes during automatic routing only, never blocking an explicit caller
    // whose token-efficient prompt or higher-tier account may fit upstream.
    const exceedsSizeLimit = (source: Source, input: ModelRequest) => {
      if (source.maxRequestBytes !== undefined && requestBytes(input) > source.maxRequestBytes) return true;
      const maxInputTokens = explicit ? Infinity : this.observation.inputLimit(source);
      return Number.isFinite(maxInputTokens) && requestTokens(input) > maxInputTokens;
    };
    const attempted = new Set<string>(), refused = new Set<string>(), sizeRefused = new Set<string>();
    let imageRefusal: SourceError | undefined;
    const observedEligible = new Set<string>();
    const checking = new Map<string, Source>();
    const context = currentDiagnosticContext(), observeEligible = this.options.observeEligible;
    const reportEligible = (id: string, at: number) => {
      if (!context?.sink || !observeEligible || observedEligible.has(id)) return;
      observedEligible.add(id);
      withDiagnosticContext(context, () => observeEligible(id, at));
    };
    let hedged = false;
    let failedAttemptMs = 0;
    const failedAttemptBudgetMs = this.options.failedAttemptBudgetMs ?? MAX_FAILED_ATTEMPT_BUDGET_MS;
    let yieldedMetadata = false, idleWaitEnds: number | undefined, coldProbeEnds: number | undefined, coldSettleEnds: number | undefined;
    // One trial-share roll per automatic dispatch; a failed attempt rolls again.
    let laneRoll: number | undefined;
    // A sticky full-lane turn stays full-lane through any fallback in this request.
    let lockedFull = false;
    const observation = this.observation;
    const skip = (source: string, reason: NonNullable<DiagnosticEvent['reason']>) => {
      this.options.observe?.(source, reason, true);
      const code = reason === 'cooldown' || reason === 'retired' ? this.cooldown(source)?.code : undefined;
      const detail = observation.routeSkip(source, reason, code);
      if (detail) skipped.set(source, { detail, refusedRequest: reason === 'request_too_large' || reason === 'request_refused' });
    };
    const dispatchBlockReason = (source: Source): DiagnosticEvent['reason'] => {
      const { id } = source;
      const adapter = this.adapter(id);
      if (!adapter || !this.registered(id)) return 'not_listed';
      if (!adapter.modalities.includes('text') || imageRequired && !adapter.modalities.includes('image')) return 'input_unsupported';
      const toolBlock = toolsRequired ? toolRouteBlockReason(source) : undefined;
      if (toolBlock) return toolBlock;
      // Benching affects automatic routing only: a request that names a source always reaches it.
      if (scoutRetired(adapter, this.now()) || !explicit && this.retired(id)) return 'retired';
      if (!explicit && this.trialBusy(id)) return 'trial_in_progress';
      if (this.options.disabled?.has(id)) return 'disabled';
      if (this.options.pending?.has(id)) return 'pending_setup';
    };
    // Subscribe per request so a shared availability probe can identify
    // eligible backups while the current attempt is still running.
    const stopObserving = context?.sink && observeEligible ? observation.observePositiveAvailability((id, at) => {
      const source = checking.get(id);
      if (!source || signal.aborted || attempted.has(id) || dispatchBlockReason(source)
        || (this.cooldown(id)?.until ?? 0) > at || source.acceptsRequest && !source.acceptsRequest(requestFor(id))
        || exceedsSizeLimit(source, requestFor(id))) return;
      reportEligible(id, at);
    }) : undefined;
    try {
      for (;;) {
        signal.throwIfAborted();
        const registered = this.options.registry().adapters.filter(a => this.registered(a.id));
        const adapters = registered.filter(a => a.modalities.includes('text') && (!imageRequired || a.modalities.includes('image')));
        let eligible: Candidate[] = [];
        const unknownCandidates: Candidate[] = [];
        const retryTimes: number[] = [];
        let transient = false;
        let pendingWait: number | undefined;
        const counts: SkipCounts = { limited: 0, unconfigured: 0, errored: 0, local: 0 };
        // Grunt's own pacing or busy guard: a short local wait, not quota or missing setup.
        const countLocal = (id: string) => {
          const local = observation.activeLocalLimit(id);
          if (!local) return false;
          counts.local++;
          counts.localReason = counts.localReason === undefined || counts.localReason === local.reason ? local.reason : 'local_pacing';
          transient = true;
          if (local.retryAt !== undefined) retryTimes.push(local.retryAt);
          return true;
        };
        for (const id of this.pendingWorkSince.keys()) {
          if (!this.options.pending?.has(id) && !this.trials.has(id)) this.pendingWorkSince.delete(id);
        }
        // Trial routes rank below full-weight routes so a pending full-weight probe
        // is worth its short settle wait, and share a bounded slice of fresh draws.
        const lanes = explicit ? undefined : this.lanes();
        const trialOnly = (id: string) => lanes !== undefined && !lanes.get(id)?.full;
        for (const source of this.sources) {
          signal.throwIfAborted();
          // Sources outside the registry are never drawn or reported as skipped;
          // Sources.complete() offers them only as a last resort.
          if (this.options.unrouted?.has(source.id)) continue;
          const adapter = adapters.find(a => a.id === source.id);
          if (explicit && source.id !== request.model) continue;
          if (!adapter || this.options.disabled?.has(source.id) || scoutRetired(adapter, this.now())) {
            skip(source.id, this.options.disabled?.has(source.id) ? 'disabled'
              : adapter ? 'retired' : registered.some(a => a.id === source.id) ? 'input_unsupported' : 'not_listed');
            continue;
          }
          const toolBlock = toolsRequired ? toolRouteBlockReason(source) : undefined;
          if (toolBlock) { skip(source.id, toolBlock); continue; }
          if (source.acceptsRequest && !source.acceptsRequest(requestFor(source.id))) {
            skip(source.id, 'context_not_approved');
            if (source.id === request.model) throw new SourceError('refused', `${source.id} requires approved request context`);
            continue;
          }
          if (sizeRefused.has(source.id) || exceedsSizeLimit(source, requestFor(source.id))) {
            sizeRefused.add(source.id);
            skip(source.id, 'request_too_large');
            if (source.id === request.model) throw new RequestError(`${source.id} request exceeds its context or size limit`);
            continue;
          }
          if (this.options.pending?.has(source.id)) {
            const wait = this.pendingWithinWindow(source.id);
            if (wait > 0) {
              transient = true;
              pendingWait = pendingWait === undefined ? wait : Math.min(pendingWait, wait);
            } else {
              counts.unconfigured++;
            }
            skip(source.id, 'pending_setup');
            continue;
          }
          // Benching affects automatic routing only: a request that names a source always reaches it.
          if (!explicit && this.retired(source.id)) { counts.errored++; skip(source.id, 'retired'); continue; }
          if (!explicit && this.trialBusy(source.id)) {
            const wait = this.pendingWithinWindow(source.id);
            if (wait > 0) {
              transient = true;
              pendingWait = pendingWait === undefined ? wait : Math.min(pendingWait, wait);
            } else counts.limited++;
            skip(source.id, 'trial_in_progress');
            continue;
          }
          const cooldown = explicit ? undefined : this.cooldown(source.id);
          const until = cooldown?.until;
          if (until !== undefined && until > this.now()) {
            if (Number.isFinite(until)) { retryTimes.push(until); transient = true; }
            if (cooldown?.code === 'quota' && countLocal(source.id)) { /* counted as a local wait */ }
            else if (cooldown?.code === 'quota') counts.limited++;
            else counts.errored++;
            skip(source.id, 'cooldown');
            continue;
          }
          if (attempted.has(source.id)) {
            // This call cannot repeat this source. The next call can try it now, unless it refused the request itself.
            if (!refused.has(source.id)) { retryTimes.push(this.now()); transient = true; }
            skip(source.id, refused.has(source.id) ? (sizeRefused.has(source.id) ? 'request_too_large' : 'request_refused') : 'already_attempted');
            continue;
          }
          // An automatic dispatch always runs in a model gate lane. A route that lists
          // models but has none in either lane (a fresh catalog miss, or every model
          // rejected by the context its provider now serves) never gets an ungated dispatch.
          const routeLanes = lanes?.get(source.id);
          if (routeLanes?.listed && !routeLanes.full && !routeLanes.trial) {
            const missUntil = Math.max(0, ...(['full', 'trial'] as const).map(lane => this.laneMisses.get(`${source.id}\n${lane}`) ?? 0));
            if (missUntil > this.now()) { retryTimes.push(missUntil); transient = true; }
            counts.errored++;
            skip(source.id, 'request_refused');
            continue;
          }
          const available = this.availability.peek(source.id);
          const candidate: Candidate = {
            source,
            adapter,
            weight: adapter.weight * (this.options.fleetWeight?.(source.id, toolsRequired) ?? 1) * (trialOnly(source.id) ? TRIAL_SHARE : 1),
            healthRank: this.healthRank(source.id, workload)
          };
          if (explicit || source.id === task.source || available === true) {
            eligible.push(candidate);
            if (available === true) reportEligible(source.id, this.now());
          }
          else if (available === undefined) unknownCandidates.push(candidate);
          else if (metadataOnlyDenial(observation.errorCode(source.id), observation.failureCause(source.id))) {
            // Metadata orders routes but never blocks one: only a real request can bench a route.
            eligible.push({ ...candidate, metadataDenied: !observation.servedSinceFailure(source.id) });
          }
          else {
            // This live allowance check can discover a reset the router did not know at entry.
            const checked = this.cooldown(source.id);
            const checkedUntil = checked?.until;
            const cause = observation.failureCause(source.id);
            if (countLocal(source.id)) { /* counted as a local wait */ }
            else if (checkedUntil !== undefined && checkedUntil > this.now() && Number.isFinite(checkedUntil)) {
              retryTimes.push(checkedUntil);
              transient = true;
              if (checked?.code === 'quota') counts.limited++;
              else counts.errored++;
            } else if (cause === 'transient' || cause === 'exhausted') {
              transient = true;
              if (cause === 'exhausted') counts.limited++;
              else counts.errored++;
            } else if (checkedUntil === Infinity || checked?.code === 'refused' || checked?.code === 'logged_out'
              || (cause !== undefined && cause !== 'unconfigured')) {
              counts.errored++;
            } else {
              counts.unconfigured++;
            }
            skip(source.id, 'unavailable');
          }
        }
        signal.throwIfAborted();
        unknownCandidates.sort(compareRouteQuality);
        const unknown = unknownCandidates.map(candidate => candidate.source);
        // At most four read-only admission checks run together. Start probes in strict
        // quality-tier order so lower-ranked routes
        // never starve primary routes out of foreground probe slots.
        // Checks never replace the selected adapter's fresh dispatch guards.
        if (stopObserving) {
          checking.clear();
          for (const source of unknown) checking.set(source.id, source);
        }
        let startedChecks = 0;
        for (const rank of [0, DEGRADED_HEALTH_RANK] as const) {
          const tierUnknown = unknownCandidates.filter(candidate => candidate.healthRank === rank).map(candidate => candidate.source);
          if (tierUnknown.length) startedChecks += this.availability.start(tierUnknown);
        }
        // Admit already-settled metadata before drawing (including a just-reset
        // quota), without waiting for network or a slow unrelated provider.
        if (eligible.length && startedChecks && !yieldedMetadata) {
          yieldedMetadata = true;
          observeRequestPhase('checking_routes');
          await metadataTurn(undefined, { signal });
          continue;
        }
        if (!eligible.length && unknown.length && this.availability.hasPending()) {
          const probeBudgetMs = this.options.coldProbeBudgetMs ?? COLD_POOL_PROBE_BUDGET_MS;
          coldProbeEnds ??= Date.now() + probeBudgetMs;
          const left = coldProbeEnds - Date.now();
          if (left > 0) {
            observeRequestPhase('checking_routes');
            await this.availability.changed(signal, left);
            continue;
          }
          // A stalled admission check is metadata: once its wait is over the route stays eligible with a small
          // share instead of failing the request.
          for (const candidate of unknownCandidates) {
            if (this.availability.isPending(candidate.source.id)) eligible.push({ ...candidate, metadataDenied: true });
          }
        }
        if (!eligible.length) {
          // No source lists image input at all: that is the request's shape, not quota, so say so as an invalid request.
          const imageRefused = imageRequired && !this.sources.some(source => (!explicit || source.id === request.model)
            && !this.options.unrouted?.has(source.id)
            && (!toolsRequired || !toolRouteBlockReason(source))
            && this.imageListed(source.id));
          const toolRefusedCount = [...refused].filter(id => !sizeRefused.has(id)).length;
          const requestRefusedRoutes = [...new Set([...refused, ...sizeRefused])];
          const failure = imageRefused ? new RequestError('This request needs an image, but no source on this route accepts image input; remove the image or continue in text')
            : imageRefusal && !transient ? new SourceError('refused', imageRefusal.message, undefined, undefined, imageRefusal.diagnostics)
            : this.exhausted(toolsRequired, retryTimes, toolRefusedCount, transient, pendingWait, counts, sizeRefused.size, requestRefusedRoutes);
          // Keep the task reserved until its fallback has settled.
          if (!explicit && fallback) return await fallback(failure, signal);
          throw failure;
        }
        // Model gate lanes. A bound task keeps its lane while its route still has
        // a model in it. Otherwise one roll per dispatch sends TRIAL_SHARE of
        // dispatches to the trial lane when both lanes have an eligible route,
        // before health ranking, so a demoted route still collects outcomes; the
        // rest draw among routes with a full-lane model only.
        let lane: DispatchLane | undefined;
        let laneDraw: number | undefined;
        if (lanes) {
          const has = (id: string, wanted: DispatchLane) => lanes.get(id)?.[wanted] === true;
          const bound = eligible.find(candidate => candidate.source.id === task.source);
          // A full-lane session keeps its route. A trial session gets the same
          // allocation on every turn: it stays only when the roll lands on trial.
          if (bound && task.lane === 'full' && has(bound.source.id, 'full')) { lane = 'full'; lockedFull = true; }
          else {
            const full = eligible.filter(candidate => has(candidate.source.id, 'full'));
            const trials = eligible.filter(candidate => has(candidate.source.id, 'trial'));
            if (lockedFull && full.length) {
              lane = 'full';
              eligible = full;
            } else if (full.length && trials.length) {
              laneRoll ??= (this.options.random ?? Math.random)();
              const cut = 1 - TRIAL_SHARE;
              if (laneRoll >= cut) {
                lane = 'trial';
                eligible = [bound && trials.includes(bound) ? bound : trials[Math.min(trials.length - 1, Math.floor((laneRoll - cut) / TRIAL_SHARE * trials.length))]!];
                laneDraw = (laneRoll - cut) / TRIAL_SHARE;
              } else {
                lane = 'full';
                eligible = full;
                laneDraw = laneRoll / cut;
              }
            } else if (full.length || trials.length) {
              lane = full.length ? 'full' : 'trial';
              eligible = full.length ? full : trials;
            }
          }
        }
        const boundCandidate = eligible.find(candidate => candidate.source.id === task.source);
        // A degraded pin yields to a healthy peer. A healthy pin stays bound.
        const bestRank = eligible.reduce((best, candidate) => Math.min(best, candidate.healthRank), Infinity);
        const boundIsDemoted = boundCandidate !== undefined
          && boundCandidate.healthRank === DEGRADED_HEALTH_RANK;
        const boundMain = boundCandidate !== undefined && (!boundIsDemoted || bestRank >= boundCandidate.healthRank);
        // On a fresh draw, open native tool sources in the winning health rank are preferred.
        // A bound task keeps its healthy source to avoid an unnecessary handoff.
        const native = toolsRequired && !boundMain && eligible.some(candidate => candidate.healthRank === bestRank && !bridgedTools(candidate.source));
        // Degraded, emulated-tool and tool-anomaly routes stay in the draw with a smaller share instead of
        // being skipped, so a recovered route gets traffic again without waiting for every peer to fail.
        const share = (candidate: Candidate) => (candidate.healthRank > bestRank || candidate.metadataDenied ? DEGRADED_SHARE : 1)
          * (native && bridgedTools(candidate.source) ? EMULATED_TOOLS_SHARE : 1)
          * (toolsRequired && observation.hasToolAnomaly(candidate.source.id) ? DEGRADED_SHARE : 1);
        const draw = eligible;
        // When a cold/fallback draw or a demoted/last-resort pin is ready while a strictly
        // higher-ranked peer probe from the same batch is still in flight, wait a short
        // bounded grace window so a fast lower-tier or lower-weight route cannot monopolize draws
        // and a demoted/last-resort pin yields to a recovering primary route.
        if ((!boundMain || boundIsDemoted) && unknownCandidates.length && this.availability.hasPending()) {
          const bestEligible = boundMain ? boundCandidate! : draw.reduce((best, cur) => compareRouteQuality(cur, best) < 0 ? cur : best);
          const betterPending = unknownCandidates.some(candidate =>
            this.availability.isPending(candidate.source.id)
            && (boundMain
              ? candidate.healthRank < bestEligible.healthRank
              : (candidate.healthRank < bestEligible.healthRank || !native || !bridgedTools(candidate.source))
                && compareRouteQuality(candidate, bestEligible) < 0)
          );
          if (betterPending) {
            const nowMs = Date.now();
            const cap = coldProbeEnds ?? (nowMs + COLD_PROBE_SETTLE_MS);
            coldSettleEnds ??= Math.min(cap, nowMs + COLD_PROBE_SETTLE_MS);
            const waitLeft = coldSettleEnds - nowMs;
            if (waitLeft > 0) {
              observeRequestPhase('checking_routes');
              await this.availability.changed(signal, waitLeft);
              continue;
            }
          }
        }
        const idle = draw.filter(candidate => !this.busy(candidate.source.id));
        // Main requests may overlap a read-only/maintenance observation. They
        // prefer idle capacity but must not wait behind background work.
        // A first draw and a fallback (the bound source failed or is benched) prefer idle capacity. Sources whose
        // admission metadata is still being fetched may be idle, so wait for those checks (each is deadline bounded;
        // a first draw's total wait is FIRST_DRAW_IDLE_WAIT_MS) before sharing a source that is busy with another
        // task. A healthy bound source never waits.
        // A first draw waits too, but only a bounded time, and only for sources that would join the draw (same or better
        // quality tier, and native tool sources when a native tool route is already in the draw).
        const joining = unknownCandidates
          .filter(candidate => candidate.healthRank <= bestRank && (!native || !bridgedTools(candidate.source)))
          .map(candidate => candidate.source);
        if (!boundMain && !idle.length && joining.length && this.availability.hasPending()) {
          idleWaitEnds ??= Date.now() + (task.source === undefined ? FIRST_DRAW_IDLE_WAIT_MS : Infinity);
          const left = idleWaitEnds - Date.now();
          if (left > 0) { observeRequestPhase('checking_routes'); await this.availability.changed(signal, Number.isFinite(left) ? left : undefined); continue; }
        }
        const ready = boundMain || !idle.length ? draw : idle;
        if (ready === idle) for (const candidate of draw) if (!idle.includes(candidate)) skip(candidate.source.id, 'idle_route_preferred');
        let selected = boundMain ? ready.find(candidate => candidate.source.id === task.source) : undefined;
        // A pinned session keeps its healthy route across turns and switches only on failure,
        // quota/unavailability, idle expiry, or a new session ID.
        const bound = selected !== undefined && selected.source.id === task.source;
        if (!selected) {
          const random = this.options.random ?? Math.random;
          const totals = { stable: 0, experimental: 0 };
          for (const route of ready) totals[route.adapter.tier] += route.weight;
          selected = drawPosterior(ready, route => {
            const tier = route.adapter.tier;
            const weight = route.weight * share(route);
            return { weight: toolsRequired ? weight * TIER_TOTALS[tier] / (totals[tier] || 1) : weight,
              local: observation.localEvidence(route.source.id, workload), prior: this.options.fleetPrior?.(route.source.id) };
          }, toolsRequired, laneDraw !== undefined ? () => laneDraw! : random);

        }
        for (const candidate of ready) if (candidate !== selected) skip(candidate.source.id, bound ? 'sticky_binding' : 'weighted_draw');
        // Claim the source now, in the same tick as the draw: handoff below awaits, and concurrent tasks must
        // not draw the same idle source meanwhile. Released when this attempt ends or the selection is dropped.
        const unreserve = this.reserve(selected.source.id);
        const previousSource = task.source;
        const switched = task.switched || (!bound && task.source !== undefined);
        const endSwitch = switched ? observation.beginSwitch(previousSource, selected.source.id) : () => {};
        let release = () => {};
        let releaseDegraded = () => {};
        const attemptClockStart = this.now();
        const attemptWallStart = Date.now();
        try {
          // A provider with a request scope guard may only receive the client-approved
          // payload. Handoff would append an unchecked local diff and prior output.
          const handoff = switched && !explicit && !selected.source.acceptsRequest;
          if (handoff) observeRequestPhase('preparing_handoff', selected.source.id);
          const handoffPrompt = handoff ? await this.handoff(cwd, task, signal) : undefined;
          // Availability and handoff can yield while another request records a newer cooldown.
          if (!explicit && (this.cooldown(selected.source.id)?.until ?? 0) > this.now()) {
            skip(selected.source.id, 'cooldown');
            continue;
          }
          signal.throwIfAborted();
          // Keep this check and attempt dispatch synchronous.
          const blocked = dispatchBlockReason(selected.source);
          if (blocked) { skip(selected.source.id, blocked); continue; }
          const payloadFor = (source: Source, continuation?: string) => {
            const input = requestFor(source.id);
            const payload: ModelRequest = continuation === undefined ? { ...input, cwd }
              : { ...input, cwd, messages: [...input.messages, { role: 'user', content: continuation }], handoffPrompt: continuation };
            if (!exceedsSizeLimit(source, continuation === undefined ? input : payload)) return payload;
            sizeRefused.add(source.id);
            skip(source.id, 'request_too_large');
          };
          const primaryPayload = payloadFor(selected.source, handoffPrompt);
          if (!primaryPayload) continue;
          if (!explicit) release = this.claimTrial(selected.source.id);
          releaseDegraded = this.claimDegradedTrial(selected.source.id, workload);
          task.source = selected.source.id;
          task.lane = lane;
          task.switched = switched;
          attempted.add(selected.source.id);
          this.options.observe?.(selected.source.id, request.model === selected.source.id ? 'explicit' : task.switched ? 'fallback' : bound ? 'sticky' : 'weighted');
          const primary = selected.source;
          const primaryRank = selected.healthRank;
          const safeToRace = (source: Source) => source.inferenceOnly || adapters.some(a => a.id === source.id && a.kind === 'model');
          const backupRank = (source: Source) => this.healthRank(source.id, workload);
          const backupEligible = (source: Source) => safeToRace(source) && !this.options.unrouted?.has(source.id)
            && !dispatchBlockReason(source) && !this.dueTrial(source.id) && (this.cooldown(source.id)?.until ?? 0) <= this.now()
            && this.availability.peek(source.id) === true && (!source.acceptsRequest || source.acceptsRequest(requestFor(source.id)))
            && !exceedsSizeLimit(source, requestFor(source.id))
            // A hedge or backup is full-lane traffic: it never goes to a trial-only route.
            && (!lanes || lanes.get(source.id)?.full === true)
            && backupRank(source) <= primaryRank;
          const backup = () => {
            const ready = (source: Source) => !attempted.has(source.id) && !sizeRefused.has(source.id) && !this.busy(source.id) && backupEligible(source);
            let source = this.sources.find(ready);
            if (toolsRequired && source && bridgedTools(source)) {
              const rank = backupRank(source);
              source = this.sources.find(peer => !bridgedTools(peer) && backupRank(peer) === rank
                && observation.routeHealth(peer.id, workload).state === 'healthy' && ready(peer)) ?? source;
            }
            if (source) { attempted.add(source.id); hedged = true; }
            return source;
          };
          const run = async (source: Source, child: AbortSignal, markAdmitted: () => void) => {
            let payload = primaryPayload;
            if (source !== primary) {
              let continuation = handoffPrompt;
              if (source.acceptsRequest) continuation = undefined;
              else if (!handoff && (switched || bound)) continuation = await this.handoff(cwd, task, child);
              child.throwIfAborted();
              if (!backupEligible(source) || this.busy(source.id, 1)) throw backupUnavailable;
              const backupPayload = payloadFor(source, continuation);
              if (!backupPayload) throw requestRefusal('Request exceeds the route context or size limit', 'request_size');
              payload = backupPayload;
              this.options.observe?.(source.id, 'fallback');
            }
            markAdmitted();
            const dispatch = () => this.options.attempt ? this.options.attempt(source, payload, child)
              : observation.complete(source, payload, child);
            const sourceLane = source === primary ? lane : lanes ? 'full' : undefined;
            if (!sourceLane || !lanes) return dispatch();
            return this.dispatchInLane(source.id, sourceLane, lanes, dispatch);
          };
          const fail = async (source: Source, failure: SourceError, admittedAt: number) => {
            if (failure.code === 'cancelled') return;
            if (lanes && failure.diagnostics?.failureReason === 'request_model') {
              // The live catalog has no model in this lane; the route may still serve the other one.
              attempted.delete(source.id);
              skipped.set(source.id, { detail: 'no live model in the drawn model gate lane' });
              return;
            }
            if (localRequestRefusal(failure)) {
              refused.add(source.id);
              if (sizeRefusal(failure)) {
                sizeRefused.add(source.id);
                skipped.set(source.id, { detail: 'prompt exceeds route context or size limit', refusedRequest: true });
              } else if (textRequest !== request && failure.diagnostics?.failureReason === 'request_body' && this.supportsInput(source.id, true)) {
                imageRefusal ??= failure;
                skipped.set(source.id, { detail: 'no free vision model is currently available' });
              } else {
                skipped.set(source.id, { detail: 'rejected the tool definitions or tool history', refusedRequest: true });
              }
            } else skipped.set(source.id, { detail: observation.routeFailure(source.id, failure.code) ?? 'request failed' });
            await this.recordFailure(source.id, failure, false, admittedAt);
          };
          const liveBudget = !explicit && Number.isFinite(failedAttemptBudgetMs) && failedAttemptBudgetMs > 0
            ? { remainingMs: Math.max(1, failedAttemptBudgetMs - failedAttemptMs), totalMs: failedAttemptBudgetMs, attemptedCount: () => attempted.size }
            : undefined;
          const result = await this.raceAttempts(primary, signal, backup, run, source => { task.source = source.id; },
            unreserve, fail, !explicit && !bound && !hedged && safeToRace(primary), liveBudget);
          signal.throwIfAborted();
          task.output = Buffer.from(result.text).subarray(-4096).toString('utf8'); task.switched = false;
          answeredBy.set(result, task.source!);
          this.succeeded(task.source!);
          return result;
        } catch (error) {
          const failure = error instanceof SourceError ? error : new SourceError('upstream', 'Adapter request failed');
          if (failure.output) task.output = failure.output;
          signal.throwIfAborted();
          if (recoveryBudgetFailures.has(failure)) throw failure;
          if (!canReplay(failure)) throw failure;
          // A named source has no other route to try: report its own failure, not an empty pool. That includes
          // a reply cut at the output budget, which is not a context refusal.
          if (explicit && (!localRequestRefusal(failure) || failure.diagnostics?.failureReason === 'length')) throw failure;
          const elapsed = Math.max(0, this.now() - attemptClockStart, Date.now() - attemptWallStart);
          failedAttemptMs += elapsed;
          if (!explicit && Number.isFinite(failedAttemptBudgetMs) && failedAttemptBudgetMs > 0 && failedAttemptMs >= failedAttemptBudgetMs) {
            const budgetError = new SourceError(
              'timeout',
              `Failed-attempt recovery budget (${Math.max(1, Math.round(failedAttemptBudgetMs / 1000))}s) exhausted after ${attempted.size} route${attempted.size === 1 ? '' : 's'}`,
              undefined,
              failure.output,
              { failureReason: 'deadline' }
            );
            budgetError.replay = failure.replay ?? 'safe';
            throw budgetError;
          }
          task.switched = true;
          yieldedMetadata = false;
          // A lane miss keeps this dispatch's allocation: a full-lane draw moves to
          // another full-lane route and reaches the trial lane only when none is left.
          if (failure.diagnostics?.failureReason !== 'request_model') laneRoll = undefined;
          idleWaitEnds = undefined;
          coldProbeEnds = undefined;
          coldSettleEnds = undefined;
        } finally { release(); releaseDegraded(); unreserve(); endSwitch(); }
      }
    } finally {
      stopObserving?.();
      task.lastUsedAt = this.now();
      task.busy = false;
      this.pruneExpiredTasks(task.lastUsedAt, ttlMs);
      if (this.tasks.size > 1024) for (const [oldKey, oldTask] of this.tasks) {
        if (oldKey !== key && !oldTask.busy) { this.tasks.delete(oldKey); break; }
      }
    }
  }
  async close() {
    this.shutdown.abort(new SourceError('cancelled', 'Routing stopped'));
    await this.availability.close();
  }
}
