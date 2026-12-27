import { qualificationFingerprint, removedAdapters, adapterModels } from '../registry.js';
import { liveOfferIds, servedContext } from '../model-gate.js';
import { catalogModelOrder } from './model-catalog.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isQuotaLow, quotaPolicyFor, scheduledQuotaRefill } from './quota-policy.js';
import { isKeyAuthRejection, isStaleAuthRejection } from './dead-key.js';
import { currentDiagnosticContext, withDiagnosticContext } from './diagnostic-types.js';
import type { DiagnosticContext, DiagnosticEvent } from './diagnostic-types.js';
import type { DiagnosticsStore } from './diagnostics.js';
import type { CapacityScopeKey, RoutingHistory } from './routing-history.js';
import { currentRoutingWorkload, localRequestRefusal, outputTruncation, quotaHintSeconds, withRoutingWorkload } from './routing-history.js';
import { SourceAvailability } from './source-availability.js';
import { NO_CREDIT_REASON, classifySourceError, parkedAccountError } from './provider-error.js';
import { textOnlyImageHistory } from './image-input.js';
import { StickyRouter, ToolPreCommitTimeout, chainFailure, sourceBlock, requestLimitCheck, dispatchRoute, failureSkip, inputRefusalError, gateSkip, multiTurnHistoryUnsupported } from './routing.js';
import type { AcceptanceCap, AttemptCaps, RoutingOptions } from './routing.js';
import { inputLimitModel, SourceStatus } from './source-status.js';
import type { ObservationGuard, PoolSnapshot } from './source-status.js';
import type { MaintenanceEntry, MaintenanceResult } from './maintenance.js';
import { MAINTENANCE_CHECK_TIMEOUT } from './maintenance.js';
import { TRANSIENT_RETRY_WINDOW_SECONDS } from './quota-timing.js';
import {
  NO_TOOL_SOURCE,
  PoolExhaustedError,
  RequestError,
  SharedQuotaDispatchError,
  SourceError,
  answeredBy,
  canReplay,
  preventReplay,
  completionResponseBytes,
  failureLabel,
  effectiveReasoningEffort,
  isLocalLimitReason,
  isTimeoutAbortReason,
  localLimitDetail,
  markProviderDeadlineFailure,
  withSkippedRoutes,
  needsFunctionTools,
  observeRequestInput,
  replayTimeout,
  toolCapable,
  toolRouteBlockReason,
  unsupportedToolTypes,
  withCapacityDispatch
} from './source-contract.js';
import { guardToolCalls } from './tool-validation.js';
import type { Completion, ModelRequest, RouteSkip, Source, Tool } from './source-contract.js';
import { routingAcceptance, routingAttemptHooks, withStreamTextObserver } from './attempt-context.js';
import type { StreamTextObserver } from './attempt-context.js';
import { PROVIDER_TIMING, abortable, providerTiming, withProviderLiveness } from './provider-liveness.js';

export * from './source-contract.js';
export { guardToolCalls };
export * from './attempt-context.js';
type RetryContext = Pick<ModelRequest, 'publicContext' | 'imageInput' | 'requireImage'>;
export interface DemandPressureEvent {
  reason: 'dispatch' | 'low_quota';
  source: Source;
  activeRequests: number;
}
// Identifies each distinct client request across provider attempts.
const activeRequestScope = new AsyncLocalStorage<symbol>();
export class Sources {
  private router: StickyRouter | undefined;
  // Registry-aware retirement and back-off state for a fixed source chain (no routed pool).
  private chainRouter: StickyRouter | undefined;
  private observation: SourceStatus;
  private availability: SourceAvailability;
  private activeRequestAttempts = new Map<symbol, number>();
  private activeBySource = new Map<string, number>();
  private maintenance: (() => Record<string, MaintenanceEntry>) | undefined;
  private diagnostics: DiagnosticsStore | undefined;
  private timing: typeof PROVIDER_TIMING | undefined;
  readonly preparing = new Set<string>();
  // Foreground signups must not probe or dispatch incomplete sources. Routine
  // background checks remain metadata and do not interrupt already-bound work.
  readonly pending = new Set<string>();
  // An exact-ID setup probe may run without admitting that source to the pool.
  readonly verifying = new Set<string>();
  constructor(public readonly sources: Source[], private routing?: RoutingOptions, private disabledModels: ReadonlySet<string> = new Set(),
    timing?: typeof PROVIDER_TIMING | number, modelOverride?: (id: string) => string | undefined) {
    if ((!sources.length && !disabledModels.size) || new Set(sources.map(s => s.id)).size !== sources.length) throw new Error('Configure distinct grunt sources');
    // Offline replays can compare runtimes using a single scaled window.
    this.timing = typeof timing === 'number' ? { acceptanceMs: timing, silenceMs: timing } : timing;
    this.observation = new SourceStatus(sources.map(source => source.id), routing?.now, {
      open: id => this.dispatchEligible(id), dropped: id => this.dropped?.(id),
      limitModel: id => {
        const override = modelOverride?.(id);
        return this.registeredRouter?.inputLimitModel(id, override) ?? inputLimitModel(id, undefined, override);
      },
      capacitySources: () => this.sources,
    });
    this.availability = new SourceAvailability(this.observation);
    this.observation.observePositiveAvailability(id => {
      const source = this.sources.find(candidate => candidate.id === id);
      if (source && isQuotaLow(source.quotaObserved?.())) this.notifyDemand('low_quota', source);
    });
    if (routing) this.router = this.createRouter(routing);
  }
  setChainRegistry(registry: RoutingOptions['registry'], localOptIns?: RoutingOptions['localOptIns']) {
    // Mixed source configurations preserve their normal fixed route chain. This router never
    // draws or dispatches; it only tracks retirement, model-gate policy, and back-off over the shared observations.
    if (!this.router) {
      this.chainRouter = this.createRouter({
        registry, fixedChain: true,
        ...(localOptIns ? { localOptIns } : {})
      });
    }
  }
  // A source outside the registry beside a routed pool (docs/router.md): it is
  // selectable by model id and tried only after every routed source fails.
  private unrouted(id: string) { return this.routing?.unrouted?.has(id) ?? false; }
  private get registeredRouter() { return this.router ?? this.chainRouter; }
  private createRouter(routing: RoutingOptions) {
    const attemptAcceptanceMs = routing.attemptAcceptanceMs ?? this.timing?.acceptanceMs;
    return new StickyRouter(this.sources, { ...routing, ...(attemptAcceptanceMs === undefined ? {} : { attemptAcceptanceMs }),
      pending: this.pending, disabled: this.disabledModels, observation: this.observation, availability: this.availability,
      scheduleRecovery: (id, at) => this.maintenanceRecovery?.(id, at),
      dropped: id => { if (this.observation.observedAvailable(id) !== false) this.dropped?.(id); },
      observeEligible: (source, at) => {
        const context = currentDiagnosticContext();
        context?.sink?.record({ version: 1, id: randomUUID(), at, requestId: context.requestId, kind: context.kind, type: 'route.eligible', source });
      },
      observe: this.observeRoute }, this.attempt);
  }
  private observeRoute = (source: string, reason?: DiagnosticEvent['reason'], skipped = false) => {
    const context = currentDiagnosticContext();
    // A skip for Grunt's own pacing or busy guard says so in the request log.
    const local = skipped && (reason === 'cooldown' || reason === 'unavailable')
      ? (this.sources.find(candidate => candidate.id === source)?.localLimit?.()?.reason ?? this.observation.localLimit(source))
      : undefined;
    context?.sink?.record({ version: 1, id: randomUUID(), at: Date.now(), requestId: context.requestId, kind: context.kind,
      type: skipped ? 'route.skip' : 'route.selection', source, ...(reason ? { reason } : {}), ...(skipped ? { outcome: 'skipped' } : {}),
      ...(local ? { failureReason: local } : {}) });
  };
  // One routed call to one source, with the provider watchdog.
  private attempt = async (source: Source, request: ModelRequest, signal: AbortSignal, caps?: AttemptCaps): Promise<Completion> => {
    const timed: Source = { id: source.id, supportsFunctionTools: toolCapable(source), available: () => source.available(), complete: (r, s, output) => this.watchProvider(source, r, s, output, caps) };
    const requestKey = activeRequestScope.getStore() ?? Symbol('attempt');
    const wasSignInRejected = source.signInRejected?.() === true;
    const wasOpenBefore = this.observation.observedAvailable(source.id) === true;
    this.activeRequestAttempts.set(requestKey, (this.activeRequestAttempts.get(requestKey) ?? 0) + 1);
    this.activeBySource.set(source.id, (this.activeBySource.get(source.id) ?? 0) + 1);
    this.notifyDemand('dispatch', source);
    try {
      const result = await this.observation.complete(timed, request, signal);
      signal.throwIfAborted();
      if (!wasSignInRejected && source.signInRejected?.() === true) {
        console.error(`grunt source: ${source.id} saved API key rejected; queuing background signup`);
        try { this.dropped?.(source.id); } catch { /* Signup triggers cannot change routing. */ }
      }
      return result;
    }
    catch (error) {
      const classified = error instanceof SourceError && ['logged_out', 'quota', 'refused'].includes(error.code);
      if ((!signal.aborted || classified) && error instanceof SourceError && error.code !== 'cancelled' && !(error instanceof SharedQuotaDispatchError)) {
        // The fixed chain below logs its own failures.
        if (this.router && !this.unrouted(source.id)) console.error(`grunt source: ${source.id} failed (${failureLabel(error)}) for model ${this.safeModel(request.model)}`);
        try { source.failed?.(error); } catch { /* Diagnostics must never affect routing. */ }
        // SourceStatus.failed notifies dropped() only when the route was previously observed open.
        // A cold saved-key auth rejection (or a fallback that then failed, e.g. 401 -> anon 429)
        // still needs to report the dead key and queue background re-signup.
        if (!wasSignInRejected && source.signInRejected?.() === true) {
          console.error(`grunt source: ${source.id} saved API key rejected; queuing background signup`);
          if (!wasOpenBefore || this.openRoute(source.id)) {
            try { this.dropped?.(source.id); } catch { /* Signup triggers cannot change routing. */ }
          }
        } else if (isKeyAuthRejection(error) && !isStaleAuthRejection(error) && (!wasOpenBefore || this.openRoute(source.id))) {
          try { this.dropped?.(source.id); } catch { /* Signup triggers cannot change routing. */ }
        }
      }
      throw error;
    } finally {
      const remaining = (this.activeRequestAttempts.get(requestKey) ?? 1) - 1;
      if (remaining > 0) this.activeRequestAttempts.set(requestKey, remaining);
      else this.activeRequestAttempts.delete(requestKey);
      const left = (this.activeBySource.get(source.id) ?? 1) - 1;
      if (left > 0) this.activeBySource.set(source.id, left);
      else this.activeBySource.delete(source.id);
      if (isQuotaLow(source.quotaObserved?.())) this.notifyDemand('low_quota', source);
    }
  };
  private watchProvider(source: Source, request: ModelRequest, caller: AbortSignal, output?: () => void, caps?: AttemptCaps): Promise<Completion> {
    caller.throwIfAborted();
    const timing = this.timing ?? providerTiming(source.acceptanceTimeoutMs);
    const hooks = routingAttemptHooks();
    const deadline = new AbortController();
    const signal = AbortSignal.any([caller, deadline.signal]);
    let timer: NodeJS.Timeout | undefined, capTimer: NodeJS.Timeout | undefined, graceTimer: NodeJS.Timeout | undefined;
    const preCommitTimers = new Set<NodeJS.Timeout>();
    let finished = false, awaitingAcceptance = false, nativeWork = false;
    let cutoffFired = false;
    let cutoffError: unknown;
    let rejectCutoff: (reason: unknown) => void;
    const cutoff = new Promise<never>((_, reject) => {
      rejectCutoff = reject;
    });
    const triggerCutoff = (reason: unknown) => {
      if (!cutoffFired) {
        cutoffFired = true;
        cutoffError = reason;
      }
      if (!source.classifiesAbortError || !isTimeoutAbortReason(reason)) {
        rejectCutoff(reason);
        return;
      }
      if (!graceTimer) {
        graceTimer = setTimeout(() => rejectCutoff(reason), 5000);
        graceTimer.unref();
      }
    };
    const timeout = (kind: 'acceptance' | 'silence' | 'pre_commit', ms: number) => {
      if (finished && !nativeWork) return;
      finished = true;
      if (caller.aborted) { triggerCutoff(caller.reason); return; }
      const detail = kind === 'acceptance' ? 'did not accept the request' : 'was silent';
      const error = kind === 'pre_commit' ? new ToolPreCommitTimeout(source.id, ms)
        : replayTimeout(`${source.id} ${detail} for ${ms / 1000} seconds`, !nativeWork);
      markProviderDeadlineFailure(error);
      deadline.abort(error);
      triggerCutoff(error);
    };
    const arm = () => {
      clearTimeout(timer);
      const limit = awaitingAcceptance ? timing.acceptanceMs : timing.silenceMs;
      timer = setTimeout(() => timeout(awaitingAcceptance ? 'acceptance' : 'silence', limit), limit);
    };
    const cancel = () => {
      finished = true;
      // Let delegated tools finish their abort cleanup before the caller returns.
      if (nativeWork) return;
      clearTimeout(timer);
      clearTimeout(capTimer);
      for (const preCommitTimer of preCommitTimers) clearTimeout(preCommitTimer);
      preCommitTimers.clear();
      triggerCutoff(caller.reason);
    };
    caller.addEventListener('abort', cancel, { once: true });
    // Buffered transports have no early receipt signal and use the silence window
    // from dispatch unless bounded by the router's pre-acceptance cap when backups exist.
    // Streaming transports start the receipt window at the wire.
    arm();
    const scheduleAcceptanceCap = (cap: AcceptanceCap, delayMs: number) => {
      clearTimeout(capTimer);
      capTimer = setTimeout(() => {
        if (finished) return;
        if (cap.applies()) { timeout('acceptance', cap.ms); return; }
        const nextMs = cap.recheckAfterMs?.();
        if (nextMs !== undefined && Number.isFinite(nextMs) && nextMs > 0) scheduleAcceptanceCap(cap, nextMs);
      }, delayMs);
    };
    const schedulePreCommitCap = (cap: AcceptanceCap, delayMs: number) => {
      const preCommitTimer = setTimeout(() => {
        preCommitTimers.delete(preCommitTimer);
        if (finished || nativeWork) return;
        if (cap.applies()) { timeout('pre_commit', cap.ms); return; }
        const nextMs = cap.recheckAfterMs?.();
        if (nextMs !== undefined && Number.isFinite(nextMs) && nextMs > 0) schedulePreCommitCap(cap, nextMs);
      }, delayMs);
      preCommitTimers.add(preCommitTimer);
    };
    const acceptanceCap = caps?.acceptance;
    if (acceptanceCap) scheduleAcceptanceCap(acceptanceCap, acceptanceCap.ms);
    for (const preCommit of caps?.preCommit ?? []) schedulePreCommitCap(preCommit, preCommit.ms);
    const accepted = routingAcceptance();
    const context = currentDiagnosticContext();
    const diagnosticAcceptance = context?.providerAccepted;
    const adaptive = context?.kind === 'user' ? this.routing?.adaptiveCapacity : undefined;
    const scoped = this.observation.participatesInSharedQuota(source.id);
    const trackDispatch = this.observation.tracksCapacityUsage || adaptive !== undefined || scoped;
    const expectedScope = scoped ? this.observation.cachedSharedQuotaKey(source.id) : undefined;
    const checkScope = (key: CapacityScopeKey) => {
      if (request.model === source.id && !source.respectQuotaCooldown && context?.kind !== 'maintenance') return;
      return this.observation.checkCapacityScope(source.id, expectedScope, key, signal);
    };
    const now = this.routing?.now ?? Date.now;
    let startedAt: number | undefined, scopeKey: CapacityScopeKey | undefined, mixedScope = false;
    const noteDispatch = () => { startedAt ??= now(); };
    const trackScope = (key: CapacityScopeKey) => {
      noteDispatch();
      if (scopeKey !== undefined && scopeKey !== key) mixedScope = true;
      scopeKey = key;
    };
    const record = (result?: Completion, error?: unknown) => {
      if (startedAt === undefined) return;
      const observedScope = mixedScope ? undefined : scopeKey;
      if (observedScope) this.observation.recordCapacityAttemptKey(error, observedScope);
      const classified429 = error instanceof SourceError && error.code === 'quota' && error.diagnostics?.httpStatus === 429
        && !isLocalLimitReason(error.diagnostics.failureReason);
      const outcome = result ? 'passed' : classified429 ? 'failed' : caller.aborted || error instanceof SourceError && error.code === 'cancelled' ? 'cancelled' : 'failed';
      const at = now();
      this.observation.recordCapacityUsage(source.id, { at, outcome, ...(classified429 ? { rateLimited: true } : {}),
        ...(observedScope ? { scopeKey: observedScope } : {}), ...(result?.inputTokens === undefined ? {} : { inputTokens: result.inputTokens }),
        ...(result?.outputTokens === undefined ? {} : { outputTokens: result.outputTokens }) });
      if (!adaptive || scoped && !observedScope) return;
      const retryAfter = error instanceof SourceError ? error.retryAfter : undefined;
      const short429 = classified429 && classifySourceError(error) === 'transient'
        && (retryAfter === undefined || Number.isFinite(retryAfter) && retryAfter >= 0 && retryAfter <= TRANSIENT_RETRY_WINDOW_SECONDS);
      try {
        adaptive.record(source.id, observedScope, { startedAt, finishedAt: at,
          outcome: result ? 'passed' : short429 ? 'rate_limit' : 'other', ...(retryAfter === undefined ? {} : { retryAfter }) });
      } catch { /* Adaptive observations cannot change the attempt. */ }
    };
    const liveness = {
      caller,
      awaitAcceptance: () => {
        if (finished || awaitingAcceptance) return;
        awaitingAcceptance = true;
        arm();
      },
      accept: () => {
        if (finished) return;
        awaitingAcceptance = false;
        clearTimeout(capTimer);
        accepted?.();
        diagnosticAcceptance?.();
        arm();
      },
      activity: () => {
        if (finished || awaitingAcceptance) return;
        arm();
      }
    };
    const work = (async () => {
      signal.throwIfAborted();
      hooks?.dispatch?.();
      try {
        const complete = () => withProviderLiveness(liveness, () => source.complete(request, signal, () => {
          if (!finished) output?.();
        }, () => {
          signal.throwIfAborted();
          nativeWork = true;
          hooks?.nativeWork?.();
        }));
        const tracked = () => scoped ? withCapacityDispatch(trackScope, complete, checkScope) : complete();
        const result = await (trackDispatch && context
          ? withDiagnosticContext({ ...context, providerDispatched: noteDispatch }, tracked) : tracked());
        if (cutoffFired) throw cutoffError;
        return result;
      } catch (error) {
        if (cutoffFired) {
          const classified = source.classifiesAbortError
            && isTimeoutAbortReason(cutoffError)
            && error instanceof SourceError
            && ['logged_out', 'quota', 'refused'].includes(error.code);
          if (!classified) throw cutoffError;
        }
        if (error instanceof SourceError && error.code === 'timeout' && source.inferenceOnly && error.replay === undefined) error.replay = 'safe';
        throw error;
      }
    })();
    // Do not wait for a hung source to clean up; it settles on its own.
    work.catch(() => {});
    return Promise.race([work, cutoff]).then(result => {
      if (trackDispatch) record(result);
      return result;
    }, async error => {
      if (trackDispatch) record(undefined, error);
      // A late quota response cannot authorize replay after native work.
      if (this.routing?.quotaWait && nativeWork) error = preventReplay(error, 'Adapter request failed after native work');
      hooks?.failed?.(error);
      if (error instanceof SourceError && error.sharedQuota) await this.observation.recordSharedQuota(source.id, error);
      throw error;
    }).finally(() => {
      finished = true;
      clearTimeout(timer);
      clearTimeout(capTimer);
      for (const preCommitTimer of preCommitTimers) clearTimeout(preCommitTimer);
      preCommitTimers.clear();
      clearTimeout(graceTimer);
      caller.removeEventListener('abort', cancel);
    });
  }
  private safeModel(model: string) { return ['grunt', ...this.sources.map(source => source.id)].includes(model) ? model : 'grunt'; }
  healthy(id: string) { this.registeredRouter?.healthy(id); this.observation.healthy(id); }
  qualificationConfig(id: string): string | undefined {
    const registry = this.routing?.registry();
    const adapter = registry && registry.adapters.find(entry => entry.id === id);
    return adapter && qualificationFingerprint(adapter);
  }
  available(source: Source, signal?: AbortSignal) {
    return this.availability.probeMetadata(source, signal ? { signal } : undefined);
  }
  openRoute(id: string) { return this.observation.observedAvailable(id) !== false && this.dispatchEligible(id); }
  readyRoute(id: string) {
    const available = this.observation.observedAvailable(id);
    return (available === true || (available === undefined && (this.observation.isBusy(id) || (this.activeBySource.get(id) ?? 0) > 0)))
      && this.dispatchEligible(id);
  }
  needsSignup(id: string) {
    if (this.sources.find(source => source.id === id)?.refusalRecorded?.()) return false;
    if (!this.observation.needsSignup(id)) return false;
    const cooldown = this.registeredRouter?.cooldown(id);
    if (cooldown && cooldown.until > (this.routing?.now ?? Date.now)()) {
      if (cooldown.code === 'quota' || cooldown.code === 'refused' || cooldown.code === 'upstream' || cooldown.code === 'timeout') return false;
    }
    return true;
  }
  needsKeyReplacement(id: string) {
    const source = this.sources.find(candidate => candidate.id === id);
    if (!source || source.refusalRecorded?.()) return false;
    if (source.signInRejected?.() === true) return true;
    const cause = this.observation.failureCause(id);
    if (cause === 'unconfigured') return false;
    return cause === 'auth_invalid' || this.observation.errorCode(id) === 'logged_out';
  }
  async signupCandidate(source: Source) {
    if (this.needsKeyReplacement(source.id)) return true;
    if (!this.needsSignup(source.id)) return false;
    try {
      if (await source.hasConfiguredAccess?.()) return false;
      return !await this.available(source) && this.needsSignup(source.id);
    } catch { return false; }
  }
  poolState() { return this.status().poolState ?? 'idle'; }
  failureCause(id: string) { return this.observation.failureCause(id); }
  errorCode(id: string) { return this.observation.errorCode(id); }
  dispatchEligible(id: string, request?: ModelRequest) {
    const router = this.registeredRouter;
    const source = this.sources.find(source => source.id === id);
    return !!source && !!router && !router.evaluateRouteEligibility(source, request);
  }
  retired(id: string) { return this.registeredRouter?.retired(id) ?? false; }
  // A newer registry publication that still lists a retired route gives it a fresh try.
  unretire(ids: readonly string[]) { for (const id of ids) if (this.retired(id)) this.registeredRouter?.verified(id); }
  // Hot-add a source for a newly listed adapter; the routers share this array.
  add(source: Source) { this.sources.push(source); }
  setDiagnostics(store: DiagnosticsStore) { this.diagnostics = store; this.observation.setDiagnostics(store); }
  setRoutingHistory(store: RoutingHistory) { return this.observation.setRoutingHistory(store); }
  refreshCapacityStatus(signal?: AbortSignal) {
    return signal ? abortable(() => this.observation.refreshCapacity(true), signal) : this.observation.refreshCapacity(true);
  }
  setFeedback(feedback: Parameters<SourceStatus['setFeedback']>[0]) { this.observation.setFeedback(feedback); }
  setSetupFailure(id: string, reason: string | undefined) { this.observation.setSetupFailure(id, reason); }
  flushRoutingHistory() { return this.observation.flushRoutingHistory(); }
  auditAdapters() { return this.registeredRouter?.auditAdapters() ?? []; }
  diagnosticStore() { return this.diagnostics; }
  routingPolicy(): NonNullable<DiagnosticEvent['routingPolicy']> {
    if (this.routing?.quotaWait) {
      if (this.routing.adaptiveCapacity) return this.routing.usableOutputShadow
        ? 'adaptive-capacity-v2+quota-wait-v1+cost-shadow-v1' : 'adaptive-capacity-v2+quota-wait-v1';
      return this.routing.usableOutputShadow ? 'quota-wait-v1+cost-shadow-v1' : 'quota-wait-v1';
    }
    if (this.routing?.adaptiveCapacity) return this.routing.usableOutputShadow ? 'adaptive-capacity-v2+cost-shadow-v1' : 'adaptive-capacity-v2';
    return this.routing?.usableOutputShadow ? 'cost-shadow-v1' : 'baseline';
  }
  observationConfig() {
    const timing = this.timing ?? PROVIDER_TIMING;
    return {
      routing: this.router ? 'weighted_sticky' : 'ordered_chain',
      providerAcceptanceMs: timing.acceptanceMs,
      providerSilenceMs: timing.silenceMs,
      configuredSources: this.sources.map(source => ({ id: source.id }))
    };
  }
  observationRoutes() {
    const router = this.registeredRouter, snapshot = this.status();
    return snapshot.sources.map(row => {
      const cooldown = row.accountBanned || row.accountNoCredit ? undefined : router?.cooldown(row.id);
      return { ...row, retired: router?.retired(row.id) ?? false,
        cooldown: cooldown && cooldown.until > snapshot.updatedAt
          ? { until: Number.isFinite(cooldown.until) ? cooldown.until : null, reason: cooldown.code ?? null }
          : row.retryAt !== undefined ? { until: row.retryAt, reason: row.errorCode ?? null } : null };
    });
  }
  setMaintenance(reader: () => Record<string, MaintenanceEntry>) { this.maintenance = reader; }
  private admitsPiRoute(id: string) {
    const router = this.registeredRouter;
    return !router || (router.listed(id) && router.gateEligibleForDispatch(id));
  }
  usesTextOnlyInput(id: string) {
    const router = this.registeredRouter;
    return router !== undefined && !router.supportsInput(id, true);
  }
  status(piRetry?: RetryContext): PoolSnapshot {
    const router = this.registeredRouter;
    const maintenance = this.maintenance?.();
    const privateRequest: ModelRequest = { model: 'grunt', cwd: '', messages: [], tools: [], stream: false };
    const retryRequest: ModelRequest | undefined = piRetry && { ...privateRequest, ...piRetry, piSession: true };
    const textRequest = retryRequest && { ...retryRequest };
    if (textRequest) delete textRequest.imageInput;
    return this.observation.snapshot({ ids: this.sources.map(source => source.id), disabled: this.disabledModels,
      retired: id => this.retired(id), pending: this.pending, verifying: this.verifying, preparing: this.preparing,
      ...(this.router ? { listed: (id: string) => this.unrouted(id) || this.router!.listed(id) } : {}),
      cooldown: id => {
        const hold = router?.cooldown(id);
        const capacity = this.observation.capacityQuotaRetryAt(id);
        return capacity !== undefined && capacity > (hold?.until ?? 0) ? { until: capacity, code: 'quota' } : hold;
      },
      model: id => {
        const adapter = this.routing?.registry().adapters.find(adapter => adapter.id === id);
        // A rotation is a configured set, not an assertion about which model
        // generated the latest answer. Never inspect private adapter configs.
        const models = adapterModels(adapter);
        const model = (adapter && !adapter.model && !adapter.models) || models.length > 1 ? 'Free model rotation' : models[0];
        return model && /^[a-zA-Z0-9][a-zA-Z0-9._:/+ -]{0,159}$/.test(model) ? model : undefined;
      },
      sourceMeta: (row, now, activeToolHoldUntil) => {
        const source = this.sources.find(candidate => candidate.id === row.id);
        const adapter = router?.adapter(row.id);
        const catalogModels = adapter && !adapter.model && !adapter.models
          ? catalogModelOrder(adapter, liveOfferIds(row.id), this.routing?.registry()) : [];
        const models = catalogModels.length ? catalogModels : adapterModels(adapter);
        row.contextWindows = models.map(model => {
          const tokens = servedContext(row.id, model);
          return tokens === undefined ? { model, source: 'unknown' } : { model, tokens, source: 'catalog-advertised' };
        });
        const catalog = source?.maxInputTokens;
        const learned = this.observation.learnedInputLimit(row.id);
        row.inputCeiling = learned !== undefined && learned <= (catalog ?? Infinity)
          ? { tokens: learned, source: 'learned', unit: 'estimated-tokens' }
          : catalog !== undefined ? { tokens: catalog, source: 'catalog-advertised', unit: 'estimated-tokens' } : { source: 'unknown' };
        if (source) {
          if (row.routable && source.signInRejected?.()) {
            row.errorCode ??= 'logged_out';
            row.detail = `saved API key rejected; replace it with usegrunt vault set ${row.id}; answering without the saved key`;
          }
          row.supportsFunctionTools = toolCapable(source);
          if (catalog !== undefined) row.maxInputTokens = catalog;
          if (source.maxRequestBytes !== undefined) row.maxRequestBytes = source.maxRequestBytes;
        }
        if (source?.acceptsRequest) row.acceptsPrivateContext = source.acceptsRequest(privateRequest);
        const admission = router && router.registered(row.id) ? router.routeAdmission(row.id) : undefined;
        if (admission) row.admission = admission;
        const gateMissUntil = router && router.registered(row.id) ? router.gateMissUntil(row.id) : 0;
        const gateBlocked = retryRequest
          ? !this.admitsPiRoute(row.id) || gateMissUntil > 0 || router?.trialBusy(row.id)
          : router && router.registered(row.id) && (!router.gateAdmitted(row.id) || gateMissUntil > 0);
        const textOnly = retryRequest && (retryRequest.imageInput || retryRequest.requireImage) && this.usesTextOnlyInput(row.id);
        const payload = textOnly ? textRequest : retryRequest;
        const contextAllowed = payload
          ? !(textOnly && payload.requireImage) && source?.acceptsRequest?.(payload) !== false
          : row.acceptsPrivateContext !== false;
        if (gateBlocked || (retryRequest && !contextAllowed)) {
          row.routable = false;
          row.probeFresh = false;
        }
        if (gateMissUntil > now && Number.isFinite(gateMissUntil) && row.retryAt === undefined) {
          row.retryAt = gateMissUntil;
        }
        row.toolRoutable = Boolean(
          source
          && row.routable === true
          && !gateBlocked
          && !toolRouteBlockReason(source)
          && contextAllowed
          && activeToolHoldUntil <= now
        );
        const policy = quotaPolicyFor(row.id, this.routing?.registry());
        if (policy) row.quotaPolicy = policy;
        const refillAt = scheduledQuotaRefill(row.id, now, policy);
        if (refillAt !== undefined) row.scheduledQuotaRefillAt = refillAt;
        const window = source?.quotaWindow?.();
        if (window) row.quotaWindow = { ...window };
        const observed = source?.quotaObserved?.();
        if (observed) row.quotaObserved = { ...observed };
        const advertised = source?.sellerQuota?.();
        if (advertised) row.sellerQuota = { ...advertised };
        const entry = maintenance?.[row.id];
        if (entry) row.maintenance = { ...entry };
        const parked = source?.accountParked?.();
        const localLimit = !parked && row.active === 0 && (row.state === 'ready' || row.state === 'available')
          ? source?.localLimit?.() : undefined;
        if (localLimit) {
          row.state = 'limited';
          row.routable = false;
          row.toolRoutable = false;
          row.probeFresh = false;
          if (localLimit.retryAt !== undefined && localLimit.retryAt > now) row.retryAt = localLimit.retryAt;
          const suffix = row.model ? '; model label comes from the registry, not response attestation' : '';
          row.detail = `${localLimitDetail(localLimit.reason)}${suffix}`;
        }
        if (parked) {
          row.state = 'unavailable';
          row.routable = false;
          row.toolRoutable = false;
          row.probeFresh = false;
          row.errorCode = 'refused';
          if (parked === 'banned') {
            row.accountBanned = true;
            row.failureCause = 'banned';
            row.detail = `account banned by provider. Run usegrunt add ${row.id} to sign in again`;
          } else {
            row.accountNoCredit = true;
            row.failureCause = 'unconfigured';
            row.detail = `${NO_CREDIT_REASON}. Run usegrunt add ${row.id} to retry`;
          }
          delete row.retryAt;
          delete row.toolRetryAt;
        }
      }
    });
  }
  // Maintenance uses the configured source directly. It cannot silently pass
  // because a different provider answered, nor start provisioning or repair.
  async check(id: string, caller: AbortSignal): Promise<MaintenanceResult> {
    const store = this.diagnostics, requestId = randomUUID(), started = Date.now();
    const base = { version: 1 as const, requestId, kind: 'maintenance' as const, model: id };
    return withDiagnosticContext({ requestId, kind: base.kind, ...(store ? { sink: store } : {}) }, async () => {
      store?.record({ ...base, id: randomUUID(), at: started, type: 'request.start' });
      let result: MaintenanceResult | undefined;
      try { return result = await this.checkSource(id, caller); }
      finally {
        store?.record({ ...base, id: randomUUID(), at: Date.now(), type: 'request.finish', source: id,
          outcome: caller.aborted ? 'cancelled' : result?.outcome === 'deferred' ? 'skipped' : result?.outcome ?? 'failed' });
      }
    });
  }
  private async checkSource(id: string, caller: AbortSignal): Promise<MaintenanceResult> {
    caller.throwIfAborted();
    const now = () => (this.routing?.now ?? Date.now)();
    const source = this.sources.find(source => source.id === id);
    if (!source) return { outcome: 'deferred', code: 'not_installed' };
    await abortable(() => this.observation.refreshCapacity(), caller);
    caller.throwIfAborted();
    const recoveryEvidence = (state: PoolSnapshot['sources'][number]): MaintenanceResult | undefined => {
      const routedDeadline = this.registeredRouter?.nextRecoveryAt(id), capacityDeadline = this.observation.nextCapacityRecoveryAt(id);
      const deadline = routedDeadline !== undefined && capacityDeadline !== undefined
        ? Math.max(routedDeadline, capacityDeadline) : routedDeadline ?? capacityDeadline;
      const retryAt = deadline ?? this.observation.retryAt(id);
      const currentTime = now();
      if (retryAt !== undefined && retryAt > currentTime) return { outcome: 'deferred', code: state.errorCode ?? 'quota', retryAt };
      const localLimit = source.localLimit?.();
      if (deadline === undefined && !state.errorCode && (state.state === 'ready' || (state.state === 'limited' && localLimit))
        && state.lastSuccessAt !== undefined && state.lastSuccessAt > currentTime - 24 * 60 * 60 * 1000) {
        return { outcome: 'passed', evidence: 'reply', lastSuccessAt: state.lastSuccessAt };
      }
      if (localLimit) {
        const retryAt = localLimit.retryAt;
        return { outcome: 'deferred', code: localLimit.reason === 'local_busy' ? 'busy' : 'quota',
          ...(retryAt !== undefined && retryAt > currentTime ? { retryAt } : {}) };
      }
    };
    const eligible = (ignoreChecking = false): MaintenanceResult | undefined => {
      if (source.refusalRecorded?.()) return { outcome: 'deferred', code: 'refused' };
      if (this.disabledModels.has(id) || this.router && !this.router.listed(id)) return { outcome: 'deferred', code: 'not_installed' };
      if (this.pending.has(id) || this.verifying.has(id)) return { outcome: 'deferred', code: 'foreground' };
      const snapshot = this.status(), state = snapshot.sources.find(source => source.id === id)!;
      if (state.active || (!ignoreChecking && this.availability.isChecking(id))) return { outcome: 'deferred', code: 'busy' };
      const evidence = recoveryEvidence(state);
      if (evidence) return evidence;
      if (snapshot.activeRequests) return { outcome: 'deferred', code: 'busy' };
    };
    const previous = eligible();
    if (previous) return previous;
    return (await this.availability.runExclusiveProof(id, async () => {
      let cwd: string | undefined;
      let guard: ObservationGuard | undefined;
      let probeTools = false;
      const newerEvidence = (): MaintenanceResult | undefined => {
        if (!guard || !this.observation.changed(id, guard)) return;
        const state = this.status().sources.find(source => source.id === id)!;
        return recoveryEvidence(state) ?? { outcome: 'deferred', code: state.errorCode ?? 'busy' };
      };
      const signal = AbortSignal.any([caller, AbortSignal.timeout(MAINTENANCE_CHECK_TIMEOUT)]);
      try {
        const metadataOnly = source.metadataOnlyMaintenance;
        probeTools = !metadataOnly && this.registeredRouter?.needsToolProbe(id) === true;
        if (metadataOnly && !probeTools) {
          guard = this.observation.guard(id);
          // Routine idle checks use metadata. A quarantined tool route must prove recovery.
          const { available, problem, notifiedPositive } = await this.availability.readMetadata(source, {
            signal,
            timeoutMs: MAINTENANCE_CHECK_TIMEOUT,
            read: flightSignal => source.healthCheck?.(flightSignal) ?? source.available(flightSignal),
            onSettledRevision: revision => { guard!.revision = revision; }
          });
          signal.throwIfAborted();
          const newer = newerEvidence();
          if (newer) return newer;
          if (!available) {
            const reason = problem?.diagnostics?.failureReason;
            if (isLocalLimitReason(reason)) {
              const retryAfter = problem?.retryAfter;
              return { outcome: 'deferred', code: reason === 'local_busy' ? 'busy' : 'quota',
                ...(retryAfter === undefined ? {} : { retryAt: now() + retryAfter * 1000 }) };
            }
            throw problem ?? new SourceError('not_installed', `${id} read-only metadata is unavailable`);
          }
          this.observation.metadata(id, guard);
          if (!notifiedPositive && isQuotaLow(source.quotaObserved?.())) this.notifyDemand('low_quota', source);
          return { outcome: 'passed', evidence: 'metadata' };
        }
        cwd = await mkdtemp(join(tmpdir(), 'grunt-maintenance-'));
        signal.throwIfAborted();
        // A request or foreground setup may have started during directory IO.
        const changed = eligible(true);
        if (changed) return changed;
        if (probeTools && !toolCapable(source)) return { outcome: 'deferred', code: 'upstream' };
        const name = 'check_access';
        const tools: Tool[] = probeTools ? [{ type: 'function', function: { name, parameters: { type: 'object', properties: {}, additionalProperties: false } } }] : [];
        const prompt = probeTools ? 'Call check_access once with an empty object.' : 'Say hello in one short sentence.';
        const guarded: Source = { id, available: () => source.available(), complete: async (request, signal) => {
          const reply = await this.watchProvider(source, request, signal);
          signal.throwIfAborted();
          if (probeTools) {
            const checked = guardToolCalls(reply, request);
            const call = checked.calls?.[0];
            if (checked.calls?.length !== 1 || !call?.id || call.type !== 'function' || call.function.name !== name
              || Object.keys(JSON.parse(call.function.arguments)).length) {
              throw new SourceError('upstream', 'Maintenance received no valid probe call', undefined, undefined, { httpStatus: 200, failureReason: 'response_tools' });
            }
            return checked;
          }
          if (!reply.text.trim()) throw new SourceError('upstream', 'Maintenance received no reply');
          return reply;
        } };
        guard = this.observation.guard(id);
        // This fixed synthetic probe never contains caller or repository data.
        await this.observation.complete(guarded, { model: id, cwd, messages: [{ role: 'user', content: prompt }], tools, stream: false, maxTokens: 1024, publicContext: true }, signal, guard);
        signal.throwIfAborted();
        const newer = newerEvidence();
        if (newer) return newer;
        this.registeredRouter?.verified(id, probeTools);
        return { outcome: 'passed', evidence: 'reply', lastSuccessAt: now() };
      } catch (error) {
        caller.throwIfAborted();
        if (error instanceof SharedQuotaDispatchError) return { outcome: 'deferred', code: 'quota', retryAt: error.retryAt };
        const newer = newerEvidence();
        if (newer) return newer;
        const classified = error instanceof SourceError && ['logged_out', 'quota', 'refused'].includes(error.code);
        if (signal.aborted && !classified) return { outcome: 'deferred', code: 'cancelled' };
        const failure = error instanceof SourceError ? error : new SourceError('upstream', 'Maintenance request failed');
        if (failure.code === 'cancelled') return { outcome: 'deferred', code: 'cancelled' };
        const retryAfter = failure.code === 'quota' ? quotaHintSeconds(failure) : undefined;
        // A maintenance check is not a routed request: its failure is shown in status but never benches the
        // route or extends a bench. The next real request decides.
        this.observation.failed(id, failure.code, retryAfter, classifySourceError(failure), failure.diagnostics?.httpStatus);
        const retryAt = retryAfter === undefined ? undefined : now() + retryAfter * 1000;
        return { outcome: 'failed', code: failure.code, ...(retryAt !== undefined && Number.isFinite(retryAt) ? { retryAt } : {}) };
      } finally {
        if (cwd) await rm(cwd, { recursive: true, force: true });
      }
    })) ?? { outcome: 'deferred', code: 'busy' };
  }
  async models() {
    const available = await Promise.all(this.sources.map(async s => {
      if (s.accountParked?.() || this.retired(s.id) || this.pending.has(s.id) || this.router && !this.unrouted(s.id) && !this.router.listed(s.id)) return null;
      const available = await this.available(s).catch(error => {
        if (error instanceof SourceError && error.code === 'timeout') return false;
        throw error;
      });
      if (!available) return null;
      if (this.registeredRouter?.needsHealthCheck(s.id) && s.healthCheck) {
        await this.availability.probeHealth(s, { onRecovered: () => this.registeredRouter?.healthy(s.id) }).catch(() => false);
      }
      return this.retired(s.id) ? null : s.id;
    }));
    return ['grunt', ...available.filter((id): id is string => id !== null)];
  }
  setRecovery(recover: (options?: { exhausted?: boolean }) => void) { this.recover = recover; }
  private recover: ((options?: { exhausted?: boolean }) => void) | undefined;
  setRouteDropped(dropped: (id: string) => void) { this.dropped = dropped; }
  private dropped: ((id: string) => void) | undefined;
  // Lightweight hot-path signal on dispatch concurrency or < 20% observed quota.
  setDemandPressure(onDemand: (event: DemandPressureEvent) => void) { this.onDemand = onDemand; }
  private onDemand: ((event: DemandPressureEvent) => void) | undefined;
  private notifyDemand(reason: DemandPressureEvent['reason'], source: Source) {
    try { this.onDemand?.({ reason, source, activeRequests: this.activeRequestAttempts.size }); } catch { /* Demand checks must never affect routing. */ }
  }
  private maintenanceRecovery?: (id: string, at: number) => void;
  setMaintenanceRecovery(schedule: (id: string, at: number) => void) {
    this.maintenanceRecovery = schedule;
    this.observation.onRestoredBackoff(schedule);
  }
  async complete(request: ModelRequest, signal: AbortSignal, onStreamText?: StreamTextObserver): Promise<Completion> {
    const named = this.sources.find(source => request.model.startsWith(source.id + '/'));
    if (named) request = { ...request, model: named.id };
    const parent = currentDiagnosticContext();
    const actor = parent?.actor ? { actor: parent.actor } : {};
    const context: DiagnosticContext = { ...actor, requestId: parent?.requestId ?? randomUUID(), kind: this.verifying.has(request.model) ? 'setup' : parent?.kind ?? 'user', ...(this.diagnostics ? { sink: this.diagnostics } : {}) };
    if (this.routing?.usableOutputShadow && parent?.requestRecorded && parent.actor === 'client' && context.kind === 'user') {
      context.usableOutput = parent.usableOutput = {};
    }
    const run = () => activeRequestScope.run(Symbol('request'), () => withDiagnosticContext(context, async () => {
      const skipped = new Map<string, RouteSkip>();
      const started = Date.now(), startedMono = performance.now(), base = { version: 1 as const, requestId: context.requestId, kind: context.kind };
      if (!parent?.requestRecorded) {
        this.diagnostics?.record({ ...base, id: randomUUID(), at: started, type: 'request.start' });
        observeRequestInput(request);
      }
      try {
        const result = await this.route(request, signal, skipped);
        const source = answeredBy.get(result);
        if (parent?.requestRecorded && result.finishReason === 'length') parent.incomplete = true;
        if (!signal.aborted && source && result.finishReason !== 'length' && (result.text.trim() || result.calls?.length)) {
          this.diagnostics?.record({ ...base, id: randomUUID(), at: Date.now(), type: 'request.output', source });
        }
        if (!parent?.requestRecorded) this.diagnostics?.record({ ...base, id: randomUUID(), at: Date.now(), type: 'request.finish', outcome: signal.aborted ? 'cancelled' : 'passed', durationMs: Math.max(0, performance.now() - startedMono),
          ...(source ? { source } : {}), responseBytes: completionResponseBytes(result), ...(result.finishReason === 'length' ? { failureReason: 'length' as const } : {}),
          ...(result.inputTokens === undefined ? {} : { inputTokens: result.inputTokens }), ...(result.outputTokens === undefined ? {} : { outputTokens: result.outputTokens }) });
        return result;
      } catch (error) {
        if (parent?.requestRecorded) parent.errorCode = signal.aborted ? 'cancelled' : error instanceof SourceError ? error.code : 'upstream';
        if (!parent?.requestRecorded) this.diagnostics?.record({ ...base, id: randomUUID(), at: Date.now(), type: 'request.finish', outcome: signal.aborted ? 'cancelled' : 'failed', durationMs: Math.max(0, performance.now() - startedMono),
          errorCode: signal.aborted ? 'cancelled' : error instanceof SourceError ? error.code : 'upstream' });
        if (error instanceof SourceError && (error.code === 'quota' || error.code === 'not_installed' || error.code === 'logged_out')) {
          const automatic = request.model === 'grunt' || !this.sources.some(source => source.id === request.model);
          this.recover?.({ exhausted: automatic });
        }
        if (error instanceof SourceError && !(error instanceof RequestError)
          && (skipped.size || error instanceof PoolExhaustedError && error.requestRefusedRoutes.length)
          && ['quota', 'not_installed', 'logged_out', 'refused'].includes(error.code)) {
          throw withSkippedRoutes(error, skipped);
        }
        throw error;
      } finally {
        if (parent && context.scoredPoolDepth !== undefined) parent.scoredPoolDepth = context.scoredPoolDepth;
        if (parent && context.sessionExhaustionMs !== undefined) parent.sessionExhaustionMs = context.sessionExhaustionMs;
      }
    }));
    return onStreamText ? withStreamTextObserver(onStreamText, run) : run();
  }
  private async route(request: ModelRequest, signal: AbortSignal, skipped: Map<string, RouteSkip>): Promise<Completion> {
    signal.throwIfAborted();
    if (request.messages.some(message => message.tool_calls !== undefined && !Array.isArray(message.tool_calls))) {
      throw new RequestError('Message tool_calls must be an array', { failureReason: 'request_tools' });
    }
    const namedSource = this.sources.find(source => source.id === request.model);
    // Automatic selection translates function tools only. Naming a source keeps
    // that source's own behavior (OpenCode and Codex run their own tools).
    if (request.model === 'grunt' || !namedSource) {
      const unsupported = unsupportedToolTypes(request);
      if (unsupported.length) throw new RequestError(`Unsupported tool type${unsupported.length > 1 ? 's' : ''}: ${unsupported.join(', ')}. Grunt accepts function tools only; remove the hosted tool from the client (for Codex, set web_search = "disabled").`);
      const throttled = effectiveReasoningEffort(request, true);
      if (throttled !== undefined && throttled !== request.reasoningEffort) request = { ...request, reasoningEffort: throttled };
    }
    if (this.disabledModels.has(request.model)) {
      this.observeRoute(request.model, 'disabled', true);
      throw new SourceError('refused', `${request.model} routing is disabled`);
    }
    if (removedAdapters.has(request.model)) {
      this.observeRoute(request.model, 'disabled', true);
      throw new SourceError('refused', `${request.model} adapter was removed`);
    }
    if (this.registeredRouter?.isCandidate(request.model)) {
      throw new SourceError('not_installed', `${request.model} is a candidate without a qualified route`);
    }
    if (this.registeredRouter?.offerRetired(request.model)) {
      this.observeRoute(request.model, 'retired', true);
      throw new SourceError('refused', `${request.model}: free offer is retired`);
    }
    const parked = namedSource?.accountParked?.();
    if (parked) {
      this.observeRoute(request.model, 'unavailable', true);
      throw parkedAccountError(parked);
    }
    if (namedSource?.respectQuotaCooldown) {
      await abortable(() => this.observation.refreshRoutingHistory(), signal);
      signal.throwIfAborted();
      const remaining = this.observation.quotaRetryAt(request.model) - (this.routing?.now ?? Date.now)();
      if (remaining > 0) {
        this.observeRoute(request.model, 'cooldown', true);
        throw new SourceError('quota', `${request.model} reported quota exhaustion`, Math.ceil(remaining / 1000), undefined, { httpStatus: 429 });
      }
    }
    if (this.pending.has(request.model)) {
      if (!this.verifying.has(request.model)) {
        this.observeRoute(request.model, 'pending_setup', true);
        throw new SourceError('upstream', `${request.model} setup is still in progress`);
      }
      const source = namedSource;
      if (!source) throw new SourceError('not_installed', `No source for model ${this.safeModel(request.model)}`);
      if (this.router && !this.router.listed(source.id)) throw new SourceError('refused', `${request.model} is not in the current provider registry`);
      const payload = this.router && !this.router.supportsInput(source.id, true) ? textOnlyImageHistory(request) : request;
      if (!payload || this.router && !this.router.supportsInput(source.id)) throw new SourceError('refused', `${request.model} does not support this input modality`);
      // A setup probe is one exact-source call, never sticky failover or a
      // retry of a provider refusal. The source retains every normal guard.
      const completion = await this.attempt(source, payload, signal);
      signal.throwIfAborted();
      this.registeredRouter?.verified(source.id);
      answeredBy.set(completion, source.id);
      return completion;
    }
    const chain = () => withRoutingWorkload(currentRoutingWorkload(request), () => this.chain(request, signal, skipped));
    if (this.router) {
      const unrouted = this.sources.filter(source => this.unrouted(source.id));
      if (!unrouted.length) return this.router.complete(request, signal, undefined, skipped);
      // Naming an unrouted source selects it alone, as in the fixed chain.
      if (unrouted.some(source => source.id === request.model)) return chain();
      return this.router.complete(request, signal, (reason, signal) => this.chain(request, signal, skipped, unrouted, reason), skipped);
    }
    return chain();
  }
  private async chain(request: ModelRequest, signal: AbortSignal, skipped: Map<string, RouteSkip>, pool: Source[] = this.sources,
    routedFailure?: SourceError): Promise<Completion> {
    await abortable(() => this.observation.refreshRoutingHistory(), signal);
    signal.throwIfAborted();
    const known = this.sources.some(s => s.id === request.model);
    const automatic = request.model === 'grunt' || !known;
    if (automatic && request.model !== 'grunt') console.error('grunt model mapping: unrecognized model -> grunt');
    const toolsRequired = automatic && needsFunctionTools(request);
    const router = this.registeredRouter;
    const textRequest = router ? textOnlyImageHistory(request) : request;
    const checkInput = requestLimitCheck(this.observation, !automatic);
    const candidates = automatic ? pool : pool.filter(s => s.id === request.model);
    let last = routedFailure ?? new SourceError(toolsRequired ? 'refused' : 'not_installed', toolsRequired ? NO_TOOL_SOURCE : `No source for model ${this.safeModel(request.model)}`);
    // A routed pool may report quota for general exhaustion without a retry
    // hint. A concrete hint or an actual quota failure can guide the client.
    let quota = routedFailure?.code === 'quota' && routedFailure.retryAfter !== undefined ? routedFailure : undefined;
    let attempted = false;
    let imageBlocked = false;
    let requestSkip: SourceError | undefined;
    let temporarySkip: SourceError | undefined;
    for (const source of candidates) {
      signal.throwIfAborted();
      // In the absence of a registry each source decides which input it accepts.
      const imageUnsupported = textRequest !== request && this.usesTextOnlyInput(source.id);
      const chain = router?.registered(source.id) ? router : undefined;
      if (automatic && request.piSession && !this.admitsPiRoute(source.id)) {
        this.observeRoute(source.id, 'request_refused', true);
        skipped.set(source.id, { detail: 'no scored model admitted for this Pi request' });
        if (!attempted && !routedFailure) last = new SourceError('refused', 'no scored model admitted for this Pi request');
        continue;
      }
      const now = (this.routing?.now ?? Date.now)();
      const payload = imageUnsupported && textRequest ? textRequest : request;
      const reason = chain
        ? chain.evaluateRouteEligibility(source, request, undefined, textRequest, checkInput)
        : imageUnsupported && !textRequest ? 'input_unsupported'
        : sourceBlock(source, payload, checkInput, this.pending, router);
      const blocked = reason === 'registry_retired' ? 'not_listed' : reason;
      if (blocked === 'request_too_large' || blocked === 'context_not_approved') {
        this.observeRoute(source.id, blocked, true);
        requestSkip = inputRefusalError(source.id, blocked);
        if (!automatic) throw requestSkip;
        skipped.set(source.id, blocked === 'request_too_large'
          ? { detail: 'prompt exceeds route context or size limit', refusedRequest: true }
          : { detail: 'request context needs approval' });
        continue;
      }
      if (blocked === 'request_refused') {
        this.observeRoute(source.id, 'request_refused', true);
        if (multiTurnHistoryUnsupported(source, payload)) {
          const detail = 'multi-turn conversation history unsupported';
          skipped.set(source.id, { detail });
          if (!attempted && !routedFailure) last = new SourceError('refused', detail);
          continue;
        }
        const missUntil = chain?.gateMissUntil(source.id) ?? 0;
        const detail = gateSkip(missUntil);
        skipped.set(source.id, { detail });
        if (!attempted && !routedFailure) {
          last = new SourceError('refused', detail);
          if (missUntil > 0) temporarySkip = last;
        }
        continue;
      }
      if (blocked) {
        if (blocked === 'input_unsupported') imageBlocked = true;
        this.observeRoute(source.id, blocked, true);
        const temporary = blocked === 'pending_setup' || blocked === 'trial_in_progress' || blocked === 'cooldown';
        const cooldown = blocked === 'cooldown' ? chain?.cooldown(source.id) : undefined;
        const hold = cooldown && cooldown.until > now ? cooldown : undefined;
        const localLimit = blocked === 'cooldown' && !hold ? source.localLimit?.() : undefined;
        const code = localLimit ? 'quota' : hold?.code ?? (blocked === 'pending_setup' || blocked === 'trial_in_progress' ? 'upstream' : 'refused');
        const detail = localLimit ? localLimitDetail(localLimit.reason) : this.observation.routeSkip(source.id, blocked, code);
        if (localLimit) {
          const retry = localLimit.retryAt !== undefined ? Math.max(1, Math.ceil((localLimit.retryAt - now) / 1000)) : 1;
          if (retry < (quota?.retryAfter ?? Infinity)) {
            quota = new SourceError('quota', localLimitDetail(localLimit.reason), retry, undefined, { failureReason: localLimit.reason });
          }
        } else if (hold?.code === 'quota') {
          const retry = Math.max(0, Math.ceil((hold.until - now) / 1000));
          if (retry < (quota?.retryAfter ?? Infinity)) quota = new SourceError('quota', detail ?? 'Quota limited', retry);
        } else if (!attempted && !routedFailure) {
          last = new SourceError(code, blocked === 'tools_unsupported' ? NO_TOOL_SOURCE : detail ?? blocked);
          if (temporary) temporarySkip = last;
        }
        if (detail) skipped.set(source.id, { detail });
        continue;
      }
      this.observeRoute(source.id, !automatic ? 'explicit' : attempted || pool !== this.sources ? 'fallback' : undefined);
      attempted = true;
      let completion: Completion;
      const release = automatic ? this.registeredRouter?.claimTrial(source.id) ?? (() => {}) : () => {};
      const admittedAt = (this.routing?.now ?? Date.now)();
      try {
        completion = await dispatchRoute(automatic ? chain : undefined, source.id, () => this.attempt(source, payload, signal));
      }
      catch (error) {
        if (signal.aborted || (error instanceof SourceError && error.code === 'cancelled')) {
          console.error(`grunt source: ${source.id} cancelled for model ${this.safeModel(request.model)}`);
          signal.throwIfAborted();
          throw error;
        }
        const failure = error instanceof SourceError ? error : new SourceError('upstream', `Source ${source.id} failed`);
        if (automatic && chain && failure.diagnostics?.failureReason === 'request_model') {
          chain.recordGateMiss(source.id);
          skipped.set(source.id, { detail: 'no live model passed the model gate' });
          if (!(routedFailure instanceof RequestError)) last = failure;
          continue;
        }
        skipped.set(source.id, failureSkip(this.observation, source.id, failure));
        await this.chainRouter?.recordFailure(source.id, failure, admittedAt);
        signal.throwIfAborted();
        console.error(`grunt source: ${source.id} failed (${failureLabel(failure)}) for model ${this.safeModel(request.model)}`);
        if (!canReplay(failure)) throw failure;
        if (failure.code === 'quota' && (!quota || (failure.retryAfter ?? Infinity) < (quota.retryAfter ?? Infinity))) quota = failure;
        if (!(routedFailure instanceof RequestError) || !(localRequestRefusal(failure) || outputTruncation(failure) || ['not_installed', 'logged_out'].includes(failure.code))) {
          last = failure;
        }
        continue;
      } finally { release(); }
      if (completion.finishReason !== 'length') this.registeredRouter?.healthy(source.id);
      console.error(`grunt source: ${source.id} answered model ${this.safeModel(request.model)}`);
      answeredBy.set(completion, source.id);
      return completion;
    }
    if (!attempted && !routedFailure && !quota) {
      if (temporarySkip) last = temporarySkip;
      else if (imageBlocked) throw new RequestError('This conversation contains an image, but no source on this route accepts image input; remove the image or continue in text');
      else if (requestSkip) throw requestSkip;
    }
    const finalError = quota ?? last;
    throw chainFailure(finalError, automatic, attempted, routedFailure);
  }
  async close() {
    await Promise.all([this.router?.close(), this.chainRouter?.close()]);
    await this.availability.close();
    await Promise.allSettled(this.sources.map(s => s.close?.()));
    await this.flushRoutingHistory();
  }
}
