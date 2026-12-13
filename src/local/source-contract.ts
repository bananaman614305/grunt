import { randomUUID } from 'node:crypto';
import type { ValidateFunction } from 'ajv';
import { dispatchGate } from '../model-gate.js';
import type { ObservedQuota, SellerQuota } from './quota-policy.js';
import { currentDiagnosticContext, diagnosticFinishReasons, providerFinishReasons } from './diagnostic-types.js';
import type { SafeDiagnosticMetadata } from './diagnostic-types.js';
import { ToolSchemaCompiler } from './tool-schema.js';

export type ErrorCode = 'not_installed' | 'logged_out' | 'quota' | 'timeout' | 'upstream' | 'refused' | 'cancelled';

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

export class SourceError extends Error {
  replay?: 'safe' | 'unsafe';
  failureCause?: ProviderFailureCause;
  // The provider reported a rate limit, possibly inside a successful HTTP response.
  rateLimited?: true;
  constructor(public code: ErrorCode, message: string, public retryAfter?: number, public output?: string, public diagnostics?: SafeDiagnosticMetadata) { super(message); }
}

export interface RouteSkip {
  detail: string;
  refusedRequest?: boolean;
}

// Returned when every candidate route failed or is unavailable. `terminal` distinguishes global
// exhaustion (code globally_exhausted) from a short transient wait. Both answer HTTP 429 with Retry-After.
export class PoolExhaustedError extends SourceError {
  readonly terminal: boolean;
  readonly poolState: 'transient_error' | 'globally_exhausted';
  readonly requestRefusedRoutes: readonly string[];
  constructor(message: string, options: {
    terminal: boolean;
    retryAfter?: number;
    code?: ErrorCode;
    diagnostics?: SafeDiagnosticMetadata;
    output?: string;
    requestRefusedRoutes?: readonly string[];
  }) {
    super(options.code ?? 'quota', message, options.retryAfter, options.output, options.diagnostics);
    this.terminal = options.terminal;
    this.poolState = options.terminal ? 'globally_exhausted' : 'transient_error';
    this.failureCause = options.terminal ? 'exhausted' : 'transient';
    this.requestRefusedRoutes = options.requestRefusedRoutes ?? [];
  }
}

// Log label for a failure: Grunt's own pacing or busy guard is named as such instead of 'quota'.
export function failureLabel(error: SourceError): string {
  const reason = error.diagnostics?.failureReason;
  return error.code === 'quota' && (reason === 'local_pacing' || reason === 'local_busy') ? reason : error.code;
}

export function canReplay(error: SourceError) {
  return error.code !== 'cancelled' && !(error instanceof RequestError)
    && (error.replay === 'safe' || error.replay === undefined && error.code !== 'timeout');
}

export function replayTimeout(message: string, safe: boolean) {
  const error = new SourceError('timeout', message);
  error.replay = safe ? 'safe' : 'unsafe';
  return error;
}

// Keep observation-only timeouts separate from failure signatures used by routing.
const providerDeadlineFailures = new WeakSet<SourceError>();
export const markProviderDeadlineFailure = (error: SourceError) => { providerDeadlineFailures.add(error); };
export const isProviderDeadlineFailure = (error: unknown) => error instanceof SourceError && providerDeadlineFailures.has(error);

export function preventReplay(error: unknown, message: string): SourceError {
  const failure = error instanceof SourceError ? error : new SourceError('upstream', message);
  failure.replay = 'unsafe';
  return failure;
}

// The request's own shape (tools, schema, tool conversation, or context size) was refused before any provider was reached.
// failureReason 'request_*' marks it so routing never counts it as provider health.
// Without a reset time a rate limit is a transient wait.
export function rateLimit(error: SourceError) {
  error.rateLimited = true;
  if (error.retryAfter === undefined) error.failureCause = 'transient';
  return error;
}
export const requestRefusal = (message: string, failureReason: 'request_body' | 'request_tools' | 'request_tool_schema' | 'request_size' | 'request_context' | 'request_model' = 'request_tools') =>
  new SourceError('refused', message, undefined, undefined, { failureReason });
// Inside a model-gate dispatch a pool can have no live model passing the gate.
// That refuses this dispatch locally (the router tries another route) and never benches the route.
export const noModelRefusal = (message: string) => {
  if (dispatchGate.getStore()) return requestRefusal(`${message} for this dispatch's model gate`, 'request_model');
  const error = new SourceError('refused', message);
  error.failureCause = 'offer_ended';
  return error;
};

// Catalog gates are refreshed per model and grant. Only an observed refusal should become a learned route limit.
export class CatalogSizeRefusal extends SourceError {
  constructor(message: string) { super('refused', message, undefined, undefined, { failureReason: 'request_size' }); }
}

// The client sent something grunt cannot translate. This is a request problem,
// not a source failure: it is raised before routing, so no source is tried and
// none gets a cooldown. The API answers it with HTTP 400.
export class RequestError extends SourceError {
  constructor(message: string, diagnostics?: SafeDiagnosticMetadata) {
    super('refused', message, undefined, undefined, diagnostics);
  }
}

export interface TextContentPart { type: 'text'; text: string }
export interface ImageContentPart { type: 'image_url'; image_url: { url: string; detail?: 'auto' | 'low' | 'high' } }
export type ContentPart = TextContentPart | ImageContentPart;
export type MessageContent = string | ContentPart[];

export function messageText(content: MessageContent): string {
  return typeof content === 'string' ? content
    : content.filter((part): part is TextContentPart => part.type === 'text').map(part => part.text).join('\n');
}

export function messageBytes(content: MessageContent): number {
  return typeof content === 'string' ? Buffer.byteLength(content)
    : content.reduce((total, part) => total + Buffer.byteLength(part.type === 'text' ? part.text : part.image_url.url), 0);
}

// Conservative serialized payload byte estimate (messages + tool schemas) used for
// pre-flight hard body-limit guards before selecting a byte-capped route.
export function estimatedRequestBytes(request: Pick<ModelRequest, 'messages' | 'tools'>): number {
  return Buffer.byteLength(JSON.stringify({
    messages: stripReasoningHistory(request.messages),
    ...(request.tools.length ? { tools: request.tools } : {})
  }));
}

const ESTIMATED_IMAGE_TOKENS = 1024;
const ESTIMATED_MESSAGE_OVERHEAD_TOKENS = 4;
const ESTIMATED_REQUEST_OVERHEAD_TOKENS = 2;

// Input token estimate shared by automatic route selection and max_tokens clamping.
// Uses UTF-8 bytes / 3 to approximate dense code/JSON and CJK, plus message framing,
// charging a fixed estimate per image rather than raw base64 bytes.
export function estimatedInputTokens(request: Pick<ModelRequest, 'messages' | 'tools'>): number {
  let bytes = 0;
  let imageTokens = 0;
  for (const message of request.messages) {
    if (typeof message.content === 'string') {
      bytes += Buffer.byteLength(message.content);
    } else {
      for (const part of message.content) {
        if (part.type === 'text') bytes += Buffer.byteLength(part.text);
        else if (part.type === 'image_url') imageTokens += ESTIMATED_IMAGE_TOKENS;
      }
    }
    if (message.tool_calls?.length) {
      for (const call of message.tool_calls) {
        bytes += Buffer.byteLength(call.function.name) + Buffer.byteLength(call.function.arguments);
      }
    }
  }
  if (request.tools.length) {
    bytes += Buffer.byteLength(JSON.stringify(request.tools));
  }
  return Math.ceil(bytes / 3) + request.messages.length * ESTIMATED_MESSAGE_OVERHEAD_TOKENS + imageTokens + ESTIMATED_REQUEST_OVERHEAD_TOKENS;
}

export interface ModelTokenLimits {
  contextWindow?: number | undefined;
  maxOutputTokens?: number | undefined;
}

// Minimum output-token floor when a conservative input estimate meets or exceeds a
// route's context window so outgoing max_tokens is never <= 0.
export const MIN_CLAMPED_MAX_TOKENS = 256;

function positiveSafeInt(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 1) return value;
  if (typeof value === 'string' && /^[1-9]\d*$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : undefined;
  }
  return undefined;
}

export function extractCatalogTokenLimits(offer: Record<string, unknown> | undefined): ModelTokenLimits | undefined {
  if (!offer) return undefined;
  const record = (value: unknown): Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const topProvider = record(offer.top_provider);
  const limits = record(offer.limits);
  const limit = record(offer.limit);
  const first = (...values: unknown[]) => {
    for (const value of values) {
      const parsed = positiveSafeInt(value);
      if (parsed !== undefined) return parsed;
    }
    return undefined;
  };
  const contextWindow = first(
    offer.context_length,
    offer.context_window,
    offer.max_context_length,
    offer.max_model_len,
    topProvider.context_length,
    limits.context,
    limit.context
  );
  const maxOutputTokens = first(
    offer.max_output_tokens,
    offer.max_completion_tokens,
    offer.max_tokens,
    topProvider.max_completion_tokens,
    topProvider.max_output_tokens,
    limits.output,
    limit.output
  );
  if (contextWindow === undefined && maxOutputTokens === undefined) return undefined;
  return {
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens })
  };
}

// Clamp outgoing max_tokens to min(request.maxTokens, modelMaxOutput, remainingContextHeadroom)
// with a safe positive floor, leaving requests with no known limits or smaller budgets untouched.
export function clampMaxTokens(
  request: Pick<ModelRequest, 'messages' | 'tools'> & { maxTokens?: number | undefined },
  limits?: ModelTokenLimits
): number | undefined {
  const requested = request.maxTokens;
  if (requested === undefined || !limits) return requested;
  if (typeof requested !== 'number' || !Number.isSafeInteger(requested) || requested < 1) return requested;

  const modelMaxOutput = positiveSafeInt(limits.maxOutputTokens);
  const contextWindow = positiveSafeInt(limits.contextWindow);
  if (modelMaxOutput === undefined && contextWindow === undefined) return requested;

  let effective = requested;
  if (modelMaxOutput !== undefined) {
    effective = Math.min(effective, modelMaxOutput);
  }
  if (contextWindow !== undefined) {
    const remaining = contextWindow - estimatedInputTokens(request);
    const headroom = remaining > 0 ? remaining : Math.min(effective, contextWindow, MIN_CLAMPED_MAX_TOKENS);
    effective = Math.min(effective, headroom);
  }
  return effective;
}

export const REASONING_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ReasoningEffort = typeof REASONING_EFFORTS[number];

export interface UpstreamReasoningCapabilities {
  history?: boolean;
  param?: 'reasoning_effort' | 'thinking' | 'reasoning';
}

// Keep client text boundaries available to the CLI harness without serializing them to providers.
export const clientTextBlocks = Symbol('clientTextBlocks');
export interface Message { role: string; content: MessageContent; tool_call_id?: string; tool_calls?: ToolCall[]; reasoning_content?: string; [clientTextBlocks]?: string[] }
export interface ToolCall { id: string; type: 'function'; function: { name: string; arguments: string }; customInput?: string }
export type Tool = { type: 'function'; function: { name: string; description?: string; parameters: unknown } } | { type: string; [key: string]: unknown };

export interface ModelRequest {
  model: string;
  messages: Message[];
  userMessages?: string[];
  tools: Tool[];
  expectedFunctionCall?: { name?: string };
  // Shared by attempts so pool exhaustion cannot hide an invalid setup reply.
  setupProbe?: { invalidReply: boolean };
  cwd: string;
  stream: boolean;
  maxTokens?: number;
  // Normalized client reasoning effort request, forwarded only to adapters explicitly opted in.
  reasoningEffort?: ReasoningEffort;
  imageInput?: boolean;
  // Explicitly requires an image-capable route; never falls back to text-only image substitution.
  requireImage?: boolean;
  handoffPrompt?: string;
  // Optional caller/harness session identifier for cross-turn route pinning.
  sessionId?: string;
  // Set only by loopback chat using the managed Pi session header.
  piSession?: true;
  // Optional fallback anchor (first user turn from an earlier Responses API turn via previous_response_id).
  conversationAnchor?: string;
  // The local client reviewed the entire request for public-only providers.
  publicContext?: true;
}

export function preservePiLengthStop(request: ModelRequest) {
  // Pi clamps the budget to one token when its context runs out of headroom.
  // A length finish below the configured budget lets Pi compact and continue.
  return request.piSession === true && request.maxTokens === 1 && !request.expectedFunctionCall;
}

export function extractReasoningText(source: Record<string, unknown>): string | undefined {
  for (const field of ['reasoning_content', 'reasoning'] as const) {
    const value = source[field];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return undefined;
}

export function stripReasoningHistory(messages: readonly Message[]): Message[] {
  let changed = false;
  const out = messages.map(message => {
    if (!('reasoning_content' in message) || message.reasoning_content === undefined) return message;
    changed = true;
    const { reasoning_content: _dropped, ...rest } = message;
    return rest;
  });
  return changed ? out : [...messages];
}

export function upstreamReasoningParams(
  capabilities: UpstreamReasoningCapabilities | undefined,
  effort: ReasoningEffort | undefined
): Record<string, unknown> {
  if (!capabilities?.param || effort === undefined) return {};
  if (capabilities.param === 'reasoning_effort') return { reasoning_effort: effort };
  if (capabilities.param === 'thinking') return { thinking: { type: effort === 'none' ? 'disabled' : 'enabled' } };
  if (capabilities.param === 'reasoning') return { reasoning: { effort } };
  return {};
}

export type UpstreamToolChoice = 'required' | { type: 'function'; function: { name: string } };

export function upstreamToolChoice(
  request: Pick<ModelRequest, 'tools' | 'expectedFunctionCall'>
): UpstreamToolChoice | undefined {
  if (!request.tools.length || !request.expectedFunctionCall) return undefined;
  return request.expectedFunctionCall.name
    ? { type: 'function', function: { name: request.expectedFunctionCall.name } }
    : 'required';
}

export function upstreamToolSelection(
  request: Pick<ModelRequest, 'tools' | 'expectedFunctionCall'>,
  namedChoiceAsRequired = false
): { tools: Tool[]; toolChoice: UpstreamToolChoice | undefined } {
  const toolChoice = upstreamToolChoice(request);
  if (!namedChoiceAsRequired || typeof toolChoice !== 'object') return { tools: request.tools, toolChoice };
  const selected = toolChoice.function.name;
  const tools = request.tools.filter(tool => (tool.function as { name?: unknown } | undefined)?.name === selected);
  if (!tools.length) throw requestRefusal('Requested function tool is unavailable', 'request_tools');
  return { tools, toolChoice: 'required' };
}

export function isDeepToolContinuation(request: Pick<ModelRequest, 'messages' | 'tools'>): boolean {
  if (!request.tools.some(tool => tool.type === 'function') || request.messages.length <= 8) return false;
  for (let i = request.messages.length - 1; i >= 0; i--) {
    const role = request.messages[i]!.role;
    if (role === 'system' || role === 'developer') continue;
    return role === 'tool';
  }
  return false;
}

export function effectiveReasoningEffort(
  request: Pick<ModelRequest, 'model' | 'messages' | 'tools'> & { reasoningEffort?: ReasoningEffort | undefined },
  automatic = request.model === 'grunt'
): ReasoningEffort | undefined {
  if (request.reasoningEffort === 'none') return 'none';
  if (automatic && isDeepToolContinuation(request)) return 'low';
  return request.reasoningEffort;
}

export function validReasoningTokens(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function extractReasoningTokens(usage: unknown): number | undefined {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return undefined;
  const u = usage as Record<string, unknown>;
  const record = (value: unknown): Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const details = record(u.completion_tokens_details ?? u.output_tokens_details);
  return validReasoningTokens(details.reasoning_tokens);
}

export function lengthLimited(reason: unknown) {
  return reason === 'length' || reason === 'max_tokens' || reason === 'max_output_tokens' || reason === 'model_context_window_exceeded';
}

export function validCachedInputTokens(value: unknown, inputTokens?: number): number | undefined {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return undefined;
  if (inputTokens !== undefined && (typeof inputTokens !== 'number' || !Number.isSafeInteger(inputTokens) || inputTokens < 0 || value > inputTokens)) {
    return undefined;
  }
  return value;
}

// Read measured cache-read input tokens from provider usage aliases without ever summing them.
// Contradictory, negative, non-integer, or over-total values are omitted as unknown.
export function extractCachedInputTokens(usage: unknown, inputTokens?: number): number | undefined {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return undefined;
  const u = usage as Record<string, unknown>;
  const record = (value: unknown): Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const candidates = [
    record(u.prompt_tokens_details).cached_tokens,
    record(u.input_tokens_details).cached_tokens,
    u.prompt_cache_hit_tokens
  ].filter(value => value !== undefined && value !== null);
  if (!candidates.length) return undefined;
  let resolved: number | undefined;
  for (const candidate of candidates) {
    const valid = validCachedInputTokens(candidate, inputTokens);
    if (valid === undefined) return undefined;
    if (resolved !== undefined && resolved !== valid) return undefined;
    resolved = valid;
  }
  return resolved;
}

export interface UsageCounts {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  reasoningTokens?: number;
}

function nonNegativeSafeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function extractUsageCounts(usage: unknown): UsageCounts | undefined {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return undefined;
  const u = usage as Record<string, unknown>;
  const inputTokens = nonNegativeSafeInt(u.prompt_tokens) ?? nonNegativeSafeInt(u.input_tokens) ?? nonNegativeSafeInt(u.inputTokens);
  const outputTokens = nonNegativeSafeInt(u.completion_tokens) ?? nonNegativeSafeInt(u.output_tokens) ?? nonNegativeSafeInt(u.outputTokens);
  if (inputTokens === undefined || outputTokens === undefined) return undefined;
  const record = (value: unknown): Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const hasNestedCached = record(u.prompt_tokens_details).cached_tokens !== undefined
    || record(u.input_tokens_details).cached_tokens !== undefined
    || u.prompt_cache_hit_tokens !== undefined;
  const cachedInputTokens = hasNestedCached
    ? extractCachedInputTokens(u, inputTokens)
    : validCachedInputTokens(u.cached_tokens ?? u.cachedInputTokens, inputTokens);
  const reasoningTokens = extractReasoningTokens(u)
    ?? validReasoningTokens(u.reasoning_tokens)
    ?? validReasoningTokens(u.reasoningTokens);
  return {
    inputTokens,
    outputTokens,
    ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
    ...(reasoningTokens === undefined ? {} : { reasoningTokens })
  };
}

export function addUsageCounts(total: UsageCounts | undefined, next: UsageCounts): UsageCounts {
  if (!total) return { ...next };
  const inputTokens = total.inputTokens + next.inputTokens;
  const outputTokens = total.outputTokens + next.outputTokens;
  const cachedInputTokens = total.cachedInputTokens !== undefined && next.cachedInputTokens !== undefined
    ? validCachedInputTokens(total.cachedInputTokens + next.cachedInputTokens, inputTokens)
    : undefined;
  const reasoningTokens = total.reasoningTokens !== undefined && next.reasoningTokens !== undefined
    ? validReasoningTokens(total.reasoningTokens + next.reasoningTokens)
    : undefined;
  return {
    inputTokens,
    outputTokens,
    ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
    ...(reasoningTokens === undefined ? {} : { reasoningTokens })
  };
}

export function withUsageCounts(completion: Completion, usage: UsageCounts | undefined, overwrite = false): Completion {
  if (!usage) return completion;
  const existingEnding = endingOf(completion);
  let updated: Completion;
  if (overwrite || completion.inputTokens === undefined || completion.outputTokens === undefined) {
    const { cachedInputTokens: prevCached, reasoningTokens: prevReasoning, ...rest } = completion;
    const cached = overwrite
      ? validCachedInputTokens(usage.cachedInputTokens, usage.inputTokens)
      : validCachedInputTokens(prevCached ?? usage.cachedInputTokens, usage.inputTokens);
    const reasoning = overwrite
      ? validReasoningTokens(usage.reasoningTokens)
      : validReasoningTokens(prevReasoning ?? usage.reasoningTokens);
    updated = {
      ...rest,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      ...(cached === undefined ? {} : { cachedInputTokens: cached }),
      ...(reasoning === undefined ? {} : { reasoningTokens: reasoning })
    };
  } else {
    const cached = completion.cachedInputTokens === undefined
      ? validCachedInputTokens(usage.cachedInputTokens, completion.inputTokens)
      : undefined;
    const reasoning = completion.reasoningTokens === undefined
      ? validReasoningTokens(usage.reasoningTokens)
      : undefined;
    if (cached === undefined && reasoning === undefined) return completion;
    updated = {
      ...completion,
      ...(cached === undefined ? {} : { cachedInputTokens: cached }),
      ...(reasoning === undefined ? {} : { reasoningTokens: reasoning })
    };
  }
  return existingEnding ? withEnding(updated, existingEnding) : updated;
}

export function subtractUsageCounts(
  aggregate: Pick<Completion, 'inputTokens' | 'outputTokens' | 'cachedInputTokens' | 'reasoningTokens'>,
  prior: UsageCounts
): UsageCounts | undefined {
  if (aggregate.inputTokens === undefined || aggregate.outputTokens === undefined) return undefined;
  const inputTokens = aggregate.inputTokens - prior.inputTokens;
  const outputTokens = aggregate.outputTokens - prior.outputTokens;
  if (!Number.isSafeInteger(inputTokens) || inputTokens < 0 || !Number.isSafeInteger(outputTokens) || outputTokens < 0) {
    return undefined;
  }
  const cachedInputTokens = aggregate.cachedInputTokens !== undefined && prior.cachedInputTokens !== undefined
    ? validCachedInputTokens(aggregate.cachedInputTokens - prior.cachedInputTokens, inputTokens)
    : undefined;
  const reasoningTokens = aggregate.reasoningTokens !== undefined && prior.reasoningTokens !== undefined
    ? validReasoningTokens(aggregate.reasoningTokens - prior.reasoningTokens)
    : undefined;
  return {
    inputTokens,
    outputTokens,
    ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
    ...(reasoningTokens === undefined ? {} : { reasoningTokens })
  };
}

// Incrementally extract top-level and `response`-nested usage/usageMetadata/type fields
// from a JSON object stream in bounded memory so multi-megabyte responses remain metered.
export function createJsonUsageScanner() {
  const maxKeyChars = 32;
  const maxFieldChars = 16384;
  let rootState: 'init' | 'object' | 'other' = 'init';
  let depth = 0;
  let inString = false;
  let escaped = false;
  const expectingKey: [boolean, boolean] = [false, false];
  const waitingColon: [boolean, boolean] = [false, false];
  const currentKey: [string, string] = ['', ''];
  let readingKeyLevel: -1 | 0 | 1 = -1;
  let keyBuf = '';
  let keyOversized = false;
  let enteringResponse = false;
  let inResponseObject = false;
  let capturingObj: 'usage' | 'usageMetadata' | 'response.usage' | 'response.usageMetadata' | undefined;
  let captureTargetDepth = 0;
  let captureStarted = false;
  let captureBuf = '';
  let captureOversized = false;
  let capturingType = false;
  let readingType = false;
  let typeBuf = '';
  let rootType: string | undefined;
  let usageObj: unknown;
  let usageMetadataObj: unknown;
  let responseUsageObj: unknown;
  let responseUsageMetadataObj: unknown;

  const activeLevel = (): -1 | 0 | 1 => depth === 1 ? 0 : depth === 2 && inResponseObject ? 1 : -1;

  const write = (chunk: string) => {
    if (rootState === 'other') return;
    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i]!;
      if (rootState === 'init') {
        if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\ufeff') continue;
        if (ch === '{') {
          rootState = 'object';
          depth = 1;
          expectingKey[0] = true;
        } else {
          rootState = 'other';
          return;
        }
        continue;
      }
      if (capturingObj) {
        if (captureStarted) {
          if (!captureOversized) {
            if (captureBuf.length < maxFieldChars) captureBuf += ch;
            else { captureOversized = true; captureBuf = ''; }
          }
        } else if (depth === captureTargetDepth && !inString && ch === '{') {
          captureStarted = true;
          captureBuf = '{';
          captureOversized = false;
        }
      }
      if (inString) {
        if (escaped) {
          escaped = false;
          if (readingKeyLevel !== -1 && !keyOversized && keyBuf.length < maxKeyChars) keyBuf += ch;
          else if (readingKeyLevel !== -1) keyOversized = true;
          else if (readingType && typeBuf.length < maxKeyChars) typeBuf += ch;
          continue;
        }
        if (ch === '\\') {
          escaped = true;
          continue;
        }
        if (ch === '"') {
          inString = false;
          if (readingKeyLevel !== -1) {
            currentKey[readingKeyLevel] = keyOversized ? '' : keyBuf;
            waitingColon[readingKeyLevel] = true;
            readingKeyLevel = -1;
          } else if (readingType) {
            readingType = false;
            capturingType = false;
            rootType = typeBuf;
          }
          continue;
        }
        if (readingKeyLevel !== -1) {
          if (!keyOversized && keyBuf.length < maxKeyChars) keyBuf += ch;
          else keyOversized = true;
        } else if (readingType && typeBuf.length < maxKeyChars) {
          typeBuf += ch;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
        const level = activeLevel();
        if (level !== -1 && expectingKey[level]) {
          expectingKey[level] = false;
          readingKeyLevel = level;
          keyBuf = '';
          keyOversized = false;
        } else if (depth === 1 && capturingType) {
          readingType = true;
          typeBuf = '';
        } else {
          if (depth === 1 && enteringResponse) enteringResponse = false;
          if (capturingObj && !captureStarted && depth === captureTargetDepth) capturingObj = undefined;
        }
        continue;
      }
      if (ch === '{' || ch === '[') {
        if (depth === 1 && capturingType) capturingType = false;
        if (depth === 1 && enteringResponse) {
          enteringResponse = false;
          if (ch === '{') {
            inResponseObject = true;
            expectingKey[1] = true;
            waitingColon[1] = false;
            currentKey[1] = '';
          }
        }
        if (capturingObj && !captureStarted && depth === captureTargetDepth && ch === '[') {
          capturingObj = undefined;
        }
        depth++;
        continue;
      }
      if (ch === '}' || ch === ']') {
        depth--;
        if (capturingObj && captureStarted && depth === captureTargetDepth && ch === '}') {
          const field = capturingObj;
          capturingObj = undefined;
          captureStarted = false;
          if (!captureOversized) {
            try {
              const parsed: unknown = JSON.parse(captureBuf);
              if (field === 'usage') usageObj = parsed;
              else if (field === 'usageMetadata') usageMetadataObj = parsed;
              else if (field === 'response.usage') responseUsageObj = parsed;
              else responseUsageMetadataObj = parsed;
            } catch { /* Ignore malformed usage object. */ }
          }
          captureBuf = '';
        } else if (capturingObj && !captureStarted && depth < captureTargetDepth) {
          capturingObj = undefined;
        }
        if (inResponseObject && depth === 1 && ch === '}') {
          inResponseObject = false;
          expectingKey[1] = false;
          waitingColon[1] = false;
          currentKey[1] = '';
        }
        if (depth <= 0) {
          rootState = 'other';
          return;
        }
        continue;
      }
      const level = activeLevel();
      if (level !== -1) {
        if (ch === ':' && waitingColon[level]) {
          waitingColon[level] = false;
          const key = currentKey[level];
          if (key === 'usage' || key === 'usageMetadata') {
            capturingObj = level === 0 ? key : (key === 'usage' ? 'response.usage' : 'response.usageMetadata');
            captureTargetDepth = depth;
            captureStarted = false;
            captureBuf = '';
            captureOversized = false;
          } else if (level === 0 && key === 'type') {
            capturingType = true;
            readingType = false;
            typeBuf = '';
          } else if (level === 0 && key === 'response') {
            enteringResponse = true;
          }
        } else if (ch === ',') {
          if (capturingObj && !captureStarted && depth === captureTargetDepth) capturingObj = undefined;
          if (level === 0) {
            capturingType = false;
            enteringResponse = false;
          }
          waitingColon[level] = false;
          expectingKey[level] = true;
          currentKey[level] = '';
        }
      }
    }
  };

  const result = () => {
    const hasNested = responseUsageObj !== undefined || responseUsageMetadataObj !== undefined;
    if (usageObj === undefined && usageMetadataObj === undefined && !hasNested) return undefined;
    return {
      ...(rootType === undefined ? {} : { type: rootType }),
      ...(usageObj === undefined ? {} : { usage: usageObj }),
      ...(usageMetadataObj === undefined ? {} : { usageMetadata: usageMetadataObj }),
      ...(hasNested ? {
        response: {
          ...(responseUsageObj === undefined ? {} : { usage: responseUsageObj }),
          ...(responseUsageMetadataObj === undefined ? {} : { usageMetadata: responseUsageMetadataObj })
        }
      } : {})
    };
  };

  return { write, result };
}

export interface ExtractedJsonError {
  isJsonObject: boolean;
  malformed?: boolean;
  param?: string;
  messages: string[];
  details: { loc: string[]; type?: string; msg?: string }[];
  types: string[];
}

export function extractJsonErrorFieldsFromObject(obj: Record<string, unknown>): ExtractedJsonError {
  let param: string | undefined;
  const messages: string[] = [];
  const details: { loc: string[]; type?: string; msg?: string }[] = [];
  const types: string[] = [];

  const readDetails = (raw: unknown) => {
    if (!Array.isArray(raw)) return;
    for (const item of raw) {
      if (details.length >= 32) break;
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const entry = item as Record<string, unknown>;
      const loc = Array.isArray(entry.loc)
        ? entry.loc.filter((part): part is string => typeof part === 'string').slice(0, 16)
        : [];
      const type = typeof entry.type === 'string' ? entry.type.slice(0, 128) : undefined;
      const msg = typeof entry.msg === 'string' ? entry.msg.slice(0, 2048) : undefined;
      details.push({ loc, ...(type === undefined ? {} : { type }), ...(msg === undefined ? {} : { msg }) });
    }
  };

  const readErrorObj = (raw: Record<string, unknown>) => {
    if (typeof raw.param === 'string') param = raw.param.slice(0, 128);
    if (typeof raw.message === 'string') messages.push(raw.message.slice(0, 4096));
    if (typeof raw.detail === 'string') messages.push(raw.detail.slice(0, 4096));
    else if (Array.isArray(raw.detail)) readDetails(raw.detail);
    if (typeof raw.type === 'string') types.push(raw.type.slice(0, 128));
    if (typeof raw.code === 'string') types.push(raw.code.slice(0, 128));
  };

  for (const key of ['error', 'message'] as const) {
    const val = obj[key];
    if (typeof val === 'string') messages.push(val.slice(0, 4096));
    else if (val && typeof val === 'object' && !Array.isArray(val)) readErrorObj(val as Record<string, unknown>);
  }
  if (typeof obj.detail === 'string') messages.push(obj.detail.slice(0, 4096));
  else if (Array.isArray(obj.detail)) readDetails(obj.detail);
  if (typeof obj.type === 'string') types.push(obj.type.slice(0, 128));
  if (typeof obj.code === 'string') types.push(obj.code.slice(0, 128));

  return { isJsonObject: true, ...(param === undefined ? {} : { param }), messages, details, types };
}

// Parse only provider error fields from a complete or truncated JSON object prefix,
// ignoring echoed request/prompt fields so retry checks never match user text.
export function extractJsonErrorFields(text: string): ExtractedJsonError {
  let i = 0;
  const n = text.length;
  let malformed = false;
  const fail = (): ExtractedJsonError => ({ isJsonObject: true, malformed: true, messages: [], details: [], types: [] });
  const skipWs = () => {
    while (i < n && (text[i] === ' ' || text[i] === '\t' || text[i] === '\r' || text[i] === '\n' || text[i] === '\ufeff')) i++;
  };
  const readString = (maxLen = 4096): string => {
    if (text[i] !== '"') return '';
    i++;
    let out = '';
    while (i < n) {
      const ch = text[i++]!;
      if (ch === '"') return out;
      if (ch === '\\') {
        if (i >= n) return out;
        const esc = text[i++]!;
        let decoded = esc;
        if (esc === 'n') decoded = '\n';
        else if (esc === 'r') decoded = '\r';
        else if (esc === 't') decoded = '\t';
        else if (esc === 'b') decoded = '\b';
        else if (esc === 'f') decoded = '\f';
        else if (esc === 'u' && i + 4 <= n) {
          const hex = text.slice(i, i + 4);
          if (/^[0-9a-fA-F]{4}$/.test(hex)) { decoded = String.fromCharCode(parseInt(hex, 16)); i += 4; }
        }
        if (out.length < maxLen) out += decoded;
        continue;
      }
      if (out.length < maxLen) out += ch;
    }
    return out;
  };
  const skipValue = (): boolean => {
    skipWs();
    if (i >= n) return true;
    const ch = text[i]!;
    if (ch === '"') { readString(0); return true; }
    if (ch === '{' || ch === '[') {
      let depth = 0;
      let inStr = false;
      let esc = false;
      while (i < n) {
        const c = text[i++]!;
        if (inStr) {
          if (esc) { esc = false; continue; }
          if (c === '\\') { esc = true; continue; }
          if (c === '"') inStr = false;
          continue;
        }
        if (c === '"') { inStr = true; continue; }
        if (c === '{' || c === '[') depth++;
        else if (c === '}' || c === ']') { depth--; if (depth <= 0) return true; }
      }
      return true;
    }
    const start = i;
    while (i < n && text[i] !== ',' && text[i] !== '}' && text[i] !== ']' && text[i] !== ' ' && text[i] !== '\t' && text[i] !== '\r' && text[i] !== '\n') i++;
    if (i === start) { malformed = true; return false; }
    return true;
  };
  const readStringArray = (): string[] => {
    const arr: string[] = [];
    if (text[i] !== '[') { malformed = true; return arr; }
    i++;
    while (i < n && !malformed) {
      skipWs();
      if (i >= n) break;
      if (text[i] === ']') { i++; break; }
      if (text[i] === ',') { i++; continue; }
      const before = i;
      if (text[i] === '"') {
        if (arr.length < 16) arr.push(readString(128));
        else readString(0);
      } else if (!skipValue()) {
        return arr;
      }
      if (i <= before) { malformed = true; return arr; }
    }
    return arr;
  };

  skipWs();
  if (i >= n || text[i] !== '{') return { isJsonObject: false, messages: [], details: [], types: [] };
  i++;

  let param: string | undefined;
  const messages: string[] = [];
  const details: { loc: string[]; type?: string; msg?: string }[] = [];
  const types: string[] = [];

  const readDetailArray = () => {
    if (text[i] !== '[') { malformed = true; return; }
    i++;
    while (i < n && !malformed) {
      skipWs();
      if (i >= n) break;
      if (text[i] === ']') { i++; break; }
      if (text[i] === ',') { i++; continue; }
      const before = i;
      if (text[i] === '{') {
        i++;
        let loc: string[] = [];
        let type: string | undefined;
        let msg: string | undefined;
        while (i < n && !malformed) {
          skipWs();
          if (i >= n) break;
          if (text[i] === '}') { i++; break; }
          if (text[i] === ',') { i++; continue; }
          if (text[i] !== '"') { malformed = true; return; }
          const innerBefore = i;
          const k = readString(32);
          skipWs();
          if (i >= n) break;
          if (text[i] !== ':') { malformed = true; return; }
          i++;
          skipWs();
          if (i >= n) break;
          if (k === 'loc' && text[i] === '[') loc = readStringArray();
          else if (k === 'type' && text[i] === '"') type = readString(128);
          else if (k === 'msg' && text[i] === '"') msg = readString(2048);
          else if (!skipValue()) return;
          if (i <= innerBefore) { malformed = true; return; }
        }
        if (malformed) return;
        if (details.length < 32) {
          details.push({ loc, ...(type === undefined ? {} : { type }), ...(msg === undefined ? {} : { msg }) });
        }
      } else if (!skipValue()) {
        return;
      }
      if (i <= before) { malformed = true; return; }
    }
  };

  const readErrorObject = () => {
    if (text[i] !== '{') { malformed = true; return; }
    i++;
    while (i < n && !malformed) {
      skipWs();
      if (i >= n) break;
      if (text[i] === '}') { i++; break; }
      if (text[i] === ',') { i++; continue; }
      if (text[i] !== '"') { malformed = true; return; }
      const before = i;
      const k = readString(32);
      skipWs();
      if (i >= n) break;
      if (text[i] !== ':') { malformed = true; return; }
      i++;
      skipWs();
      if (i >= n) break;
      if (k === 'param' && text[i] === '"') param = readString(128);
      else if (k === 'message' && text[i] === '"') messages.push(readString(4096));
      else if (k === 'detail') {
        if (text[i] === '"') messages.push(readString(4096));
        else if (text[i] === '[') readDetailArray();
        else if (!skipValue()) return;
      } else if ((k === 'type' || k === 'code') && text[i] === '"') types.push(readString(128));
      else if (!skipValue()) return;
      if (i <= before) { malformed = true; return; }
    }
  };

  while (i < n && !malformed) {
    skipWs();
    if (i >= n) break;
    if (text[i] === '}') break;
    if (text[i] === ',') { i++; continue; }
    if (text[i] !== '"') { malformed = true; break; }
    const before = i;
    const key = readString(64);
    skipWs();
    if (i >= n) break;
    if (text[i] !== ':') { malformed = true; break; }
    i++;
    skipWs();
    if (i >= n) break;
    if (key === 'error' || key === 'message') {
      if (text[i] === '"') messages.push(readString(4096));
      else if (text[i] === '{') readErrorObject();
      else if (!skipValue()) break;
    } else if (key === 'detail') {
      if (text[i] === '"') messages.push(readString(4096));
      else if (text[i] === '[') readDetailArray();
      else if (!skipValue()) break;
    } else if ((key === 'type' || key === 'code') && text[i] === '"') {
      types.push(readString(128));
    } else if (!skipValue()) {
      break;
    }
    if (i <= before) { malformed = true; break; }
  }
  if (malformed) return fail();
  return { isJsonObject: true, ...(param === undefined ? {} : { param }), messages, details, types };
}

// An unfinished tool call cannot be executed. Keep visible text and measured usage.
export function truncatedCompletion(
  content: unknown,
  usage?: {
    prompt_tokens?: unknown;
    completion_tokens?: unknown;
    prompt_tokens_details?: unknown;
    input_tokens_details?: unknown;
    prompt_cache_hit_tokens?: unknown;
    completion_tokens_details?: unknown;
    output_tokens_details?: unknown;
  },
  finish: unknown = 'length',
  attestation?: Pick<Completion, 'servedModel' | 'free' | 'reasoning'>
): Completion {
  const input = usage?.prompt_tokens, output = usage?.completion_tokens;
  const inputTokens = typeof input === 'number' && Number.isSafeInteger(input) && input >= 0 ? input : undefined;
  const outputTokens = typeof output === 'number' && Number.isSafeInteger(output) && output >= 0 ? output : undefined;
  const cachedInputTokens = extractCachedInputTokens(usage, inputTokens);
  const { reasoning: rawReasoning, ...restAttestation } = attestation ?? {};
  const reasoning = typeof rawReasoning === 'string' && rawReasoning.length > 0 ? rawReasoning : undefined;
  return withEnding({ ...restAttestation, text: typeof content === 'string' ? content : '',
    ...(reasoning === undefined ? {} : { reasoning }),
    finishReason: 'length',
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }) }, completionEnding(finish, usage, false));
}

export function claimsToolCallFinish(finish: unknown): boolean {
  return finish === 'tool_calls' || finish === 'function_call' || finish === 'tool_use' || finish === 'tool-calls';
}

// Arguments of a call the client will execute must be one JSON object. Blank arguments are the
// conventional empty call and become "{}", as the Messages encoding has always done.
function parseUsableArguments(value: unknown): { text: string; parsed: Record<string, unknown> } | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim() === '' ? '{}' : value;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? { text, parsed: parsed as Record<string, unknown> }
      : undefined;
  } catch { return undefined; }
}

export function validSetupCall(calls: unknown): boolean {
  const call = Array.isArray(calls) && calls.length === 1 ? calls[0] : undefined;
  if (call?.type !== 'function' || call.function?.name !== 'setup_ready' || typeof call.function.arguments !== 'string') return false;
  try {
    const args: unknown = JSON.parse(call.function.arguments);
    return args !== null && typeof args === 'object' && !Array.isArray(args) && Object.keys(args).length === 0;
  } catch { return false; }
}

// The one gate every source reply passes before routing or a client sees it. An unparseable,
// undeclared, duplicate-ID, or schema-invalid call is never returned as complete: the client would
// store it, and the broken call then poisons execution or makes later turns fail validation. A reply
// with unparseable arguments that hit its output budget keeps its text as a length-limited completion,
// whatever finish_reason the provider claimed. Anything else is an invalid sample, so routing records
// a short bench and the task continues on another source.
export function guardToolCalls(
  result: Completion,
  request: Pick<ModelRequest, 'maxTokens'> & Partial<Pick<ModelRequest, 'messages' | 'tools' | 'expectedFunctionCall' | 'model' | 'setupProbe'>>,
  options?: { enforceExpectedToolCall?: boolean }
): Completion {
  // Keep automatic tool choice upstream, but reject even adapter text fallbacks before routing accepts a reply.
  if (request.setupProbe && !validSetupCall(result.calls)) {
    request.setupProbe.invalidReply = true;
    throw new SourceError('upstream', 'Invalid setup tool reply', undefined, undefined, { failureReason: 'response_tools', httpStatus: 200 });
  }
  const enforceExpected = options?.enforceExpectedToolCall !== false && request.expectedFunctionCall !== undefined;
  const expected = request.expectedFunctionCall;
  if (!result.calls?.length) {
    if (enforceExpected && !endingOf(result)?.toolChoiceFallback) {
      throw new SourceError('upstream', 'Source ignored required tool choice and returned no tool call', undefined, undefined, { failureReason: 'response_tools', httpStatus: 200 });
    }
    // A reply that says it ended in a tool call but carries none cannot be executed, and the client would treat the
    // text as a finished answer. Only the provider's own finish_reason decides; text is never inspected or changed.
    const ending = endingOf(result), finish = ending?.finish;
    const claimed = claimsToolCallFinish(finish) || claimsToolCallFinish(ending?.providerFinish);
    if (!claimed || result.finishReason === 'length') return result;
    const budget = request.maxTokens;
    if (budget !== undefined && result.outputTokens !== undefined && result.outputTokens >= budget) return withEnding({ ...result, finishReason: 'length' }, { ...endingOf(result), finish: 'length' });
    throw new SourceError('upstream', 'Source ended in a tool call but returned none', undefined, undefined, { failureReason: 'response_tools', httpStatus: 200 });
  }
  const parsedCalls = result.calls.map(call => {
    if (!call || typeof call.id !== 'string' || !call.id.trim() || call.type !== 'function'
      || typeof call.function?.name !== 'string' || !call.function.name.trim()) return undefined;
    return parseUsableArguments(call.function.arguments);
  });
  if (parsedCalls.every(entry => entry !== undefined)) {
    const seenIds = new Set<string>();
    const historicalIds = new Set<string>();
    for (const message of request.messages ?? []) {
      if (typeof message?.tool_call_id === 'string' && message.tool_call_id) historicalIds.add(message.tool_call_id);
      if (message?.tool_calls !== undefined && !Array.isArray(message.tool_calls)) {
        throw new RequestError('Message tool_calls must be an array', { failureReason: 'request_tools' });
      }
      for (const old of message?.tool_calls ?? []) {
        if (typeof old?.id === 'string' && old.id) historicalIds.add(old.id);
      }
    }
    for (const call of result.calls) {
      if (seenIds.has(call.id) || historicalIds.has(call.id)) {
        throw new SourceError('upstream', 'Source returned a duplicate or reused tool call id', undefined, undefined, { failureReason: 'response_tools', httpStatus: 200 });
      }
      seenIds.add(call.id);
    }
    if (enforceExpected && expected?.name && !result.calls.some(call => call.function.name === expected.name)) {
      throw new SourceError('upstream', `Source ignored required tool choice "${expected.name}"`, undefined, undefined, { failureReason: 'response_tools', httpStatus: 200 });
    }
    if (request.tools?.length) {
      const declared = new Map<string, { kind: 'function'; parameters: unknown } | { kind: 'custom' }>();
      for (const tool of request.tools) {
        if (tool.type === 'function') {
          const fn = (tool as { function?: { name?: unknown; parameters?: unknown } }).function;
          if (typeof fn?.name === 'string' && fn.name.trim().length > 0) {
            declared.set(fn.name, { kind: 'function', parameters: fn.parameters });
          }
        } else if (tool.type === 'custom' && 'name' in tool && typeof tool.name === 'string' && tool.name.trim().length > 0) {
          declared.set(tool.name, { kind: 'custom' });
        }
      }
      if (!result.calls.every(call => declared.has(call.function.name))) {
        throw new SourceError('upstream', 'Source returned an undeclared tool call', undefined, undefined, { failureReason: 'response_tools', httpStatus: 200 });
      }
      let compiler: ToolSchemaCompiler | undefined;
      const validators = new Map<string, ValidateFunction | null>();
      for (let index = 0; index < result.calls.length; index++) {
        const call = result.calls[index]!;
        const tool = declared.get(call.function.name);
        if (tool?.kind !== 'function') continue;
        let validate = validators.get(call.function.name);
        if (validate === undefined) {
          compiler ??= new ToolSchemaCompiler();
          try {
            validate = compiler.compile(tool.parameters === undefined ? {} : tool.parameters);
          } catch {
            validate = null;
          }
          validators.set(call.function.name, validate);
        }
        if (validate && !validate(parsedCalls[index]!.parsed)) {
          throw new SourceError('upstream', 'Source returned tool call arguments violating the tool schema', undefined, undefined, { failureReason: 'response_tools', httpStatus: 200 });
        }
      }
    }
    result.calls.forEach((call, index) => { call.function.arguments = parsedCalls[index]!.text; });
    return result;
  }
  const budget = request.maxTokens;
  if (result.finishReason === 'length' || budget !== undefined && result.outputTokens !== undefined && result.outputTokens >= budget) {
    const { calls: _dropped, ...kept } = result;
    if (enforceExpected) {
      throw new SourceError('upstream', 'Source returned a truncated malformed tool call for required tool choice', undefined, undefined, { failureReason: 'response_tools', httpStatus: 200 });
    }
    return withEnding({ ...kept, finishReason: 'length' }, { ...endingOf(result), finish: 'length', toolCalls: false });
  }
  throw new SourceError('upstream', 'Source returned a tool call with unparseable arguments', undefined, undefined, { failureReason: 'response_tools', httpStatus: 200 });
}

// Content-free reply metadata. The guard uses normalized `finish` when the
// adapter exposes client-owned tool calls through it. Diagnostics also retain
// the exact allowlisted provider value, including protocol-specific reasons.
export interface CompletionEnding {
  finish?: typeof diagnosticFinishReasons[number];
  providerFinish?: typeof providerFinishReasons[number];
  toolCalls?: boolean;
  reasoningTokens?: number;
  // An adapter may return plain text when its upstream tool cannot be represented
  // by the selected client tool. A real call still has to satisfy tool choice.
  toolChoiceFallback?: boolean;
}
// Kept beside the reply, not on it, so the Completion shape every client and test sees is unchanged.
const endings = new WeakMap<Completion, CompletionEnding>();
export function withEnding<T extends Completion>(reply: T, ending: CompletionEnding): T { endings.set(reply, ending); return reply; }
export const endingOf = (reply: Completion): CompletionEnding | undefined => endings.get(reply);
export function withObservedEnding<T extends Completion>(reply: T, finish: unknown, usage: unknown, toolCalls: boolean) {
  const { finish: _normalized, ...observed } = completionEnding(finish, usage, toolCalls);
  return withEnding(reply, observed);
}
export function completionEnding(finish: unknown, usage: unknown, toolCalls: boolean): CompletionEnding {
  const known = typeof finish === 'string' ? (diagnosticFinishReasons as readonly string[]).includes(finish) ? finish as typeof diagnosticFinishReasons[number]
    : finish === 'max_tokens' ? 'length' : 'other' : finish === undefined || finish === null ? undefined : 'other';
  const reasoning = extractReasoningTokens(usage);
  const providerFinish = providerFinishReasons.find(reason => reason === finish);
  return { ...(known ? { finish: known } : {}), ...(providerFinish ? { providerFinish } : {}), toolCalls,
    ...(reasoning !== undefined ? { reasoningTokens: reasoning } : {}) };
}

export interface Completion { servedModel?: string; free?: boolean; text: string; reasoning?: string; calls?: ToolCall[]; finishReason?: 'stop' | 'length' | 'tool_calls' | 'content_filter' | 'function_call'; inputTokens?: number; cachedInputTokens?: number; outputTokens?: number; reasoningTokens?: number; diagnostics?: SafeDiagnosticMetadata }

// Measure the assistant text and tool payload once, independent of API framing.
export function completionResponseBytes(completion: Completion, textBytes = Buffer.byteLength(completion.text)): number {
  return (completion.calls ?? []).reduce((bytes, call) => bytes
    + Buffer.byteLength(call.function.name)
    + Buffer.byteLength(call.customInput ?? call.function.arguments), textBytes);
}

export function observeRequestInput(request: ModelRequest) {
  const current = currentDiagnosticContext();
  current?.sink?.record({ version: 1, id: randomUUID(), at: Date.now(), type: 'request.input',
    requestId: current.requestId, kind: current.kind, model: request.model,
    promptBytes: request.messages.reduce((total, message) => total + messageBytes(message.content), 0),
    ...(request.maxTokens === undefined ? {} : { maxOutputTokens: request.maxTokens }) });
}

// Names the adapter that produced each completion; setup checks it against the requested adapter.
export const answeredBy = new WeakMap<Completion, string>();
export const answeredModel = new WeakMap<Completion, string>();

export type LocalLimitReason = 'local_pacing' | 'local_busy';
export interface SourceLocalLimit {
  reason: LocalLimitReason;
  retryAt?: number;
}
const LOCAL_LIMIT_DETAILS: Record<LocalLimitReason, string> = {
  local_pacing: 'paced locally by Grunt, not provider quota; retrying soon',
  local_busy: 'busy with another Grunt request, not provider quota'
};
export function localLimitDetail(reason: LocalLimitReason): string {
  return LOCAL_LIMIT_DETAILS[reason];
}

export interface QuotaWindow { startedAt: number; resetAt: number }
// A slow upstream failure (HTTP 502/503/504/524/529, connection reset, stream cut
// short, or an output deadline) with no Retry-After hint benches the source for
// baseSeconds, doubling on each consecutive slow failure up to maxSeconds. A
// success resets the count. Retirement still follows the identical-failure
// streak rules in docs/router.md; this only lengthens the cooldown, and a
// provider's own Retry-After always wins (except consecutive HTTP 529 bursts,
// which escalate from a floor so short overload hints cannot thrash).
export interface SlowUpstreamPolicy { baseSeconds: number; maxSeconds: number }

export type AccountParkingReason = 'banned' | 'no_credit';

export interface Source {
  id: string;
  supportsFunctionTools?: boolean | undefined;
  // Optional maximum serialized request payload size in UTF-8 bytes accepted by this route.
  maxRequestBytes?: number | undefined;
  // Optional verified input-token ceiling used as a conservative automatic-routing guard.
  maxInputTokens?: number | undefined;
  // Receives inference and returns buffered text or caller-owned tool calls.
  // Aborting may consume quota but cannot execute the caller's tools.
  inferenceOnly?: boolean;
  // Daily maintenance checks use read-only metadata/healthCheck instead of sending synthetic inference prompts.
  metadataOnlyMaintenance?: boolean | undefined;
  // Adapters may report meaningful output for latency observations.
  reportsOutput?: boolean;
  reportsProgress?: boolean;
  // Opt-in cooldown policy for a congested provider whose failures are slow
  // (5xx gateway errors, resets, provider timeouts). See SlowUpstreamPolicy.
  slowUpstream?: SlowUpstreamPolicy | undefined;
  // Honor known quota resets even for requests that explicitly name this source.
  respectQuotaCooldown?: boolean | undefined;
  availabilityTimeoutMs?: number | undefined;
  // Local access can remain configured when a live availability probe fails.
  hasConfiguredAccess?(): Promise<boolean>;
  available(signal?: AbortSignal): Promise<boolean>;
  // A routed request was refused for this account within the last few minutes: automatic routing skips it.
  accountRefused?(): boolean;
  // This account is parked on this machine until the person re-adds the provider.
  accountParked?(): AccountParkingReason | undefined;
  // The provider rejected the saved key, but the route still answers without it; status asks for a new sign-in.
  signInRejected?(): boolean;
  // When that refusal stops keeping the route out (undefined when no routed refusal is on record).
  refusalDeadline?(): number | undefined;
  // Any refusal is on record (from setup, an availability read or a request): no new signup starts.
  refusalRecorded?(): boolean;
  // Grunt's own active pacing or single-request guard (not provider quota).
  localLimit?(): SourceLocalLimit | undefined;
  acceptsRequest?(request: ModelRequest): boolean;
  quotaWindow?(): QuotaWindow | undefined;
  quotaObserved?(): ObservedQuota | undefined;
  sellerQuota?(): SellerQuota | undefined;
  healthCheck?(signal?: AbortSignal): Promise<boolean>;
  complete(request: ModelRequest, signal: AbortSignal, output?: () => void, beforeNativeWork?: () => void): Promise<Completion>;
  // Called after a failed request (not a cancellation). Must not block.
  failed?(error: SourceError): void;
  close?(): Promise<void>;
}

// A request that carries the client's function tools expects tool calls back, so the client
// keeps the agent loop. Automatic selection skips sources that run their own
// tools instead (OpenCode). A source the caller names explicitly stays eligible.
export const needsFunctionTools = (request: ModelRequest) => request.tools.some(tool => tool.type === 'function');
export const isHostedSearchToolType = (type: unknown) => type === 'web_search' || type === 'web_search_preview';
// Hosted or native tool types (web_search, custom, ...) that no source can run.
// Only the type name reaches the message, and only if it looks like a plain identifier.
export const unsupportedToolTypes = (request: ModelRequest) =>
  [...new Set(request.tools.filter(tool => tool.type !== 'function').map(tool => /^[\w.-]{1,64}$/.test(String(tool.type)) ? String(tool.type) : 'unknown'))].slice(0, 5);
export const toolCapable = (source: Source) => source.supportsFunctionTools === true;
export function toolRouteBlockReason(source: Source) {
  if (!toolCapable(source)) return 'tools_unsupported';
}
export const NO_TOOL_SOURCE = 'No tool-capable adapter is available for a request with function tools; finish setup or retry after quota resets';
