import { evidence, posterior, type Speed } from './bandit.js';
import { admittedModels, bundledRuntimeRegistry, adapterModels, type Registry } from '../registry.js';
import { dispatchGate } from '../model-gate.js';
import type { LocalLimitReason, Completion, ErrorCode, ModelRequest, QuotaWindow, Source } from './source-contract.js';
import { guardToolCalls } from './tool-validation.js';
import { isLocalLimitReason, localLimitDetail, CatalogSizeRefusal, SharedQuotaDispatchError, SourceError, completionResponseBytes, estimatedInputTokens, answeredModel, needsFunctionTools, toolCapable, endingOf, isProviderDeadlineFailure, preservePiLengthStop, validCachedInputTokens, validReasoningTokens } from './source-contract.js';
import { acceptRoutingCompletion, routingAttemptHooks, withAttemptStream } from './attempt-context.js';
import type { ObservedQuota, providerQuotaPolicy, SellerQuota } from './quota-policy.js';
import type { MaintenanceEntry } from './maintenance.js';
import { randomUUID } from 'node:crypto';
import { diagnosticErrors, diagnosticPoolStates, currentDiagnosticContext, isDiagnosticModel, recordAttemptFailure, sanitizeSafeDiagnosticMetadata, withDiagnosticContext } from './diagnostic-types.js';
import type { DiagnosticContext, DiagnosticEvent, DiagnosticSink } from './diagnostic-types.js';
import { CAPACITY_BUCKET_MS, CAPACITY_QUOTA_LIMIT, allowanceKey, isCapacityScopeKey, freshInputLimitAt, inputRefusal, quotaHintSeconds, currentRoutingWorkload, inputSizeRefusal, localRequestRefusal, outputTruncation, nextRoutingPerformance, afterRoutingSuccess, toolHold, recoveryDeadline, mergeRoutingBackoff, nextRoutingBackoff } from './routing-history.js';
import type { CapacityScopeKey, CapacitySnapshot, CapacityUsage, InputLimit, InputLimitChange, RoutingHistory, RoutingPerformance, RoutingWorkload, RoutingProfile, RoutingBackoff } from './routing-history.js';
import { AccountParkingError, classifySourceError, formatResetCountdown, withAvailabilityFailureCapture } from './provider-error.js';
import type { ProviderFailureCause } from './diagnostic-types.js';
import { MAX_QUOTA_DELAY_SECONDS, TRANSIENT_RETRY_WINDOW_SECONDS } from './quota-timing.js';
import { isOwnerActionReason, SIGNUP_CAPTCHA_REQUIRED, type OwnerActionReason } from './setup-failure.js';

// Negative admission evidence may delay discovery, never authorize dispatch.
// Share one bounded window across routing, model-list and recovery metadata reads.
export const AVAILABILITY_NEGATIVE_MS = 30000;
// A positive admission check is reused for routing this long.
export const AVAILABILITY_POSITIVE_MS = 30000;
const CAPACITY_USAGE_WINDOW_MS = CAPACITY_BUCKET_MS;
const CAPACITY_STATUS_CACHE_MS = 1000;
const CAPACITY_SCOPE_READ_MS = 100;
const CAPACITY_SCOPE_RETRY_MS = 1000;
export type SourceCapacityUsage = CapacityUsage & { from: number; until: number; complete: boolean };

export const SOURCE_STATES = ['unknown', 'available', 'ready', 'answering', 'connecting', 'verifying', 'approval', 'limited', 'error', 'disabled', 'unavailable'] as const;
export type SourceState = typeof SOURCE_STATES[number];
export const POOL_STATES = diagnosticPoolStates;
export type PoolState = typeof POOL_STATES[number];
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
  accountBanned?: boolean;
  accountNoCredit?: boolean;
  toolRoutable?: boolean;
  acceptsPrivateContext?: boolean;
  probeFresh?: boolean;
  retryAt?: number;
  toolRetryAt?: number;
  supportsFunctionTools?: boolean;
  maxInputTokens?: number;
  maxRequestBytes?: number;
  contextWindows?: { model: string; tokens?: number; source: 'catalog-advertised' | 'unknown' }[];
  inputCeiling?: { tokens?: number; source: 'catalog-advertised' | 'learned' | 'unknown'; unit?: 'estimated-tokens' };
  quotaWindow?: QuotaWindow;
  quotaObserved?: ObservedQuota;
  capacityUsage?: SourceCapacityUsage;
  quotaPolicy?: NonNullable<ReturnType<typeof providerQuotaPolicy>>;
  scheduledQuotaRefillAt?: number;
  sellerQuota?: SellerQuota;
  errorCode?: ErrorCode;
  failureCause?: ProviderFailureCause;
  httpStatus?: number;
  detail?: string;
  maintenance?: MaintenanceEntry;
  // Model gate: unified numeric score (> 0 admitted, 0 unscored).
  admission?: { score: number; reason: string };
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
  localLimit?: LocalLimitReason;
  localRetryAt?: number;
  availabilityQuota?: boolean;
  retryAt?: number;
  availabilityCheckedAt?: number;
  available?: boolean;
  setupFailure?: string;
  needsHumanVerification?: boolean;
  performance?: RoutingPerformance;
  profiles?: Partial<Record<RoutingWorkload, RoutingPerformance>>;
}
export interface ObservationGuard { revision: number; acceptedRevision?: number }
const codes = new Set<ErrorCode>(diagnosticErrors);
const failureCode = (error: unknown): ErrorCode => {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  return typeof code === 'string' && codes.has(code as ErrorCode) ? code as ErrorCode : 'upstream';
};
function localLimitOf(error: unknown): LocalLimitReason | undefined {
  const reason = error instanceof SourceError ? error.diagnostics?.failureReason : undefined;
  return isLocalLimitReason(reason) ? reason : undefined;
}
const detail: Record<SourceState, string> = {
  unknown: 'No runtime activity observed yet', available: 'Configured; awaiting a verified reply', ready: 'A successful reply was observed',
  answering: 'Request in progress', connecting: 'Setup or a background check is in progress', verifying: 'Setup is verifying this source', approval: 'Needs foreground verification',
  limited: 'Free quota or rate limit reached', error: 'Source failed; another source may answer', disabled: 'Routing is disabled',
  unavailable: 'Not currently available; run usegrunt setup'
};
const ownerActionHints = {
  [SIGNUP_CAPTCHA_REQUIRED]: 'captcha required',
  'Squire sign-in required': 'sign in with Trusty Squire',
  'human verification required': 'browser verification required',
  'sign-in verification required': 'sign-in verification required',
  'owner verification required': 'owner verification required',
  'phone verification required': 'phone verification required',
  'payment required': 'payment required',
  'needs Nous login': 'sign-in required',
  'approval required': 'approval required'
} satisfies Record<OwnerActionReason, string>;

export function inputLimitModel(id: string, registry: Registry = bundledRuntimeRegistry, modelOverride?: string) {
  const adapter = registry.adapters.find(entry => entry.id === id);
  const configured = [...new Set(adapterModels(adapter))].sort();
  // Use the pool's admission policy even for named calls.
  const eligible = adapter ? dispatchGate.run({ automatic: true }, () => admittedModels(adapter, registry)) : [];
  const admitted = [...new Set(eligible.filter(model => modelOverride === undefined || model === modelOverride))].sort();
  const aliases = [...new Set(adapter?.declarative?.compatibleApi?.servedModelAliases)].sort();
  return JSON.stringify({ configured, admitted, aliases, attestation: adapter?.declarative?.compatibleApi?.modelAttestation, modelOverride });
}

function matchingLimit(limit: InputLimit | undefined, model: string, now: number) {
  return limit?.model === model && freshInputLimitAt(limit.at, now) ? limit : undefined;
}

function withoutLegacyQuota(value: RoutingBackoff): RoutingBackoff | undefined {
  if (value.code !== 'quota') return value;
  const tool = toolHold(value);
  if (value.quotaUntil !== undefined && value.until > value.quotaUntil) {
    const { quotaUntil: _quotaUntil, ...hold } = value;
    const code = value.signature.startsWith('refused:') ? 'refused' : 'upstream';
    return { ...hold, code, signature: value.signature.startsWith('quota:') ? `${code}:::` : value.signature };
  }
  return tool && { ...tool, code: 'upstream', signature: 'upstream:200:response_tools:', tool };
}

// This observer records only events the runtime already performs. Reading a
// snapshot never calls a provider, reads credentials, or stores request content.
export class SourceStatus {
  private observations = new Map<string, Observation>();
  private diagnostics: DiagnosticSink | undefined;
  private inputLimits = new Map<string, InputLimit>();
  private pendingLimits = new Map<string, InputLimitChange>();
  private limitWrites = Promise.resolve();
  private history: RoutingHistory | undefined;
  private capacityKeys = new Map<string, CapacityScopeKey>();
  private allowanceDeadlines = new Map<CapacityScopeKey, number>();
  private capacityQuota = new Map<string, { key: CapacityScopeKey; retryAt: number }>();
  private localCapacityQuota = new Map<string, { hold: RoutingBackoff; sequence: number }>();
  private capacityAttemptKeys = new WeakMap<SourceError, CapacityScopeKey>();
  private capacitySnapshot: CapacitySnapshot | undefined;
  private capacityRead: Promise<void> | undefined;
  private scopeReads = new WeakMap<Source, { result: Promise<{ key?: CapacityScopeKey } | undefined>; retryAt: number }>();
  private capacityReadAt = -Infinity;
  private notifyRestoredHold?: (id: string, at: number) => void;
  onRestoredBackoff(notify: (id: string, at: number) => void) {
    this.notifyRestoredHold = notify;
    for (const [id, hold] of this.backoffs) notify(id, recoveryDeadline(hold));
    for (const [id, hold] of this.capacityQuota) if (hold.retryAt > this.now()) notify(id, hold.retryAt);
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
  constructor(ids: readonly string[], private now: () => number = Date.now, private routes?: {
    open: (id: string) => boolean; dropped: (id: string) => void; limitModel?: (id: string) => string;
    capacitySources?: () => readonly Source[];
  }) {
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
    const fixed = reason?.split(';', 1)[0];
    if (isOwnerActionReason(fixed)) {
      entry.needsHumanVerification = true;
      if (fixed === 'needs Nous login') entry.failureCause = 'auth_invalid';
      const resume = fixed === 'Squire sign-in required' ? ' via npx usegrunt setup' : `; run usegrunt add ${id}`;
      entry.setupFailure = `setup incomplete: ${ownerActionHints[fixed]}${resume}`;
      return;
    }
    switch (fixed) {
      case undefined: case 'cancelled': case 'quota exhausted': delete entry.setupFailure; break;
      case 'free promotion expired':
        entry.failureCause = 'offer_ended';
        entry.setupFailure = 'free promotion expired; select another free route'; break;
      case 'startup isolation check failed': entry.setupFailure = 'startup isolation check failed; inspect startup config and rerun usegrunt setup'; break;
      case 'sign-in required':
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
      case 'Squire sign-in browser unavailable':
        entry.setupFailure = 'setup incomplete: Trusty Squire could not open a sign-in browser'; break;
      case 'Squire unavailable':
        entry.needsHumanVerification = true;
        entry.setupFailure = 'setup incomplete: Squire could not finish; run npx usegrunt setup to reconnect'; break;
      case 'browser could not continue':
        entry.setupFailure = 'setup incomplete: Squire could not finish; run npx usegrunt setup to reconnect'; break;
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
  activeLocalLimit(id: string): { reason: LocalLimitReason; retryAt?: number } | undefined {
    const entry = this.observations.get(id);
    if (!entry?.localLimit || (entry.localRetryAt !== undefined && entry.localRetryAt <= this.now())) return undefined;
    return { reason: entry.localLimit, ...(entry.localRetryAt === undefined ? {} : { retryAt: entry.localRetryAt }) };
  }
  private markLocal(entry: Observation, local: LocalLimitReason, error: unknown) {
    entry.localLimit = local;
    const seconds = error instanceof SourceError ? error.retryAfter : undefined;
    if (typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0) entry.localRetryAt = this.now() + seconds * 1000;
    else delete entry.localRetryAt;
  }
  routeFailure(id: string, code?: ErrorCode) {
    const failure = code ?? this.entry(id).failure;
    const local = this.entry(id).localLimit;
    if (local && (failure === 'quota' || failure === undefined)) return localLimitDetail(local);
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
      backoff?.code === 'quota' ? backoff.quotaUntil ?? backoff.until : 0, this.capacityQuotaRetryAt(id) ?? 0);
  }
  participatesInSharedQuota(id: string) {
    return this.routes?.capacitySources?.().some(source => source.id === id && source.sharedQuotaKey !== undefined) ?? false;
  }
  sharedQuotaRetryAt(id: string) {
    const hold = this.capacityQuota.get(id);
    return hold && hold.retryAt > this.now() && hold.key === this.capacityKeys.get(id) ? hold.retryAt : undefined;
  }
  cachedSharedQuotaKey(id: string) { return this.capacityKeys.get(id); }
  private setCapacityKey(id: string, key: CapacityScopeKey | undefined) {
    if (key === this.capacityKeys.get(id)) return;
    if (key === undefined) this.capacityKeys.delete(id);
    else this.capacityKeys.set(id, key);
    this.localCapacityQuota.delete(id);
    this.capacityQuota.delete(id);
    const allowance = key && allowanceKey(key);
    const deadline = allowance && this.allowanceDeadlines.get(allowance);
    if (key && deadline) this.applyCapacityHold(id, key, deadline);
    const entry = this.entry(id);
    if (entry.failure === 'quota' && !entry.localLimit) {
      delete entry.retryAt; delete entry.failure; delete entry.failureCause; delete entry.httpStatus;
      delete entry.availabilityQuota; delete entry.available; delete entry.availabilityCheckedAt;
      entry.state = 'unknown'; entry.revision++;
    }
  }
  async checkCapacityScope(id: string, expected: CapacityScopeKey | undefined, key: CapacityScopeKey, signal: AbortSignal) {
    if (!isCapacityScopeKey(key)) return;
    let restoredAt: number | undefined;
    try {
      restoredAt = (await this.history?.capacityQuota(id, key, this.now()))?.resetAt;
    } catch { /* Continue with local evidence if storage is unavailable. */ }
    signal.throwIfAborted();
    if (this.capacityKeys.get(id) === expected) this.setCapacityKey(id, key);
    const local = this.capacityQuota.get(id);
    const allowance = allowanceKey(key);
    const retryAt = Math.max(restoredAt ?? 0, local?.key === key ? local.retryAt : 0,
      allowance ? this.allowanceDeadlines.get(allowance) ?? 0 : 0);
    const now = this.now();
    if (retryAt > now) {
      this.applyCapacityHold(id, key, retryAt);
      throw new SharedQuotaDispatchError(id, retryAt, now);
    }
  }
  capacityQuotaRetryAt(id: string) {
    const at = Math.max(this.sharedQuotaRetryAt(id) ?? 0, this.localCapacityQuota.get(id)?.hold.until ?? 0);
    return at > this.now() ? at : undefined;
  }
  capacityQuotaTrialDue(id: string) {
    const local = this.localCapacityQuota.get(id), shared = this.capacityQuota.get(id);
    return (local !== undefined || shared !== undefined) && this.capacityQuotaRetryAt(id) === undefined;
  }
  sharedScopedUsage(id: string) {
    const snapshot = this.capacitySnapshot, key = this.capacityKeys.get(id);
    return snapshot?.complete && key ? snapshot.scopedUsage.get(id)?.get(key) : undefined;
  }
  private recentCapacityUsage(id: string): SourceCapacityUsage | undefined {
    const snapshot = this.capacitySnapshot;
    if (!snapshot) return;
    const { from, until, complete, providers } = snapshot;
    const usage = providers.get(id);
    if (usage && until >= this.now() - CAPACITY_USAGE_WINDOW_MS) return { ...usage, from, until, complete };
  }
  private applyCapacityHold(id: string, key: CapacityScopeKey, retryAt: number) {
    const now = this.now();
    if (retryAt <= now) return;
    const allowance = allowanceKey(key);
    if (!allowance) {
      if (this.capacityKeys.get(id) === key) this.holdRoute(id, key, retryAt);
      return;
    }
    // Retain a deadline when an alias is discovered late or a credential rotates back.
    retryAt = Math.max(retryAt, this.allowanceDeadlines.get(allowance) ?? 0);
    if (this.allowanceDeadlines.size >= CAPACITY_QUOTA_LIMIT) {
      for (const [scope, until] of this.allowanceDeadlines) if (until <= now) this.allowanceDeadlines.delete(scope);
    }
    if (this.allowanceDeadlines.size < CAPACITY_QUOTA_LIMIT || this.allowanceDeadlines.has(allowance)) {
      this.allowanceDeadlines.set(allowance, retryAt);
    }
    // A fallback may already be queued in this request, before the next database read.
    for (const [route, current] of this.capacityKeys) {
      if (allowanceKey(current) === allowance) this.holdRoute(route, current, retryAt);
    }
  }
  private holdRoute(id: string, key: CapacityScopeKey, retryAt: number) {
    if (retryAt <= (this.sharedQuotaRetryAt(id) ?? 0)) return;
    this.capacityQuota.set(id, { key, retryAt });
    this.notifyRestoredHold?.(id, this.nextCapacityRecoveryAt(id) ?? retryAt);
  }
  nextCapacityRecoveryAt(id: string) {
    const retryAt = this.capacityQuotaRetryAt(id);
    const backoff = this.backoffs.get(id);
    return retryAt !== undefined && backoff ? Math.max(retryAt, recoveryDeadline(backoff)) : retryAt;
  }
  async recordSharedQuota(id: string, error: unknown) {
    if (!(error instanceof SourceError) || error.code !== 'quota' || error.diagnostics?.httpStatus !== 429
      || !error.sharedQuota || !this.participatesInSharedQuota(id)) return;
    const { key, retryAt } = error.sharedQuota;
    const observedAt = this.now();
    if (!isCapacityScopeKey(key) || !Number.isSafeInteger(retryAt) || retryAt <= observedAt
      || retryAt - observedAt > MAX_QUOTA_DELAY_SECONDS * 1000) return;
    this.applyCapacityHold(id, key, retryAt);
    try { await this.history?.recordCapacityQuota(id, key, { observedAt, resetAt: retryAt }, observedAt); }
    catch { /* A verified local deadline still applies while storage is unavailable. */ }
  }
  get tracksCapacityUsage() { return this.history !== undefined; }
  recordCapacityAttemptKey(error: unknown, key: CapacityScopeKey) {
    if (error instanceof SourceError) this.capacityAttemptKeys.set(error, key);
  }
  private isCurrentCapacityFailure(id: string, error: unknown) {
    if (!(error instanceof SourceError) || error.code !== 'quota') return true;
    if (error instanceof SharedQuotaDispatchError) return false;
    const key = error.sharedQuota?.key ?? this.capacityAttemptKeys.get(error);
    return key === undefined || key === this.capacityKeys.get(id);
  }
  recordCapacityUsage(id: string, sample: Parameters<RoutingHistory['recordCapacityUsage']>[1]) {
    void this.history?.recordCapacityUsage(id, sample, this.now()).catch(() => {});
  }
  refreshCapacity(allowCached = false): Promise<void> {
    if (allowCached && this.now() - this.capacityReadAt < CAPACITY_STATUS_CACHE_MS) return Promise.resolve();
    return this.capacityRead ??= this.readCapacity().finally(() => { this.capacityRead = undefined; });
  }
  private readCapacityKey(source: Source, read: NonNullable<Source['sharedQuotaKey']>) {
    const active = this.scopeReads.get(source);
    if (active && performance.now() < active.retryAt) return active.result;
    let resolve!: (value: { key?: CapacityScopeKey } | undefined) => void;
    const result = new Promise<{ key?: CapacityScopeKey } | undefined>(settle => { resolve = settle; });
    const slot = { result, retryAt: Infinity };
    this.scopeReads.set(source, slot);
    const timeout = setTimeout(() => { slot.retryAt = performance.now() + CAPACITY_SCOPE_RETRY_MS; resolve(undefined); }, CAPACITY_SCOPE_READ_MS);
    void Promise.resolve().then(() => read.call(source)).then(key => resolve(isCapacityScopeKey(key) ? { key } : {}), () => resolve({}))
      .finally(() => {
        clearTimeout(timeout);
        if (this.scopeReads.get(source) === slot) this.scopeReads.delete(source);
      });
    return result;
  }
  private async readCapacity() {
    const sources = this.routes?.capacitySources?.() ?? [];
    await Promise.all(sources.map(async source => {
      const expected = this.capacityKeys.get(source.id), read = source.sharedQuotaKey;
      const result = read ? await this.readCapacityKey(source, read) : {};
      // Timing out preserves authoritative local evidence. Late results do not replace it.
      if (result && this.capacityKeys.get(source.id) === expected) this.setCapacityKey(source.id, result.key);
    }));
    if (this.history) {
      try {
        const scopes = [...this.capacityKeys].map(([source, scopeKey]) => ({ source, scopeKey }));
        const snapshot = await this.history.capacitySnapshot(scopes, CAPACITY_USAGE_WINDOW_MS, this.now());
        this.capacitySnapshot = snapshot;
        for (const { source, scopeKey } of scopes) {
          const hold = snapshot.quota.get(source)?.get(scopeKey);
          if (hold) this.applyCapacityHold(source, scopeKey, hold.resetAt);
        }
      } catch { /* Keep current observations when the local database is unavailable. */ }
    }
    this.capacityReadAt = this.now();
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
    return Math.min(source.maxInputTokens ?? Infinity, this.learnedInputLimit(source.id) ?? Infinity);
  }
  learnedInputLimit(id: string) {
    if (!this.inputLimits.has(id) && !this.pendingLimits.has(id)) return;
    return this.effectiveLimit(id, this.limitModel(id), this.now())?.ceiling;
  }
  private limitModel(id: string) {
    return this.routes?.limitModel?.(id) ?? inputLimitModel(id);
  }
  private serializeLimits<T>(work: () => Promise<T>) {
    const operation = this.limitWrites.then(work);
    this.limitWrites = operation.then(() => {}, () => {});
    return operation;
  }
  private effectiveLimit(id: string, model: string, now: number) {
    const stored = matchingLimit(this.inputLimits.get(id), model, now), pending = this.pendingLimits.get(id);
    const retained = stored && stored.revision !== pending?.clearRevision ? stored : undefined;
    const refusal = matchingLimit(pending?.refusal, model, now);
    if (!refusal) return retained;
    return { ...refusal, ceiling: Math.min(retained?.ceiling ?? Infinity, refusal.ceiling), at: Math.max(retained?.at ?? 0, refusal.at) };
  }
  private acknowledgeLimit(id: string) {
    const effective = this.effectiveLimit(id, this.limitModel(id), this.now());
    if (effective) this.inputLimits.set(id, effective);
    else this.inputLimits.delete(id);
    this.pendingLimits.delete(id);
  }
  private observeLimit<T>(id: string, model: string, at: number, observation: { accepted: number } | { refused: number }, persist: (change?: InputLimitChange) => Promise<T>) {
    return this.serializeLimits(async () => {
      const now = this.now();
      // An in-flight call can finish after the route has already switched models.
      if (model !== this.limitModel(id) || !freshInputLimitAt(at, now)) return persist();
      const pending = { ...this.pendingLimits.get(id) };
      const refusal = matchingLimit(pending.refusal, model, now);
      if (!refusal) delete pending.refusal;
      if ('accepted' in observation) {
        const stored = matchingLimit(this.inputLimits.get(id), model, now);
        if (stored && stored.ceiling < observation.accepted) pending.clearRevision = stored.revision;
        if (refusal && refusal.ceiling < observation.accepted) delete pending.refusal;
      } else {
        pending.refusal = inputRefusal(Math.min(observation.refused - 1, refusal?.ceiling ?? Infinity), model, Math.max(refusal?.at ?? 0, at));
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
        const now = this.now(), pending = { ...change };
        if (!matchingLimit(pending.refusal, this.limitModel(id), now)) delete pending.refusal;
        await history.updateInputLimit(id, pending, now);
        this.acknowledgeLimit(id);
      } catch { /* The pending change stays authoritative until a later retry. */ }
    }
  }
  // Restored observations are advisory and cannot establish readiness.
  async setRoutingHistory(history: RoutingHistory) { this.history = history; await this.refreshRoutingHistory(); }
  async refreshRoutingHistory() {
    await this.refreshCapacity();
    const history = this.history;
    if (!history) return;
    try {
      const state = await this.serializeLimits(async () => {
        await this.retryLimits(history);
        const snapshot = await history.snapshot(this.now());
        this.inputLimits = new Map(snapshot.inputLimits?.map(row => [row.source, row]));
        return snapshot;
      });
      for (const row of state.performance) {
        const entry = this.observations.get(row.source);
        if (!entry) continue;
        this.mergePerformance(entry, row.profile, row.value);
      }
      for (const [id, value] of this.backoffs) this.setBackoff(id, this.unrecovered(id, value));
      for (const row of state.backoff) {
        if (!this.observations.has(row.source)) continue;
        const value = this.participatesInSharedQuota(row.source) ? withoutLegacyQuota(row.value) : row.value;
        const incoming = value && this.unrecovered(row.source, value);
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
  routingRecoveryAt(id: string) {
    return this.entry(id).performance?.lastSuccessAt;
  }
  routingBackoff(id: string) { return this.backoffs.get(id); }
  retryAt(id: string) { return this.observations.get(id)?.retryAt; }
  private setBackoff(id: string, value: RoutingBackoff | undefined) {
    if (value) this.backoffs.set(id, value);
    else this.backoffs.delete(id);
  }
  private unrecovered(id: string, value: RoutingBackoff) {
    const lastSuccessAt = this.entry(id).performance?.lastSuccessAt ?? -1;
    return afterRoutingSuccess(value, lastSuccessAt, lastSuccessAt);
  }
  clearRoutingBackoff(id: string, tools = true) {
    const value = this.backoffs.get(id), at = this.now();
    if (value) this.setBackoff(id, afterRoutingSuccess(value, at, tools ? at : -1, true));
    this.clearRecoveredCapacity(id, at);
    void this.history?.clear(id, at, tools).catch(() => {});
  }
  private clearRecoveredCapacity(id: string, startedAt: number, sequence?: number) {
    const local = this.localCapacityQuota.get(id), shared = this.capacityQuota.get(id);
    if (local && (startedAt > local.hold.at || startedAt === local.hold.at && (sequence === undefined || sequence > local.sequence))) {
      this.localCapacityQuota.delete(id);
    }
    if (shared && startedAt >= shared.retryAt) this.capacityQuota.delete(id);
  }
  async failureBackoff(id: string, error: SourceError, seconds: number, adaptive: boolean, admittedAt = this.now()) {
    const at = this.now();
    if (error.code === 'quota' && this.participatesInSharedQuota(id)) {
      const value = nextRoutingBackoff(this.localCapacityQuota.get(id)?.hold, error, seconds, adaptive, at, admittedAt);
      if (!error.sharedQuota && this.isCurrentCapacityFailure(id, error)) {
        this.localCapacityQuota.set(id, { hold: value, sequence: ++this.sequence });
        const retryAt = this.nextCapacityRecoveryAt(id);
        if (retryAt !== undefined) this.notifyRestoredHold?.(id, retryAt);
      }
      return value;
    }
    const recovered = error.code !== 'quota' && (this.routingRecoveryAt(id) ?? 0) > at;
    const candidate = recovered
      ? { code: error.code, signature: '', streak: 1, at, until: at }
      : nextRoutingBackoff(this.backoffs.get(id), error, seconds, adaptive, at, admittedAt);
    if (!recovered) { this.backoffs.set(id, candidate); this.holdSequence.set(id, ++this.sequence); }
    let value = candidate;
    try { if (this.history) value = await this.history.failure(id, error, seconds, adaptive, at, admittedAt); }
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
  private async performance(id: string, success: boolean, request: ModelRequest, speed?: Speed, input?: { accepted: number; model: string }, startedSequence?: number, startedAt?: number) {
    const entry = this.entry(id), profile = currentRoutingWorkload(request), at = this.now(), revision = entry.revision;
    const backoff = this.backoffs.get(id);
    // Recovery is ordered by when the successful request started, not when its reply arrived.
    const successAt = Math.min(startedAt ?? at, at);
    if (success) this.clearRecoveredCapacity(id, successAt, startedSequence);
    entry.performance = nextRoutingPerformance(entry.performance, success, at, speed, successAt);
    entry.profiles ??= {};
    entry.profiles[profile] = nextRoutingPerformance(entry.profiles[profile], success, at, speed, successAt);
    const newerThanHold = success && !!backoff && startedSequence !== undefined && startedSequence > (this.holdSequence.get(id) ?? Infinity);
    if (newerThanHold) this.setBackoff(id, afterRoutingSuccess(backoff, successAt, successAt, true));
    else if (success && backoff) this.setBackoff(id, this.unrecovered(id, backoff));
    try {
      const record = async (change?: InputLimitChange) => this.history?.record(id, profile, success, at, speed, change, successAt);
      const rows = input === undefined ? await record() : await this.observeLimit(id, input.model, at, input, record);
      if (entry.revision === revision) for (const row of rows ?? []) this.mergePerformance(entry, row.profile, row.value);
      if (newerThanHold) await this.history?.recoverHolds(id, successAt, true);
    } catch { /* Local routing stays functional during contention, corruption or disk failure. */ }
  }
  isBusy(id: string) { return (this.observations.get(id)?.active ?? 0) > 0; }
  hasCachedNegativeAvailability(id: string): boolean {
    const entry = this.entry(id);
    // Retain only negative metadata. Explicit health checks and all adapter
    // completion guards remain fresh; positive metadata is never reused here.
    // Explicit quota discovery keeps its existing fresh recovery behavior.
    return !entry.availabilityQuota && entry.failure !== 'logged_out' && entry.failure !== 'not_installed'
      && this.routingAvailability(id, 0, AVAILABILITY_NEGATIVE_MS) === false;
  }
  beginAvailabilityRead(id: string) {
    const entry = this.entry(id);
    return { revision: entry.revision, wasOpenBefore: this.routeOpen(id) };
  }
  recordAvailabilityResult(
    id: string,
    snapshot: { revision: number; wasOpenBefore: boolean },
    healthCheck: boolean,
    result: boolean,
    problem?: SourceError,
    onRecovered?: () => void
  ): boolean {
    const entry = this.entry(id);
    if (!result && problem) void this.recordSharedQuota(id, problem);
    if (!this.isCurrentCapacityFailure(id, problem)) return false;
    // A reply or explicit recovery observed after this probe started is
    // newer evidence. The caller still receives the actual probe result.
    if (entry.revision !== snapshot.revision) return false;
    const wasOpen = snapshot.wasOpenBefore || this.routeOpen(id);
    const local = result ? undefined : localLimitOf(problem);
    if (!result) {
      // Grunt's own pacing or busy guard keeps the unavailable path; only its label changes.
      if (problem && !local) {
        const problemCode = problem.code;
        const problemCause = classifySourceError(problem);
        const problemStatus = problem.diagnostics?.httpStatus;
        if (problemCode === 'quota') {
          this.failed(id, 'quota', problem.retryAfter, problemCause, problemStatus, wasOpen);
          entry.availabilityQuota = true;
        } else {
          if (entry.availabilityQuota) this.healthy(id);
          entry.revision++;
          entry.failure = problemCode;
          entry.failureCause = problemCause;
          if (problemStatus !== undefined && Number.isSafeInteger(problemStatus) && problemStatus >= 100 && problemStatus <= 599) entry.httpStatus = problemStatus;
          else delete entry.httpStatus;
          entry.state = problemCode === 'upstream' || problemCode === 'timeout' ? 'error' : 'unavailable';
        }
      } else {
        if (entry.availabilityQuota) this.healthy(id);
        entry.revision++; entry.state = 'unavailable';
        if (!entry.failureCause) entry.failureCause = 'unconfigured';
      }
    } else if (healthCheck || entry.availabilityQuota) {
      this.healthy(id);
      if (healthCheck) onRecovered?.();
    } else if (entry.state === 'unknown' || entry.state === 'unavailable') {
      entry.state = 'available';
      if (entry.failure !== 'logged_out' && entry.failure !== 'not_installed') {
        delete entry.failure; delete entry.failureCause; delete entry.httpStatus;
      }
    }
    if (local) this.markLocal(entry, local, problem); else { delete entry.localLimit; delete entry.localRetryAt; }
    const checkedAt = this.now();
    entry.available = result; entry.availabilityCheckedAt = checkedAt;
    if (result) { delete entry.setupFailure; delete entry.needsHumanVerification; }
    this.notifyClosed(id, wasOpen);
    if (result) for (const observe of this.availabilityObservers) {
      try { observe(id, checkedAt); } catch { /* Observation cannot change admission. */ }
    }
    return true;
  }
  recordAvailabilityError(
    id: string,
    snapshot: { revision: number; wasOpenBefore: boolean },
    error: unknown
  ): { quota: boolean; applied: boolean } {
    // Caller/shutdown cancellation says nothing about provider availability.
    if (error instanceof SourceError && error.code === 'cancelled'
      || error instanceof Error && error.name === 'AbortError') return { quota: false, applied: false };
    const entry = this.entry(id);
    if (error instanceof SourceError && error.code === 'quota') {
      void this.recordSharedQuota(id, error);
      if (!this.isCurrentCapacityFailure(id, error)) return { quota: true, applied: false };
      // Preserve a live completion throttle, but accept new evidence after it expires.
      let applied = false;
      if (entry.revision === snapshot.revision && (entry.failure !== 'quota' || entry.availabilityQuota || (entry.retryAt ?? 0) <= this.now())) {
        this.failed(id, 'quota', error.retryAfter, classifySourceError(error), error.diagnostics?.httpStatus, snapshot.wasOpenBefore);
        const local = localLimitOf(error);
        if (local) this.markLocal(entry, local, error);
        entry.availabilityQuota = true;
        entry.availabilityCheckedAt = this.now();
        applied = true;
      }
      return { quota: true, applied };
    }
    if (entry.revision === snapshot.revision) {
      const wasOpen = snapshot.wasOpenBefore || this.routeOpen(id);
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
      this.notifyClosed(id, wasOpen);
      return { quota: false, applied: true };
    }
    return { quota: false, applied: false };
  }
  async available(source: Source, healthCheck = false, onRecovered?: () => void, signal?: AbortSignal): Promise<boolean> {
    signal?.throwIfAborted();
    if (!healthCheck && this.hasCachedNegativeAvailability(source.id)) return false;
    const snapshot = this.beginAvailabilityRead(source.id);
    try {
      const { result, problem } = await withAvailabilityFailureCapture(async slot => ({
        result: await (healthCheck ? source.healthCheck!(signal) : source.available(signal)),
        problem: slot.error
      }));
      signal?.throwIfAborted();
      this.recordAvailabilityResult(source.id, snapshot, healthCheck, result, problem, onRecovered);
      return result;
    } catch (error) {
      signal?.throwIfAborted();
      if (this.recordAvailabilityError(source.id, snapshot, error).quota) return false;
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
    let acceptedMs: number | undefined;
    const providerAccepted = () => { acceptedMs ??= Math.max(0, performance.now() - startedMono); };
    return withDiagnosticContext({ ...parent, attemptId, attemptModel, toolChoiceEvidence, providerAccepted, sink: this.diagnostics! }, async () => {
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
        const modelEvidence = attemptModel.mixed ? 'mixed' : attemptModel.label
          ?? (isDiagnosticModel(result.servedModel) ? 'adapter' : 'dispatch');
        const cachedInputTokens = validCachedInputTokens(result.cachedInputTokens, result.inputTokens);
        const reasoningTokens = validReasoningTokens(result.reasoningTokens ?? ending?.reasoningTokens);
        this.diagnostics!.record({ ...sanitizeSafeDiagnosticMetadata(result.diagnostics), ...base, id: randomUUID(), at: this.now(), type: 'attempt.finish', codingToolTurn,
          ...(acceptedMs === undefined ? {} : { acceptedMs }),
          ...(firstProgressAt === undefined ? {} : { firstOutputMs: Math.max(0, firstProgressAt - started) }),
          ...(toolChoiceEvidence.allConstrained && request.expectedFunctionCall ? { dispatchedToolCallPassed: !!result.calls?.some(call =>
            request.expectedFunctionCall?.name ? call.function.name === request.expectedFunctionCall.name
              : request.tools.some(tool => tool.type === 'function' && (tool.function as { name?: string })?.name === call.function.name)) } : {}),
          outcome: signal.aborted ? 'cancelled' : 'passed', durationMs: Math.max(0, performance.now() - startedMono),
          responseBytes: completionResponseBytes(result),
          ...(lastProgressAt === undefined ? {} : { lastProgressAt }),
          ...(model ? { model } : {}), ...(model && !signal.aborted ? { modelEvidence } : {}),
          ...(typeof result.free === 'boolean' ? { free: result.free } : {}),
          ...(result.finishReason === 'length' ? { failureReason: 'length' } : {}),
          ...(result.inputTokens === undefined ? {} : { inputTokens: result.inputTokens }),
          ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
          ...(result.outputTokens === undefined ? {} : { outputTokens: result.outputTokens }),
          ...(ending?.finish ? { finishReason: ending.finish } : {}),
          ...(ending?.providerFinish ? { providerFinishReason: ending.providerFinish } : {}),
          ...(ending?.toolCalls === undefined && !result.calls?.length ? {} : { hadToolCalls: Boolean(result.calls?.length || ending?.toolCalls) }),
          ...(reasoningTokens === undefined ? {} : { reasoningTokens }) });
        return result;
      } catch (error) {
        const value = error && typeof error === 'object' ? error as { diagnostics?: object; retryAfter?: unknown } : {};
        const code = failureCode(error);
        const quotaSkipped = error instanceof SharedQuotaDispatchError;
        const classified = error instanceof SourceError && ['logged_out', 'quota', 'refused'].includes(error.code);
        const cancelled = (signal.aborted && !classified) || code === 'cancelled';
        const metadata = cancelled ? {} : isProviderDeadlineFailure(error) ? { failureReason: 'deadline' as const } : sanitizeSafeDiagnosticMetadata(value.diagnostics);
        if (!cancelled && !quotaSkipped && error instanceof SourceError && error.replay !== undefined) {
          recordAttemptFailure(source.id, metadata, error.replay === 'safe');
        }
        this.diagnostics!.record({ ...metadata, ...base, id: randomUUID(), at: this.now(), type: 'attempt.finish', codingToolTurn,
          ...(!cancelled && error instanceof SourceError && error.failureCause ? { providerFailureCause: error.failureCause } : {}),
          ...(acceptedMs === undefined ? {} : { acceptedMs }),
          ...(firstProgressAt === undefined ? {} : { firstOutputMs: Math.max(0, firstProgressAt - started) }),
          ...(toolChoiceEvidence.allConstrained && request.expectedFunctionCall ? { dispatchedToolCallPassed: false } : {}),
          outcome: cancelled ? 'cancelled' : quotaSkipped ? 'skipped' : 'failed', errorCode: cancelled ? 'cancelled' : code,
          ...(lastProgressAt === undefined ? {} : { lastProgressAt }),
          durationMs: Math.max(0, performance.now() - startedMono), ...(!cancelled && typeof value.retryAfter === 'number' ? { retryAfterSeconds: value.retryAfter } : {}) });
        throw error;
      } finally { settled = true; }
    });
  }
  private async observedComplete(source: Source, request: ModelRequest, signal: AbortSignal, guard?: ObservationGuard, output?: () => void): Promise<Completion> {
    const entry = this.entry(source.id), started = this.now(), startedSequence = ++this.sequence;
    const limitModel = this.limitModel(source.id);
    entry.active++;
    const wasOpenBefore = this.routeOpen(source.id);
    const routingHooks = routingAttemptHooks();
    try {
      let firstOutput: number | undefined;
      const progress = () => { firstOutput ??= this.now(); output?.(); };
      const reply = await source.complete(request, signal, progress);
      // An empty truncation also takes precedence over required tool choice.
      const emptyTruncation = reply.finishReason === 'length' && !reply.calls?.length && !reply.text.trim();
      const result = emptyTruncation ? reply : guardToolCalls(reply, request);
      if (!result.calls?.length && !result.text.trim() && !(emptyTruncation && preservePiLengthStop(request))) {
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
        if (guard) guard.acceptedRevision = entry.revision;
        const tokens = result.outputTokens ?? (Buffer.byteLength(result.text) + (result.calls?.length ? Buffer.byteLength(JSON.stringify(result.calls)) : 0)) / 4;
        const generationMs = firstOutput === undefined ? duration : duration - ttft;
        const speed = duration > 0 ? { ttft, tps: tokens / Math.max(.05, generationMs / 1000) } : undefined;
        this.report(source.id, 'ok', this.now() - started, !!result.calls?.length, ttft, speed?.tps, needsFunctionTools(request), result.finishReason === 'length');
        if (result.finishReason !== 'length') {
          const acceptedTokens = (result.text.trim() || result.calls?.length) && (this.history || this.inputLimits.has(source.id)) ? estimatedInputTokens(request) : undefined;
          const input = acceptedTokens === undefined ? undefined : { accepted: acceptedTokens, model: limitModel };
          await this.performance(source.id, true, request, speed, input, startedSequence, started);
        }
      }
      return result;
    } catch (error) {
      // A failed or rejected reply ends this attempt's acceptance before the health writes below.
      routingHooks?.failed?.(error);
      if (error instanceof SharedQuotaDispatchError) throw error;
      const code = failureCode(error);
      // Only an explicit context or size refusal describes this input, so record it independently of health.
      if (!signal.aborted && error instanceof SourceError && !(error instanceof CatalogSizeRefusal) && inputSizeRefusal(error)) {
        const tokens = estimatedInputTokens(request);
        try {
          await this.observeLimit(source.id, limitModel, this.now(), { refused: tokens }, async change =>
            change && this.history?.updateInputLimit(source.id, change, this.now()));
        } catch { /* A failed write leaves the local observation pending. */ }
      }
      const requestScopedFailure = error instanceof SourceError && (localRequestRefusal(error) || outputTruncation(error));
      const classified = error instanceof SourceError && ['logged_out', 'quota', 'refused'].includes(error.code);
      if ((!signal.aborted || classified) && code !== 'cancelled' && !requestScopedFailure && (!guard || entry.revision === guard.revision)) {
        const retry = error && typeof error === 'object' && 'retryAfter' in error ? error.retryAfter : undefined;
        const status = error instanceof SourceError ? error.diagnostics?.httpStatus : undefined;
        const toolFault = error instanceof SourceError && error.diagnostics?.failureReason === 'response_tools';
        entry.lastFailureAt = this.now();
        const shown = code === 'quota' && error instanceof SourceError ? quotaHintSeconds(error) : typeof retry === 'number' ? retry : undefined;
        if (this.isCurrentCapacityFailure(source.id, error)) this.failed(source.id, code, shown, classifySourceError(error), status, wasOpenBefore);
        const local = code === 'quota' ? localLimitOf(error) : undefined;
        if (local) this.markLocal(entry, local, error);
        if (guard) guard.acceptedRevision = entry.revision;
        if (!(error instanceof AccountParkingError)) {
          this.report(source.id, code, this.now() - started, toolFault, undefined, undefined, needsFunctionTools(request));
        }
        if (code !== 'quota') await this.performance(source.id, false, request);
      }
      throw error;
    } finally {
      entry.active--;
    }
  }
  snapshot(options: {
    sourceMeta?: (row: SourceSnapshot, now: number, toolHoldUntil: number) => void;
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
      const retired = options.retired?.(id) ?? false;
      if (row.state !== 'disabled' && retired) row.state = 'unavailable';
      if (!retired && entry.needsHumanVerification && (row.state === 'unknown' || row.state === 'unavailable')) row.state = 'approval';
      if (row.state === 'available' || row.state === 'ready' || row.state === 'answering') {
        delete row.failureCause;
        delete row.httpStatus;
      }
      if (entry.availabilityCheckedAt !== undefined) row.checkedAgoSeconds = Math.max(0, Math.floor((now - entry.availabilityCheckedAt) / 1000));
      const usage = this.recentCapacityUsage(id);
      if (usage) row.capacityUsage = usage;
      row.routable = row.state === 'available' || row.state === 'ready' || row.state === 'answering';
      row.probeFresh = row.routable && this.routingAvailability(id, AVAILABILITY_POSITIVE_MS, AVAILABILITY_NEGATIVE_MS) === true;
      const local = (row.state === 'limited' || row.state === 'unavailable') && entry.localLimit ? localLimitDetail(entry.localLimit) : undefined;
      const problem = local ?? (row.state === 'unavailable' || row.state === 'error' || row.state === 'approval' ? this.routeProblem(id, row.errorCode) : undefined);
      row.detail = `${problem ?? detail[row.state]}${model ? '; model label comes from the registry, not response attestation' : ''}`;
      if (entry.performance?.bandit) {
        const p = posterior(this.localEvidence(id));
        row.posterior = { alpha: p.alpha, beta: p.beta, ttftP50Ms: Math.exp(p.ttft), tpsP50: Math.exp(p.tps) };
      }
      options.sourceMeta?.(row, now, activeToolHold?.until ?? 0);
      return row;
    });
    const activeRequests = sources.reduce((total, source) => total + source.active, 0);
    const pool = classifyPoolState(sources, activeRequests, now, {
      switching: this.activeSwitches > 0, switchingFrom: this.switchingFrom, switchingTo: this.switchingTo,
      recovering: this.lastTransientAt > 0 && now - this.lastTransientAt <= 30000
    });
    return { version: 1, updatedAt: now, poolState: pool.state, pool, sources, activeRequests };
  }
}

export function classifyPoolState(sources: SourceSnapshot[], activeRequests: number, now: number, context: {
  switching: boolean;
  switchingFrom?: string | undefined;
  switchingTo?: string | undefined;
  recovering?: boolean;
  legacyState?: PoolState | undefined;
  legacy?: boolean;
}): PoolStateInfo {
  const enabled = sources.filter(source => source.state !== 'disabled');
  let readyCount = 0, toolReadyCount = 0, connectingCount = 0, unknownCount = 0, exhaustedCount = 0, errorCount = 0, unconfiguredCount = 0;
  let earliestResetAt: number | undefined;
  for (const source of enabled) {
    if (source.routable !== false && (source.state === 'ready' || source.state === 'available' || source.state === 'answering')) {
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
    exhaustedCount, readyCount, ...(context.legacy ? {} : { toolReadyCount }), unconfiguredCount, errorCount
  };
  if (context.legacyState) return { state: context.legacyState, detail: context.legacyState.replaceAll('_', ' '), ...base };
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
  if (activeRequests > 0 && context.switching) {
    const transition = context.switchingFrom && context.switchingTo ? ` (${context.switchingFrom} -> ${context.switchingTo})` : '';
    return { state: 'switching', detail: `Switching request to another provider${transition}.`,
      ...(context.switchingFrom ? { switchingFrom: context.switchingFrom } : {}),
      ...(context.switchingTo ? { switchingTo: context.switchingTo } : {}), ...base };
  }
  if (activeRequests > 0 && context.recovering && errorCount > 0) {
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
  if (mixedSummary && !context.legacy) {
    return { state: 'idle', detail: `${mixedSummary}.`, ...base };
  }
  return { state: 'idle', detail: readyCount ? `${readyBreakdown(readyCount)}.` : 'Idle; routes ready for requests.', ...base };
}
