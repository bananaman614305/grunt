import { drawPosterior, posterior, type Evidence, type Prior } from './bandit.js';
import { createHash, randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { setImmediate as metadataTurn } from 'node:timers/promises';
import { taskTurns } from './harness.js';
import { hasMultiTurnHistory } from './cli-tool-choice.js';
import { PoolExhaustedError, RequestError, SourceError, poolExhausted, answeredBy, canReplay, estimatedInputTokens, estimatedRequestBytes, isLocalLimitReason, localLimitDetail, markProviderDeadlineFailure, needsFunctionTools, replayTimeout, toolRouteBlockReason, NO_TOOL_SOURCE } from './source-contract.js';
import type { Completion, ErrorCode, LocalLimitReason, ModelRequest, RouteSkip, SlowUpstreamPolicy, Source } from './source-contract.js';
import { withRoutingAttemptProgress, withStreamTextGate } from './attempt-context.js';
import { PROVIDER_TIMING, abortable } from './provider-liveness.js';
import { textOnlyImageHistory } from './image-input.js';
import { TRANSIENT_RETRY_WINDOW_SECONDS } from './quota-timing.js';
import { classifySourceError, formatResetCountdown } from './provider-error.js';
import type { Adapter, Registry } from '../registry.js';
import { hasStaleContextRecheck, isDeclarativeAdapter, isDeclarativeAppAdapter, isRegistryRetired, knownAdapters, modelEvaluations, scoutRetired } from '../registry.js';
import { eligibleRegistryAdapters } from './provider-selection.js';
import { inputLimitModel, SourceStatus } from './source-status.js';
import { describeRouteAdmission, dispatchGate } from '../model-gate.js';
import { SourceAvailability } from './source-availability.js';
import { currentDiagnosticContext, observeRequestPhase, withDiagnosticContext } from './diagnostic-types.js';
import type { DiagnosticEvent } from './diagnostic-types.js';
import type { AdaptiveCapacity } from './adaptive-capacity.js';
import type { UsableOutputShadow } from './usable-output-shadow.js';
import { badToolReply, MAX_BENCH_SECONDS, RETIRE_AFTER_FAILURES, quotaHintSeconds, activeRoutingWorkload, routingWorkload, toolHold, generalHold, recoveryDeadline, sizeRefusal, outputTruncation, localRequestRefusal, currentRoutingWorkload, slowUpstreamFailure, unhintedRateLimit, upstreamRetryHint, withRoutingWorkload } from './routing-history.js';

// Only a real request benches a route, never for longer than MAX_BENCH_SECONDS unless the provider
// sent an explicit quota hint, and any success clears the bench (docs/router.md).
const DEFAULT_FAILURE_COOLDOWN_SECONDS = MAX_BENCH_SECONDS;
const DEFAULT_SLOW_UPSTREAM = { baseSeconds: 60, maxSeconds: MAX_BENCH_SECONDS };
const BAD_SAMPLE_COOLDOWN_SECONDS = 30;
export function recommendedAdapters(registry: Registry, now = Date.now(), fleetPrior?: (id: string) => Prior | undefined) {
  const active = eligibleRegistryAdapters(registry, now);
  if (!fleetPrior) return active;
  const reliability = (id: string) => {
    const prior = fleetPrior(id);
    if (!prior) return 0.5;
    const total = prior.alpha + prior.beta;
    return total > 0 ? prior.alpha / total : 0.5;
  };
  return active
    .map((adapter, index) => ({ adapter, index, score: reliability(adapter.id) }))
    .sort((a, b) => (b.score - a.score) || (a.index - b.index))
    .map(({ adapter }) => adapter);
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
export const ATTEMPT_ACCEPTANCE_MS = PROVIDER_TIMING.acceptanceMs;
export const RECOVERY_ATTEMPT_ACCEPTANCE_MS = 12_000;
export const MAX_FAILED_ATTEMPT_BUDGET_MS = 45000;
// Maximum time an accepted automatic tool turn may run without committing visible
// output to the client (e.g. trickling reasoning or malformed tool JSON before failing).
export const TOOL_PRE_COMMIT_STALL_MS = 90_000;
// First inference-only attempts also have a ceiling when there is no eligible backup.
export const FIRST_TOOL_PRE_COMMIT_STALL_MS = 120_000;
// Tighter pre-commit ceiling for tool turns during recovery when eligible backups remain,
// leaving room within the 45s recovery budget to fail over to a healthy backup route.
export const RECOVERY_TOOL_PRE_COMMIT_STALL_MS = 30_000;
export const SESSION_IDLE_TTL_MS = 30 * 60 * 1000;
// How long a route's missing gate-eligible live model keeps it out of automatic draws.
const GATE_MISS_MS = 60_000;
// A route whose admission read said no (with no real success since its last failure)
// stays in the draw at a small share instead of being blocked by metadata alone.
const METADATA_DENIED_PENALTY = 0.1;
// An admission check denied the route for a reason only a real request can confirm (a quota or allowance
// read, a refused or failed metadata call). Missing setup or sign-in still keeps the route out.
const metadataOnlyDenial = (code: ErrorCode | undefined, cause: string | undefined) =>
  code !== 'logged_out' && code !== 'not_installed' && cause !== undefined && cause !== 'unconfigured' && cause !== 'auth_invalid';

interface SkipCounts { limited: number; unconfigured: number; errored: number; local: number; localReason?: LocalLimitReason }
export interface RoutingOptions {
  quotaWait?: (ms: number, signal: AbortSignal) => Promise<void>;
  fixedChain?: boolean; fleetPrior?: (id: string) => Prior | undefined; usableOutputShadow?: UsableOutputShadow; adaptiveCapacity?: AdaptiveCapacity; attemptAcceptanceMs?: number; recoveryAttemptAcceptanceMs?: number; failedAttemptBudgetMs?: number; toolPreCommitStallMs?: number; firstToolPreCommitStallMs?: number; recoveryToolPreCommitStallMs?: number; coldProbeBudgetMs?: number; sessionIdleTtlMs?: number; scheduleRecovery?: (id: string, at: number) => void; registry: () => Registry; localOptIns?: ReadonlySet<string>; unrouted?: ReadonlySet<string>; random?: () => number; now?: () => number; pending?: ReadonlySet<string>; disabled?: ReadonlySet<string>; observation?: SourceStatus; availability?: SourceAvailability; attempt?: (source: Source, request: ModelRequest, signal: AbortSignal) => Promise<Completion>; observe?: (source: string, reason: NonNullable<DiagnosticEvent['reason']>, skipped?: boolean) => void; observeEligible?: (source: string, at: number) => void; dropped?: (source: string) => void }
interface Task {
  source?: string; lastTruncatedSource?: string; original: string; switched: boolean; busy: boolean;
  lastUsedAt: number;
  piSessionScope?: string;
  // Work a request returned before (native cleanup after its deadline); the task stays reserved until it settles.
  settling?: Promise<void>;
}
// metadataDenied: an admission read said no and the route has not answered a real request since its last real
// failure. Such a route stays in the draw with a small share instead of being skipped.
interface Candidate { source: Source; adapter: Adapter; metadataDenied?: boolean }

// Compare only candidates already admitted for this draw. A predicted delay
// never becomes a hold: each fallback recomputes the pool from scratch.
function capacityWeights(pool: Candidate[], adaptive: AdaptiveCapacity, observation: SourceStatus, now: number,
  describe: (route: Candidate) => { local: Evidence; prior: Prior | undefined }, tools: boolean) {
  const available = pool.flatMap(route => {
    const id = route.source.id, scope = observation.cachedSharedQuotaKey(id), shared = observation.sharedScopedUsage(id);
    const pressure = adaptive.pressure(id, scope, now, shared);
    if ((pressure?.until ?? now) > now) return [];
    const { local, prior } = describe(route);
    const { alpha, beta } = posterior(local, prior, tools);
    return [{ route, healthy: !route.metadataDenied && alpha >= beta, weight: pressure?.weight ?? 1,
      limited: adaptive.load(id, scope, now, true) > 0, load: adaptive.load(id, scope, now) }];
  });
  const healthy = available.filter(peer => peer.healthy);
  if (!healthy.length) return;
  // Do not redirect a deferred route's share to a metadata denial or a peer
  // with more expected failures than successes for this workload.
  const deferred = available.length < pool.length;
  const lightest = Math.min(...healthy.map(peer => peer.load));
  const weights = new Map<Candidate, number>();
  for (const { route, load, weight, limited } of healthy) {
    // Smooth tiny samples and at most halve the posterior weight. Equal
    // loads add no penalty beyond any existing spacing preference.
    const spread = limited ? (2 + lightest) / (2 + load) : 1;
    weights.set(route, Math.max(0.5, Math.min(weight, spread)));
  }
  if (!deferred) {
    const floor = Math.min(...weights.values());
    for (const peer of available) if (!peer.healthy) weights.set(peer.route, floor);
  }
  return weights;
}

function routeInput(adapter: Adapter, request: ModelRequest, textRequest: ModelRequest | undefined) {
  return textRequest && !adapter.modalities.includes('image') ? textRequest : request;
}

export function inputRefusalError(id: string, reason: 'context_not_approved' | 'request_too_large') {
  return reason === 'request_too_large' ? new RequestError(`${id} request exceeds its context or size limit`)
    : new SourceError('refused', `${id} requires approved request context`);
}

export function requestLimitCheck(observation: SourceStatus, explicit: boolean) {
  const cached = (measure: (request: ModelRequest) => number) => {
    const values = new Map<ModelRequest, number>();
    return (input: ModelRequest) => {
      let value = values.get(input);
      if (value === undefined) {
        value = measure(input);
        values.set(input, value);
      }
      return value;
    };
  };
  const requestBytes = cached(estimatedRequestBytes);
  const requestTokens = cached(estimatedInputTokens);
  // Hard wire-body byte limits apply everywhere. Conservative token-window estimates
  // skip doomed routes during automatic routing only, never blocking an explicit caller
  // whose token-efficient prompt or higher-tier account may fit upstream.
  const exceedsSizeLimit = (source: Source, input: ModelRequest) => {
    if (source.maxRequestBytes !== undefined && requestBytes(input) > source.maxRequestBytes) return true;
    const maxInputTokens = explicit ? Infinity : observation.inputLimit(source);
    return Number.isFinite(maxInputTokens) && requestTokens(input) > maxInputTokens;
  };
  return (source: Source, input: ModelRequest) => {
    if (source.acceptsRequest && !source.acceptsRequest(input)) return 'context_not_approved';
    if (exceedsSizeLimit(source, input)) return 'request_too_large';
  };
}

export function multiTurnHistoryUnsupported(source: Source, request: ModelRequest | undefined): boolean {
  return Boolean(request && source.supportsMultiTurnHistory === false && hasMultiTurnHistory(request) && !source.canResumeSession?.(request));
}

export function sourceBlock(source: Source, request: ModelRequest | undefined, checkInput: ReturnType<typeof requestLimitCheck>,
  pending?: ReadonlySet<string>, router?: StickyRouter, route?: { weighted: boolean; sizeRefused: boolean; cooling: () => boolean }) {
  if (source.accountParked?.()) return 'unavailable';
  const automatic = request?.model !== source.id;
  if (automatic) {
    const toolBlock = request && needsFunctionTools(request) ? toolRouteBlockReason(source) : undefined;
    if (toolBlock) return toolBlock;
    if (multiTurnHistoryUnsupported(source, request)) return 'request_refused';
  }
  // Fixed chains skip retired routes before sizing. Weighted pools count request refusals first.
  const retired = automatic && router?.retired(source.id);
  if (retired && !route?.weighted) return 'retired';
  if (request) {
    const inputBlock = checkInput(source, request);
    if (inputBlock) return inputBlock;
    if (route?.sizeRefused) return 'request_too_large';
  }
  if (pending?.has(source.id)) return 'pending_setup';
  if (automatic) {
    if (retired) return 'retired';
    const trial = router?.trialBusy(source.id);
    if (trial && route?.weighted) return 'trial_in_progress';
    const held = route?.cooling();
    if (!held && source.localLimit?.()) return 'cooldown';
    if (trial) return 'trial_in_progress';
    if (held) return 'cooldown';
  }
}

function shortRetryWindow(seconds?: number) {
  return seconds !== undefined && Number.isFinite(seconds) && seconds <= TRANSIENT_RETRY_WINDOW_SECONDS;
}

function resetDetail(seconds?: number) {
  return seconds !== undefined && Number.isFinite(seconds) ? ` (earliest reset in ${formatResetCountdown(seconds)})` : '';
}

function globalExhaustion(detail: string, toolsRequired = false) {
  return `Grunt pool globally exhausted: ${detail}.${toolsRequired ? '' : ' Run usegrunt status or usegrunt setup.'}`;
}

export function chainFailure(finalError: SourceError, automatic: boolean, attempted: boolean, routedFailure?: SourceError) {
  if (finalError instanceof PoolExhaustedError || finalError instanceof RequestError || finalError.replay === 'unsafe') return finalError;
  const routedRefused = routedFailure instanceof PoolExhaustedError ? routedFailure.requestRefusedRoutes : [];
  if (finalError.code === 'quota') {
    const localOnly = !attempted && isLocalLimitReason(finalError.diagnostics?.failureReason);
    const short = shortRetryWindow(finalError.retryAfter);
    const message = short || localOnly ? finalError.message : globalExhaustion(finalError.message + resetDetail(finalError.retryAfter));
    return poolExhausted(message, !short, routedRefused, finalError.retryAfter, finalError.diagnostics, finalError);
  }
  if (automatic && ['not_installed', 'logged_out', 'refused'].includes(finalError.code)) {
    const cause = attempted ? ` (${classifySourceError(finalError)})` : '';
    const message = globalExhaustion(finalError.message + cause, finalError.message === NO_TOOL_SOURCE);
    return poolExhausted(message, true, routedRefused, undefined, finalError.diagnostics, finalError);
  }
  return finalError;
}

export function dispatchRoute(router: StickyRouter | undefined, id: string, dispatch: () => Promise<Completion>) {
  if (!router) return dispatch();
  return dispatchGate.run({ automatic: true }, async () => {
    const result = await dispatch();
    router.clearGateMiss(id);
    return result;
  });
}

export function failureSkip(observation: SourceStatus, id: string, failure: SourceError): RouteSkip {
  if (localRequestRefusal(failure)) return {
    detail: sizeRefusal(failure) ? 'prompt exceeds route context or size limit' : 'rejected the tool definitions or tool history',
    refusedRequest: true
  };
  return { detail: outputTruncation(failure) ? 'stopped at the output limit without usable output'
    : observation.routeFailure(id, failure.code) ?? 'request failed' };
}

export function gateSkip(missUntil: number) {
  return missUntil > 0 ? 'no live model passed the model gate' : 'model not admitted (score <= 0)';
}

export interface AcceptanceCap {
  ms: number;
  applies: () => boolean;
  recheckAfterMs?: () => number | undefined;
}

export interface AttemptCaps {
  acceptance?: AcceptanceCap | undefined;
  preCommit?: readonly AcceptanceCap[] | undefined;
}

export class ToolPreCommitTimeout extends SourceError {
  constructor(source: string, ms: number) {
    super('timeout', `${source} did not produce visible output or a valid tool reply within ${ms / 1000} seconds`,
      undefined, undefined, { failureReason: 'deadline' });
    this.replay = 'safe';
  }
}

// Acceptance suspends recovery while the provider's silence watchdog is active.
// A failed reply spends the active recovery deadline again, even during health writes.
function attemptDeadline(remaining: () => number, controller: AbortController, expire: () => void,
  active: () => boolean, bind: () => void = () => {}, onAcceptedFailure?: (error: unknown) => void) {
  let accepted = false, committed = false;
  let timer: NodeJS.Timeout | undefined;
  let unsafeFailure: SourceError | undefined;
  const waiting = () => !accepted && !committed;
  const isCommitted = () => committed;
  const close = () => clearTimeout(timer);
  const open = () => {
    if (waiting() && remaining() <= 0) expire();
    return active() && !controller.signal.aborted;
  };
  const arm = () => {
    close();
    const ms = remaining();
    if (Number.isFinite(ms)) timer = setTimeout(() => { if (waiting()) expire(); }, Math.max(0, ms));
  };
  const commit = () => {
    if (!open()) return false;
    if (!committed) {
      committed = true;
      close();
      bind();
    }
    return true;
  };
  const hooks = {
    commit,
    accepted() {
      if (!open()) return;
      accepted = true;
      close();
    },
    dispatch() { if (!open()) throw controller.signal.reason; },
    failed(error: unknown) {
      if (error instanceof SourceError && error.code !== 'cancelled' && !canReplay(error)) unsafeFailure ??= error;
      if (!accepted || committed) return;
      accepted = false;
      onAcceptedFailure?.(error);
      if (remaining() <= 0) expire();
      else arm();
    }
  };
  arm();
  return { hooks, open, waiting, committed: isCommitted, close, unsafeFailure: () => unsafeFailure };
}

export class StickyRouter {
  private tasks = new Map<string, Task>();
  private barFailures = new Map<string, ErrorCode>();
  // The current streak of identical sign-in failures (logged_out or not_installed) per route. Any other outcome
  // resets it. The RETIRE_AFTER_FAILURES-th bars the route until a health check or a successful routed request.
  private authFailures = new Map<string, { code: ErrorCode; count: number }>();
  private observation: SourceStatus;
  private availability: SourceAvailability;
  private ownsAvailability: boolean;
  private shutdown = new AbortController();
  constructor(private sources: Source[], private options: RoutingOptions,
    private watchedAttempt?: (source: Source, request: ModelRequest, signal: AbortSignal, caps?: AttemptCaps) => Promise<Completion>) {
    this.observation = options.observation ?? new SourceStatus(sources.map(source => source.id), options.now);
    this.ownsAvailability = !options.availability;
    this.availability = options.availability ?? new SourceAvailability(this.observation);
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
    if (this.observation.capacityQuotaTrialDue(id)) return true;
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
  nextRecoveryAt(id: string) {
    const hold = this.observation.routingBackoff(id);
    const scopedQuota = this.observation.capacityQuotaRetryAt(id);
    return hold ? recoveryDeadline(hold, scopedQuota) : scopedQuota;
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
  cooldown(id: string, workload = activeRoutingWorkload()) {
    const bar = this.barFailures.get(id);
    if (bar) return { until: Infinity, code: bar };
    const hold = this.observation.routingBackoff(id);
    const general = generalHold(hold);
    const tool = workload?.endsWith('-text') ? undefined : toolHold(hold);
    const until = Math.max(general?.until ?? 0, tool?.until ?? 0);
    const scopedQuota = this.observation.capacityQuotaRetryAt(id);
    if (scopedQuota !== undefined && scopedQuota >= until) return { until: scopedQuota, code: 'quota' as const };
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
  async recordFailure(id: string, failure: SourceError, admittedAt = this.now()) {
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
      await this.observation.failureBackoff(id, failure, seconds, unhintedRateLimit(failure), admittedAt);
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
        && activeRoutingWorkload()?.endsWith('-tools');
      const holdFailure = emptyToolReply ? new SourceError('upstream', failure.message, retry, undefined,
        { ...failure.diagnostics, failureReason: 'response_tools' }) : failure;
      const badSample = holdFailure.code === 'upstream' && status === 200 && holdFailure.diagnostics?.failureReason === 'response_tools';
      const configured = hasUpstreamHint || badSample || !slowUpstreamFailure(failure) ? undefined : source?.slowUpstream ?? DEFAULT_SLOW_UPSTREAM;
      const policy = configured && { baseSeconds: Math.min(configured.baseSeconds, MAX_BENCH_SECONDS), maxSeconds: Math.min(configured.maxSeconds, MAX_BENCH_SECONDS) };
      const seconds = hasUpstreamHint ? Math.min(MAX_BENCH_SECONDS, Math.max(1, retry ?? 1))
        : badSample ? BAD_SAMPLE_COOLDOWN_SECONDS : policy ? this.slowUpstreamSeconds(id, policy, admittedAt) : DEFAULT_FAILURE_COOLDOWN_SECONDS;
      // The policy already scales its own delay across consecutive slow failures of any kind.
      await this.observation.failureBackoff(id, holdFailure, seconds, !hasUpstreamHint && !policy, admittedAt);
    }
    this.scheduleRecovery(id);
    if (!wasBenched && this.benched(id)) try { this.options.dropped?.(id); } catch { /* Signup triggers cannot change routing. */ }
  }

  auditAdapters() {
    return this.options.registry().adapters.map(({ id, status, expires }) => ({ id, status, expires }));
  }
  adapter(id: string): Adapter | undefined {
    return this.options.registry().adapters.find(adapter => adapter.id === id);
  }
  inputLimitModel(id: string, modelOverride?: string) {
    return inputLimitModel(id, this.options.registry(), modelOverride);
  }
  registered(id: string, registry?: Registry) {
    if (knownAdapters.has(id) || this.options.localOptIns?.has(id)) return true;
    const adapter = (registry ?? this.options.registry()).adapters.find(item => item.id === id);
    return isDeclarativeAdapter(adapter) || isDeclarativeAppAdapter(adapter);
  }
  listed(id: string) { return this.registered(id) && this.options.registry().adapters.some(a => a.id === id && !scoutRetired(a, this.now())); }
  // A route whose live catalog had no model passing the active gate is skipped
  // briefly so automatic routing fails over without benching the route.
  private gateMisses = new Map<string, number>();
  routeAdmission(id: string) {
    return describeRouteAdmission(modelEvaluations(id, this.options.registry()));
  }
  gateMissUntil(id: string) {
    const until = this.gateMisses.get(id) ?? 0;
    return until > this.now() ? until : 0;
  }
  recordGateMiss(id: string) { this.gateMisses.set(id, this.now() + GATE_MISS_MS); }
  clearGateMiss(id: string) { this.gateMisses.delete(id); }
  private gateAdmittedAdapter(adapter: Adapter, registry: Registry) {
    const evaluated = modelEvaluations(adapter, registry);
    if (!evaluated.length) return true;
    return evaluated.some(entry => entry.evaluation.score > 0);
  }
  gateAdmitted(id: string, registry = this.options.registry()) {
    const adapter = registry.adapters.find(entry => entry.id === id);
    return !adapter || this.gateAdmittedAdapter(adapter, registry);
  }
  private gateEligible(adapter: Adapter, registry: Registry) {
    if (!adapter.model && !adapter.models) return true;
    return this.gateAdmittedAdapter(adapter, registry) || hasStaleContextRecheck(adapter, registry);
  }
  gateEligibleForDispatch(id: string) {
    const registry = this.options.registry();
    const adapter = registry.adapters.find(entry => entry.id === id);
    return adapter ? this.gateEligible(adapter, registry) : true;
  }
  evaluateRouteEligibility(source: Source, request?: ModelRequest, registry = this.options.registry(),
    textRequest = request && textOnlyImageHistory(request), checkInput = requestLimitCheck(this.observation, request?.model === source.id),
    sizeRefused = false) {
    const { id } = source;
    const explicit = request?.model === id;
    const adapter = registry.adapters.find(entry => entry.id === id);
    if (this.options.disabled?.has(id)) return 'disabled';
    if (!adapter || !this.registered(id, registry)) return 'not_listed';
    if (scoutRetired(adapter, this.now())) return 'registry_retired';
    const vision = adapter.modalities.includes('image');
    if (!adapter.modalities.includes('text') || request && !textRequest && !vision) return 'input_unsupported';
    const blocked = sourceBlock(source, request && routeInput(adapter, request, textRequest), checkInput,
      this.options.pending, this, {
        weighted: !this.options.fixedChain, sizeRefused,
        cooling: () => {
          const workload = request ? routingWorkload(request) : activeRoutingWorkload();
          return (this.cooldown(id, workload)?.until ?? 0) > this.now();
        }
      });
    if (blocked) return blocked;
    if (explicit && source.respectQuotaCooldown && this.observation.capacityQuotaRetryAt(id) !== undefined) return 'cooldown';
    if (!explicit && (this.gateMissUntil(id) || !this.gateEligible(adapter, registry))) return 'request_refused';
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
    requestRefusedRoutes: readonly string[] = []
  ) {
    const now = this.now();
    const next = Math.min(...retryTimes);
    const immediate = Number.isFinite(next) && next <= now;
    const seconds = Number.isFinite(next) && next > now ? Math.ceil((next - now) / 1000) : undefined;
    const shortRetry = immediate || shortRetryWindow(seconds);
    const shortPending = pendingWait !== undefined && pendingWait > 0;
    const shortTransient = shortRetry || shortPending;
    const transientRetryAfter = shortRetry
      ? seconds
      : shortPending
        ? Math.min(seconds ?? pendingWait, pendingWait, TRANSIENT_RETRY_WINDOW_SECONDS)
        : undefined;
    const exhausted = (message: string, diagnostics?: SourceError['diagnostics']) =>
      poolExhausted(message, !shortTransient, requestRefusedRoutes, shortTransient ? transientRetryAfter : seconds, diagnostics);
    // Every waiting route is held by Grunt's own pacing or busy guard: say so, with that reason, instead of quota or setup.
    const localOnly = counts.local > 0 && !counts.limited && !counts.errored && !counts.unconfigured && !(pendingWait && pendingWait > 0);
    const localDiagnostics = localOnly && counts.localReason ? { failureReason: counts.localReason } : undefined;
    const localMessage = `Every eligible ${toolsRequired ? 'tool-capable ' : ''}adapter is paced or busy in Grunt (a local limit, not provider quota); retry after the wait`;
    const toolMessage = NO_TOOL_SOURCE;
    // Sources that refused the request's own shape never contacted a provider and are not rate limited. Say
    // so, and when nothing is merely waiting (cooling, limited, busy, pending, failed this call), answer as an
    // invalid request rather than a quota wait. Any transient source keeps the retryable error.
    if (refused) {
      const detail = `${refused} adapter${refused === 1 ? '' : 's'} refused this conversation's tool definitions or tool history locally, before any provider was contacted`;
      return !transient
        ? new RequestError(`${detail}, and no other tool-capable adapter is available; this request cannot be served as sent`)
        : exhausted(`${detail}; the other tool-capable adapters are cooling down or limited; retry after the reset`);
    }
    if (sizeRefused) {
      const detail = `${sizeRefused} adapter${sizeRefused === 1 ? '' : 's'} skipped or refused this prompt because it exceeds the route context or size limit`;
      return !transient
        ? new RequestError(`${detail}, and no other eligible adapter is available; shorten the prompt or continue in a new conversation`)
        : exhausted(`${detail}; the other eligible adapters are cooling down or limited; retry after the reset`);
    }
    if (!shortTransient) {
      const reasons: string[] = [];
      if (counts.limited) reasons.push(`${counts.limited} quota-limited${resetDetail(seconds)}`);
      if (counts.errored) reasons.push(`${counts.errored} errored or barred`);
      if (counts.unconfigured) reasons.push(`${counts.unconfigured} unconfigured`);
      if (counts.local) reasons.push(`${counts.local} paced or busy locally in Grunt`);
      const summary = reasons.length ? ` (${reasons.join(', ')})` : '';
      const message = localOnly ? `${localMessage}${summary}.`
        : globalExhaustion((toolsRequired ? toolMessage : 'No eligible adapter can serve right now') + summary, toolsRequired);
      return exhausted(message, localDiagnostics);
    }
    return exhausted(localOnly ? localMessage : toolsRequired ? toolMessage
      : 'No eligible adapter is available; finish setup or retry after quota resets', localDiagnostics);
  }
  private runAttempt(
    source: Source,
    signal: AbortSignal,
    run: (source: Source, signal: AbortSignal, markAdmitted: () => void, caps?: AttemptCaps) => Promise<Completion>,
    bind: (source: Source) => void,
    release: () => void,
    fail: (source: Source, failure: SourceError, admittedAt: number) => Promise<void>,
    options: {
      budget?: { remaining: () => number; error: () => SourceError; onAcceptedFailure?: (error: unknown) => void } | undefined;
      preAcceptanceCapMs?: number | undefined;
      preCommitCaps?: readonly { ms: number; requiresBackup: boolean }[] | undefined;
      firstPreCommitCapMs?: number | undefined;
      hasEligibleBackup?: (() => boolean) | undefined;
      nextBackupEligibleAt?: (() => number | undefined) | undefined;
    }
  ): Promise<Completion> {
    const activeBudget = options.budget;
    const preAcceptanceCapMs = options.preAcceptanceCapMs !== undefined
      && Number.isFinite(options.preAcceptanceCapMs) && options.preAcceptanceCapMs > 0
      ? options.preAcceptanceCapMs : undefined;
    const preCommitSpecs = (options.preCommitCaps ?? []).filter(spec => Number.isFinite(spec.ms) && spec.ms > 0);
    if (!activeBudget && preAcceptanceCapMs === undefined && !preCommitSpecs.length) {
      let admittedAt = this.now();
      return run(source, signal, () => { admittedAt = this.now(); }).then(result => {
        bind(source);
        return result;
      }).catch(async error => {
        signal.throwIfAborted();
        const failure = error instanceof SourceError ? error : new SourceError('upstream', 'Adapter request failed');
        await fail(source, failure, admittedAt);
        throw failure;
      });
    }
    return new Promise<Completion>((resolve, reject) => {
      const controller = new AbortController();
      const startedAt = Date.now();
      let admittedAt = this.now();
      let done = false;
      let settled = false;
      let budgetExpired = false;
      let capTimedOut = false;
      let failedBeforeSettlement = false;
      let recording = false;
      let nativeWork = false;
      let preCommitFailure: ToolPreCommitTimeout | undefined;
      let preAcceptanceTimer: NodeJS.Timeout | undefined;
      const preCommitTimers = new Set<NodeJS.Timeout>();
      const finish = (keepLive = false) => {
        done = true;
        clearTimeout(preAcceptanceTimer);
        for (const timer of preCommitTimers) clearTimeout(timer);
        preCommitTimers.clear();
        if (!keepLive) {
          deadline.close();
          signal.removeEventListener('abort', abort);
        }
      };
      const settleResolve = (value: Completion) => {
        if (settled) return;
        settled = true;
        recording = false;
        finish();
        resolve(value);
      };
      const settleReject = (reason: unknown) => {
        if (settled) return;
        settled = true;
        recording = false;
        finish();
        reject(reason);
      };
      const abort = () => {
        if (settled) return;
        if (!controller.signal.aborted) controller.abort(signal.reason);
        release();
        settleReject(signal.reason);
      };
      const expireBudget = () => {
        if (!activeBudget || budgetExpired || settled || (done && !recording)) return;
        budgetExpired = true;
        const budgetError = activeBudget.error();
        // This is the request's deadline. An interrupted route never got
        // its own full attempt and supplies no provider failure evidence.
        if (!failedBeforeSettlement && !controller.signal.aborted) controller.abort(budgetError);
        release();
        settleReject(deadline.unsafeFailure() ?? preCommitFailure ?? budgetError);
      };
      const active = () => !done && !settled && !budgetExpired;
      const deadline = attemptDeadline(() => activeBudget?.remaining() ?? Infinity, controller, expireBudget, active, () => bind(source), activeBudget?.onAcceptedFailure);
      const nextBackupRecheckMs = (stillApplicable: () => boolean, preCommit = false): number | undefined => {
        if (!stillApplicable() || !options.nextBackupEligibleAt) return undefined;
        const nextAt = options.nextBackupEligibleAt();
        if (nextAt === undefined || !Number.isFinite(nextAt)) return undefined;
        const waitMs = Math.max(1, nextAt - this.now());
        // An accepted first attempt gets a fresh recovery budget if it fails onto an eligible backup.
        const remainingMs = preCommit && !deadline.waiting() && options.firstPreCommitCapMs !== undefined
          ? options.firstPreCommitCapMs - (Date.now() - startedAt)
          : activeBudget?.remaining() ?? Infinity;
        if (Number.isFinite(remainingMs) && waitMs >= remainingMs) return undefined;
        return waitMs;
      };
      const acceptanceCap: AcceptanceCap | undefined = preAcceptanceCapMs === undefined ? undefined : {
        ms: preAcceptanceCapMs,
        applies: () => active() && deadline.waiting() && (options.hasEligibleBackup?.() ?? true),
        recheckAfterMs: () => nextBackupRecheckMs(() => active() && deadline.waiting())
      };
      const preCommitCaps: AcceptanceCap[] = preCommitSpecs.map(spec => ({
        ms: spec.ms,
        applies: () => active() && !deadline.committed() && !nativeWork
          && (!spec.requiresBackup || (options.hasEligibleBackup?.() ?? true)),
        ...(spec.requiresBackup ? { recheckAfterMs: () => nextBackupRecheckMs(() => active() && !deadline.committed() && !nativeWork, true) } : {})
      }));
      const caps: AttemptCaps | undefined = acceptanceCap || preCommitCaps.length
        ? { ...(acceptanceCap ? { acceptance: acceptanceCap } : {}), ...(preCommitCaps.length ? { preCommit: preCommitCaps } : {}) }
        : undefined;
      const onCapTimeout = async (kind: 'acceptance' | 'pre_commit', cap: AcceptanceCap) => {
        if (!cap.applies() || (kind === 'acceptance' && !deadline.open())) return;
        capTimedOut = true;
        const timeoutError = kind === 'pre_commit' ? new ToolPreCommitTimeout(source.id, cap.ms)
          : replayTimeout(`${source.id} did not accept the request for ${cap.ms / 1000} seconds`, true);
        if (timeoutError instanceof ToolPreCommitTimeout) preCommitFailure = timeoutError;
        markProviderDeadlineFailure(timeoutError);
        recording = true;
        finish(true);
        if (!controller.signal.aborted) controller.abort(timeoutError);
        release();
        if (kind === 'pre_commit') deadline.hooks.failed(timeoutError);
        try { await fail(source, timeoutError, admittedAt); }
        catch (storageError) {
          settleReject(signal.aborted ? signal.reason : storageError);
          return;
        }
        settleReject(signal.aborted ? signal.reason : timeoutError);
      };
      const scheduleAcceptanceTimer = (cap: AcceptanceCap, delayMs: number) => {
        clearTimeout(preAcceptanceTimer);
        preAcceptanceTimer = setTimeout(() => {
          if (!active()) return;
          if (cap.applies()) { void onCapTimeout('acceptance', cap); return; }
          const nextMs = cap.recheckAfterMs?.();
          if (nextMs !== undefined && Number.isFinite(nextMs) && nextMs > 0) scheduleAcceptanceTimer(cap, nextMs);
        }, delayMs);
      };
      const schedulePreCommitTimer = (cap: AcceptanceCap, delayMs: number) => {
        const timer = setTimeout(() => {
          preCommitTimers.delete(timer);
          if (!active() || nativeWork) return;
          if (cap.applies()) { void onCapTimeout('pre_commit', cap); return; }
          const nextMs = cap.recheckAfterMs?.();
          if (nextMs !== undefined && Number.isFinite(nextMs) && nextMs > 0) schedulePreCommitTimer(cap, nextMs);
        }, delayMs);
        preCommitTimers.add(timer);
      };
      const hooks = {
        ...deadline.hooks,
        nativeWork: () => { nativeWork = true; },
        failed: (error: unknown) => {
          if (!active() || controller.signal.aborted) return;
          failedBeforeSettlement = true;
          if (error instanceof ToolPreCommitTimeout) preCommitFailure = error;
          deadline.hooks.failed(error);
        }
      };
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) { abort(); return; }
      if (!this.watchedAttempt) {
        if (acceptanceCap) scheduleAcceptanceTimer(acceptanceCap, acceptanceCap.ms);
        for (const preCommit of preCommitCaps) schedulePreCommitTimer(preCommit, preCommit.ms);
      }
      void (async () => {
        try {
          const result = await withRoutingAttemptProgress(hooks, () => withStreamTextGate({ allow: deadline.open, commit: hooks.commit },
            () => run(source, controller.signal, () => { hooks.dispatch(); admittedAt = this.now(); }, caps)));
          if (hooks.commit()) settleResolve(result);
        } catch (error) {
          if (capTimedOut) return;
          // A known failure is recorded even when the deadline already ended this attempt.
          if (failedBeforeSettlement && (done || settled || budgetExpired || controller.signal.aborted)) {
            if (!signal.aborted) {
              const failure = error instanceof SourceError ? error : new SourceError('upstream', 'Adapter request failed');
              void fail(source, failure, admittedAt).catch(() => {});
            }
            return;
          }
          if (done || settled || budgetExpired || controller.signal.aborted) return;
          const failure = error instanceof SourceError ? error : new SourceError('upstream', 'Adapter request failed');
          // Both the recovery deadline and caller abort stay live while the failure
          // is recorded, so a slow health write cannot hold or wedge the request.
          recording = true;
          finish(true);
          release();
          deadline.hooks.failed(failure);
          try { await fail(source, failure, admittedAt); }
          catch (storageError) {
            settleReject(signal.aborted ? signal.reason : storageError);
            return;
          }
          settleReject(signal.aborted ? signal.reason : (deadline.unsafeFailure() ?? failure));
        } finally { release(); }
      })();
    });
  }
  async complete(request: ModelRequest, signal: AbortSignal, fallback?: (reason: SourceError, signal: AbortSignal) => Promise<Completion>, skipped = new Map<string, RouteSkip>()): Promise<Completion> {
    return withRoutingWorkload(currentRoutingWorkload(request), () => this.route(request, signal, fallback, skipped));
  }
  private async withTask(request: ModelRequest, explicit: boolean, complete: (task: Task, cwd: string) => Promise<Completion>) {
    const cwd = await realpath(request.cwd).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
        throw new RequestError('The working directory does not exist', { failureReason: 'request_cwd' });
      }
      throw error;
    });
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
    if (!task) {
      task = { original: taskTurns(request).at(-1) ?? '', switched: false, busy: true, lastUsedAt: startedNow };
      this.tasks.set(key, task);
    } else {
      if (task.busy) {
        const message = 'A request for this task is already running';
        // Never invite a replay while native work from a timed-out turn is settling.
        if (task.settling) throw new SourceError('upstream', message, undefined, undefined, { failureReason: 'task_cleanup' });
        throw new SourceError('task_busy', message + '. Retry when it finishes', 1, undefined, { failureReason: 'task_busy' });
      }
      task.busy = true;
      task.lastUsedAt = startedNow;
      const latestTurn = taskTurns(request).at(-1);
      if (latestTurn) task.original = latestTurn;
    }
    if (piSessionScope) task.piSessionScope = piSessionScope;
    const reserved = task;
    const release = () => {
      reserved.lastUsedAt = this.now();
      reserved.busy = false;
      this.pruneExpiredTasks(reserved.lastUsedAt, ttlMs);
      if (this.tasks.size > 1024) for (const [oldKey, oldTask] of this.tasks) {
        if (oldKey !== key && !oldTask.busy) { this.tasks.delete(oldKey); break; }
      }
    };
    try {
      return await complete(task, cwd);
    } finally {
      // A request can return at its deadline while native cleanup continues;
      // keep the task reserved until that work settles.
      const settling = task.settling;
      if (settling) void settling.then(() => { if (reserved.settling === settling) delete reserved.settling; release(); });
      else release();
    }
  }
  private async route(request: ModelRequest, signal: AbortSignal, fallback: ((reason: SourceError, signal: AbortSignal) => Promise<Completion>) | undefined, skipped: Map<string, RouteSkip>): Promise<Completion> {
    signal = AbortSignal.any([signal, this.shutdown.signal]);
    signal.throwIfAborted();
    await abortable(() => this.observation.refreshRoutingHistory(), signal);
    signal.throwIfAborted();
    const explicit = this.sources.some(source => source.id === request.model);
    return this.withTask(request, explicit, (task, cwd) => this.routeTask(request, signal, fallback, skipped, explicit, task, cwd));
  }
  private async routeTask(request: ModelRequest, signal: AbortSignal, fallback: ((reason: SourceError, signal: AbortSignal) => Promise<Completion>) | undefined,
    skipped: Map<string, RouteSkip>, explicit: boolean, task: Task, cwd: string): Promise<Completion> {
    const workload = currentRoutingWorkload(request);
    // A turn bound to a source without function-tool support switches (with handoff)
    // when the client attaches tools, unless the caller named that source explicitly.
    const toolsRequired = needsFunctionTools(request) && !explicit;
    const textRequest = textOnlyImageHistory(request);
    const imageRequired = textRequest === undefined;
    const checkInput = requestLimitCheck(this.observation, explicit);
    const attempted = new Set<string>(), refused = new Set<string>(), sizeRefused = new Set<string>();
    let quotaWait = !explicit && !fallback ? this.options.quotaWait : undefined;
    let imageRefusal: SourceError | undefined;
    const observedEligible = new Set<string>();
    const checking = new Map<string, Source>();
    const context = currentDiagnosticContext(), observeEligible = this.options.observeEligible;
    const shadow = !explicit && context?.usableOutput
      ? this.options.usableOutputShadow?.request(workload, request, signal) : undefined;
    if (shadow && context?.usableOutput) context.usableOutput.record = shadow.delivered;
    const reportEligible = (id: string, at: number) => {
      if (!context?.sink || !observeEligible || observedEligible.has(id)) return;
      observedEligible.add(id);
      withDiagnosticContext(context, () => observeEligible(id, at));
    };
    let lastSource = task.source;
    const failedAttemptBudgetMs = this.options.failedAttemptBudgetMs ?? MAX_FAILED_ATTEMPT_BUDGET_MS;
    const recoveryBudgeted = !explicit && Number.isFinite(failedAttemptBudgetMs) && failedAttemptBudgetMs > 0;
    // One recovery deadline starts at the first failed attempt and keeps that
    // attempt's elapsed time. Later attempts and every checking_routes wait
    // spend the same deadline. Both clocks count, as for attempt elapsed time.
    let recoveryStart: { wall: number; clock: number } | undefined;
    const recoveryLeft = () => recoveryStart === undefined ? Infinity
      : failedAttemptBudgetMs - Math.max(0, Date.now() - recoveryStart.wall, this.now() - recoveryStart.clock);
    const refusedRoutes = () => [...new Set([...refused, ...sizeRefused])];
    const recoveryError = (output?: string, replay: SourceError['replay'] = 'safe') => {
      const budgetError = new SourceError(
        'timeout',
        `Failed-attempt recovery budget (${Math.max(1, Math.round(failedAttemptBudgetMs / 1000))}s) exhausted after ${attempted.size} route${attempted.size === 1 ? '' : 's'}`,
        undefined,
        output,
        { failureReason: 'deadline' }
      );
      budgetError.requestRefusedRoutes = refusedRoutes();
      budgetError.replay = replay;
      budgetError.retryReason = 'recovery_timeout';
      return budgetError;
    };
    const recoveryExpired = () => recoveryBudgeted && recoveryLeft() <= 0;
    // The automatic unrouted fallback spends the same recovery deadline. A
    // reply accepted before the deadline finishes, as in runAttempt; if that
    // provider then fails, the deadline applies to the next one.
    const fallbackWithinRecovery = async (fallback: (reason: SourceError, signal: AbortSignal) => Promise<Completion>, failure: SourceError) => {
      const left = recoveryBudgeted ? recoveryLeft() : Infinity;
      if (!Number.isFinite(left)) return await fallback(failure, signal);
      if (left <= 0) throw recoveryError();
      const deadline = new AbortController();
      let sideEffects = false;
      let rejectAtDeadline: (reason: unknown) => void = () => {};
      const atDeadline = new Promise<never>((_resolve, reject) => { rejectAtDeadline = reject; });
      atDeadline.catch(() => {});
      const recovery = attemptDeadline(recoveryLeft, deadline, () => {
        if (deadline.signal.aborted) return;
        const error = recovery.unsafeFailure() ?? recoveryError(undefined, sideEffects ? 'unsafe' : 'safe');
        deadline.abort(error);
        rejectAtDeadline(error);
      }, () => !signal.aborted);
      const hooks = { ...recovery.hooks, nativeWork: () => { sideEffects = true; } };
      // Text is checked against the deadline before it reaches the client.
      const work = withRoutingAttemptProgress(hooks, () => withStreamTextGate({ allow: recovery.open, commit: hooks.commit },
        () => fallback(failure, AbortSignal.any([signal, deadline.signal]))));
      work.catch(() => {});
      atDeadline.catch(() => {
        // Return at the deadline; cleanup of started native work continues on
        // its own, and the task stays reserved until it settles.
        task.settling = work.then(() => {}, () => {});
      });
      try {
        return await Promise.race([work, atDeadline]);
      } catch (error) {
        signal.throwIfAborted();
        if (deadline.signal.aborted) throw deadline.signal.reason;
        throw error;
      } finally { recovery.close(); }
    };
    const capWait = (left: number) => Math.min(left, recoveryLeft());
    let yieldedMetadata = false, idleWaitEnds: number | undefined, coldProbeEnds: number | undefined, coldSettleEnds: number | undefined;
    const observation = this.observation;
    const skip = (source: string, block: NonNullable<DiagnosticEvent['reason']> | 'registry_retired') => {
      const reason = block === 'registry_retired' ? 'retired' : block;
      this.options.observe?.(source, reason, true);
      const liveLocal = !explicit && (reason === 'cooldown' || reason === 'unavailable')
        ? this.sources.find(candidate => candidate.id === source)?.localLimit?.()?.reason
        : undefined;
      const code = liveLocal ? 'quota' : reason === 'cooldown' || reason === 'retired' ? this.cooldown(source)?.code : undefined;
      const detail = liveLocal ? localLimitDetail(liveLocal) : observation.routeSkip(source, reason, code);
      if (detail) skipped.set(source, { detail, refusedRequest: reason === 'request_too_large' || reason === 'request_refused' });
    };
    const routedRequest = request.cwd === cwd ? request : { ...request, cwd };
    const routedTextRequest = textRequest && (textRequest.cwd === cwd ? textRequest : { ...textRequest, cwd });
    const blockReason = (source: Source, registry = this.options.registry()) =>
      this.evaluateRouteEligibility(source, routedRequest, registry, routedTextRequest, checkInput, sizeRefused.has(source.id));
    // Subscribe per request so a shared availability probe can identify
    // eligible backups while the current attempt is still running.
    const stopObserving = context?.sink && observeEligible ? observation.observePositiveAvailability((id, at) => {
      const source = checking.get(id);
      if (!source || signal.aborted || attempted.has(id) || blockReason(source)) return;
      reportEligible(id, at);
    }) : undefined;
    try {
      for (;;) {
        signal.throwIfAborted();
        if (recoveryExpired()) { if (!explicit) delete task.source; throw recoveryError(); }
        const currentRegistry = this.options.registry();
        const eligible: Candidate[] = [];
        const unknownCandidates: Candidate[] = [];
        let nextQuotaReset = Infinity;
        const retryTimes: number[] = [];
        let transient = false;
        let pendingWait: number | undefined;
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
          if (explicit && source.id !== request.model) continue;
          const blocked = blockReason(source, currentRegistry);
          if (blocked === 'context_not_approved' || blocked === 'request_too_large') {
            if (blocked === 'request_too_large') sizeRefused.add(source.id);
            skip(source.id, blocked);
            if (explicit) throw inputRefusalError(source.id, blocked);
            continue;
          }
          if (blocked === 'pending_setup' || blocked === 'trial_in_progress') {
            const wait = this.pendingWithinWindow(source.id);
            if (wait > 0) {
              transient = true;
              pendingWait = pendingWait === undefined ? wait : Math.min(pendingWait, wait);
            } else if (blocked === 'pending_setup') counts.unconfigured++;
            else counts.limited++;
            skip(source.id, blocked);
            continue;
          }
          if (blocked === 'cooldown') {
            const hold = this.cooldown(source.id);
            if (hold && hold.until > this.now()) {
              if (Number.isFinite(hold.until)) { retryTimes.push(hold.until); transient = true; }
              if (quotaWait && !attempted.has(source.id) && hold.code === 'quota'
                && observation.sharedQuotaRetryAt(source.id) === hold.until) {
                nextQuotaReset = Math.min(nextQuotaReset, hold.until);
              }
              if (hold.code !== 'quota') counts.errored++;
              else if (observation.sharedQuotaRetryAt(source.id) !== undefined || !countLocal(source)) counts.limited++;
            } else countLocal(source);
            skip(source.id, blocked);
            continue;
          }
          if (blocked && blocked !== 'request_refused') {
            if (blocked === 'unavailable' || blocked === 'retired') counts.errored++;
            skip(source.id, blocked);
            continue;
          }
          if (attempted.has(source.id)) {
            // This call cannot repeat this source. The next call can try it now, unless it refused the request itself.
            if (!refused.has(source.id)) { retryTimes.push(this.now()); transient = true; }
            skip(source.id, refused.has(source.id) ? (sizeRefused.has(source.id) ? 'request_too_large' : 'request_refused') : 'already_attempted');
            continue;
          }
          if (blocked === 'request_refused') {
            if (multiTurnHistoryUnsupported(source, routedRequest)) {
              counts.errored++;
              this.options.observe?.(source.id, blocked, true);
              skipped.set(source.id, { detail: 'multi-turn conversation history unsupported' });
              continue;
            }
            const missUntil = this.gateMissUntil(source.id);
            if (missUntil) { retryTimes.push(missUntil); transient = true; }
            counts.errored++;
            this.options.observe?.(source.id, blocked, true);
            skipped.set(source.id, { detail: gateSkip(missUntil) });
            continue;
          }
          const adapter = currentRegistry.adapters.find(entry => entry.id === source.id)!;
          const available = this.availability.peek(source.id);
          const candidate: Candidate = { source, adapter };
          if (explicit || source.id === task.source || available === true) {
            eligible.push(candidate);
            if (available === true) reportEligible(source.id, this.now());
          }
          else if (available === undefined) {
            if (this.availability.isUnsettled(source.id)) eligible.push({ ...candidate, metadataDenied: true });
            else unknownCandidates.push(candidate);
          }
          else if (metadataOnlyDenial(observation.errorCode(source.id), observation.failureCause(source.id))) {
            // Metadata orders routes but never blocks one: only a real request can bench a route.
            eligible.push({ ...candidate, metadataDenied: !observation.servedSinceFailure(source.id) });
          }
          else {
            // This live allowance check can discover a reset the router did not know at entry.
            const checked = this.cooldown(source.id);
            const checkedUntil = checked?.until;
            const cause = observation.failureCause(source.id);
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
        // Checks never replace the selected adapter's fresh dispatch guards.
        if (stopObserving) {
          checking.clear();
          for (const source of unknown) checking.set(source.id, source);
        }
        const startedChecks = unknown.length ? this.availability.start(unknown) : 0;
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
          const left = capWait(coldProbeEnds - Date.now());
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
          // Wait once for a provider-confirmed reset, then rerun the normal
          // admission checks. Never clear a hold or replay an attempted route.
          const waitMs = quotaWait ? nextQuotaReset - this.now() : Infinity;
          if (quotaWait && waitMs <= 2000 && waitMs < recoveryLeft()) {
            const wait = quotaWait;
            quotaWait = undefined;
            if (waitMs > 0) {
              observeRequestPhase('checking_routes');
              await wait(waitMs, signal);
            }
            continue;
          }
          // No source lists image input at all: that is the request's shape, not quota, so say so as an invalid request.
          const imageRefused = imageRequired && !this.sources.some(source => (!explicit || source.id === request.model)
            && !this.options.unrouted?.has(source.id)
            && (!toolsRequired || !toolRouteBlockReason(source))
            && this.imageListed(source.id));
          const toolRefusedCount = [...refused].filter(id => !sizeRefused.has(id)).length;
          const requestRefusedRoutes = refusedRoutes();
          const failure = imageRefused ? new RequestError('This request needs an image, but no source on this route accepts image input; remove the image or continue in text')
            : imageRefusal && !transient ? new SourceError('refused', imageRefusal.message, undefined, undefined, imageRefusal.diagnostics)
            : this.exhausted(toolsRequired, retryTimes, toolRefusedCount, transient, pendingWait, counts, sizeRefused.size, requestRefusedRoutes);
          // Keep the task reserved until its fallback has settled.
          if (!explicit && fallback) return await fallbackWithinRecovery(fallback, failure);
          throw failure;
        }
        const boundCandidate = eligible.find(candidate => candidate.source.id === task.source);
        const boundMain = boundCandidate !== undefined;
        // When only metadata-denied or just-truncated routes are ready while fresh probes are still in flight,
        // wait briefly so a healthy alternative route can join the draw before falling back to them.
        const avoidingTruncated = !explicit && task.lastTruncatedSource !== undefined;
        if (!boundMain && eligible.every(candidate => candidate.metadataDenied || (avoidingTruncated && candidate.source.id === task.lastTruncatedSource)) && unknownCandidates.length && this.availability.hasPending()) {
          const pending = unknownCandidates.some(candidate => this.availability.isPending(candidate.source.id));
          if (pending) {
            const nowMs = Date.now();
            const cap = coldProbeEnds ?? (nowMs + COLD_PROBE_SETTLE_MS);
            coldSettleEnds ??= Math.min(cap, nowMs + COLD_PROBE_SETTLE_MS);
            const waitLeft = capWait(coldSettleEnds - nowMs);
            if (waitLeft > 0) {
              observeRequestPhase('checking_routes');
              await this.availability.changed(signal, waitLeft);
              continue;
            }
          }
        }
        const idle = eligible.filter(candidate => !this.busy(candidate.source.id));
        // A first draw and a fallback (the bound source failed or is benched) prefer idle capacity. Sources whose
        // admission metadata is still being fetched may be idle, so wait for those checks (each is deadline bounded;
        // a first draw's total wait is FIRST_DRAW_IDLE_WAIT_MS) before sharing a source that is busy with another
        // task. A bound source never waits.
        const joining = unknownCandidates.map(candidate => candidate.source);
        if (!boundMain && !idle.length && joining.length && this.availability.hasPending()) {
          idleWaitEnds ??= Date.now() + (task.source === undefined && !task.switched ? FIRST_DRAW_IDLE_WAIT_MS : Infinity);
          const left = capWait(idleWaitEnds - Date.now());
          if (left > 0) { observeRequestPhase('checking_routes'); await this.availability.changed(signal, Number.isFinite(left) ? left : undefined); continue; }
        }
        const ready = boundMain || !idle.length ? eligible : idle;
        if (ready === idle) for (const candidate of eligible) if (!idle.includes(candidate)) skip(candidate.source.id, 'idle_route_preferred');
        let selected = boundMain ? boundCandidate : undefined;
        // A pinned session keeps its route across turns and switches only on failure,
        // quota/unavailability, idle expiry, or a new session ID.
        const bound = selected !== undefined && selected.source.id === task.source;
        let deferred: Candidate[] | undefined;
        if (!selected) {
          const random = this.options.random ?? Math.random;
          const alternatives = !explicit && task.lastTruncatedSource
            ? ready.filter(candidate => candidate.source.id !== task.lastTruncatedSource)
            : ready;
          const candidates = alternatives.length ? alternatives : ready;
          const adaptive = !explicit && candidates.length > 1 ? this.options.adaptiveCapacity : undefined;
          const evidenceFor = (route: Candidate) => ({
            local: observation.localEvidence(route.source.id, workload),
            prior: this.options.fleetPrior?.(route.source.id)
          });
          const evidence = adaptive && new Map(candidates.map(route => [route, evidenceFor(route)]));
          const describe = (route: Candidate) => evidence?.get(route) ?? evidenceFor(route);
          const weights = adaptive && capacityWeights(candidates, adaptive, observation, this.now(), describe, toolsRequired);
          const pool = weights ? candidates.filter(route => weights.has(route)) : candidates;
          if (pool.length < candidates.length) deferred = candidates.filter(route => !pool.includes(route));
          const penaltyFor = (route: Candidate) => {
            const metadata = route.metadataDenied ? METADATA_DENIED_PENALTY : 1;
            const penalty = metadata * (weights?.get(route) ?? 1);
            return penalty === 1 ? {} : { metadataPenalty: penalty };
          };
          selected = drawPosterior(pool, route => ({ ...penaltyFor(route), ...describe(route) }), toolsRequired, random);
          if (shadow && context?.sink) {
            try {
              const alternate = shadow.draw(pool, route => ({ source: route.source.id, ...penaltyFor(route) }), toolsRequired);
              if (alternate && alternate !== selected) context.sink.record({ version: 1, id: randomUUID(), at: Date.now(),
                requestId: context.requestId, kind: context.kind, type: 'route.shadow', source: selected.source.id,
                shadowSource: alternate.source.id });
            } catch { /* The experiment must never affect routing. */ }
          }
        }
        for (const candidate of ready) if (candidate !== selected) skip(candidate.source.id,
          bound ? 'sticky_binding' : deferred?.includes(candidate) ? 'capacity_deferred' : 'weighted_draw');
        const unreserve = this.reserve(selected.source.id);
        const previousSource = task.source ?? lastSource;
        const switched = task.switched || (!bound && task.source !== undefined);
        const endSwitch = switched ? observation.beginSwitch(previousSource, selected.source.id) : () => {};
        let release = () => {};
        let canFailOver: (() => boolean) | undefined;
        const attemptClockStart = this.now();
        const attemptWallStart = Date.now();
        const elapsed = () => Math.max(0, this.now() - attemptClockStart, Date.now() - attemptWallStart);
        try {
          const handoff = switched && !explicit && !selected.source.acceptsRequest;
          const handoffPrompt = handoff && task.original ? task.original : undefined;
          signal.throwIfAborted();
          // Keep this check and attempt dispatch synchronous.
          const liveRegistry = this.options.registry();
          const blocked = blockReason(selected.source, liveRegistry);
          if (blocked) { skip(selected.source.id, blocked); continue; }
          const adapter = liveRegistry.adapters.find(entry => entry.id === selected.source.id)!;
          const primaryPayload: ModelRequest = { ...routeInput(adapter, request, textRequest), cwd,
            ...(handoffPrompt === undefined ? {} : { handoffPrompt }) };
          // Route selection can use up the last of the deadline; never dispatch past it.
          if (recoveryExpired()) { if (!explicit) delete task.source; throw recoveryError(); }
          if (!explicit) release = this.claimTrial(selected.source.id);
          lastSource = selected.source.id;
          task.switched = switched;
          attempted.add(selected.source.id);
          this.options.observe?.(selected.source.id, request.model === selected.source.id ? 'explicit' : task.switched ? 'fallback' : bound ? 'sticky' : 'weighted');
          const primary = selected.source;
          const otherSources = !explicit
            ? this.sources.filter(candidate => candidate.id !== primary.id && !this.options.unrouted?.has(candidate.id))
            : [];
          const unroutedSources = !explicit && fallback
            ? this.sources.filter(candidate => candidate.id !== primary.id && this.options.unrouted?.has(candidate.id))
            : [];
          const hasOpaqueFallback = !explicit && fallback !== undefined && unroutedSources.length === 0;
          const hasPotentialBackup = otherSources.length > 0 || unroutedSources.length > 0 || hasOpaqueFallback;
          const backupAvailable = (id: string) => {
            const available = this.availability.peek(id);
            return available === true || available === undefined
              || metadataOnlyDenial(observation.errorCode(id), observation.failureCause(id));
          };
          const unroutedBlockReason = (candidate: Source, backupRegistry: Registry) => {
            const id = candidate.id;
            if (routedRequest.piSession && !(this.listed(id) && this.gateEligibleForDispatch(id))) return 'request_refused';
            if (this.registered(id, backupRegistry)) {
              return this.evaluateRouteEligibility(candidate, routedRequest, backupRegistry, routedTextRequest, checkInput);
            }
            const imageUnsupported = routedTextRequest !== routedRequest && !this.supportsInput(id, true);
            if (imageUnsupported && !routedTextRequest) return 'input_unsupported';
            const payload = imageUnsupported && routedTextRequest ? routedTextRequest : routedRequest;
            return sourceBlock(candidate, payload, checkInput, this.options.pending, this);
          };
          const hasEligibleBackup = () => {
            if (hasOpaqueFallback) return true;
            const backupRegistry = this.options.registry();
            if (otherSources.some(candidate => !attempted.has(candidate.id) && !blockReason(candidate, backupRegistry) && backupAvailable(candidate.id))) {
              return true;
            }
            // The automatic fallback chain dispatches unrouted routes without consulting cached availability probes.
            return unroutedSources.some(candidate => !attempted.has(candidate.id) && !unroutedBlockReason(candidate, backupRegistry));
          };
          canFailOver = hasEligibleBackup;
          const nextBackupEligibleAt = (): number | undefined => {
            if (hasOpaqueFallback) return undefined;
            const backupRegistry = this.options.registry();
            const now = this.now();
            let earliest = Infinity;
            const inspect = (candidate: Source, routed: boolean) => {
              const id = candidate.id;
              if (attempted.has(id) || (routed && !backupAvailable(id))) return;
              const blocked = routed ? blockReason(candidate, backupRegistry) : unroutedBlockReason(candidate, backupRegistry);
              if (!blocked) {
                earliest = Math.min(earliest, now + 1);
                return;
              }
              if (blocked === 'cooldown') {
                const registered = routed || this.registered(id, backupRegistry);
                if (registered) {
                  const adapter = backupRegistry.adapters.find(entry => entry.id === id);
                  if (adapter && !this.gateEligible(adapter, backupRegistry)) return;
                }
                const hold = registered ? this.cooldown(id, workload) : undefined;
                if (hold && hold.until === Infinity) return;
                const holdUntil = hold && hold.until > now ? hold.until : 0;
                const local = candidate.localLimit?.() ?? (routed ? observation.activeLocalLimit(id) : undefined);
                const localUntil = local?.retryAt !== undefined && local.retryAt > now ? local.retryAt : 0;
                const missUntil = registered ? this.gateMissUntil(id) : 0;
                const readyAt = Math.max(holdUntil, localUntil, missUntil > now ? missUntil : 0);
                if (readyAt > now && Number.isFinite(readyAt)) earliest = Math.min(earliest, readyAt);
                return;
              }
              if (blocked === 'request_refused' && !multiTurnHistoryUnsupported(candidate, routedRequest)) {
                const missUntil = this.gateMissUntil(id);
                if (missUntil > now && Number.isFinite(missUntil)) earliest = Math.min(earliest, missUntil);
              }
            };
            for (const candidate of otherSources) inspect(candidate, true);
            for (const candidate of unroutedSources) inspect(candidate, false);
            return Number.isFinite(earliest) ? earliest : undefined;
          };
          const run = async (source: Source, child: AbortSignal, markAdmitted: () => void, caps?: AttemptCaps) => {
            markAdmitted();
            const dispatch = () => this.watchedAttempt?.(source, primaryPayload, child, caps)
              ?? this.options.attempt?.(source, primaryPayload, child)
              ?? observation.complete(source, primaryPayload, child);
            return dispatchRoute(explicit ? undefined : this, source.id,
              shadow ? () => shadow.track(source.id, child, dispatch) : dispatch);
          };
          const fail = async (source: Source, failure: SourceError, admittedAt: number) => {
            if (failure.code === 'cancelled') return;
            if (!explicit && failure.diagnostics?.failureReason === 'request_model') {
              this.recordGateMiss(source.id);
              skipped.set(source.id, { detail: 'no live model passed the model gate' });
              return;
            }
            let skip = failureSkip(observation, source.id, failure);
            if (localRequestRefusal(failure)) {
              refused.add(source.id);
              if (sizeRefusal(failure)) sizeRefused.add(source.id);
              else if (textRequest !== request && failure.diagnostics?.failureReason === 'request_body' && this.supportsInput(source.id, true)) {
                imageRefusal ??= failure;
                skip = { detail: 'no free vision model is currently available' };
              }
            }
            skipped.set(source.id, skip);
            await this.recordFailure(source.id, failure, admittedAt);
          };
          const initialBudgetEndsAt = recoveryStart === undefined ? Date.now() + failedAttemptBudgetMs : undefined;
          // If the first attempt was accepted and later fails replayably with zero output committed,
          // start the recovery window cleanly instead of letting attempt 1's own post-acceptance
          // runtime starve eligible backups before any backup route is tried.
          const onAcceptedFailure = (error: unknown) => {
            if (!recoveryBudgeted || recoveryStart !== undefined) return;
            if (error instanceof SourceError && (!canReplay(error) || error.retryReason === 'recovery_timeout')) return;
            if (!hasEligibleBackup()) return;
            recoveryStart = { wall: Date.now(), clock: this.now() };
          };
          const liveBudget = recoveryBudgeted
            ? {
                remaining: () => recoveryStart === undefined ? initialBudgetEndsAt! - Date.now() : recoveryLeft(),
                error: recoveryError,
                onAcceptedFailure
              }
            : undefined;
          const configuredAcceptanceCap = this.options.attemptAcceptanceMs ?? ATTEMPT_ACCEPTANCE_MS;
          const recoveryAcceptanceCap = this.options.recoveryAttemptAcceptanceMs ?? RECOVERY_ATTEMPT_ACCEPTANCE_MS;
          const effectiveAcceptanceCap = recoveryStart !== undefined && liveBudget !== undefined
            && Number.isFinite(configuredAcceptanceCap) && configuredAcceptanceCap > 0
            && Number.isFinite(recoveryAcceptanceCap) && recoveryAcceptanceCap > 0
            ? Math.min(configuredAcceptanceCap, recoveryAcceptanceCap)
            : configuredAcceptanceCap;
          const budgetRemainingMs = liveBudget ? Math.max(0, liveBudget.remaining()) : Infinity;
          const preAcceptanceCapMs = !explicit && hasPotentialBackup
            && Number.isFinite(effectiveAcceptanceCap) && effectiveAcceptanceCap > 0
            && effectiveAcceptanceCap < budgetRemainingMs
            ? effectiveAcceptanceCap : undefined;
          const configuredPreCommitCap = this.options.toolPreCommitStallMs ?? TOOL_PRE_COMMIT_STALL_MS;
          const configuredFirstPreCommitCap = this.options.firstToolPreCommitStallMs ?? FIRST_TOOL_PRE_COMMIT_STALL_MS;
          const firstPreCommitCapMs = toolsRequired && attempted.size === 1 && primary.inferenceOnly === true
            && Number.isFinite(configuredFirstPreCommitCap) && configuredFirstPreCommitCap > 0
            ? configuredFirstPreCommitCap : undefined;
          const recoveryPreCommitCap = this.options.recoveryToolPreCommitStallMs ?? RECOVERY_TOOL_PRE_COMMIT_STALL_MS;
          const preCommitCaps: { ms: number; requiresBackup: boolean }[] = [];
          if (toolsRequired) {
            const hasGeneralCap = Number.isFinite(configuredPreCommitCap) && configuredPreCommitCap > 0;
            if (recoveryStart !== undefined && hasGeneralCap && hasPotentialBackup) {
              const baseRecoveryCap = Number.isFinite(recoveryPreCommitCap) && recoveryPreCommitCap > 0
                ? Math.min(configuredPreCommitCap, recoveryPreCommitCap)
                : configuredPreCommitCap;
              // Reserve room within the remaining recovery budget so a stalling route aborts
              // with enough time left to dispatch and accept an eligible backup route.
              const backupReserveMs = Number.isFinite(budgetRemainingMs)
                ? Math.min(
                    Number.isFinite(effectiveAcceptanceCap) && effectiveAcceptanceCap > 0 ? effectiveAcceptanceCap : Infinity,
                    Math.floor(budgetRemainingMs / 2)
                  )
                : 0;
              const budgetDerivedCap = Number.isFinite(budgetRemainingMs)
                ? Math.max(1, budgetRemainingMs - backupReserveMs)
                : Infinity;
              const effectiveRecoveryCap = Math.min(baseRecoveryCap, budgetDerivedCap);
              if (effectiveRecoveryCap < configuredPreCommitCap) {
                preCommitCaps.push({ ms: effectiveRecoveryCap, requiresBackup: true });
              }
            }
            if (hasGeneralCap && (recoveryStart !== undefined || hasPotentialBackup)) {
              preCommitCaps.push({ ms: configuredPreCommitCap, requiresBackup: recoveryStart === undefined });
            }
            if (firstPreCommitCapMs !== undefined) preCommitCaps.push({ ms: firstPreCommitCapMs, requiresBackup: false });
          }
          const result = await this.runAttempt(primary, signal, run, source => { task.source = source.id; },
            unreserve, fail, { budget: liveBudget, preAcceptanceCapMs, preCommitCaps, firstPreCommitCapMs, hasEligibleBackup, nextBackupEligibleAt });
          signal.throwIfAborted();
          const chosen = primary.id;
          task.source = chosen;
          task.switched = false;
          answeredBy.set(result, chosen);
          if (result.finishReason === 'length') {
            delete task.source;
            if (!explicit) task.lastTruncatedSource = chosen;
            else delete task.lastTruncatedSource;
          } else {
            delete task.lastTruncatedSource;
            this.healthy(chosen);
          }
          return result;
        } catch (error) {
          const failure = error instanceof SourceError ? error : new SourceError('upstream', 'Adapter request failed');
          signal.throwIfAborted();
          if (!explicit) delete task.source;
          if (failure.retryReason === 'recovery_timeout') {
            failure.requestRefusedRoutes = refusedRoutes();
            throw failure;
          }
          if (!canReplay(failure)) throw failure;
          if (failure.code !== 'quota' || !failure.sharedQuota || failure.diagnostics?.httpStatus !== 429) quotaWait = undefined;
          if (failure instanceof ToolPreCommitTimeout && (!canFailOver?.() || recoveryExpired())) throw failure;
          // A named source has no other route to try: report its own failure, not an empty pool. That includes
          // a reply cut at the output budget, which is not a context refusal.
          if (explicit && failure instanceof RequestError) throw failure;
          if (explicit && selected.source.supportsFunctionTools && failure.diagnostics?.failureReason === 'request_tools') {
            throw new RequestError(failure.message);
          }
          if (explicit && !localRequestRefusal(failure)) throw failure;
          if (recoveryBudgeted && recoveryStart === undefined) {
            const spent = elapsed();
            recoveryStart = { wall: Date.now() - spent, clock: this.now() - spent };
          }
          if (recoveryExpired()) throw recoveryError(failure.output, failure.replay ?? 'safe');
          task.switched = true;
          yieldedMetadata = false;
          idleWaitEnds = undefined;
          coldSettleEnds = undefined;
          // With a recovery deadline, the cold-probe wait is granted once per
          // request, so retries spend the budget on routes, not fresh probe waits.
          if (!recoveryBudgeted) coldProbeEnds = undefined;
        } finally { release(); unreserve(); endSwitch(); }
      }
    } finally {
      stopObserving?.();
    }
  }
  async close() {
    this.shutdown.abort(new SourceError('cancelled', 'Routing stopped'));
    if (this.ownsAvailability) await this.availability.close();
  }
}
