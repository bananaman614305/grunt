import { drawPosterior, type Prior } from './bandit.js';
import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { setImmediate as metadataTurn, setTimeout as delay } from 'node:timers/promises';
import { taskTurns } from './harness.js';
import { requestRefusal, RequestError, SourceError, PoolExhaustedError, answeredBy, answeredModel, canReplay, estimatedInputTokens, estimatedRequestBytes, localLimitDetail, needsFunctionTools, toolRouteBlockReason, NO_TOOL_SOURCE } from './source-contract.js';
import type { Completion, ErrorCode, ModelRequest, RouteSkip, SlowUpstreamPolicy, Source } from './source-contract.js';
import { withRoutingAttemptProgress, withStreamTextGate } from './attempt-context.js';
import { textOnlyImageHistory } from './image-input.js';
import { TRANSIENT_RETRY_WINDOW_SECONDS } from './quota-policy.js';
import { formatResetCountdown } from './provider-error.js';
import type { Adapter, Registry } from '../registry.js';
import { bundledModels, hasStaleContextRecheck, isDeclarativeAdapter, isDeclarativeAppAdapter, isRegistryRetired, knownAdapters, modelGrades, scoutRetired } from '../registry.js';
import { inputLimitModel, SourceStatus } from './source-status.js';
import type { LocalLimit } from './source-status.js';
import { describeRouteAdmission, dispatchGate, findModelRecord, type DispatchGateContext } from '../model-gate.js';
import { SourceAvailability } from './source-availability.js';
import { currentDiagnosticContext, observeRequestPhase, withDiagnosticContext } from './diagnostic-types.js';
import type { DiagnosticEvent } from './diagnostic-types.js';
import { badToolReply, MAX_BENCH_SECONDS, RETIRE_AFTER_FAILURES, quotaHintSeconds, activeRoutingWorkload, toolHold, generalHold, recoveryDeadline, sizeRefusal, outputTruncation, localRequestRefusal, currentRoutingWorkload, slowUpstreamFailure, unhintedRateLimit, upstreamRetryHint, withRoutingWorkload } from './routing-history.js';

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
// How long a route's missing gate-eligible live model keeps it out of automatic draws.
const GATE_MISS_MS = 60_000;
// A route whose admission read said no (with no real success since its last failure)
// stays in the draw at a small share instead of being blocked by metadata alone.
const METADATA_DENIED_WEIGHT = 0.1;
const backupUnavailable = Symbol('backup eligibility changed');
// An admission check denied the route for a reason only a real request can confirm (a quota or allowance
// read, a refused or failed metadata call). Missing setup or sign-in still keeps the route out.
const metadataOnlyDenial = (code: ErrorCode | undefined, cause: string | undefined) =>
  code !== 'logged_out' && code !== 'not_installed' && cause !== undefined && cause !== 'unconfigured' && cause !== 'auth_invalid';
const recoveryBudgetFailures = new WeakSet<SourceError>();

interface SkipCounts { limited: number; unconfigured: number; errored: number; local: number; localReason?: LocalLimit }
export interface RoutingOptions { fleetPrior?: (id: string) => Prior | undefined; experimentalModels?: boolean; fallback?: 'same-model' | 'any'; hedgeAfterMs?: number; failedAttemptBudgetMs?: number; coldProbeBudgetMs?: number; sessionIdleTtlMs?: number; scheduleRecovery?: (id: string, at: number) => void; registry: () => Registry; localOptIns?: ReadonlySet<string>; unrouted?: ReadonlySet<string>; random?: () => number; now?: () => number; pending?: ReadonlySet<string>; disabled?: ReadonlySet<string>; observation?: SourceStatus; attempt?: (source: Source, request: ModelRequest, signal: AbortSignal) => Promise<Completion>; observe?: (source: string, reason: NonNullable<DiagnosticEvent['reason']>, skipped?: boolean) => void; observeEligible?: (source: string, at: number) => void; dropped?: (source: string) => void }
interface Task {
  source?: string; lastTruncatedSource?: string; original: string; switched: boolean; busy: boolean;
  lastSuccessfulModel?: string;
  lastUsedAt: number;
  piSessionScope?: string;
  trial?: { source: string; model: string; served?: string };
  exhaustedSince?: number;
  exhaustionMs?: number;
}
export interface PiTrialPolicy {
  pinnedSource(): string | undefined;
  allows(source: string): boolean;
  dispatched(source: string): void;
  succeeded(source: string, result: Completion, allowed: boolean): void;
  failed(source: string): void;
  observeDepth(depth: number): void;
}
// metadataDenied: an admission read said no and the route has not answered a real request since its last real
// failure. Such a route stays in the draw with a small share instead of being skipped.
interface Candidate { source: Source; adapter: Adapter; metadataDenied?: boolean }
function modelIdentity(model: string, registry: Registry) {
  return findModelRecord(model, registry.modelFamilies ?? bundledModels)?.family ?? model.toLowerCase();
}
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
  // When a quota or refusal bench ends, one automatic request tests the route
  // and the rest wait until it settles.
  private trials = new Set<string>();
  private dueTrial(id: string) {
    const now = this.now();
    const general = generalHold(this.observation.routingBackoff(id));
    if ((general?.code === 'refused' || general?.code === 'quota') && general.until <= now) return true;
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
    return tool !== undefined && tool.until <= this.now();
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
    if (localRequestRefusal(failure) || outputTruncation(failure)) return;
    // Any other provider outcome, a refusal included, ends a sign-in streak.
    if (failure.code !== 'logged_out' && failure.code !== 'not_installed') this.authFailures.delete(id);
    const source = this.sources.find(source => source.id === id);
    if (source?.accountParked?.() || source?.accountRefused?.()) return;
    const wasBenched = this.benched(id);
    if (failure.code === 'quota') {
      const seconds = quotaHintSeconds(failure);
      if (!seconds) return;
      await this.observation.failureBackoff(id, failure, seconds, unhintedRateLimit(failure), toolProbe, admittedAt);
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
      const configured = hasUpstreamHint || badSample || !slowUpstreamFailure(failure) ? undefined : source?.slowUpstream ?? DEFAULT_SLOW_UPSTREAM;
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
  inputLimitModel(id: string, modelOverride?: string) {
    return inputLimitModel(id, this.options.registry(), this.experimentalModels, modelOverride);
  }
  registered(id: string) {
    if (knownAdapters.has(id) || this.options.localOptIns?.has(id)) return true;
    const adapter = this.options.registry().adapters.find(item => item.id === id);
    return isDeclarativeAdapter(adapter) || isDeclarativeAppAdapter(adapter);
  }
  listed(id: string) { return this.registered(id) && this.options.registry().adapters.some(a => a.id === id && !scoutRetired(a, this.now())); }
  get experimentalModels() { return this.options.experimentalModels === true; }
  // A route whose live catalog had no model passing the active gate is skipped
  // briefly so automatic routing fails over without benching the route.
  private gateMisses = new Map<string, number>();
  routeAdmission(id: string) {
    return describeRouteAdmission(modelGrades(id, this.options.registry()), this.experimentalModels);
  }
  gateMissUntil(id: string) {
    const until = this.gateMisses.get(id) ?? 0;
    if (until > 0 && until <= this.now()) {
      this.gateMisses.delete(id);
      return 0;
    }
    return until;
  }
  recordGateMiss(id: string) { this.gateMisses.set(id, this.now() + GATE_MISS_MS); }
  clearGateMiss(id: string) { this.gateMisses.delete(id); }
  private gateAdmittedAdapter(adapter: Adapter, registry: Registry, allowExperimental = this.experimentalModels, requireKnownModel = false) {
    const grades = modelGrades(adapter, registry);
    if (!grades.length) return !requireKnownModel;
    return grades.some(entry => entry.verdict.grade === 'admitted' || (allowExperimental && entry.verdict.grade === 'trial'));
  }
  gateAdmitted(id: string, registry = this.options.registry()) {
    const adapter = registry.adapters.find(entry => entry.id === id);
    return !adapter || this.gateAdmittedAdapter(adapter, registry);
  }
  private gateEligible(adapter: Adapter, registry: Registry, allowExperimental = this.experimentalModels, requireKnownModel = false) {
    return this.gateAdmittedAdapter(adapter, registry, allowExperimental, requireKnownModel) || hasStaleContextRecheck(adapter, registry);
  }
  gateEligibleForDispatch(id: string, allowExperimental = this.experimentalModels, requireKnownModel = false) {
    const registry = this.options.registry();
    const adapter = registry.adapters.find(entry => entry.id === id);
    return adapter ? this.gateEligible(adapter, registry, allowExperimental, requireKnownModel) : !requireKnownModel;
  }
  gateContext(allowExperimental = this.experimentalModels): DispatchGateContext {
    if (!allowExperimental) return { allowExperimental: false };
    let draw: number | undefined;
    return {
      allowExperimental: true,
      pickOrder: models => {
        if (models.length <= 1) return models;
        draw ??= (this.options.random ?? Math.random)();
        const clamped = Number.isFinite(draw) ? Math.min(1 - Number.EPSILON, Math.max(0, draw)) : 0;
        const start = Math.floor(clamped * models.length);
        return start === 0 ? models : [...models.slice(start), ...models.slice(0, start)];
      }
    };
  }
  private singleTrialModel(source: string) {
    const grades = modelGrades(source, this.options.registry());
    return grades.length === 1 && grades[0]?.verdict.grade === 'trial' ? grades[0].model : undefined;
  }
  private piTrialPolicy(task: Task, request: ModelRequest, existing: boolean): PiTrialPolicy {
    // Pi's summaries use the same session header but don't carry function tools.
    const codingTurn = needsFunctionTools(request);
    let opening = !existing && !request.messages.some(message => message.role === 'assistant');
    const dropPin = (source: string) => { if (task.trial?.source === source) delete task.trial; };
    const pinnedSource = () => {
      const pin = task.trial;
      if (codingTurn && pin && this.singleTrialModel(pin.source) === pin.model && this.availability.peek(pin.source) !== false) return pin.source;
    };
    return {
      pinnedSource,
      allows: source => this.experimentalModels && codingTurn && (opening || pinnedSource() === source),
      dispatched: source => {
        opening = false;
        if (task.trial?.source !== source) delete task.trial;
      },
      failed: dropPin,
      succeeded: (source, result, allowed) => {
        const prior = task.trial;
        delete task.trial;
        if (!allowed || result.finishReason === 'length' || result.finishReason === 'content_filter'
          || (!result.text.trim() && !result.calls?.length)) return;
        const model = this.singleTrialModel(source);
        const served = answeredModel.get(result) ?? result.servedModel;
        if (model && (!prior || prior.model === model && (!prior.served || !served || prior.served === served))) {
          const identity = served ?? prior?.served;
          task.trial = { source, model, ...(identity ? { served: identity } : {}) };
        }
      },
      observeDepth: depth => {
        const context = currentDiagnosticContext();
        if (context) context.scoredPoolDepth ??= depth;
      }
    };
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
  private pruneExpiredTasks(now: number, ttlMs: number) {
    for (const [taskKey, entry] of this.tasks) {
      if (!entry.busy && now - entry.lastUsedAt > ttlMs) this.tasks.delete(taskKey);
    }
  }
  private exhausted(
    toolsRequired: boolean,
    retryTimes: number[],
    refused = 0,
    transient = true,
    pendingWait?: number,
    counts: SkipCounts = { limited: 0, unconfigured: 0, errored: 0, local: 0 },
    sizeRefused = 0,
    requestRefusedRoutes: readonly string[] = [],
    scoredRequired = false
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
    const toolMessage = scoredRequired ? `${NO_TOOL_SOURCE}. Pi needs a scored model to continue` : NO_TOOL_SOURCE;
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
        ? `Grunt pool globally exhausted: ${toolMessage}${summary}.`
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
        : toolsRequired ? toolMessage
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
    budget?: { remainingMs: number; totalMs: number; attemptedCount: () => number; accepted: () => void }) {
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
        const accepted = () => {
          if (!canCommit()) return;
          progress();
          // Recovery time pays for finding a responsive route. Once a provider
          // replies, its own silence watchdog bounds the active attempt.
          clearTimeout(budgetTimer);
          activeBudget?.accepted();
        };
        try {
          const result = await withRoutingAttemptProgress({ commit, progress, accepted }, () => withStreamTextGate({ allow: canCommit, commit }, () => run(source, controller.signal, () => { entry.admittedAt = this.now(); })));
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
          const terminal = !!winner || !active.size || failure.code === 'refused' && !canReplay(failure);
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
          // This is the request's deadline. An interrupted route never got
          // its own full attempt and supplies no provider failure evidence.
          for (const source of active.keys()) stop(source, budgetError);
          reject(replayBarrier ?? budgetError);
        }, activeBudget.remainingMs);
      }
      void launch(primary, releasePrimary);
    });
  }
  async complete(request: ModelRequest, signal: AbortSignal, fallback?: (reason: SourceError, signal: AbortSignal) => Promise<Completion>, skipped = new Map<string, RouteSkip>()): Promise<Completion> {
    return withRoutingWorkload(currentRoutingWorkload(request), () => this.route(request, signal, fallback, skipped));
  }
  completeFixedPi(request: ModelRequest, complete: (policy: PiTrialPolicy) => Promise<Completion>) {
    return this.withTask(request, false, (_task, _cwd, policy) => complete(policy!));
  }
  private async withTask(request: ModelRequest, explicit: boolean, complete: (task: Task, cwd: string, policy?: PiTrialPolicy) => Promise<Completion>) {
    const cwd = await realpath(request.cwd);
    const ttlMs = this.options.sessionIdleTtlMs ?? SESSION_IDLE_TTL_MS;
    const sessionId = typeof request.sessionId === 'string' && request.sessionId.trim() ? request.sessionId.trim() : undefined;
    // An explicit source selection cannot inherit an automatic binding with the
    // same session or conversation anchor (or another explicitly selected source's continuation).
    const firstTurn = request.conversationAnchor ?? taskTurns(request)[0] ?? '';
    const scope = [request.publicContext ?? false, explicit ? request.model : null];
    let key = createHash('sha256').update(JSON.stringify(
      sessionId !== undefined
        ? ['session', cwd, sessionId, ...scope]
        : ['conversation', cwd, firstTurn, ...scope]
    )).digest('hex');
    const startedNow = this.now();
    this.pruneExpiredTasks(startedNow, ttlMs);
    const piSessionScope = request.piSession && sessionId !== undefined
      ? createHash('sha256').update(JSON.stringify([sessionId, ...scope])).digest('hex') : undefined;
    // A Pi summary has no coding system prompt from which to recover cwd.
    // Keep the usual cwd-based affinity for ordinary, extension-free Pi requests.
    if (piSessionScope && !this.tasks.has(key) && !needsFunctionTools(request)) {
      const matches = [...this.tasks].filter(([, entry]) => entry.piSessionScope === piSessionScope);
      if (matches.length === 1) key = matches[0]![0];
    }
    let task = this.tasks.get(key);
    const existing = task !== undefined;
    if (!task) {
      task = { original: taskTurns(request).at(-1) ?? '', switched: false, busy: true, lastUsedAt: startedNow };
      this.tasks.set(key, task);
    } else {
      if (task.busy) throw new SourceError('upstream', 'A request for this task is already running; retry when it finishes');
      task.busy = true;
      task.lastUsedAt = startedNow;
      const latestTurn = taskTurns(request).at(-1);
      if (latestTurn) task.original = latestTurn;
    }
    if (piSessionScope) task.piSessionScope = piSessionScope;
    const policy = !explicit && request.piSession ? this.piTrialPolicy(task, request, existing) : undefined;
    const context = currentDiagnosticContext();
    const registry = this.options.registry();
    const previousModel = task.lastSuccessfulModel;
    const previousIdentity = previousModel && modelIdentity(previousModel, registry);
    const taskContext = context && previousIdentity
      ? { ...context, modelChanged: (model: string) => modelIdentity(model, registry) !== previousIdentity } : context;
    try {
      const run = () => complete(task, cwd, policy);
      const result = taskContext ? await withDiagnosticContext(taskContext, run) : await run();
      const served = answeredModel.get(result) ?? result.servedModel;
      if (served && result.finishReason !== 'length' && result.finishReason !== 'content_filter') task.lastSuccessfulModel = served;
      if (task.exhaustedSince !== undefined) {
        task.exhaustionMs = (task.exhaustionMs ?? 0) + Math.max(0, this.now() - task.exhaustedSince);
        delete task.exhaustedSince;
      }
      return result;
    } catch (error) {
      if (policy && error instanceof PoolExhaustedError) task.exhaustedSince ??= this.now();
      throw error;
    } finally {
      task.lastUsedAt = this.now();
      task.busy = false;
      if (context && policy) {
        if (taskContext?.scoredPoolDepth !== undefined) context.scoredPoolDepth = taskContext.scoredPoolDepth;
        context.sessionExhaustionMs = (task.exhaustionMs ?? 0)
          + Math.max(0, task.lastUsedAt - (task.exhaustedSince ?? task.lastUsedAt));
      }
      this.pruneExpiredTasks(task.lastUsedAt, ttlMs);
      if (this.tasks.size > 1024) for (const [oldKey, oldTask] of this.tasks) {
        if (oldKey !== key && !oldTask.busy) { this.tasks.delete(oldKey); break; }
      }
    }
  }
  private async route(request: ModelRequest, signal: AbortSignal, fallback: ((reason: SourceError, signal: AbortSignal) => Promise<Completion>) | undefined, skipped: Map<string, RouteSkip>): Promise<Completion> {
    signal = AbortSignal.any([signal, this.shutdown.signal]);
    signal.throwIfAborted();
    await this.observation.refreshRoutingHistory();
    signal.throwIfAborted();
    const explicit = this.sources.some(source => source.id === request.model);
    return this.withTask(request, explicit, (task, cwd, policy) => this.routeTask(request, signal, fallback, skipped, explicit, task, cwd, policy));
  }
  private async routeTask(request: ModelRequest, signal: AbortSignal, fallback: ((reason: SourceError, signal: AbortSignal) => Promise<Completion>) | undefined,
    skipped: Map<string, RouteSkip>, explicit: boolean, task: Task, cwd: string, policy?: PiTrialPolicy): Promise<Completion> {
    const workload = currentRoutingWorkload(request);
    const allowExperimental = (source: string) => policy?.allows(source) ?? this.experimentalModels;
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
    const boundModel = !explicit && this.options.fallback !== 'any' && task.source ? task.lastSuccessfulModel : undefined;
    let currentSource = task.source;
    let sameModelWaitEnds: number | undefined;
    let retriedSameModel = false;
    const heldSameModel = new Set<string>();
    const sameModelMisses = new Set<string>();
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
    const recoveryBudgetLeft = () => Number.isFinite(failedAttemptBudgetMs) && failedAttemptBudgetMs > 0
      ? Math.max(0, failedAttemptBudgetMs - failedAttemptMs) : Infinity;
    let yieldedMetadata = false, idleWaitEnds: number | undefined, coldProbeEnds: number | undefined, coldSettleEnds: number | undefined;
    const observation = this.observation;
    const skip = (source: string, reason: NonNullable<DiagnosticEvent['reason']>) => {
      this.options.observe?.(source, reason, true);
      const liveLocal = !explicit && (reason === 'cooldown' || reason === 'unavailable')
        ? this.sources.find(candidate => candidate.id === source)?.localLimit?.()?.reason
        : undefined;
      const code = liveLocal ? 'quota' : reason === 'cooldown' || reason === 'retired' ? this.cooldown(source)?.code : undefined;
      const detail = liveLocal ? localLimitDetail(liveLocal) : observation.routeSkip(source, reason, code);
      if (detail) skipped.set(source, { detail, refusedRequest: reason === 'request_too_large' || reason === 'request_refused' });
    };
    const dispatchBlockReason = (source: Source): DiagnosticEvent['reason'] => {
      const { id } = source;
      const adapter = this.adapter(id);
      if (!adapter || !this.registered(id)) return 'not_listed';
      if (source.accountParked?.()) return 'unavailable';
      if (!adapter.modalities.includes('text') || imageRequired && !adapter.modalities.includes('image')) return 'input_unsupported';
      const toolBlock = toolsRequired ? toolRouteBlockReason(source) : undefined;
      if (toolBlock) return toolBlock;
      // Benching affects automatic routing only: a request that names a source always reaches it.
      if (scoutRetired(adapter, this.now()) || !explicit && this.retired(id)) return 'retired';
      if (!explicit && this.trialBusy(id)) return 'trial_in_progress';
      if (!explicit && source.localLimit?.()) return 'cooldown';
      if (this.options.disabled?.has(id)) return 'disabled';
      if (this.options.pending?.has(id)) return 'pending_setup';
    };
    // Subscribe per request so a shared availability probe can identify
    // eligible backups while the current attempt is still running.
    const stopObserving = context?.sink && observeEligible ? observation.observePositiveAvailability((id, at) => {
      const source = checking.get(id);
      if (!source || signal.aborted || attempted.has(id) || dispatchBlockReason(source)
        || policy && !this.gateEligibleForDispatch(id, allowExperimental(id), true)
        || (this.cooldown(id)?.until ?? 0) > at || source.acceptsRequest && !source.acceptsRequest(requestFor(id))
        || exceedsSizeLimit(source, requestFor(id))) return;
      reportEligible(id, at);
    }) : undefined;
    try {
      for (;;) {
        signal.throwIfAborted();
        const currentRegistry = this.options.registry();
        const identity = boundModel && modelIdentity(boundModel, currentRegistry);
        const sameModel = (model: string) => modelIdentity(model, currentRegistry) === identity;
        const offersSameModel = (adapter: Adapter, allowTrial = allowExperimental(adapter.id)) => identity !== undefined && !sameModelMisses.has(adapter.id)
          && modelGrades(adapter, currentRegistry).some(({ model, verdict }) => (verdict.record?.family ?? model.toLowerCase()) === identity
            && (verdict.grade === 'admitted' || allowTrial && verdict.grade === 'trial'));
        const registered = currentRegistry.adapters.filter(a => this.registered(a.id));
        const adapters = registered.filter(a => a.modalities.includes('text') && (!imageRequired || a.modalities.includes('image')));
        const eligible: Candidate[] = [];
        const unknownCandidates: Candidate[] = [];
        const retryTimes: number[] = [];
        let transient = false;
        let pendingWait: number | undefined;
        let sameModelRetryAt = Infinity;
        const canRetry = (id: string) => !retriedSameModel && heldSameModel.has(id) && !refused.has(id);
        const noteSameModelHold = (adapter: Adapter, until: number) => {
          if (!Number.isFinite(until) || refused.has(adapter.id) || attempted.has(adapter.id) && retriedSameModel || !offersSameModel(adapter)) return;
          if (attempted.has(adapter.id)) heldSameModel.add(adapter.id);
          sameModelRetryAt = Math.min(sameModelRetryAt, until);
        };
        const counts: SkipCounts = { limited: 0, unconfigured: 0, errored: 0, local: 0 };
        // Grunt's own pacing or busy guard: a short local wait, not quota or missing setup.
        const countLocal = (source: Source) => {
          const local = (!explicit ? source.localLimit?.() : undefined) ?? observation.activeLocalLimit(source.id);
          if (!local) return false;
          counts.local++;
          counts.localReason = counts.localReason === undefined || counts.localReason === local.reason ? local.reason : 'local_pacing';
          transient = true;
          retryTimes.push(local.retryAt ?? this.now() + 1000);
          return true;
        };
        for (const id of this.pendingWorkSince.keys()) {
          if (!this.options.pending?.has(id) && !this.trials.has(id)) this.pendingWorkSince.delete(id);
        }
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
          if (source.accountParked?.()) { counts.errored++; skip(source.id, 'unavailable'); continue; }
          // A request-specific model exclusion must not contribute size or retry hints.
          if (policy && !this.gateEligible(adapter, currentRegistry, allowExperimental(source.id), true)) {
            counts.errored++;
            this.options.observe?.(source.id, 'request_refused', true);
            skipped.set(source.id, { detail: 'no scored model admitted for this Pi request' });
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
          // Temporary benches affect automatic routing only.
          if (!explicit && this.retired(source.id)) { counts.errored++; skip(source.id, 'retired'); continue; }
          if (!explicit && this.trialBusy(source.id)) {
            const wait = this.pendingWithinWindow(source.id);
            if (wait > 0) {
              transient = true;
              pendingWait = pendingWait === undefined ? wait : Math.min(pendingWait, wait);
            } else counts.limited++;
            noteSameModelHold(adapter, this.now() + 1000);
            skip(source.id, 'trial_in_progress');
            continue;
          }
          const cooldown = explicit ? undefined : this.cooldown(source.id);
          const until = cooldown?.until;
          if (until !== undefined && until > this.now()) {
            if (Number.isFinite(until)) { retryTimes.push(until); transient = true; }
            noteSameModelHold(adapter, until);
            if (cooldown?.code === 'quota' && countLocal(source)) { /* counted as a local wait */ }
            else if (cooldown?.code === 'quota') counts.limited++;
            else counts.errored++;
            skip(source.id, 'cooldown');
            continue;
          }
          if (!explicit && source.localLimit?.()) {
            countLocal(source);
            noteSameModelHold(adapter, retryTimes.at(-1) ?? this.now() + 1000);
            skip(source.id, 'cooldown');
            continue;
          }
          if (attempted.has(source.id) && !canRetry(source.id)) {
            // A failed source can be retried on this turn only after a short same-model hold.
            if (!refused.has(source.id)) { retryTimes.push(this.now()); transient = true; }
            skip(source.id, refused.has(source.id) ? (sizeRefused.has(source.id) ? 'request_too_large' : 'request_refused') : 'already_attempted');
            continue;
          }
          // Automatic routing admits only routes with at least one model passing the
          // active model gate (benchmark-admitted in vanilla; also trial when
          // GRUNT_EXPERIMENTAL_MODELS=1 is set).
          if (!explicit) {
            const missUntil = this.gateMissUntil(source.id);
            if (missUntil > 0) {
              retryTimes.push(missUntil);
              transient = true;
              counts.errored++;
              this.options.observe?.(source.id, 'request_refused', true);
              skipped.set(source.id, { detail: 'no live model passed the model gate' });
              continue;
            }
            if (!policy && !this.gateEligible(adapter, currentRegistry)) {
              counts.errored++;
              this.options.observe?.(source.id, 'request_refused', true);
              skipped.set(source.id, { detail: 'model not admitted (set GRUNT_EXPERIMENTAL_MODELS=1 to enable experimental models)' });
              continue;
            }
          }
          const available = this.availability.peek(source.id);
          const candidate: Candidate = { source, adapter };
          if (explicit || source.id === currentSource || available === true) {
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
            noteSameModelHold(adapter, checkedUntil ?? observation.activeLocalLimit(source.id)?.retryAt ?? Infinity);
            if (countLocal(source)) { /* counted as a local wait */ }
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
        const unknown = unknownCandidates.map(candidate => candidate.source);
        // At most four read-only admission checks run together.
        // Checks never replace the selected adapter's fresh dispatch guards.
        if (stopObserving) {
          checking.clear();
          for (const source of unknown) checking.set(source.id, source);
        }
        const boundCandidate = eligible.find(({ source }) => source.id === currentSource && !attempted.has(source.id)
          && !sameModelMisses.has(source.id));
        const boundMain = boundCandidate !== undefined;
        const sameModelChecks = boundMain ? []
          : unknownCandidates.filter(({ adapter }) => offersSameModel(adapter)).map(({ source }) => source);
        const startedChecks = this.availability.start(sameModelChecks) + this.availability.start(unknown);
        // Admit already-settled metadata before drawing (including a just-reset
        // quota), without waiting for network or a slow unrelated provider.
        if (eligible.length && startedChecks && !yieldedMetadata) {
          yieldedMetadata = true;
          observeRequestPhase('checking_routes');
          await metadataTurn(undefined, { signal });
          continue;
        }
        const sameModelCandidates = !boundMain && identity !== undefined
          ? eligible.filter(({ source, adapter, metadataDenied }) => !metadataDenied && !this.busy(source.id) && offersSameModel(adapter)) : [];
        const readySameModel = sameModelCandidates.filter(({ source }) => !attempted.has(source.id));
        const sameModelPool = readySameModel.length ? readySameModel : sameModelCandidates;
        if (!boundMain && !sameModelPool.length && identity !== undefined) {
          const probing = sameModelChecks.some(source => this.availability.isPending(source.id));
          const busy = eligible.some(({ source, adapter, metadataDenied }) => !metadataDenied && this.busy(source.id) && offersSameModel(adapter));
          const retryIn = sameModelRetryAt - this.now();
          const now = Date.now();
          const cap = sameModelWaitEnds ?? now + Math.min(FIRST_DRAW_IDLE_WAIT_MS, recoveryBudgetLeft());
          if (cap > now && (probing || busy || retryIn <= cap - now)) {
            sameModelWaitEnds = cap;
            const left = Math.min(cap - now, Math.max(1, Math.min(retryIn, busy ? 1000 : Infinity)));
            observeRequestPhase('checking_routes');
            if (probing) await this.availability.changed(signal, left);
            else await delay(left, undefined, { signal });
            continue;
          }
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
        policy?.observeDepth(eligible.filter(({ source, adapter }) => this.availability.peek(source.id) === true
          && modelGrades(adapter, currentRegistry).some(entry => entry.verdict.grade === 'admitted')).length);
        const drawable = sameModelPool.length ? sameModelPool : eligible.filter(({ source }) => !attempted.has(source.id));
        if (!drawable.length) {
          const scoredRequired = policy !== undefined && !this.sources.some(source => allowExperimental(source.id));
          if (task.trial) policy?.failed(task.trial.source);
          // No source lists image input at all: that is the request's shape, not quota, so say so as an invalid request.
          const imageRefused = imageRequired && !this.sources.some(source => (!explicit || source.id === request.model)
            && !this.options.unrouted?.has(source.id)
            && (!toolsRequired || !toolRouteBlockReason(source))
            && this.imageListed(source.id));
          const toolRefusedCount = [...refused].filter(id => !sizeRefused.has(id)).length;
          const requestRefusedRoutes = [...new Set([...refused, ...sizeRefused])];
          const failure = imageRefused ? new RequestError('This request needs an image, but no source on this route accepts image input; remove the image or continue in text')
            : imageRefusal && !transient ? new SourceError('refused', imageRefusal.message, undefined, undefined, imageRefusal.diagnostics)
            : this.exhausted(toolsRequired, retryTimes, toolRefusedCount, transient, pendingWait, counts, sizeRefused.size, requestRefusedRoutes, scoredRequired);
          // Keep the task reserved until its fallback has settled.
          if (!explicit && fallback) return await fallback(failure, signal);
          throw failure;
        }
        // When only metadata-denied or just-truncated routes are ready while fresh probes are still in flight,
        // wait briefly so a healthy alternative route can join the draw before falling back to them.
        const avoidingTruncated = !explicit && task.lastTruncatedSource !== undefined;
        if (!boundMain && drawable.every(candidate => candidate.metadataDenied || (avoidingTruncated && candidate.source.id === task.lastTruncatedSource)) && unknownCandidates.length && this.availability.hasPending()) {
          const pending = unknownCandidates.some(candidate => this.availability.isPending(candidate.source.id));
          if (pending) {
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
        const idle = drawable.filter(candidate => !this.busy(candidate.source.id));
        // A first draw and a fallback (the bound source failed or is benched) prefer idle capacity. Sources whose
        // admission metadata is still being fetched may be idle, so wait for those checks (each is deadline bounded;
        // a first draw's total wait is FIRST_DRAW_IDLE_WAIT_MS) before sharing a source that is busy with another
        // task. A bound source never waits.
        const joining = unknownCandidates.map(candidate => candidate.source);
        if (!boundMain && !idle.length && joining.length && this.availability.hasPending()) {
          idleWaitEnds ??= Date.now() + (currentSource === undefined ? FIRST_DRAW_IDLE_WAIT_MS : Infinity);
          const left = idleWaitEnds - Date.now();
          if (left > 0) { observeRequestPhase('checking_routes'); await this.availability.changed(signal, Number.isFinite(left) ? left : undefined); continue; }
        }
        const ready = boundMain || !idle.length ? drawable : idle;
        if (ready === idle) for (const candidate of drawable) if (!idle.includes(candidate)) skip(candidate.source.id, 'idle_route_preferred');
        let selected = boundMain ? boundCandidate : undefined;
        // A pinned session keeps its route across turns and switches only on failure,
        // quota/unavailability, idle expiry, or a new session ID.
        const bound = selected !== undefined && selected.source.id === currentSource;
        if (!selected) {
          const random = this.options.random ?? Math.random;
          const alternatives = !explicit && task.lastTruncatedSource
            ? ready.filter(candidate => candidate.source.id !== task.lastTruncatedSource)
            : ready;
          const pool = alternatives.length ? alternatives : ready;
          selected = drawPosterior(pool, route => ({
            weight: route.metadataDenied ? METADATA_DENIED_WEIGHT : 1,
            local: observation.localEvidence(route.source.id, workload),
            prior: this.options.fleetPrior?.(route.source.id)
          }), toolsRequired, random);
        }
        for (const candidate of ready) if (candidate !== selected) skip(candidate.source.id, bound ? 'sticky_binding' : 'weighted_draw');
        // Reserve the selected source until the attempt ends or the selection is dropped.
        const unreserve = this.reserve(selected.source.id);
        const previousSource = currentSource;
        const switched = task.switched || (!bound && task.source !== undefined);
        const endSwitch = switched ? observation.beginSwitch(previousSource, selected.source.id) : () => {};
        let release = () => {};
        const attemptClockStart = this.now();
        const attemptWallStart = Date.now();
        const elapsed = () => Math.max(0, this.now() - attemptClockStart, Date.now() - attemptWallStart);
        let acceptanceElapsed: number | undefined;
        try {
          const handoff = switched && !explicit && !selected.source.acceptsRequest;
          const handoffPrompt = handoff && task.original ? task.original : undefined;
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
              : { ...input, cwd, handoffPrompt: continuation };
            if (!exceedsSizeLimit(source, input)) return payload;
            sizeRefused.add(source.id);
            skip(source.id, 'request_too_large');
          };
          const primaryPayload = payloadFor(selected.source, handoffPrompt);
          if (!primaryPayload) continue;
          if (!explicit) release = this.claimTrial(selected.source.id);
          currentSource = selected.source.id;
          if (boundModel === undefined) task.source = currentSource;
          task.switched = switched;
          if (attempted.has(selected.source.id)) retriedSameModel = true;
          heldSameModel.delete(selected.source.id);
          attempted.add(selected.source.id);
          this.options.observe?.(selected.source.id, request.model === selected.source.id ? 'explicit' : task.switched ? 'fallback' : bound ? 'sticky' : 'weighted');
          const primary = selected.source;
          const preservingModel = offersSameModel(selected.adapter) && (bound || sameModelPool.length > 0);
          const safeToRace = (source: Source) => source.inferenceOnly || adapters.some(a => a.id === source.id && a.kind === 'model');
          const backupEligible = (source: Source) => {
            const adapter = this.adapter(source.id);
            return adapter !== undefined && safeToRace(source) && !this.options.unrouted?.has(source.id)
              && (!preservingModel || offersSameModel(adapter, policy ? false : this.experimentalModels))
              && !dispatchBlockReason(source) && !this.dueTrial(source.id) && (this.cooldown(source.id)?.until ?? 0) <= this.now()
              && this.gateMissUntil(source.id) === 0
              && this.gateAdmittedAdapter(adapter, currentRegistry, policy ? false : this.experimentalModels, policy !== undefined)
              && this.availability.peek(source.id) === true && (!source.acceptsRequest || source.acceptsRequest(requestFor(source.id)))
              && !exceedsSizeLimit(source, requestFor(source.id));
          };
          const backup = () => {
            const backups = this.sources.filter(source => !attempted.has(source.id) && !sizeRefused.has(source.id) && !this.busy(source.id) && backupEligible(source));
            if (!backups.length) return undefined;
            const preferredBackups = !explicit && task.lastTruncatedSource
              ? backups.filter(source => source.id !== task.lastTruncatedSource)
              : backups;
            const backupPool = preferredBackups.length ? preferredBackups : backups;
            const random = this.options.random ?? Math.random;
            const source = drawPosterior(backupPool, candidate => ({
              weight: 1,
              local: observation.localEvidence(candidate.id, workload),
              prior: this.options.fleetPrior?.(candidate.id)
            }), toolsRequired, random);
            attempted.add(source.id);
            hedged = true;
            return source;
          };
          let primaryAllowed = false;
          const run = async (source: Source, child: AbortSignal, markAdmitted: () => void) => {
            let payload = primaryPayload;
            if (source !== primary) {
              let continuation = handoffPrompt;
              if (source.acceptsRequest) continuation = undefined;
              else if (!handoff && (switched || bound) && task.original) continuation = task.original;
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
            if (explicit) return dispatch();
            const allowed = policy && source !== primary ? false : allowExperimental(source.id);
            if (source === primary) {
              primaryAllowed = allowed;
              policy?.dispatched(source.id);
            }
            const gate = this.gateContext(allowed);
            if (preservingModel) gate.acceptModel = sameModel;
            return dispatchGate.run(gate, async () => {
              const result = await dispatch();
              this.gateMisses.delete(source.id);
              return result;
            });
          };
          const fail = async (source: Source, failure: SourceError, admittedAt: number) => {
            if (failure.code === 'cancelled') return;
            policy?.failed(source.id);
            if (!explicit && failure.diagnostics?.failureReason === 'request_model') {
              if (preservingModel && canReplay(failure)) {
                // The live catalog can lose one model while the rest of the route is still usable.
                sameModelMisses.add(source.id);
                attempted.delete(source.id);
                return;
              }
              if (!policy || !this.experimentalModels || source === primary && primaryAllowed) this.recordGateMiss(source.id);
              skipped.set(source.id, { detail: 'no live model passed the model gate' });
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
            } else skipped.set(source.id, { detail: outputTruncation(failure) ? 'stopped at the output limit without usable output'
              : observation.routeFailure(source.id, failure.code) ?? 'request failed' });
            await this.recordFailure(source.id, failure, false, admittedAt);
          };
          const liveBudget = !explicit && Number.isFinite(failedAttemptBudgetMs) && failedAttemptBudgetMs > 0
            ? { remainingMs: Math.max(1, failedAttemptBudgetMs - failedAttemptMs), totalMs: failedAttemptBudgetMs,
                attemptedCount: () => attempted.size, accepted: () => { acceptanceElapsed ??= elapsed(); } }
            : undefined;
          const result = await this.raceAttempts(primary, signal, backup, run, source => {
            currentSource = source.id;
            if (boundModel === undefined) task.source = currentSource;
          },
            unreserve, fail, !explicit && !bound && !hedged && safeToRace(primary), liveBudget);
          signal.throwIfAborted();
          const chosen = currentSource;
          task.source = chosen;
          policy?.succeeded(chosen, result, chosen === primary.id && primaryAllowed);
          task.switched = false;
          answeredBy.set(result, chosen);
          if (result.finishReason === 'length') {
            delete task.source;
            if (!explicit) task.lastTruncatedSource = chosen;
            else delete task.lastTruncatedSource;
          } else {
            delete task.lastTruncatedSource;
            this.succeeded(chosen);
          }
          return result;
        } catch (error) {
          const failure = error instanceof SourceError ? error : new SourceError('upstream', 'Adapter request failed');
          signal.throwIfAborted();
          if (recoveryBudgetFailures.has(failure)) throw failure;
          if (!canReplay(failure)) throw failure;
          // A named source has no other route to try: report its own failure, not an empty pool. That includes
          // a reply cut at the output budget, which is not a context refusal.
          if (explicit && failure instanceof RequestError) throw failure;
          if (explicit && selected.source.supportsFunctionTools && failure.diagnostics?.failureReason === 'request_tools') {
            throw new RequestError(failure.message);
          }
          if (explicit && !localRequestRefusal(failure)) throw failure;
          failedAttemptMs += acceptanceElapsed ?? elapsed();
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
          idleWaitEnds = undefined;
          coldProbeEnds = undefined;
          coldSettleEnds = undefined;
        } finally { release(); unreserve(); endSwitch(); }
      }
    } finally {
      stopObserving?.();
    }
  }
  async close() {
    this.shutdown.abort(new SourceError('cancelled', 'Routing stopped'));
    await this.availability.close();
  }
}
