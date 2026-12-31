import { asRecord } from './plain-object.js';
import { ID_PATTERN, MAX_DATE_MS } from '../validation-constants.js';
import { providerLiveness } from './provider-liveness.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { quotaRetryAfter, TRANSIENT_RETRY_WINDOW_SECONDS } from './quota-timing.js';

const modelEvidence = ['response', 'adapter', 'dispatch', 'mixed'] as const;
export const detailTypes = ['request.output', 'request.first_text', 'request.first_tool', 'attempt.failure', 'route.eligible', 'route.shadow', 'account.available'] as const;
export const observationTypes = ['request.input', 'request.phase', 'attempt.progress', 'attempt.queue', 'attempt.dequeue', 'attempt.dispatch'] as const;
export const traceDetailTypes = new Set<string>([...detailTypes, ...observationTypes]);
export const diagnosticTypes = ['request.start', 'request.finish', 'attempt.start', 'attempt.finish', 'attempt.usage', 'route.selection', 'route.skip', 'transport.finish', 'work.start', 'work.finish', 'release.marker', ...detailTypes, ...observationTypes] as const;
export const diagnosticStages = ['task', 'queue', 'setup', 'tool', 'verification', 'collection', 'capture'] as const;
export const diagnosticWorkDispositions = ['fresh', 'reused', 'deduplicated'] as const;
export const diagnosticOutcomes = ['passed', 'failed', 'cancelled', 'skipped'] as const;
export const diagnosticKinds = ['user', 'setup', 'maintenance', 'diagnostic'] as const;
export const diagnosticReasons = ['not_listed', 'disabled', 'retired', 'trial_in_progress', 'pending_setup', 'cooldown', 'tools_unsupported',
  'input_unsupported', 'context_not_approved', 'request_too_large', 'unavailable', 'already_attempted', 'request_refused', 'quality_tier_preferred', 'native_tools_preferred',
  'idle_route_preferred', 'capacity_deferred', 'weighted_draw', 'sticky_binding', 'sticky', 'weighted', 'explicit', 'fallback', 'local'] as const;
export class DiagnosticInputError extends Error {}
export const diagnosticErrors = ['not_installed', 'logged_out', 'quota', 'timeout', 'upstream', 'refused', 'cancelled', 'task_busy'] as const;

export type ProviderFailureCause =
  | 'transient'
  | 'exhausted'
  | 'auth_invalid'
  | 'banned'
  | 'offer_ended'
  | 'unconfigured';

export const providerFailureCauses = new Set<ProviderFailureCause>([
  'transient',
  'exhausted',
  'auth_invalid',
  'banned',
  'offer_ended',
  'unconfigured'
]);

export function classifyHttpStatus(
  status: number,
  options: { retryAfter?: number; paymentAsRefusal?: boolean } = {}
): { code: typeof diagnosticErrors[number]; cause: ProviderFailureCause } {
  if (status === 401) return { code: 'logged_out', cause: 'auth_invalid' };
  if (status === 402) {
    return options.paymentAsRefusal
      ? { code: 'refused', cause: 'banned' }
      : { code: 'quota', cause: 'exhausted' };
  }
  if (status === 403) return { code: 'refused', cause: 'banned' };
  if (status === 429) {
    const short = options.retryAfter !== undefined && Number.isFinite(options.retryAfter) && options.retryAfter <= TRANSIENT_RETRY_WINDOW_SECONDS;
    return { code: 'quota', cause: short ? 'transient' : 'exhausted' };
  }
  return { code: 'upstream', cause: 'transient' };
}
export const diagnosticEndpoints = ['chat.completions', 'models', 'account', 'local.opencode', 'cli'] as const;
export const diagnosticNetworks = ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'CERT_HAS_EXPIRED', 'ERR_TLS_CERT_ALTNAME_INVALID', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE'] as const;
export const diagnosticFailureReasons = [
  'request_body', 'request_tools', 'request_tool_schema', 'request_size', 'request_context', 'request_model',
  'response_body', 'response_json', 'response_choices', 'response_content', 'response_empty', 'response_tools',
  'completion_model', 'completion_billing', 'completion_usage', 'completion_attestation', 'completion_protocol',
  'stream_read', 'stream_format', 'stream_incomplete', 'stream_cleanup',
  'turn_limit', 'token_limit', 'price_limit', 'deadline', 'terminated', 'length', 'refusal',
  // Local request failures and limits.
  'local_pacing', 'local_busy', 'task_busy', 'task_cleanup', 'request_cwd', 'unexpected_error'
] as const;
export const diagnosticStreamCauses = [
  'expected_sse',
  'post_done_event',
  'error_event',
  'invalid_finish_reason',
  'decode_error'
] as const;
// How a successful reply ended, as a fixed set. Any other provider value is recorded as 'other', never as text.
export const diagnosticFinishReasons = ['stop', 'length', 'tool_calls', 'content_filter', 'function_call', 'other'] as const;
// Exact wire values from supported protocols. Unexpected values can contain
// arbitrary provider data and are represented by the normalized 'other'.
export const providerFinishReasons = ['stop', 'length', 'tool_calls', 'content_filter', 'function_call', 'max_tokens',
  'end_turn', 'stop_sequence', 'tool_use', 'tool-calls', 'content-filter', 'error', 'unknown', 'other', 'model_context_window_exceeded',
  'refusal', 'eos', 'eos_token', 'cancelled', 'canceled', 'max_output_tokens'] as const;
const requestPhases = ['routing', 'checking_routes', 'preparing_handoff'] as const;
const accountSlots = ['configured', 'anonymous', 'vaulted', 'local_session', 'managed'] as const;
export const diagnosticPoolStates = ['idle', 'working', 'switching', 'transient_error', 'provider_exhausted', 'globally_exhausted'] as const;
export const diagnosticRoutingPolicies = [
  'baseline', 'cost-shadow-v1', 'adaptive-capacity-v1', 'adaptive-capacity-v1+cost-shadow-v1',
  'quota-wait-v1', 'quota-wait-v1+cost-shadow-v1',
  'adaptive-capacity-v2+quota-wait-v1', 'adaptive-capacity-v2+quota-wait-v1+cost-shadow-v1',
  'adaptive-capacity-v2', 'adaptive-capacity-v2+cost-shadow-v1'
] as const;

export type ClientOutputKind = 'text' | 'tool';

export interface SafeDiagnosticMetadata {
  httpStatus?: number; transport?: 'http' | 'cli'; httpMethod?: 'GET' | 'POST';
  endpointLabel?: typeof diagnosticEndpoints[number]; networkCode?: typeof diagnosticNetworks[number]; exitCode?: number;
  failureReason?: typeof diagnosticFailureReasons[number];
  streamCause?: typeof diagnosticStreamCauses[number];
  // Fixed label for the class of the innermost thrown cause (for example SocketError). Never the message, which can hold hosts or keys.
  errorName?: typeof diagnosticErrorNames[number];
}
const requestCompositionFields = ['systemBytes', 'userBytes', 'assistantBytes', 'toolResultBytes', 'otherMessageBytes', 'toolDefinitionBytes', 'toolCount'] as const;
const repeatedResultFields = ['repeatedTextResults', 'repeatedTextBytes', 'eligibleReadResults', 'eligibleReadBytesSaved', 'projectedReadBytesSaved'] as const;
export type RequestComposition = Record<typeof requestCompositionFields[number], number>
  & Partial<Record<typeof repeatedResultFields[number], number>>;

export interface DiagnosticEvent extends SafeDiagnosticMetadata {
  version: 1; id: string; at: number; type: typeof diagnosticTypes[number]; requestId: string;
  kind: typeof diagnosticKinds[number]; seq?: number; attemptId?: string; source?: string; model?: string;
  // How a successful attempt got its model label. A response field can echo an alias.
  modelEvidence?: typeof modelEvidence[number];
  outcome?: typeof diagnosticOutcomes[number]; durationMs?: number;
  errorCode?: typeof diagnosticErrors[number]; retryAfterSeconds?: number; inputTokens?: number; cachedInputTokens?: number; outputTokens?: number; free?: boolean;
  // Content-free reply ending on a successful attempt.finish: mapped finish_reason, whether the reply held tool calls, reasoning tokens when reported.
  codingToolTurn?: boolean; dispatchedToolCallPassed?: boolean; firstOutputMs?: number; acceptedMs?: number;
  finishReason?: typeof diagnosticFinishReasons[number]; hadToolCalls?: boolean; reasoningTokens?: number;
  providerFinishReason?: typeof providerFinishReasons[number];
  caller?: string; endpoint?: 'chat' | 'messages' | 'responses';
  requestComposition?: RequestComposition;
  scoredPoolDepth?: number; sessionExhaustionMs?: number;
  promptBytes?: number; responseBytes?: number; maxOutputTokens?: number; lastProgressAt?: number;
  phase?: typeof requestPhases[number];
  account?: typeof accountSlots[number];
  reason?: typeof diagnosticReasons[number];
  actor?: 'client' | 'worker'; workerId?: string;
  stage?: typeof diagnosticStages[number]; parentId?: string; runtimeVersion?: string;
  runtimeBuild?: string; routingPolicy?: typeof diagnosticRoutingPolicies[number]; turnId?: string;
  poolState?: typeof diagnosticPoolStates[number]; providerFailureCause?: ProviderFailureCause;
  outputDelivery?: 'sse' | 'json'; usableOutputObserved?: boolean; shadowSource?: string;
  workDisposition?: typeof diagnosticWorkDispositions[number];
  replaySafe?: boolean;
}
export type StoredDiagnosticEvent = DiagnosticEvent & { seq: number };
export interface DiagnosticHealth { enabled: true; available: boolean; queued: number; droppedEvents: number; lastWriteAt?: number; error?: 'storage_unavailable' | 'write_failed' | 'queue_full' }

export interface DiagnosticUsageCounters {
  inputTokens: number; cachedInputTokens: number; uncachedInputTokens: number;
  outputTokens: number; reasoningTokens: number;
  unknownInput: number; unknownCachedInput: number; unknownOutput: number; unknownReasoning: number;
}
export type DiagnosticUsageSnapshot = Pick<DiagnosticEvent, 'inputTokens' | 'outputTokens' | 'cachedInputTokens' | 'reasoningTokens'>;

const usageCounterKeys = [
  'inputTokens', 'cachedInputTokens', 'uncachedInputTokens', 'outputTokens', 'reasoningTokens',
  'unknownInput', 'unknownCachedInput', 'unknownOutput', 'unknownReasoning'
] as const;

export const emptyDiagnosticUsageCounters = (): DiagnosticUsageCounters => ({
  inputTokens: 0, cachedInputTokens: 0, uncachedInputTokens: 0,
  outputTokens: 0, reasoningTokens: 0,
  unknownInput: 0, unknownCachedInput: 0, unknownOutput: 0, unknownReasoning: 0
});

export function applyDiagnosticUsage(target: DiagnosticUsageCounters, usage: DiagnosticUsageSnapshot, sign: 1 | -1 = 1) {
  if (usage.inputTokens === undefined) target.unknownInput += sign;
  else target.inputTokens += sign * usage.inputTokens;
  if (usage.inputTokens !== undefined && usage.cachedInputTokens !== undefined && usage.cachedInputTokens <= usage.inputTokens) {
    target.cachedInputTokens += sign * usage.cachedInputTokens;
    target.uncachedInputTokens += sign * (usage.inputTokens - usage.cachedInputTokens);
  } else {
    target.unknownCachedInput += sign;
  }
  if (usage.outputTokens === undefined) target.unknownOutput += sign;
  else target.outputTokens += sign * usage.outputTokens;
  if (usage.reasoningTokens === undefined) target.unknownReasoning += sign;
  else target.reasoningTokens += sign * usage.reasoningTokens;
}

export function reconcileDiagnosticUsage(target: DiagnosticUsageCounters, before: DiagnosticUsageSnapshot, after: DiagnosticUsageSnapshot) {
  applyDiagnosticUsage(target, before, -1);
  applyDiagnosticUsage(target, after, 1);
  for (const key of usageCounterKeys) target[key] = Math.max(0, target[key]);
}

export interface DiagnosticAttemptSummary extends DiagnosticUsageCounters {
  total: number; succeeded: number; failed: number; cancelled: number;
  /** Metered non-user probe attempts included in token and cache totals. */
  probeAttempts?: number;
}
export interface DiagnosticSummaryCoverage {
  complete: boolean;
  incompleteBoundaryHours: boolean;
  overflowHours: boolean;
}
export interface DiagnosticSummary {
  streamId: string | null;
  window: { since: number; until: number };
  requests: { total: number; succeeded: number; failed: number; cancelled: number };
  attempts: DiagnosticAttemptSummary;
  providers: (DiagnosticAttemptSummary & { source: string })[];
  health: DiagnosticHealth;
  coverage?: DiagnosticSummaryCoverage;
}
export interface AttemptUsageCounts {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  reasoningTokens?: number;
}
export interface DiagnosticSink {
  record(input: DiagnosticEvent): void;
  setQueuePosition(requestId: string, attemptId: string, position: () => number | null): void;
  setAttemptProgress(requestId: string, attemptId: string, at: number): void;
  recordAttemptUsage?(requestId: string, attemptId: string, usage: AttemptUsageCounts, contributionId?: string): void;
}
export interface DiagnosticContext {
  toolChoiceEvidence?: { allConstrained?: boolean };
  providerAccepted?: () => void;
  providerDispatched?: () => void;
  attemptModel?: { dispatched?: string; served?: string; mixed?: boolean; label?: 'response' | 'adapter' | 'mixed' };
  requestId: string;
  kind: typeof diagnosticKinds[number];
  attemptId?: string;
  sink?: DiagnosticSink;
  requestRecorded?: boolean;
  local?: boolean;
  incomplete?: boolean;
  responseBytes?: number;
  errorCode?: DiagnosticEvent['errorCode'];
  poolState?: DiagnosticEvent['poolState'];
  recordClientOutput?: (kind: ClientOutputKind, delivery: NonNullable<DiagnosticEvent['outputDelivery']>, source?: string) => void;
  usableOutput?: { record?: (output: { source: string; kind: ClientOutputKind; at: number }) => void };
  failureReason?: DiagnosticEvent['failureReason'];
  scoredPoolDepth?: number;
  sessionExhaustionMs?: number;
  actor?: DiagnosticEvent['actor'];
  workerId?: string;
}

const context = new AsyncLocalStorage<DiagnosticContext>();
export const currentDiagnosticContext = () => context.getStore();
export const withDiagnosticContext = <T>(value: DiagnosticContext, fn: () => T): T => context.run(value, fn);

export const diagnosticUuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
export const diagnosticIdentifier = ID_PATTERN;
const publicModel = /^[a-zA-Z0-9][a-zA-Z0-9._:/+-]{0,159}$/;
export const diagnosticRuntimeVersion = /^\d{1,4}\.\d{1,4}\.\d{1,4}(?:-[a-zA-Z0-9][a-zA-Z0-9.-]{0,39})?$/;
export const diagnosticRuntimeBuild = /^[a-f0-9]{64}$/;
export const diagnosticTurnId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const secret = /(?:sk-[a-zA-Z0-9_-]{12,}|gh[pousr]_[a-zA-Z0-9]{12,}|AKIA[a-zA-Z0-9]{12,}|vault:|bearer|https?:|[?@\\\s])/i;
export const isDiagnosticInteger = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0;
export const isDiagnosticFinite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= Number.MAX_SAFE_INTEGER;
export const isDiagnosticMember = <T extends string>(values: readonly T[], n: unknown): n is T => typeof n === 'string' && values.includes(n as T);
const integer = isDiagnosticInteger;
const finite = isDiagnosticFinite;
const member = isDiagnosticMember;

export function isDiagnosticModel(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  // Cloudflare's public model IDs use the literal @cf/ namespace.
  const id = value.startsWith('@cf/') ? value.slice(4) : value;
  return publicModel.test(id) && !/^[a-z][a-z0-9+.-]*:\/\//i.test(id) && !secret.test(id);
}

// Fixed set of JavaScript and undici (Node fetch) error classes. Any other name is
// recorded as 'other' so a name set by a provider or library never reaches the log.
export const diagnosticErrorNames = ['Error', 'TypeError', 'RangeError', 'SyntaxError', 'AbortError', 'TimeoutError', 'DOMException',
  'SocketError', 'ConnectTimeoutError', 'HeadersTimeoutError', 'BodyTimeoutError', 'HeadersOverflowError', 'ResponseExceededMaxSizeError',
  'RequestAbortedError', 'ClientDestroyedError', 'ClientClosedError', 'InformationalError', 'RequestContentLengthMismatchError',
  'ResponseContentLengthMismatchError', 'InvalidArgumentError', 'InvalidReturnValueError', 'NotSupportedError', 'SecureProxyConnectionError',
  'other'] as const;
export function extractErrorName(error: unknown): typeof diagnosticErrorNames[number] | undefined {
  let name: typeof diagnosticErrorNames[number] | undefined, current = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth++, current = current.cause) {
    name = member(diagnosticErrorNames, current.name) ? current.name : 'other';
  }
  return name;
}

export function extractNetworkCode(error: unknown): SafeDiagnosticMetadata['networkCode'] {
  const value = asRecord(error), cause = asRecord(value?.cause), code = value?.code ?? cause?.code;
  return member(diagnosticNetworks, code) ? code : undefined;
}

/** Construct an allowlisted projection. Never serialize request/error objects. */
export function sanitizeDiagnosticEvent(input: unknown): DiagnosticEvent | null {
  const v = asRecord(input);
  if (!v || v.version !== 1 || typeof v.id !== 'string' || !diagnosticUuid.test(v.id) || !integer(v.at) || v.at > MAX_DATE_MS
    || typeof v.requestId !== 'string' || !diagnosticUuid.test(v.requestId) || !member(diagnosticTypes, v.type) || !member(diagnosticKinds, v.kind)) return null;
  const result: DiagnosticEvent = { version: 1, id: v.id, at: v.at, type: v.type, requestId: v.requestId, kind: v.kind };
  if (member(['client', 'worker'] as const, v.actor)) result.actor = v.actor;
  if (result.actor === 'worker' && typeof v.workerId === 'string' && diagnosticUuid.test(v.workerId)) result.workerId = v.workerId;
  if (integer(v.seq) && v.seq > 0) result.seq = v.seq;
  if (typeof v.attemptId === 'string' && diagnosticUuid.test(v.attemptId)) result.attemptId = v.attemptId;
  if (typeof v.parentId === 'string' && diagnosticUuid.test(v.parentId)) result.parentId = v.parentId;
  if (typeof v.runtimeVersion === 'string' && diagnosticRuntimeVersion.test(v.runtimeVersion)) result.runtimeVersion = v.runtimeVersion;
  if (typeof v.runtimeBuild === 'string' && diagnosticRuntimeBuild.test(v.runtimeBuild)) result.runtimeBuild = v.runtimeBuild;
  if (member(diagnosticRoutingPolicies, v.routingPolicy)) result.routingPolicy = v.routingPolicy;
  if (member(diagnosticStages, v.stage)) result.stage = v.stage;
  if (member(diagnosticWorkDispositions, v.workDisposition)) result.workDisposition = v.workDisposition;
  if (typeof v.source === 'string' && diagnosticIdentifier.test(v.source) && !secret.test(v.source)) result.source = v.source;
  if (isDiagnosticModel(v.model)) result.model = v.model;
  if (member(diagnosticOutcomes, v.outcome)) result.outcome = v.outcome;
  if (result.type === 'attempt.finish' && result.outcome === 'passed' && result.model && member(modelEvidence, v.modelEvidence)) {
    result.modelEvidence = v.modelEvidence;
  }
  if (member(diagnosticErrors, v.errorCode)) result.errorCode = v.errorCode;
  if (member(diagnosticReasons, v.reason)) result.reason = v.reason;
  if (result.type === 'attempt.failure' && typeof v.replaySafe === 'boolean') result.replaySafe = v.replaySafe;
  Object.assign(result, sanitizeSafeDiagnosticMetadata(v));
  if (typeof v.free === 'boolean') result.free = v.free;
  for (const field of ['inputTokens', 'outputTokens', 'reasoningTokens'] as const) if (integer(v[field])) result[field] = v[field];
  if (member(diagnosticFinishReasons, v.finishReason)) result.finishReason = v.finishReason;
  if (member(providerFinishReasons, v.providerFinishReason)) result.providerFinishReason = v.providerFinishReason;
  if (member(requestPhases, v.phase)) result.phase = v.phase;
  if (member(accountSlots, v.account)) result.account = v.account;
  if (result.type === 'request.start') {
    if (typeof v.turnId === 'string' && diagnosticTurnId.test(v.turnId)) result.turnId = v.turnId.toLowerCase();
    if (typeof v.caller === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(v.caller)
      && !secret.test(v.caller) && !/^(sk-|gsk-|nvapi-|xox[baprs]-|eyj)/.test(v.caller)) result.caller = v.caller;
    const composition = asRecord(v.requestComposition);
    if (result.kind === 'user' && composition && requestCompositionFields.every(field => integer(composition[field]))) {
      result.requestComposition = Object.fromEntries(requestCompositionFields.map(field => [field, composition[field]])) as RequestComposition;
      for (const field of repeatedResultFields) if (integer(composition[field])) result.requestComposition[field] = composition[field];
    }
  }
  if (member(['chat', 'messages', 'responses'] as const, v.endpoint)) result.endpoint = v.endpoint;
  if (result.type === 'request.finish') {
    if (member(diagnosticPoolStates, v.poolState)) result.poolState = v.poolState;
    if (typeof v.usableOutputObserved === 'boolean') result.usableOutputObserved = v.usableOutputObserved;
    if (integer(v.scoredPoolDepth)) result.scoredPoolDepth = v.scoredPoolDepth;
    if (integer(v.sessionExhaustionMs)) result.sessionExhaustionMs = v.sessionExhaustionMs;
  }
  if ((result.type === 'request.first_text' || result.type === 'request.first_tool') && member(['sse', 'json'] as const, v.outputDelivery)) {
    result.outputDelivery = v.outputDelivery;
  }
  if (result.type === 'route.shadow' && typeof v.shadowSource === 'string' && diagnosticIdentifier.test(v.shadowSource) && !secret.test(v.shadowSource)) {
    result.shadowSource = v.shadowSource;
  }
  for (const field of ['promptBytes', 'responseBytes', 'maxOutputTokens'] as const) if (integer(v[field])) result[field] = v[field];
  if (integer(v.lastProgressAt) && v.lastProgressAt <= MAX_DATE_MS) result.lastProgressAt = v.lastProgressAt;
  if (result.type === 'attempt.finish' || result.type === 'attempt.usage') {
    if (integer(v.cachedInputTokens) && (result.inputTokens === undefined || v.cachedInputTokens <= result.inputTokens)) {
      result.cachedInputTokens = v.cachedInputTokens;
    }
  }
  if (result.type === 'attempt.finish') {
    if (typeof v.providerFailureCause === 'string' && providerFailureCauses.has(v.providerFailureCause as ProviderFailureCause)) {
      result.providerFailureCause = v.providerFailureCause as ProviderFailureCause;
    }
    if (typeof v.dispatchedToolCallPassed === 'boolean') result.dispatchedToolCallPassed = v.dispatchedToolCallPassed;
    if (typeof v.codingToolTurn === 'boolean') result.codingToolTurn = v.codingToolTurn;
    if (finite(v.firstOutputMs)) result.firstOutputMs = v.firstOutputMs;
    if (finite(v.acceptedMs)) result.acceptedMs = v.acceptedMs;
  }
  if (typeof v.hadToolCalls === 'boolean') result.hadToolCalls = v.hadToolCalls;
  for (const field of ['durationMs', 'retryAfterSeconds'] as const) if (finite(v[field])) result[field] = v[field];
  return result;
}

export function observeRequestPhase(phase: NonNullable<DiagnosticEvent['phase']>, source?: string) {
  const current = currentDiagnosticContext();
  current?.sink?.record({ version: 1, id: randomUUID(), at: Date.now(), type: 'request.phase', phase,
    requestId: current.requestId, kind: current.kind, ...(source ? { source } : {}) });
}

export function observeAccountAvailable(source: string) {
  const current = currentDiagnosticContext();
  current?.sink?.record({ version: 1, id: randomUUID(), at: Date.now(), type: 'account.available',
    requestId: current.requestId, kind: current.kind, ...(current.attemptId ? { attemptId: current.attemptId } : {}), source });
}

export function observeAttemptDispatch({ maxOutputTokens, constrained = false, ...details }: Pick<DiagnosticEvent, 'model' | 'account'> & { maxOutputTokens?: number | undefined; constrained?: boolean }) {
  const current = currentDiagnosticContext();
  current?.providerDispatched?.();
  if (current?.attemptModel) {
    const previous = current.attemptModel;
    if (!isDiagnosticModel(details.model) || previous.dispatched && previous.dispatched !== details.model ||
        previous.served && previous.served !== details.model) previous.mixed = true;
    delete current.attemptModel.served;
    delete current.attemptModel.label;
    if (isDiagnosticModel(details.model)) current.attemptModel.dispatched = details.model;
    else delete current.attemptModel.dispatched;
  }
  if (!current?.sink || !current.attemptId) return;
  // A retry or model rotation can issue several inference requests for one attempt.
  if (current.toolChoiceEvidence) current.toolChoiceEvidence.allConstrained = current.toolChoiceEvidence.allConstrained !== false && constrained;
  current.sink.record({ ...details, version: 1, id: randomUUID(), at: Date.now(), type: 'attempt.dispatch',
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    requestId: current.requestId, kind: current.kind, attemptId: current.attemptId });
}

export function observeServedModel(value: unknown, from: 'response' | 'adapter' = 'adapter') {
  const model = currentDiagnosticContext()?.attemptModel;
  if (!model || value === undefined) return;
  if (!isDiagnosticModel(value)) {
    // A non-public field must never be copied into diagnostics or counted as evidence.
    model.label = 'mixed';
    return;
  }
  if (model.served && value !== model.served) model.mixed = true;
  model.served ??= value;
  model.label = model.label && model.label !== from ? 'mixed' : from;
}

/** The existing queue owns order. Sample it when observing rather than maintaining a second queue. */
export function observeAttemptQueue(position: () => number | null) {
  const current = currentDiagnosticContext();
  if (!current?.sink || !current.attemptId) return;
  current.sink.setQueuePosition(current.requestId, current.attemptId, position);
  current.sink.record({ version: 1, id: randomUUID(), at: Date.now(), type: 'attempt.queue',
    requestId: current.requestId, kind: current.kind, attemptId: current.attemptId });
}

export function observeAttemptDequeue() {
  const current = currentDiagnosticContext();
  if (!current?.sink || !current.attemptId) return;
  current.sink.record({ version: 1, id: randomUUID(), at: Date.now(), type: 'attempt.dequeue',
    requestId: current.requestId, kind: current.kind, attemptId: current.attemptId });
}

// Record the first validated failure or an explicit replay guard at the adapter
// boundary. Untyped errors and ordinary transport observations carry no verdict.
export function recordAttemptFailure(source: string, metadata: SafeDiagnosticMetadata | undefined, replaySafe: boolean) {
  const current = currentDiagnosticContext();
  if (!current?.sink || !current.attemptId) return;
  try {
    current.sink.record({ ...sanitizeSafeDiagnosticMetadata(metadata), version: 1, id: randomUUID(), at: Date.now(),
      type: 'attempt.failure', requestId: current.requestId, kind: current.kind, attemptId: current.attemptId, source, replaySafe });
  } catch { /* Observation cannot change an adapter failure. */ }
}

export function sanitizeSafeDiagnosticMetadata(input: unknown): SafeDiagnosticMetadata {
  const value = asRecord(input), result: SafeDiagnosticMetadata = {};
  if (!value) return result;
  if (member(['http', 'cli'] as const, value.transport)) result.transport = value.transport;
  if (member(['GET', 'POST'] as const, value.httpMethod)) result.httpMethod = value.httpMethod;
  if (member(diagnosticEndpoints, value.endpointLabel)) result.endpointLabel = value.endpointLabel;
  if (member(diagnosticNetworks, value.networkCode)) result.networkCode = value.networkCode;
  if (integer(value.httpStatus) && value.httpStatus >= 100 && value.httpStatus <= 599) result.httpStatus = value.httpStatus;
  if (Number.isInteger(value.exitCode) && Number(value.exitCode) >= -255 && Number(value.exitCode) <= 255) result.exitCode = Number(value.exitCode);
  if (member(diagnosticFailureReasons, value.failureReason)) result.failureReason = value.failureReason;
  if (member(diagnosticStreamCauses, value.streamCause)) result.streamCause = value.streamCause;
  if (member(diagnosticErrorNames, value.errorName)) result.errorName = value.errorName;
  return result;
}

export function recordTransport(input: SafeDiagnosticMetadata & { source: string; durationMs?: number; outcome?: DiagnosticEvent['outcome']; errorCode?: DiagnosticEvent['errorCode']; retryAfterSeconds?: number }) {
  const current = currentDiagnosticContext();
  if (!current?.sink) return;
  try { current.sink.record({ ...sanitizeSafeDiagnosticMetadata(input), version: 1, id: randomUUID(), at: Date.now(), type: 'transport.finish',
    requestId: current.requestId, kind: current.kind, source: input.source, ...(current.attemptId ? { attemptId: current.attemptId } : {}),
    ...(input.durationMs === undefined ? {} : { durationMs: input.durationMs }), ...(input.outcome ? { outcome: input.outcome } : {}),
    ...(input.errorCode ? { errorCode: input.errorCode } : {}), ...(input.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: input.retryAfterSeconds }) }); }
  catch { /* Observation cannot alter an HTTP or CLI operation. */ }
}

/** Track provider liveness and record timing without logging request or response bodies. */
export function diagnosticFetch(fetcher: typeof fetch, source: string, endpointLabel: SafeDiagnosticMetadata['endpointLabel'], streaming = false): typeof fetch {
  return async (input, init) => {
    const started = performance.now(), rawMethod = init?.method ?? (input instanceof Request ? input.method : 'GET');
    const method = rawMethod.toUpperCase();
    const base: SafeDiagnosticMetadata & { source: string } = { source, transport: 'http', ...(method === 'GET' || method === 'POST' ? { httpMethod: method } : {}), ...(endpointLabel ? { endpointLabel } : {}) };
    const inference = endpointLabel === 'chat.completions' && method === 'POST';
    const liveness = inference ? providerLiveness() : undefined;
    if (streaming) liveness?.awaitAcceptance();
    try {
      if (inference) currentDiagnosticContext()?.providerDispatched?.();
      const response = await fetcher(input, init);
      const isSse = response.headers.get('content-type')?.toLowerCase().includes('text/event-stream') ?? false;
      if (response.status === 200 && !isSse) liveness?.accept();
      const retry = quotaRetryAfter(response.headers.get('retry-after'));
      recordTransport({ ...base, httpStatus: response.status, durationMs: Math.max(0, performance.now() - started), outcome: response.ok ? 'passed' : 'failed',
        ...(!response.ok ? { errorCode: classifyHttpStatus(response.status, retry === undefined ? {} : { retryAfter: retry }).code } : {}),
        ...(retry !== undefined ? { retryAfterSeconds: retry } : {}) });
      return response;
    } catch (error) {
      const networkCode = extractNetworkCode(error), errorName = extractErrorName(error);
      const cancelled = providerLiveness()?.caller.aborted;
      recordTransport({ ...base, durationMs: Math.max(0, performance.now() - started), outcome: cancelled ? 'cancelled' : 'failed',
        errorCode: cancelled ? 'cancelled' : networkCode === 'ETIMEDOUT' || errorName === 'TimeoutError' ? 'timeout' : 'upstream',
        ...(networkCode ? { networkCode } : {}), ...(errorName ? { errorName } : {}) });
      throw error;
    }
  };
}
