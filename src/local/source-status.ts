import { evidence, posterior, type Speed } from './bandit.js';
import type { Completion, ErrorCode, ModelRequest, QuotaWindow, Source } from './source-contract.js';
import { CatalogSizeRefusal, SourceError, estimatedInputTokens, answeredModel, needsFunctionTools, toolCapable, endingOf, guardToolCalls, isOutputDeadlineFailure, validCachedInputTokens } from './source-contract.js';
import { acceptRoutingCompletion, routingOutputProgress, withAttemptStream } from './attempt-context.js';
import type { ObservedQuota, providerQuotaPolicy, SellerQuota } from './quota-policy.js';
import type { MaintenanceEntry } from './maintenance.js';
import { randomUUID } from 'node:crypto';
import { currentDiagnosticContext, isDiagnosticModel, recordAttemptFailure, sanitizeSafeDiagnosticMetadata, withDiagnosticContext } from './diagnostic-types.js';
import type { DiagnosticContext, DiagnosticEvent, DiagnosticSink } from './diagnostic-types.js';
import { inputRefusal, nextToolStrikes, liveToolStrikes, quotaHintSeconds, badToolReply, routingFailureSignature, toolFailureSignature, currentRoutingWorkload, inputSizeRefusal, localRequestRefusal, nextRoutingPerformance, afterRoutingSuccess, toolHold, recoveryDeadline, mergeRoutingBackoff, nextRoutingBackoff, ROUTING_HISTORY_TTL_MS } from './routing-history.js';
import type { ToolOutcome, InputLimit, InputLimitChange, RoutingFailureKind, RoutingHistory, RoutingPerformance, RoutingWorkload, RoutingProfile, RoutingBackoff } from './routing-history.js';
import { TRANSIENT_RETRY_WINDOW_SECONDS, classifySourceError, formatResetCountdown, withAvailabilityFailureCapture } from './provider-error.js';
import type { ProviderFailureCause } from './provider-error.js';
import { SQUIRE_CONNECT_COMMAND } from './dependency-hints.js';

// Negative admission evidence may delay discovery, never authorize dispatch.
// Share one bounded window across routing, model-list and recovery metadata reads.
export const AVAILABILITY_NEGATIVE_MS = 30000;
// A positive admission check is reused for routing this long.
export const AVAILABILITY_POSITIVE_MS = 30000;

// Rolling live route health thresholds: a primary route that repeatedly fails,
// hits output deadlines, or returns semantic tool faults is demoted behind
// healthy peers and re-enters via bounded half-open trials.
export const DEGRADED_MIN_SAMPLES = 5;
export const DEGRADED_RELIABILITY_THRESHOLD = 0.55;
export const DEGRADED_DEADLINE_RATE_THRESHOLD = 0.4;
export const DEGRADED_TOOL_FAULT_RATE_THRESHOLD = 0.4;
export const DEGRADED_TRIAL_COOLDOWN_MS = 15 * 60 * 1000;
export const DEGRADED_RECOVERY_STREAK = 2;
// Consecutive coding-tool turns with zero tool calls before requesting a
// probe-verified tool check (without failing legitimate text-only answers).
export const ZERO_TOOL_ANOMALY_THRESHOLD = 8;

export interface RouteHealth {
  state: 'healthy' | 'degraded';
  reliability: number;
  samples: number;
  deadlineRate: number;
  toolFaultRate: number;
  trialDue: boolean;
}

export type SourceState = 'unknown' | 'available' | 'ready' | 'answering' | 'connecting' | 'verifying' | 'approval' | 'limited' | 'error' | 'disabled' | 'unavailable';
export type PoolState = 'idle' | 'working' | 'switching' | 'transient_error' | 'provider_exhausted' | 'globally_exhausted';
export interface PoolStateInfo {
  state: PoolState;
  detail: string;
  earliestResetAt?: number;
  switchingFrom?: string;
  switchingTo?: string;
  exhaustedCount: number;
  readyCount: number;
  toolReadyCount?: number;
  unconfiguredCount: number;
  errorCount: number;
}
export interface SourceSnapshot {
  posterior?: { alpha: number; beta: number; ttftP50Ms: number; tpsP50: number };
  toolQuarantined?: boolean;
  id: string;
  state: SourceState;
  model?: string;
  modelKind?: 'registry';
  active: number;
  lastReplyMs?: number;
  lastSuccessAt?: number;
  // Age in whole seconds of the last admission or reply evidence. `routable` reports
  // whether this route is currently eligible to receive a request; `probeFresh` reports
  // whether its cached admission probe is still fresh enough to skip a new check.
  checkedAgoSeconds?: number;
  routable?: boolean;
  toolRoutable?: boolean;
  acceptsPrivateContext?: boolean;
  probeFresh?: boolean;
  retryAt?: number;
  toolRetryAt?: number;
  supportsFunctionTools?: boolean;
  maxInputTokens?: number;
  maxRequestBytes?: number;
  quotaWindow?: QuotaWindow;
  quotaObserved?: ObservedQuota;
  quotaPolicy?: NonNullable<ReturnType<typeof providerQuotaPolicy>>;
  scheduledQuotaRefillAt?: number;
  sellerQuota?: SellerQuota;
  errorCode?: ErrorCode;
  failureCause?: ProviderFailureCause;
  httpStatus?: number;
  detail?: string;
  health?: { state: 'healthy' | 'degraded'; reliability: number; samples: number; deadlineRate?: number; toolFaultRate?: number };
  maintenance?: MaintenanceEntry;
  // Model gate: full weight, or the bounded trial share, and why.
  admission?: { grade: 'admitted' | 'trial'; reason: string };
}
export interface PoolSnapshot { version: 1; updatedAt: number; poolState?: PoolState; pool?: PoolStateInfo; sources: SourceSnapshot[]; activeRequests: number }
interface Observation {
  state: 'unknown' | 'available' | 'ready' | 'limited' | 'error' | 'unavailable';
  active: number;
  revision: number;
  lastReplyMs?: number;
  lastSuccessAt?: number;
  // When a routed request last failed. A success at or after it outweighs negative admission metadata.
  lastFailureAt?: number;
  failure?: ErrorCode;
  failureCause?: ProviderFailureCause;
  httpStatus?: number;
  // The latest limit was Grunt's own pacing or busy guard, not the provider's quota.
  localLimit?: LocalLimit;
  // When Grunt's own limit lifts, from the reported retry seconds.
  localRetryAt?: number;
  availabilityQuota?: boolean;
  retryAt?: number;
  availabilityCheckedAt?: number;
  available?: boolean;
  setupFailure?: string;
  needsHumanVerification?: boolean;
  performance?: RoutingPerformance;
  profiles?: Partial<Record<RoutingWorkload, RoutingPerformance>>;
  recoveryStreak?: number;
  healthResetAt?: number;
  toolStrikes?: number;
  toolStrikeAt?: number;
  consecutiveZeroToolTurns?: number;
  toolAnomaly?: boolean;
}
export interface ObservationGuard { revision: number; acceptedRevision?: number }
const codes = new Set<ErrorCode>(['not_installed', 'logged_out', 'quota', 'timeout', 'upstream', 'refused', 'cancelled']);
const failureCode = (error: unknown): ErrorCode => {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  return typeof code === 'string' && codes.has(code as ErrorCode) ? code as ErrorCode : 'upstream';
};
export type LocalLimit = 'local_pacing' | 'local_busy';
const localLimitText: Record<LocalLimit, string> = {
  local_pacing: 'paced locally by Grunt, not provider quota; retrying soon',
  local_busy: 'busy with another Grunt request, not provider quota'
};
function localLimitOf(error: unknown): LocalLimit | undefined {
  const reason = error instanceof SourceError ? error.diagnostics?.failureReason : undefined;
  return reason === 'local_pacing' || reason === 'local_busy' ? reason : undefined;
}
const detail: Record<SourceState, string> = {
  unknown: 'No runtime activity observed yet', available: 'Configured; awaiting a verified reply', ready: 'A successful reply was observed',
  answering: 'Request in progress', connecting: 'Setup or a background check is in progress', verifying: 'Setup is verifying this source', approval: 'Needs foreground verification',
  limited: 'Free quota or rate limit reached', error: 'Source failed; another source may answer', disabled: 'Routing is disabled',
  unavailable: 'Not currently available; run usegrunt setup'
};

// This observer records only events the runtime already performs. Reading a
// snapshot never calls a provider, reads credentials, or stores request content.
export class SourceStatus {
  private observations = new Map<string, Observation>();
  private diagnostics: DiagnosticSink | undefined;
  private inputLimits = new Map<string, InputLimit>();
  private pendingLimits = new Map<string, InputLimitChange>();
  private limitWrites = Promise.resolve();
  private history: RoutingHistory | undefined;
  private notifyRestoredHold?: (id: string, at: number) => void;
  get schedulesRecovery() { return this.notifyRestoredHold !== undefined; }
  onRestoredBackoff(notify: (id: string, at: number) => void) {
    this.notifyRestoredHold = notify;
    for (const [id, entry] of this.observations) if (entry.toolAnomaly) notify(id, this.now() + 30_000);
    for (const [id, hold] of this.backoffs) notify(id, recoveryDeadline(hold));
  }
  private backoffs = new Map<string, RoutingBackoff>();
  // Observation order. A reply whose request started after a hold was recorded clears that hold even within the
  // same clock tick; a reply that started before it (an older in-flight request) does not.
  private sequence = 0;
  private holdSequence = new Map<string, number>();
  private availabilityObservers = new Set<(id: string, at: number) => void>();
  private feedback: ((id: string, outcome: 'ok' | ErrorCode, latencyMs?: number, tool?: boolean, ttftMs?: number, tps?: number, toolWorkload?: boolean, anomaly?: boolean) => void) | undefined;
  private activeSwitches = 0;
  private switchingFrom: string | undefined;
  private switchingTo: string | undefined;
  private lastTransientAt = 0;
  beginSwitch(from?: string, to?: string): () => void {
    this.activeSwitches++;
    if (from) this.switchingFrom = from;
    if (to) this.switchingTo = to;
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      this.activeSwitches = Math.max(0, this.activeSwitches - 1);
      if (this.activeSwitches === 0) { this.switchingFrom = undefined; this.switchingTo = undefined; }
    };
  }
  noteTransientError() { this.lastTransientAt = this.now(); }
  needsSignup(id: string): boolean {
    const entry = this.observations.get(id);
    if (!entry) return true;
    if (entry.failure === 'quota' || entry.failureCause === 'exhausted' || entry.failureCause === 'banned'
      || entry.failureCause === 'offer_ended' || entry.failureCause === 'transient') return false;
    const backoff = this.backoffs.get(id);
    if (backoff && backoff.until > this.now()) return false;
    return true;
  }
  setDiagnostics(store: DiagnosticSink) { this.diagnostics = store; }
  observePositiveAvailability(observer: (id: string, at: number) => void) {
    this.availabilityObservers.add(observer);
    return () => this.availabilityObservers.delete(observer);
  }
  // Counts each settled reply for the registry's route feedback.
  setFeedback(feedback: (id: string, outcome: 'ok' | ErrorCode, latencyMs?: number, tool?: boolean, ttftMs?: number, tps?: number, toolWorkload?: boolean, anomaly?: boolean) => void) { this.feedback = feedback; }
  private report(id: string, outcome: 'ok' | ErrorCode, latencyMs?: number, tool?: boolean, ttftMs?: number, tps?: number, toolWorkload?: boolean, anomaly?: boolean) {
    try { this.feedback?.(id, outcome, latencyMs, tool, ttftMs, tps, toolWorkload, anomaly); } catch { /* Feedback must never affect routing. */ }
  }
  constructor(ids: readonly string[], private now: () => number = Date.now, private routes?: { open: (id: string) => boolean; dropped: (id: string) => void }) {
    for (const id of ids) this.observations.set(id, { state: 'unknown', active: 0, revision: 0 });
  }
  private entry(id: string) {
    let entry = this.observations.get(id);
    if (!entry) { entry = { state: 'unknown', active: 0, revision: 0 }; this.observations.set(id, entry); }
    return entry;
  }
  guard(id: string): ObservationGuard { return { revision: this.entry(id).revision }; }
  changed(id: string, guard: ObservationGuard) { return this.entry(id).revision !== (guard.acceptedRevision ?? guard.revision); }
  metadata(id: string, guard: ObservationGuard) {
    const entry = this.entry(id);
    if (this.changed(id, guard) || entry.failure) return;
    // Read-only catalog/local access is weaker than a generated reply. It must
    // not recover failures or turn an old successful response into fresh proof.
    entry.revision++;
    entry.state = 'available';
    entry.available = true; entry.availabilityCheckedAt = this.now();
    guard.acceptedRevision = entry.revision;
  }
  healthy(id: string) {
    const entry = this.entry(id);
    entry.revision++;
    delete entry.failure; delete entry.failureCause; delete entry.httpStatus; delete entry.retryAt; delete entry.availabilityQuota;
    delete entry.setupFailure; delete entry.needsHumanVerification; delete entry.localLimit; delete entry.localRetryAt;
    if (entry.state !== 'ready') entry.state = 'available';
    entry.available = true; entry.availabilityCheckedAt = this.now();
  }
  observedAvailable(id: string) { return this.entry(id).available; }
  failureCause(id: string) { return this.observations.get(id)?.failureCause; }
  errorCode(id: string) { return this.observations.get(id)?.failure; }
  hasToolAnomaly(id: string) {
    const entry = this.observations.get(id);
    return entry?.toolAnomaly === true && liveToolStrikes(entry.toolStrikes ?? 0, entry.toolStrikeAt ?? 0, this.now()) >= 2;
  }
  // True when the route answered a real request after its last real failure.
  servedSinceFailure(id: string) {
    const entry = this.observations.get(id);
    return entry?.lastSuccessAt !== undefined && entry.lastSuccessAt >= (entry.lastFailureAt ?? 0);
  }
  setSetupFailure(id: string, reason: string | undefined) {
    const entry = this.entry(id);
    delete entry.needsHumanVerification;
    // A route just opened: the 'unavailable' probe taken before its signup is
    // stale, so the next request probes again instead of reusing it.
    if (reason === undefined && entry.available === false) delete entry.availabilityCheckedAt;
    // Browser diagnostics can append page text. Only use fixed local classifications.
    switch (reason?.split(';', 1)[0]) {
      case undefined: case 'cancelled': case 'quota exhausted': delete entry.setupFailure; break;
      case 'free promotion expired':
        entry.failureCause = 'offer_ended';
        entry.setupFailure = 'free promotion expired; select another free route'; break;
      case 'startup isolation check failed': entry.setupFailure = 'startup isolation check failed; inspect startup config and rerun usegrunt setup'; break;
      case 'needs human verification': case 'browser requested an approval':
        entry.needsHumanVerification = true;
        entry.setupFailure = `setup incomplete: browser verification required; run usegrunt add ${id}`; break;
      case 'approval required':
        entry.needsHumanVerification = true;
        entry.setupFailure = `setup incomplete: approval required; run usegrunt add ${id}`; break;
      case 'needs Nous login': case 'sign-in required':
        entry.needsHumanVerification = true;
        entry.failureCause = 'auth_invalid';
        entry.setupFailure = `setup incomplete: sign-in required; run usegrunt add ${id}`; break;
      case 'account banned':
        entry.failureCause = 'banned';
        entry.setupFailure = 'provider banned this account; do not re-signup automatically'; break;
      case 'provider refused':
        entry.failureCause = 'banned';
        entry.setupFailure = 'setup incomplete: provider refused access; check provider access and rerun usegrunt setup'; break;
      case 'provider request failed':
        entry.failureCause = 'transient';
        entry.setupFailure = 'provider request failed during setup; retry later'; break;
      case 'timed out':
        entry.failureCause = 'transient';
        entry.setupFailure = 'provider timed out during setup; retry later'; break;
      case 'Squire unavailable': case 'browser could not continue':
        entry.setupFailure = `setup incomplete: Squire could not finish; run ${SQUIRE_CONNECT_COMMAND} then usegrunt setup`; break;
      case 'required software unavailable':
        entry.setupFailure = `setup incomplete: required software unavailable; run usegrunt add ${id}`; break;
      case 'requires uv or a newer Python':
        entry.setupFailure = `setup incomplete: requires uv or Python 3.12+; run usegrunt add ${id}`; break;
      default: entry.setupFailure = 'setup incomplete; run usegrunt setup'; break;
    }
  }
  routeProblem(id: string, code?: ErrorCode) {
    const entry = this.entry(id);
    const effective = code ?? entry.failure;
    const status = entry.httpStatus !== undefined ? ` (HTTP ${entry.httpStatus})` : '';
    if (effective === 'quota') return undefined;
    if (entry.setupFailure) return entry.setupFailure;
    if (entry.failureCause === 'offer_ended') return 'free offer ended or expired; select another free route';
    if (entry.failureCause === 'banned') {
      return entry.httpStatus !== undefined
        ? `provider refused or banned access${status}; check account status`
        : 'route refused the request; check provider access or select another route';
    }
    if (entry.failureCause === 'auth_invalid') {
      return entry.httpStatus !== undefined
        ? `sign-in or API key rejected${status}; run usegrunt add ${id}`
        : 'sign-in required; run usegrunt setup';
    }
    if (entry.failureCause === 'transient' && (effective === 'upstream' || effective === 'timeout')) {
      return effective === 'timeout' ? 'provider timed out; retrying after cooldown' : `temporary provider error${status}; retrying after cooldown`;
    }
    switch (effective) {
      case 'not_installed': return 'setup incomplete; run usegrunt setup';
      case 'logged_out': return 'sign-in required; run usegrunt setup';
      case 'refused': return 'route refused the request; check provider access or select another route';
      default: return undefined;
    }
  }
  localLimit(id: string) { return this.observations.get(id)?.localLimit; }
  // Grunt's own limit on this route and when it lifts, while it still applies.
  activeLocalLimit(id: string): { reason: LocalLimit; retryAt?: number } | undefined {
    const entry = this.observations.get(id);
    if (!entry?.localLimit || (entry.localRetryAt !== undefined && entry.localRetryAt <= this.now())) return undefined;
    return { reason: entry.localLimit, ...(entry.localRetryAt === undefined ? {} : { retryAt: entry.localRetryAt }) };
  }
  private markLocal(entry: Observation, local: LocalLimit, error: unknown) {
    entry.localLimit = local;
    const seconds = error instanceof SourceError ? error.retryAfter : undefined;
    if (typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0) entry.localRetryAt = this.now() + seconds * 1000;
    else delete entry.localRetryAt;
  }
  routeFailure(id: string, code?: ErrorCode) {
    const failure = code ?? this.entry(id).failure;
    const local = this.entry(id).localLimit;
    if (local && (failure === 'quota' || failure === undefined)) return localLimitText[local];
    return this.routeProblem(id, failure) ?? (failure === 'quota' ? 'free quota or rate limit reached'
      : failure === 'timeout' ? 'timed out' : failure === 'upstream' ? 'upstream request failed' : undefined);
  }
  routeSkip(id: string, reason: NonNullable<DiagnosticEvent['reason']>, code?: ErrorCode) {
    switch (reason) {
      case 'disabled': return 'routing disabled';
      case 'not_listed': return 'not in the active registry';
      case 'input_unsupported': return 'input type unsupported';
      case 'tools_unsupported': return 'function tools unsupported';
      case 'context_not_approved': return 'request context needs approval';
      case 'request_too_large': return 'prompt exceeds route context or size limit';
      case 'pending_setup': return 'setup in progress';
      case 'request_refused': return 'rejected the tool definitions or tool history';
      case 'trial_in_progress': return 'routing trial in progress';
      case 'retired': return this.routeFailure(id, code) ?? 'route retired';
      case 'cooldown': return this.routeFailure(id, code) ?? 'routing cooldown';
      case 'unavailable': return this.routeFailure(id) ?? 'unavailable; check usegrunt status';
      default: return undefined;
    }
  }
  private routeOpen(id: string) { return (this.observedAvailable(id) ?? this.entry(id).active > 0) && !!this.routes?.open(id); }
  private notifyClosed(id: string, wasOpen: boolean) {
    if (this.routes && wasOpen && !this.routeOpen(id)) {
      try { this.routes.dropped(id); } catch { return; }
    }
  }
  failed(id: string, code: ErrorCode, retryAfter?: number, cause?: ProviderFailureCause, httpStatus?: number, wasOpenBefore = false) {
    const wasOpen = wasOpenBefore || this.routeOpen(id);
    const entry = this.entry(id);
    entry.revision++;
    delete entry.localLimit; delete entry.localRetryAt;
    entry.failure = code;
    entry.failureCause = cause ?? classifySourceError(new SourceError(code, '', retryAfter, undefined, httpStatus !== undefined ? { httpStatus } : undefined));
    if (httpStatus !== undefined && Number.isSafeInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599) entry.httpStatus = httpStatus;
    else delete entry.httpStatus;
    if (entry.failureCause === 'transient') this.lastTransientAt = this.now();
    delete entry.availabilityQuota;
    delete entry.availabilityCheckedAt; entry.available = false;
    entry.state = code === 'quota' ? 'limited' : code === 'logged_out' || code === 'not_installed' ? 'unavailable' : 'error';
    const seconds = code === 'quota' && typeof retryAfter === 'number' && Number.isFinite(retryAfter) && retryAfter >= 0 ? retryAfter : undefined;
    const until = seconds === undefined ? undefined : this.now() + seconds * 1000;
    if (until !== undefined && Number.isFinite(until)) entry.retryAt = until; else delete entry.retryAt;
    this.notifyClosed(id, wasOpen);
  }
  availabilityEvidence(id: string): { available: boolean; at: number } | undefined {
    const entry = this.entry(id);
    return entry.availabilityCheckedAt === undefined || entry.available === undefined ? undefined : { available: entry.available, at: entry.availabilityCheckedAt };
  }
  quotaRetryAt(id: string): number {
    const entry = this.entry(id), backoff = this.backoffs.get(id);
    return Math.max(entry.failure === 'quota' ? entry.retryAt ?? 0 : 0,
      backoff?.code === 'quota' ? backoff.quotaUntil ?? backoff.until : 0);
  }
  routingAvailability(id: string, positiveAgeMs: number, negativeAgeMs: number): boolean | undefined {
    const entry = this.entry(id), now = this.now();
    if (entry.availabilityCheckedAt === undefined || entry.available === undefined) return;
    // Honor reset evidence restored from a sibling as well as local metadata.
    // Mixed failures can keep dispatch benched longer than the actual quota;
    // reading quotaUntil here must not shorten that separate dispatch backoff.
    const quotaUntil = this.quotaRetryAt(id);
    // Only evidence older than a known reset expires at that reset. A fresh
    // denial with a zero/no hint still needs a bounded retry window.
    if (!entry.available && entry.availabilityCheckedAt < quotaUntil && quotaUntil <= now) return;
    const age = now - entry.availabilityCheckedAt;
    if (age < 0 || age >= (entry.available ? positiveAgeMs : negativeAgeMs)) return;
    return entry.available;
  }
  inputLimit(source: Source) {
    return Math.min(source.maxInputTokens ?? Infinity, this.effectiveLimit(source.id)?.ceiling ?? Infinity);
  }
  private serializeLimits<T>(work: () => Promise<T>) {
    const operation = this.limitWrites.then(work);
    this.limitWrites = operation.then(() => {}, () => {});
    return operation;
  }
  private effectiveLimit(id: string) {
    const stored = this.inputLimits.get(id), pending = this.pendingLimits.get(id);
    const retained = stored && stored.revision !== pending?.clearRevision ? stored : undefined;
    if (!pending?.refusal) return retained;
    return { ...pending.refusal, ceiling: Math.min(retained?.ceiling ?? Infinity, pending.refusal.ceiling) };
  }
  private acknowledgeLimit(id: string) {
    const effective = this.effectiveLimit(id);
    if (effective) this.inputLimits.set(id, effective);
    else this.inputLimits.delete(id);
    this.pendingLimits.delete(id);
  }
  private observeLimit<T>(id: string, observation: { accepted: number } | { refused: number }, persist: (change: InputLimitChange) => Promise<T>) {
    return this.serializeLimits(async () => {
      const pending = { ...this.pendingLimits.get(id) };
      if ('accepted' in observation) {
        const stored = this.inputLimits.get(id);
        if (stored && stored.ceiling < observation.accepted) pending.clearRevision = stored.revision;
        if (pending.refusal && pending.refusal.ceiling < observation.accepted) delete pending.refusal;
      } else {
        pending.refusal = inputRefusal(Math.min(observation.refused - 1, pending.refusal?.ceiling ?? Infinity));
      }
      this.pendingLimits.set(id, pending);
      const value = await persist(pending);
      this.acknowledgeLimit(id);
      return value;
    });
  }
  private async retryLimits(history: RoutingHistory) {
    for (const [id, change] of this.pendingLimits) {
      try {
        await history.updateInputLimit(id, change);
        this.acknowledgeLimit(id);
      } catch { /* The pending change stays authoritative until a later retry. */ }
    }
  }
  // Restored observations are advisory and cannot establish readiness.
  async setRoutingHistory(history: RoutingHistory) { this.history = history; await this.refreshRoutingHistory(); }
  async refreshRoutingHistory() {
    const history = this.history;
    if (!history) return;
    try {
      const state = await this.serializeLimits(async () => {
        await this.retryLimits(history);
        const snapshot = await history.snapshot(this.now());
        this.inputLimits = new Map(snapshot.inputLimits?.map(row => [row.source, row]));
        return snapshot;
      });
      for (const gate of state.gates ?? []) {
        const entry = this.observations.get(gate.source);
        if (entry) {
          if (gate.strikes >= 2 && !entry.toolAnomaly) this.notifyRestoredHold?.(gate.source, this.now() + 30_000);
          entry.toolStrikes = gate.strikes;
          entry.toolStrikeAt = gate.at;
          entry.toolAnomaly = gate.strikes >= 2;
        }
      }
      for (const row of state.performance) {
        const entry = this.observations.get(row.source);
        if (!entry) continue;
        this.mergePerformance(entry, row.profile, row.value);
      }
      for (const [id, value] of this.backoffs) this.setBackoff(id, this.unrecovered(id, value));
      for (const row of state.backoff) {
        if (!this.observations.has(row.source)) continue;
        const incoming = this.unrecovered(row.source, row.value);
        if (!incoming) continue;
        const old = this.backoffs.get(row.source);
        const merged = mergeRoutingBackoff(old, incoming);
        this.setBackoff(row.source, merged);
        if (!old || JSON.stringify(old) !== JSON.stringify(merged)) this.holdSequence.set(row.source, ++this.sequence);
        const next = recoveryDeadline(merged);
        if (!old || recoveryDeadline(old) !== next) this.notifyRestoredHold?.(row.source, next);
      }
    } catch { /* Durable observations must not make a source available or break requests. */ }
  }
  async flushRoutingHistory() {
    const history = this.history;
    if (history) {
      await this.serializeLimits(() => this.retryLimits(history));
      await history.flush();
    }
  }
  private mergePerformance(entry: Observation, profile: RoutingProfile, value: RoutingPerformance) {
    if (profile === 'all') {
      if (!entry.performance || value.at >= entry.performance.at) entry.performance = value;
    } else {
      entry.profiles ??= {};
      if (!entry.profiles[profile] || value.at >= entry.profiles[profile]!.at) entry.profiles[profile] = value;
    }
  }
  routingRecoveryAt(id: string, signature?: string) {
    const entry = this.entry(id);
    if (toolFailureSignature(signature)) return Math.max(entry.profiles?.['interactive-tools']?.lastSuccessAt ?? 0, entry.profiles?.['background-tools']?.lastSuccessAt ?? 0);
    return entry.performance?.lastSuccessAt;
  }
  routingBackoff(id: string) { return this.backoffs.get(id); }
  private setBackoff(id: string, value: RoutingBackoff | undefined) {
    if (value) this.backoffs.set(id, value);
    else this.backoffs.delete(id);
  }
  private unrecovered(id: string, value: RoutingBackoff) {
    const entry = this.entry(id);
    const toolsAt = Math.max(entry.profiles?.['interactive-tools']?.lastSuccessAt ?? -1, entry.profiles?.['background-tools']?.lastSuccessAt ?? -1);
    return afterRoutingSuccess(value, entry.performance?.lastSuccessAt ?? -1, toolsAt);
  }
  clearRoutingBackoff(id: string, tools = true) {
    const value = this.backoffs.get(id), at = this.now();
    if (value) this.setBackoff(id, afterRoutingSuccess(value, at, tools ? at : -1, true));
    const entry = this.observations.get(id);
    if (entry) {
      if (tools) {
        void this.history?.clearToolGate(id).catch(() => {});
        entry.toolStrikes = 0;
        entry.consecutiveZeroToolTurns = 0;
        entry.toolAnomaly = false;
      }
      // Verified recovery (e.g. clean maintenance or health probe) restores a degraded route
      // cleanly instead of leaving stale failure EMAs starving it.
      this.promoteHealthRecovery(entry, at);
    }
    void this.history?.clear(id, at, tools).catch(() => {});
  }
  private promoteHealthRecovery(entry: Observation, at: number) {
    entry.healthResetAt = at;
    entry.recoveryStreak = 0;
    const lift = (perf: RoutingPerformance): RoutingPerformance => ({
      ...perf,
      bandit: evidence(perf.bandit, at - perf.at),
      reliability: Math.max(perf.reliability, DEGRADED_RELIABILITY_THRESHOLD),
      at: Math.max(perf.at, at),
      lastSuccessAt: Math.max(perf.lastSuccessAt ?? 0, at),
      ...(perf.deadlineRate !== undefined && perf.deadlineRate >= DEGRADED_DEADLINE_RATE_THRESHOLD
        ? { deadlineRate: Math.min(perf.deadlineRate, DEGRADED_DEADLINE_RATE_THRESHOLD / 2) } : {}),
      ...(perf.toolFaultRate !== undefined && perf.toolFaultRate >= DEGRADED_TOOL_FAULT_RATE_THRESHOLD
        ? { toolFaultRate: Math.min(perf.toolFaultRate, DEGRADED_TOOL_FAULT_RATE_THRESHOLD / 2) } : {})
    });
    if (entry.performance) entry.performance = lift(entry.performance);
    if (entry.profiles) {
      for (const key of Object.keys(entry.profiles) as RoutingWorkload[]) {
        const existing = entry.profiles[key];
        if (existing) entry.profiles[key] = lift(existing);
      }
    }
  }
  routeHealth(id: string, workload?: RoutingWorkload): RouteHealth {
    const entry = this.observations.get(id);
    const now = this.now();
    const workloadSample = workload ? entry?.profiles?.[workload] : undefined;
    const sample = workloadSample && workloadSample.samples >= DEGRADED_MIN_SAMPLES
      ? workloadSample
      : entry?.performance;
    if (!sample || sample.samples < DEGRADED_MIN_SAMPLES || now < sample.at || now - sample.at > ROUTING_HISTORY_TTL_MS) {
      return { state: 'healthy', reliability: sample?.reliability ?? 1, samples: sample?.samples ?? 0, deadlineRate: sample?.deadlineRate ?? 0, toolFaultRate: sample?.toolFaultRate ?? 0, trialDue: false };
    }
    const deadlineRate = sample.deadlineRate ?? 0;
    const toolFaultRate = sample.toolFaultRate ?? 0;
    const degraded = sample.reliability < DEGRADED_RELIABILITY_THRESHOLD
      || deadlineRate >= DEGRADED_DEADLINE_RATE_THRESHOLD
      || toolFaultRate >= DEGRADED_TOOL_FAULT_RATE_THRESHOLD;
    const trialDue = degraded && now - sample.at >= DEGRADED_TRIAL_COOLDOWN_MS;
    return {
      state: degraded ? 'degraded' : 'healthy',
      reliability: sample.reliability,
      samples: sample.samples,
      deadlineRate,
      toolFaultRate,
      trialDue
    };
  }
  async failureBackoff(id: string, error: SourceError, seconds: number, adaptive: boolean, toolProbe = false, admittedAt = this.now()) {
    const at = this.now();
    const recovered = error.code !== 'quota' && (this.routingRecoveryAt(id, routingFailureSignature(error)) ?? 0) > at;
    const candidate = recovered
      ? { code: error.code, signature: '', streak: 1, at, until: at }
      : nextRoutingBackoff(this.backoffs.get(id), error, seconds, adaptive, at, toolProbe, admittedAt);
    if (!recovered) { this.backoffs.set(id, candidate); this.holdSequence.set(id, ++this.sequence); }
    let value = candidate;
    try { if (this.history) value = await this.history.failure(id, error, seconds, adaptive, at, toolProbe, admittedAt); }
    catch { /* Keep the bounded in-memory backoff when private storage is unavailable. */ }
    const current = this.backoffs.get(id);
    const remaining = this.unrecovered(id, value);
    if (remaining && (remaining.until > remaining.at || remaining.tool)) {
      value = current && current !== candidate ? mergeRoutingBackoff(current, remaining) : remaining;
      this.setBackoff(id, value);
      return value;
    }
    if (current && current !== candidate) return current;
    this.setBackoff(id, undefined);
    return { ...value, until: value.at };
  }

  localEvidence(id: string, workload?: RoutingWorkload) {
    const entry = this.entry(id);
    const sample = workload ? entry.profiles?.[workload] : entry.performance;
    return evidence(sample?.bandit, this.now() - (sample?.at ?? this.now()));
  }
  private async toolOutcome(id: string, outcome: ToolOutcome) {
    const entry = this.entry(id);
    const now = this.now();
    const apply = (strikes: number, at: number) => {
      entry.toolStrikes = strikes;
      entry.toolStrikeAt = at;
      entry.toolAnomaly = strikes >= 2;
    };
    const wasQuarantined = this.hasToolAnomaly(id);
    apply(nextToolStrikes(liveToolStrikes(entry.toolStrikes ?? 0, entry.toolStrikeAt ?? 0, now), outcome), outcome === 'bad' ? now : entry.toolStrikeAt ?? 0);
    try {
      if (this.history) { const gate = await this.history.toolOutcome(id, outcome, now); apply(gate.strikes, gate.at); }
    } catch { /* Use the in-memory gate during storage contention. */ }
    if (entry.toolAnomaly && !wasQuarantined) this.notifyRestoredHold?.(id, this.now() + 30_000);
  }
  routingWeight(id: string, _background = false, workload?: RoutingWorkload) {
    if (workload?.endsWith('-tools') && this.hasToolAnomaly(id)) return 0;
    const p = posterior(this.localEvidence(id, workload));
    return 4 * p.alpha / (p.alpha + p.beta) / (Math.exp(p.ttft) / 1000 + 20 / Math.exp(p.tps));
  }
  private async performance(id: string, success: boolean, latencyMs: number, request: ModelRequest, failureKind?: RoutingFailureKind, speed?: Speed, acceptedInputTokens?: number, startedSequence?: number, startedAt?: number) {
    const entry = this.entry(id), profile = currentRoutingWorkload(request), at = this.now(), revision = entry.revision;
    const priorHealth = this.routeHealth(id, profile);
    const wasDegraded = priorHealth.state === 'degraded';
    const backoff = this.backoffs.get(id);
    const retiredTrialRecovered = success && !!backoff && (backoff.streak >= 5 || (backoff.tool?.streak ?? 0) >= 5);
    // Recovery is ordered by when the successful request started, not when its reply arrived.
    const successAt = Math.min(startedAt ?? at, at);
    entry.performance = nextRoutingPerformance(entry.performance, success, latencyMs, at, failureKind, speed, successAt);
    entry.profiles ??= {};
    entry.profiles[profile] = nextRoutingPerformance(entry.profiles[profile], success, latencyMs, at, failureKind, speed, successAt);
    let promoted = false;
    if (success) {
      if (retiredTrialRecovered) {
        this.promoteHealthRecovery(entry, at);
        promoted = true;
      } else if (wasDegraded) {
        entry.recoveryStreak = (entry.recoveryStreak ?? 0) + 1;
        if (priorHealth.trialDue || entry.recoveryStreak >= DEGRADED_RECOVERY_STREAK) {
          this.promoteHealthRecovery(entry, at);
          promoted = true;
        }
      } else {
        entry.recoveryStreak = 0;
      }
    } else {
      entry.recoveryStreak = 0;
    }
    const tools = profile.endsWith('-tools');
    const newerThanHold = success && !!backoff && startedSequence !== undefined && startedSequence > (this.holdSequence.get(id) ?? Infinity);
    if (newerThanHold) this.setBackoff(id, afterRoutingSuccess(backoff, successAt, tools ? successAt : -1, true));
    else if (success && backoff) this.setBackoff(id, this.unrecovered(id, backoff));
    try {
      const record = async (change?: InputLimitChange) => this.history?.record(id, profile, success, latencyMs, at, failureKind, speed, change, successAt);
      const rows = acceptedInputTokens === undefined ? await record() : await this.observeLimit(id, { accepted: acceptedInputTokens }, record);
      if (entry.revision === revision) for (const row of rows ?? []) this.mergePerformance(entry, row.profile, row.value);
      if (newerThanHold) await this.history?.recoverHolds(id, successAt, tools);
      if (promoted) {
        this.promoteHealthRecovery(entry, at);
        // Durable recovery follows the same request order: an older request never clears a newer hold.
        const clearAt = newerThanHold ? successAt : successAt - 1;
        await this.history?.clear(id, clearAt, profile.endsWith('-tools'));
      }
    } catch { /* Local routing stays functional during contention, corruption or disk failure. */ }
  }
  isBusy(id: string) { return (this.observations.get(id)?.active ?? 0) > 0; }
  async available(source: Source, healthCheck = false, onRecovered?: () => void, signal?: AbortSignal): Promise<boolean> {
    signal?.throwIfAborted();
    const entry = this.entry(source.id), revision = entry.revision;
    // Retain only negative metadata. Explicit health checks and all adapter
    // completion guards remain fresh; positive metadata is never reused here.
    // Explicit quota discovery keeps its existing fresh recovery behavior.
    if (!healthCheck && !entry.availabilityQuota && entry.failure !== 'logged_out' && entry.failure !== 'not_installed'
      && this.routingAvailability(source.id, 0, AVAILABILITY_NEGATIVE_MS) === false) return false;
    const wasOpenBefore = this.routeOpen(source.id);
    try {
      const { result, problem } = await withAvailabilityFailureCapture(async slot => ({
        result: await (healthCheck ? source.healthCheck!(signal) : source.available(signal)),
        problem: slot.error
      }));
      signal?.throwIfAborted();
      // A reply or explicit recovery observed after this probe started is
      // newer evidence. The caller still receives the actual probe result.
      if (entry.revision === revision) {
        const wasOpen = wasOpenBefore || this.routeOpen(source.id);
        const local = result ? undefined : localLimitOf(problem);
        if (!result) {
          // Grunt's own pacing or busy guard keeps the unavailable path; only its label changes.
          if (problem && !local) {
            const problemCode = problem.code;
            const problemCause = classifySourceError(problem);
            const problemStatus = problem.diagnostics?.httpStatus;
            if (problemCode === 'quota') {
              this.failed(source.id, 'quota', problem.retryAfter, problemCause, problemStatus, wasOpen);
              entry.availabilityQuota = true;
            } else {
              if (entry.availabilityQuota) this.healthy(source.id);
              entry.revision++;
              entry.failure = problemCode;
              entry.failureCause = problemCause;
              if (problemStatus !== undefined && Number.isSafeInteger(problemStatus) && problemStatus >= 100 && problemStatus <= 599) entry.httpStatus = problemStatus;
              else delete entry.httpStatus;
              entry.state = problemCode === 'upstream' || problemCode === 'timeout' ? 'error' : 'unavailable';
            }
          } else {
            if (entry.availabilityQuota) this.healthy(source.id);
            entry.revision++; entry.state = 'unavailable';
            if (!entry.failureCause) entry.failureCause = 'unconfigured';
          }
        } else if (healthCheck || entry.availabilityQuota) {
          this.healthy(source.id);
          if (healthCheck) onRecovered?.();
        }
        else if (entry.state === 'unknown' || entry.state === 'unavailable') {
          entry.state = 'available';
          if (entry.failure !== 'logged_out' && entry.failure !== 'not_installed') {
            delete entry.failure; delete entry.failureCause; delete entry.httpStatus;
          }
        }
        if (local) this.markLocal(entry, local, problem); else { delete entry.localLimit; delete entry.localRetryAt; }
        const checkedAt = this.now();
        entry.available = result; entry.availabilityCheckedAt = checkedAt;
        if (result) { delete entry.setupFailure; delete entry.needsHumanVerification; }
        this.notifyClosed(source.id, wasOpen);
        if (result) for (const observe of this.availabilityObservers) {
          try { observe(source.id, checkedAt); } catch { /* Observation cannot change admission. */ }
        }
      }
      return result;
    } catch (error) {
      signal?.throwIfAborted();
      // Caller/shutdown cancellation says nothing about provider availability.
      if (error instanceof SourceError && error.code === 'cancelled'
        || error instanceof Error && error.name === 'AbortError') throw error;
      if (error instanceof SourceError && error.code === 'quota') {
        // Preserve a live completion throttle, but accept new evidence after it expires.
        if (entry.revision === revision && (entry.failure !== 'quota' || entry.availabilityQuota || (entry.retryAt ?? 0) <= this.now())) {
          this.failed(source.id, 'quota', error.retryAfter, classifySourceError(error), error.diagnostics?.httpStatus, wasOpenBefore);
          const local = localLimitOf(error);
          if (local) this.markLocal(entry, local, error);
          entry.availabilityQuota = true;
          entry.availabilityCheckedAt = this.now();
        }
        return false;
      }
      if (entry.revision === revision) {
        const wasOpen = wasOpenBefore || this.routeOpen(source.id);
        const code = failureCode(error);
        const status = error instanceof SourceError ? error.diagnostics?.httpStatus : undefined;
        entry.revision++; entry.state = 'unavailable'; entry.available = false;
        entry.failure = code;
        entry.failureCause = classifySourceError(error);
        if (status !== undefined && Number.isSafeInteger(status) && status >= 100 && status <= 599) entry.httpStatus = status;
        else delete entry.httpStatus;
        // Setup/login recovery has an explicit fresh health-check path. Keep
        // those barriers discoverable immediately after the user repairs them.
        if (code === 'logged_out' || code === 'not_installed') delete entry.availabilityCheckedAt;
        else entry.availabilityCheckedAt = this.now();
        this.notifyClosed(source.id, wasOpen);
      }
      throw error;
    }
  }
  async complete(source: Source, request: ModelRequest, signal: AbortSignal, guard?: ObservationGuard): Promise<Completion> {
    const parent = currentDiagnosticContext() ?? { requestId: randomUUID(), kind: 'diagnostic' as const };
    const attemptModel: NonNullable<DiagnosticContext['attemptModel']> = {};
    if (!this.diagnostics) return withDiagnosticContext({ ...parent, attemptModel }, () => withAttemptStream(source.id, () => this.observedComplete(source, request, signal, guard)));
    const attemptId = randomUUID(), started = this.now(), startedMono = performance.now();
    const base = { version: 1 as const, requestId: parent.requestId, kind: parent.kind, attemptId, source: source.id };
    this.diagnostics.record({ ...base, id: randomUUID(), at: started, type: 'attempt.start',
      ...(request.maxTokens === undefined ? {} : { maxOutputTokens: request.maxTokens }) });
    const toolChoiceEvidence: { allConstrained?: boolean } = {};
    return withDiagnosticContext({ ...parent, attemptId, attemptModel, toolChoiceEvidence, sink: this.diagnostics! }, async () => {
      const codingToolTurn = needsFunctionTools(request) && toolCapable(source) && !request.publicContext;
      let firstProgressAt: number | undefined;
      let lastProgressAt: number | undefined, settled = false;
      const output = () => {
        if (settled || signal.aborted) return;
        const at = this.now();
        if (lastProgressAt === undefined) this.diagnostics!.record({ ...base, id: randomUUID(), at, type: 'attempt.progress' });
        firstProgressAt ??= at;
        lastProgressAt = at;
        this.diagnostics!.setAttemptProgress(base.requestId, attemptId, at);
      };
      try {
        const result = await withAttemptStream(source.id, () => this.observedComplete(source, request, signal, guard, output)), ending = endingOf(result);
        const model = answeredModel.get(result);
        const cachedInputTokens = validCachedInputTokens(result.cachedInputTokens, result.inputTokens);
        this.diagnostics!.record({ ...sanitizeSafeDiagnosticMetadata(result.diagnostics), ...base, id: randomUUID(), at: this.now(), type: 'attempt.finish', codingToolTurn,
          ...(firstProgressAt === undefined ? {} : { firstOutputMs: Math.max(0, firstProgressAt - started) }),
          ...(toolChoiceEvidence.allConstrained && request.expectedFunctionCall ? { dispatchedToolCallPassed: !!result.calls?.some(call =>
            request.expectedFunctionCall?.name ? call.function.name === request.expectedFunctionCall.name
              : request.tools.some(tool => tool.type === 'function' && (tool.function as { name?: string })?.name === call.function.name)) } : {}),
          outcome: signal.aborted ? 'cancelled' : 'passed', durationMs: Math.max(0, performance.now() - startedMono),
          responseBytes: Buffer.byteLength(result.text),
          ...(lastProgressAt === undefined ? {} : { lastProgressAt }),
          ...(model ? { model } : {}),
          ...(typeof result.free === 'boolean' ? { free: result.free } : {}),
          ...(result.finishReason === 'length' ? { failureReason: 'length' } : {}),
          ...(result.inputTokens === undefined ? {} : { inputTokens: result.inputTokens }),
          ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
          ...(result.outputTokens === undefined ? {} : { outputTokens: result.outputTokens }),
          ...(ending?.finish ? { finishReason: ending.finish } : {}),
          ...(ending?.providerFinish ? { providerFinishReason: ending.providerFinish } : {}),
          ...(ending?.toolCalls === undefined && !result.calls?.length ? {} : { hadToolCalls: Boolean(result.calls?.length || ending?.toolCalls) }),
          ...(ending?.reasoningTokens === undefined ? {} : { reasoningTokens: ending.reasoningTokens }) });
        return result;
      } catch (error) {
        const value = error && typeof error === 'object' ? error as { diagnostics?: object; retryAfter?: unknown } : {};
        const metadata = isOutputDeadlineFailure(error) ? { failureReason: 'deadline' as const } : sanitizeSafeDiagnosticMetadata(value.diagnostics);
        if (!signal.aborted && error instanceof SourceError && error.replay !== undefined) {
          recordAttemptFailure(source.id, metadata, error.replay === 'safe');
        }
        this.diagnostics!.record({ ...metadata, ...base, id: randomUUID(), at: this.now(), type: 'attempt.finish', codingToolTurn,
          ...(firstProgressAt === undefined ? {} : { firstOutputMs: Math.max(0, firstProgressAt - started) }),
          ...(toolChoiceEvidence.allConstrained && request.expectedFunctionCall ? { dispatchedToolCallPassed: false } : {}),
          outcome: signal.aborted ? 'cancelled' : 'failed', errorCode: signal.aborted ? 'cancelled' : failureCode(error),
          ...(lastProgressAt === undefined ? {} : { lastProgressAt }),
          durationMs: Math.max(0, performance.now() - startedMono), ...(typeof value.retryAfter === 'number' ? { retryAfterSeconds: value.retryAfter } : {}) });
        throw error;
      } finally { settled = true; }
    });
  }
  private async observedComplete(source: Source, request: ModelRequest, signal: AbortSignal, guard?: ObservationGuard, output?: () => void): Promise<Completion> {
    const entry = this.entry(source.id), started = this.now(), startedSequence = ++this.sequence;
    entry.active++;
    const wasOpenBefore = this.routeOpen(source.id);
    try {
      const routingProgress = routingOutputProgress();
      let firstOutput: number | undefined;
      const progress = () => { firstOutput ??= this.now(); routingProgress?.(); output?.(); };
      const reply = await source.complete(request, signal, progress);
      // An empty truncation also takes precedence over required tool choice.
      const result = reply.finishReason === 'length' && !reply.calls?.length && !reply.text.trim() ? reply : guardToolCalls(reply, request);
      if (!result.calls?.length && !result.text.trim()) {
        throw new SourceError('upstream', 'Source returned an empty completion', undefined, undefined, {
          failureReason: result.finishReason === 'length' ? 'length' : 'response_empty', httpStatus: 200
        });
      }
      if (!acceptRoutingCompletion()) signal.throwIfAborted();
      const attemptModel = currentDiagnosticContext()?.attemptModel;
      const model = attemptModel?.served ?? (isDiagnosticModel(result.servedModel) ? result.servedModel : attemptModel?.dispatched);
      if (model) answeredModel.set(result, model);
      else answeredModel.delete(result);
      // A provider may finish after the caller cancelled. That is not evidence
      // of an admitted successful response, and must not resurrect readiness.
      if (!signal.aborted && (!guard || entry.revision === guard.revision)) {
        entry.revision++;
        entry.state = 'ready'; entry.lastSuccessAt = this.now(); entry.lastReplyMs = Math.max(0, this.now() - started);
        entry.available = true; entry.availabilityCheckedAt = this.now();
        delete entry.failure; delete entry.failureCause; delete entry.httpStatus; delete entry.retryAt; delete entry.availabilityQuota; delete entry.setupFailure; delete entry.needsHumanVerification;
        delete entry.localLimit; delete entry.localRetryAt;
        const duration = this.now() - started, ttft = (firstOutput ?? this.now()) - started;
        let zeroToolAnomaly = false;
        if (needsFunctionTools(request) && toolCapable(source) && !request.publicContext) {
          entry.consecutiveZeroToolTurns = result.calls?.length ? 0 : (entry.consecutiveZeroToolTurns ?? 0) + 1;
          zeroToolAnomaly = entry.consecutiveZeroToolTurns >= ZERO_TOOL_ANOMALY_THRESHOLD;
          await this.toolOutcome(source.id, zeroToolAnomaly ? 'bad' : 'success');
        }
        if (guard) guard.acceptedRevision = entry.revision;
        const tokens = result.outputTokens ?? (Buffer.byteLength(result.text) + (result.calls?.length ? Buffer.byteLength(JSON.stringify(result.calls)) : 0)) / 4;
        const generationMs = firstOutput === undefined ? duration : duration - ttft;
        const speed = duration > 0 ? { ttft, tps: tokens / Math.max(.05, generationMs / 1000) } : undefined;
        this.report(source.id, 'ok', this.now() - started, !!result.calls?.length, ttft, speed?.tps, needsFunctionTools(request), zeroToolAnomaly || result.finishReason === 'length');
        const acceptedTokens = (result.text.trim() || result.calls?.length) && (this.history || this.inputLimits.has(source.id)) ? estimatedInputTokens(request) : undefined;
        await this.performance(source.id, !zeroToolAnomaly, duration, request, zeroToolAnomaly ? 'tool_fault' : undefined, speed, acceptedTokens, startedSequence, started);
      }
      return result;
    } catch (error) {
      const code = failureCode(error);
      // Only an explicit context or size refusal describes this input, so record it independently of health.
      if (!signal.aborted && error instanceof SourceError && !(error instanceof CatalogSizeRefusal) && inputSizeRefusal(error)) {
        const tokens = estimatedInputTokens(request);
        try {
          await this.observeLimit(source.id, { refused: tokens }, async change => this.history?.updateInputLimit(source.id, change));
        } catch { /* A failed write leaves the local observation pending. */ }
      }
      const local = error instanceof SourceError && localRequestRefusal(error);
      if (!signal.aborted && code !== 'cancelled' && !local && (!guard || entry.revision === guard.revision)) {
        const retry = error && typeof error === 'object' && 'retryAfter' in error ? error.retryAfter : undefined;
        const status = error instanceof SourceError ? error.diagnostics?.httpStatus : undefined;
        const failureKind: RoutingFailureKind = code === 'timeout' || isOutputDeadlineFailure(error)
          ? 'deadline'
          : error instanceof SourceError && error.diagnostics?.failureReason === 'response_tools'
            ? 'tool_fault'
            : 'other';
        if (needsFunctionTools(request) && code !== 'quota' && !(error instanceof SourceError && error.diagnostics?.failureReason === 'length')) {
          const badReply = error instanceof SourceError && badToolReply(error);
          await this.toolOutcome(source.id, badReply ? 'bad' : 'other_failure');
        }
        entry.lastFailureAt = this.now();
        // Status shows the same deadline the router benches by: the provider's 429 hint, or at most fifteen minutes.
        const shown = code === 'quota' && error instanceof SourceError ? quotaHintSeconds(error) : typeof retry === 'number' ? retry : undefined;
        this.failed(source.id, code, shown, classifySourceError(error), status, wasOpenBefore);
        const local = code === 'quota' ? localLimitOf(error) : undefined;
        if (local) this.markLocal(entry, local, error);
        if (guard) guard.acceptedRevision = entry.revision;
        this.report(source.id, code, this.now() - started, failureKind === 'tool_fault', undefined, undefined, needsFunctionTools(request));
        if (code !== 'quota') await this.performance(source.id, false, this.now() - started, request, failureKind);
      }
      throw error;
    } finally {
      entry.active--;
    }
  }
  snapshot(options: {
    ids: readonly string[];
    disabled: ReadonlySet<string>;
    pending: ReadonlySet<string>;
    verifying: ReadonlySet<string>;
    preparing: ReadonlySet<string>;
    listed?: (id: string) => boolean;
    retired?: (id: string) => boolean;
    cooldown?: (id: string) => { until: number; code?: ErrorCode } | undefined;
    model?: (id: string) => string | undefined;
  }): PoolSnapshot {
    const now = this.now();
    const sources = [...new Set([...options.ids, ...options.disabled])].map((id): SourceSnapshot => {
      const entry: Observation = this.observations.get(id) ?? { state: 'unknown', active: 0, revision: 0 };
      const model = options.model?.(id);
      const row: SourceSnapshot = { id, state: entry.state, active: entry.active,
        ...(model ? { model, modelKind: 'registry' } : {}), ...(entry.failure ? { errorCode: entry.failure } : {}),
        ...(entry.failureCause ? { failureCause: entry.failureCause } : {}),
        ...(entry.httpStatus !== undefined ? { httpStatus: entry.httpStatus } : {}),
        ...(entry.lastReplyMs !== undefined ? { lastReplyMs: entry.lastReplyMs } : {}),
        ...(entry.lastSuccessAt !== undefined ? { lastSuccessAt: entry.lastSuccessAt } : {}) };
      const cooldown = options.cooldown?.(id);
      // A recent plain reply can make the source ready for text while its tools still need verification.
      const hold = this.routingBackoff(id);
      const activeToolHold = toolHold(hold);
      if (activeToolHold && !row.errorCode) row.errorCode = 'upstream';
      if (options.disabled.has(id) || options.listed && !options.listed(id)) row.state = 'disabled';
      else if (options.pending.has(id)) row.state = options.verifying.has(id) ? 'verifying' : 'connecting';
      else if (entry.active) row.state = 'answering';
      else if (cooldown !== undefined && cooldown.until > now) {
        row.state = cooldown.code === 'quota' ? 'limited' : cooldown.until === Infinity ? 'unavailable' : 'error';
        if (Number.isFinite(cooldown.until)) row.retryAt = cooldown.until;
        if (cooldown.code) row.errorCode = cooldown.code;
      } else if (options.preparing.has(id) && entry.state !== 'ready') row.state = 'connecting';
      else if (cooldown !== undefined && (entry.state === 'limited' || entry.state === 'error')) row.state = 'available';
      else if (entry.retryAt !== undefined && entry.retryAt > now) row.retryAt = entry.retryAt;
      else if (entry.retryAt !== undefined && entry.state === 'limited') row.state = 'available';
      if (activeToolHold && activeToolHold.until > now && Number.isFinite(activeToolHold.until) && row.retryAt === undefined) {
        row.toolRetryAt = activeToolHold.until;
      }
      if (row.state !== 'disabled' && options.retired?.(id)) row.state = 'unavailable';
      if (entry.needsHumanVerification && (row.state === 'unknown' || row.state === 'unavailable')) row.state = 'approval';
      if (row.state === 'available' || row.state === 'ready' || row.state === 'answering') {
        delete row.failureCause;
        delete row.httpStatus;
      }
      if (entry.availabilityCheckedAt !== undefined) row.checkedAgoSeconds = Math.max(0, Math.floor((now - entry.availabilityCheckedAt) / 1000));
      row.routable = row.state === 'available' || row.state === 'ready' || row.state === 'answering';
      row.probeFresh = row.routable && this.routingAvailability(id, AVAILABILITY_POSITIVE_MS, AVAILABILITY_NEGATIVE_MS) === true;
      const local = (row.state === 'limited' || row.state === 'unavailable') && entry.localLimit ? localLimitText[entry.localLimit] : undefined;
      const problem = local ?? (row.state === 'unavailable' || row.state === 'error' || row.state === 'approval' ? this.routeProblem(id, row.errorCode) : undefined);
      row.detail = `${problem ?? detail[row.state]}${model ? '; model label comes from the registry, not response attestation' : ''}`;
      if (entry.performance?.bandit) {
        const p = posterior(this.localEvidence(id));
        row.posterior = { alpha: p.alpha, beta: p.beta, ttftP50Ms: Math.exp(p.ttft), tpsP50: Math.exp(p.tps) };
      }
      if (this.hasToolAnomaly(id)) row.toolQuarantined = true;
      const health = this.routeHealth(id);
      if (health.samples > 0) {
        row.health = {
          state: health.state,
          reliability: Math.round(health.reliability * 1000) / 1000,
          samples: health.samples,
          ...(health.deadlineRate > 0 ? { deadlineRate: Math.round(health.deadlineRate * 1000) / 1000 } : {}),
          ...(health.toolFaultRate > 0 ? { toolFaultRate: Math.round(health.toolFaultRate * 1000) / 1000 } : {})
        };
      }
      return row;
    });
    const activeRequests = sources.reduce((total, source) => total + source.active, 0);
    const pool = this.computePoolState(sources, activeRequests, now);
    return { version: 1, updatedAt: now, poolState: pool.state, pool, sources, activeRequests };
  }
  refreshPoolState(snapshot: PoolSnapshot): PoolSnapshot {
    const pool = this.computePoolState(snapshot.sources, snapshot.activeRequests, snapshot.updatedAt);
    snapshot.pool = pool;
    snapshot.poolState = pool.state;
    return snapshot;
  }
  private computePoolState(sources: SourceSnapshot[], activeRequests: number, now: number): PoolStateInfo {
    const enabled = sources.filter(source => source.state !== 'disabled');
    let readyCount = 0, toolReadyCount = 0, connectingCount = 0, unknownCount = 0, exhaustedCount = 0, errorCount = 0, unconfiguredCount = 0;
    let earliestResetAt: number | undefined;
    for (const source of enabled) {
      if (source.state === 'ready' || source.state === 'available' || source.state === 'answering') {
        readyCount++;
        if (source.toolRoutable === true) toolReadyCount++;
      }
      else if (source.state === 'connecting' || source.state === 'verifying') connectingCount++;
      else if (source.state === 'unknown') unknownCount++;
      else if (source.state === 'limited') exhaustedCount++;
      else if (source.state === 'error') errorCount++;
      else if (source.state === 'unavailable' || source.state === 'approval') {
        if (!source.failureCause || source.failureCause === 'unconfigured') unconfiguredCount++;
        else errorCount++;
      }
      if (source.retryAt !== undefined && source.retryAt > now && (source.state === 'limited' || source.state === 'error')) {
        earliestResetAt = earliestResetAt === undefined ? source.retryAt : Math.min(earliestResetAt, source.retryAt);
      }
    }
    const base = {
      ...(earliestResetAt === undefined ? {} : { earliestResetAt }),
      exhaustedCount, readyCount, toolReadyCount, unconfiguredCount, errorCount
    };
    const hasToolMetadata = enabled.some(source => source.toolRoutable !== undefined);
    const readyBreakdown = (count: number) => {
      const label = `${count} route${count === 1 ? '' : 's'} ready`;
      if (!hasToolMetadata) return label;
      const fallbackCount = Math.max(0, count - toolReadyCount);
      return fallbackCount === 0
        ? `${label} (${toolReadyCount} coding/tool-ready)`
        : `${label} (${toolReadyCount} coding/tool-ready, ${fallbackCount} non-tool fallback)`;
    };
    const shortReset = earliestResetAt !== undefined && earliestResetAt - now <= TRANSIENT_RETRY_WINDOW_SECONDS * 1000;
    if (enabled.length === 0) {
      const detail = sources.length === 0
        ? 'No routes configured in pool. Run usegrunt setup.'
        : `All ${sources.length} route${sources.length === 1 ? '' : 's'} disabled. Enable a route or run usegrunt setup.`;
      return { state: 'globally_exhausted', detail, ...base };
    }
    if (readyCount === 0 && connectingCount === 0 && unknownCount === 0) {
      if (shortReset) {
        const wait = formatResetCountdown((earliestResetAt! - now) / 1000);
        return { state: 'transient_error', detail: `All routes temporarily rate-limited or recovering; next retry in ${wait}.`, ...base };
      }
      const parts: string[] = [];
      if (exhaustedCount) parts.push(`${exhaustedCount} quota-limited${earliestResetAt ? ` (earliest reset in ${formatResetCountdown((earliestResetAt - now) / 1000)})` : ''}`);
      if (unconfiguredCount) parts.push(`${unconfiguredCount} need setup`);
      if (errorCount) parts.push(`${errorCount} errored or barred`);
      return { state: 'globally_exhausted', detail: `All routes unavailable (${parts.join(', ') || 'none eligible'}). Run usegrunt status or usegrunt setup.`, ...base };
    }
    if (activeRequests > 0 && this.activeSwitches > 0) {
      const transition = this.switchingFrom && this.switchingTo ? ` (${this.switchingFrom} -> ${this.switchingTo})` : '';
      return { state: 'switching', detail: `Switching request to another provider${transition}.`,
        ...(this.switchingFrom ? { switchingFrom: this.switchingFrom } : {}),
        ...(this.switchingTo ? { switchingTo: this.switchingTo } : {}), ...base };
    }
    if (activeRequests > 0 && this.lastTransientAt > 0 && now - this.lastTransientAt <= 30000 && errorCount > 0) {
      return { state: 'transient_error', detail: 'Recovering from a temporary provider error.', ...base };
    }
    const mixedSummary = exhaustedCount > 0
      ? (() => {
        const reset = earliestResetAt ? `; earliest reset in ${formatResetCountdown((earliestResetAt - now) / 1000)}` : '';
        const availableCount = unknownCount + connectingCount;
        const available = readyCount
          ? readyBreakdown(readyCount)
          : `${availableCount} route${availableCount === 1 ? '' : 's'} available`;
        return `${available}; ${exhaustedCount} route${exhaustedCount === 1 ? '' : 's'} exhausted${reset}`;
      })()
      : undefined;
    if (activeRequests > 0) {
      const detail = `Routing ${activeRequests} active request${activeRequests === 1 ? '' : 's'}${mixedSummary ? `; ${mixedSummary}` : ''}.`;
      return { state: 'working', detail, ...base };
    }
    if (mixedSummary) {
      return { state: 'idle', detail: `${mixedSummary}.`, ...base };
    }
    return { state: 'idle', detail: readyCount ? `${readyBreakdown(readyCount)}.` : 'Idle; routes ready for requests.', ...base };
  }
}
