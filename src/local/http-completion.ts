// One request, timeout, error-classification and response-decoding lifecycle
// for OpenAI-compatible chat completions. FreeApi and both DeclarativeApi
// modes (compatible and promotional) describe their differences as a policy
// and run the same steps here.
import { emitStreamReasoning, emitStreamText, hasEmittedStreamText, recordVerifiedCredential } from './attempt-context.js';
import type { ProviderGrant as HttpCredential } from './provider-grant.js';
import { attachCredentialFingerprint } from './dead-key.js';
import { credentialFingerprint } from './vault.js';
import { diagnosticFetch, extractErrorName, extractNetworkCode, observeAttemptDispatch, observeServedModel, recordTransport } from './diagnostic-types.js';
import type { SafeDiagnosticMetadata } from './diagnostic-types.js';
import { abortable, createActivityTimeout, readBoundedJson, ResponseTooLarge, type ActivityTimeout } from './http-transport.js';
import { readOpenAiStream } from './openai-stream.js';
import { sharedQuotaRetryAt } from './provider-capacity-scope.js';
import { classifyCompletionQuotaNotice, classifyHttpFailure, completionQuotaError, hasAccountBanSignal, hasAccountNoCreditSignal, hasProviderConsentRequirement, PromptPolicyRefusal } from './provider-error.js';
import { httpRetryDelay, quotaBodyDelay, readHttpErrorBody, upstreamBusyDelay } from './quota-timing.js';
import type { CapacityScopeKey } from './routing-history.js';
import { hasPromptPolicySignal } from './wire-inspection.js';
import { asRecord } from './plain-object.js';
import { validToolCalls } from './tool-calls.js';
import {
  checkCapacityDispatch, claimsToolCallFinish, clampMaxTokens, completionEnding, effectiveReasoningEffort, endingOf, extractCachedInputTokens, extractReasoningText,
  lengthLimited, noteCapacityDispatch, rateLimit, SourceError, stripReasoningHistory, truncatedCompletion, upstreamReasoningParams, upstreamToolSelection, withEnding
} from './source-contract.js';
import type { Completion, ModelRequest, ModelTokenLimits, Tool, ToolCall, UpstreamReasoningCapabilities } from './source-contract.js';

export const COMPLETION_MAX_BYTES = 4 * 1024 * 1024;
export const COST_KEYS = ['cost', 'total_cost', 'credits_charged'] as const;
export const MONETARY_KEY_PATTERN = /(?:^|[_-])(?:cost|price|pricing|fee|fees|rate|rates|charge|charged|charges|usd|cents|billed|billing|credit|credits|multiplier|per_1m|per_1k|per_token|per_million)(?:$|[_-])/i;
const NON_MONETARY_RATE_KEYS = new Set(['win_rate']);
export const PRICING_METADATA_KEYS = new Set(['unit', 'currency']);

export function isZeroPriceValue(value: unknown): boolean {
  return value === 0 || typeof value === 'string' && /^0(?:\.0+)?$/.test(value.trim());
}

// Recursively reject any nonzero monetary field in catalog offers, completions,
// or stream events, even when accompanied by a `free` / `is_free` flag.
export function hasNonZeroMonetaryField(value: unknown, insideMonetary = false, depth = 0): boolean {
  if (depth > 8) return true;
  if (value === undefined || value === null) return false;
  if (Array.isArray(value)) {
    return value.some(item => hasNonZeroMonetaryField(item, insideMonetary, depth + 1));
  }
  if (typeof value !== 'object') {
    return insideMonetary && !isZeroPriceValue(value);
  }
  for (const [key, fieldValue] of Object.entries(value as Record<string, unknown>)) {
    if (fieldValue === undefined || fieldValue === null) continue;
    const monetary = insideMonetary || !NON_MONETARY_RATE_KEYS.has(key.toLowerCase()) && MONETARY_KEY_PATTERN.test(key);
    if (typeof fieldValue === 'object') {
      if (hasNonZeroMonetaryField(fieldValue, monetary, depth + 1)) return true;
      continue;
    }
    if (monetary) {
      if (PRICING_METADATA_KEYS.has(key) && typeof fieldValue === 'string') continue;
      if (!isZeroPriceValue(fieldValue)) return true;
    }
  }
  return false;
}

export function isUsageZeroCost(record: Record<string, unknown>): boolean {
  return !hasNonZeroMonetaryField(record);
}

export function hasNonZeroCostKeys(
  record: Record<string, unknown>,
  keys: readonly string[] = COST_KEYS,
  requireAll = false
): boolean {
  return keys.some(key => (requireAll || key in record) && record[key] !== 0);
}

export function throwEmbeddedHttpError(
  source: string,
  body: Record<string, unknown>,
  options: {
    headers?: Headers | undefined;
    httpStatus?: number | undefined;
    includeBodyQuotaDelay?: boolean | undefined;
    includeTransportLabels?: boolean | undefined;
    refusalDiagnostics?: SafeDiagnosticMetadata | undefined;
    onRateLimit?: ((retryAfter: number | undefined) => void) | undefined;
  } = {}
): never {
  const status = options.httpStatus ?? 200;
  const transportFields = options.includeTransportLabels ? labels : {};
  if (hasPromptPolicySignal(body.error)) {
    throw new PromptPolicyRefusal(`${source} refused the prompt`, options.refusalDiagnostics);
  }
  const errCode = object(body.error).code;
  if (errCode === 429 || errCode === '429') {
    const headerDelay = options.headers ? httpRetryDelay(options.headers, 429) : undefined;
    const retry = options.includeBodyQuotaDelay
      ? (Math.max(headerDelay ?? 0, quotaBodyDelay(body) ?? 0) || undefined)
      : headerDelay;
    options.onRateLimit?.(retry);
    throw rateLimit(new SourceError(
      'quota',
      `${source} returned an upstream rate limit error in HTTP 200 response`,
      retry,
      undefined,
      { ...transportFields, httpStatus: 200, failureReason: 'response_body' }
    ));
  }
  throw new SourceError(
    'upstream',
    `${source} returned an upstream error in HTTP 200 response`,
    undefined,
    undefined,
    { ...transportFields, httpStatus: status, failureReason: 'response_body' }
  );
}

type FailureReason = NonNullable<SafeDiagnosticMetadata['failureReason']>;
type StreamCause = SafeDiagnosticMetadata['streamCause'];
type StreamObserver = NonNullable<Parameters<typeof readOpenAiStream>[3]>;
export type { HttpCredential };

const object = (value: unknown): Record<string, unknown> => asRecord(value) ?? {};
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const finishReasons = ['stop', 'length', 'tool_calls', 'content_filter', 'function_call'] as const satisfies readonly Completion['finishReason'][];
const labels = { transport: 'http', httpMethod: 'POST', endpointLabel: 'chat.completions' } as const;

export interface HttpCompletionDecode {
  // Exact model the reply must name. A verifyModel check replaces it for streams.
  expectedModel?: string;
  verifyModel?: (model: unknown, response: Response) => boolean;
  // The error for a JSON reply that names the wrong model. When set, the model
  // is checked first, before a policy error in the body is read.
  modelMismatch?: () => Error;
  mismatchMessage?: string;
  // Marks the reply as served free by this model.
  servedModel?: string;
  event?: (record: Record<string, unknown>) => void;
  body?: (record: Record<string, unknown>) => void;
  usage?: (usage: Record<string, unknown>, stream: boolean) => void;
  preserveFinish?: boolean;
  strictJsonFinish?: boolean;
  singleChoice?: boolean;
  rejectEmptyToolFinish?: boolean;
  classifyQuotaNotice?: boolean;
  toolCalls?: 'strict' | 'unique' | 'shape';
  requireText?: boolean;
  requireMessage?: boolean;
  requireStringContent?: boolean;
  jsonLimit?: number;
  stream?: Pick<StreamObserver, 'strictToolArgs' | 'allowAnyFinishReason' | 'allowEmptyFinishReason' | 'allowPostDoneMetadata' | 'maxReasoningOnlyMs' | 'quotaDelay' | 'maxBytes'>;
  clientStream?: boolean;
  onStreamText?: ((delta: string) => void) | undefined;
  onStreamReasoning?: ((delta: string) => void) | undefined;
  json?: ((body: Record<string, unknown>, response: Response) => Completion) | undefined;
  beforeValidate?: ((body: Record<string, unknown>, response: Response) => Promise<void> | void) | undefined;
  // Not applied to truncated JSON replies.
  finish?: (reply: Completion) => Completion;
}

export interface OpenAiHttpCompletion {
  source: string;
  url: string;
  fetcher: typeof fetch;
  grant?: HttpCredential | undefined;
  credentialVersion?: string | false | undefined;
  sharedQuotaKey?: CapacityScopeKey | undefined;
  headers: Record<string, string>;
  body: string;
  stream: boolean;
  dispatch?: Parameters<typeof observeAttemptDispatch>[0] | undefined;
  timeoutMs?: number | undefined;
  closedMessage: string;
  // 'route' is the DeclarativeApi contract. 'probe' keeps the standalone
  // FreeApi messages: every dispatch failure is an unavailable endpoint, a
  // response timeout has no diagnostics, and other failures are a plain
  // invalid completion.
  errors: 'route' | 'probe';
  retire?: AbortSignal;
  // Runs before each SSE event is processed. It may abort `retire`.
  beforeEvent?: () => void;
  // Gets each upstream failure with the attempt's signal and returns the
  // error to report. Cancellation still wins after it settles.
  recover?: (error: SourceError, signal: AbortSignal) => Promise<Error>;
  beforeDispatch?: () => void;
  onHttpFailure?: ((status: number) => void) | undefined;
  unavailableMessage?: string | undefined;
  failure?: (response: Response) => Promise<Error>;
  parseQuotaDelay?: (response: Response, headerRetry: number | undefined) => Promise<number | undefined>;
  // Checks response headers before the body is read. Throwing rejects the reply.
  acceptResponse?: (response: Response) => Promise<void> | void;
  readsStream?: (eventStream: boolean) => boolean;
  decode: HttpCompletionDecode;
}

export interface OpenAiHttpFailureOptions {
  grant?: HttpCredential | undefined;
  endpoint?: 'account' | 'models' | 'chat.completions' | undefined;
  sharedQuotaKey?: CapacityScopeKey | undefined;
  now?: number | undefined;
  body?: Record<string, unknown> | undefined;
  parseQuotaDelay?: OpenAiHttpCompletion['parseQuotaDelay'] | undefined;
  onModelNotFound?: ((status: number, body: Record<string, unknown>) => Error | undefined) | undefined;
  contextLimit?: ((status: number, body: Record<string, unknown>) => boolean) | undefined;
  extraRetryDelay?: ((status: number, body: Record<string, unknown>) => number | undefined) | undefined;
  handleUpstreamBusy?: boolean | undefined;
  readErrorBody?: boolean | undefined;
  paymentAsRefusal?: boolean | undefined;
  bareRateLimit?: boolean | undefined;
  plainTextPolicyRefusal?: boolean | undefined;
}

export async function openAiHttpFailure(
  response: Response,
  source: string,
  options: OpenAiHttpFailureOptions = {}
): Promise<Error> {
  const endpoint = options.endpoint ?? 'chat.completions';
  const httpMethod = endpoint === 'chat.completions' ? 'POST' as const : 'GET' as const;
  const requestLabels = { transport: 'http' as const, httpMethod, endpointLabel: endpoint };
  const now = options.now ?? Date.now();
  let retry = httpRetryDelay(response.headers, response.status, now);
  let accountBanned = false, accountNoCredit = false, consentRequired = false;
  let quotaBody: Record<string, unknown> = {};
  const cancelUnconsumedBody = () => {
    if (!response.bodyUsed) void response.body?.cancel().catch(() => {});
  };
  const shouldReadBody = options.body !== undefined
    || (options.readErrorBody !== false && (
      options.readErrorBody
      || (response.status >= 400 && response.status < 500)
      || (options.handleUpstreamBusy && endpoint === 'chat.completions' && response.status === 503)
    ));
  if (response.status === 429 && options.parseQuotaDelay) {
    retry = await options.parseQuotaDelay(response, retry);
    cancelUnconsumedBody();
  } else if (shouldReadBody) {
    const { body, rawText } = options.body === undefined ? await readHttpErrorBody(response) : { body: options.body };
    if (response.status === 429) quotaBody = body;
    if (endpoint === 'chat.completions' && (hasPromptPolicySignal(body) || (options.plainTextPolicyRefusal && response.status !== 429 && rawText !== undefined && hasPromptPolicySignal(rawText)))) {
      return new PromptPolicyRefusal(`${source} refused the prompt`, { httpStatus: response.status, ...requestLabels, failureReason: 'refusal' });
    }
    const missingModel = options.onModelNotFound?.(response.status, body);
    if (missingModel) return missingModel;
    if (endpoint === 'chat.completions' && options.contextLimit?.(response.status, body)) {
      return new SourceError('refused', `${source} rejected prompt exceeding its context limit`, undefined, undefined, {
        httpStatus: response.status,
        ...requestLabels,
        failureReason: response.status === 413 ? 'request_size' : 'request_context'
      });
    }
    if (options.handleUpstreamBusy && endpoint === 'chat.completions' && response.status === 503) {
      const delay = upstreamBusyDelay(response.headers, body, now);
      if (delay !== undefined) {
        return rateLimit(new SourceError('quota', `${source} upstream is busy`, delay, undefined, {
          httpStatus: response.status, ...requestLabels
        }));
      }
    }
    accountBanned = hasAccountBanSignal(body, response.status);
    accountNoCredit = hasAccountNoCreditSignal(body, response.status);
    consentRequired = hasProviderConsentRequirement(body);
    if (response.status === 402 || response.status === 429) {
      retry ??= quotaBodyDelay(body, now) ?? options.extraRetryDelay?.(response.status, body);
    }
  } else {
    cancelUnconsumedBody();
  }
  const failure = classifyHttpFailure({
    source,
    status: response.status,
    accountBanned,
    accountNoCredit,
    consentRequired,
    ...(retry === undefined ? {} : { retryAfter: retry }),
    ...(options.paymentAsRefusal ? { paymentAsRefusal: true } : {}),
    httpMethod,
    endpointLabel: endpoint
  });
  if (options.bareRateLimit && response.status === 429 && retry === undefined) rateLimit(failure);
  if (response.status === 429 && endpoint === 'chat.completions' && options.sharedQuotaKey) {
    const retryAt = sharedQuotaRetryAt(response.headers, quotaBody, now);
    if (retryAt !== undefined) failure.sharedQuota = { key: options.sharedQuotaKey, retryAt };
  }
  return options.grant ? attachCredentialFingerprint(failure, options.grant) : failure;
}

function providerFinish(reply: Completion, finish: unknown) {
  const raw = finishReasons.find(reason => reason === finish);
  return raw === 'stop' && reply.calls?.length ? 'tool_calls' : raw;
}

function finishStream(reply: Completion, decode: HttpCompletionDecode): Completion {
  if (decode.servedModel) { reply.servedModel = decode.servedModel; reply.free = true; }
  if (reply.finishReason !== 'length' && decode.preserveFinish) {
    const ended = endingOf(reply);
    const finishReason = providerFinish(reply, ended?.providerFinish) ?? providerFinish(reply, ended?.finish);
    if (finishReason) reply.finishReason = finishReason;
  }
  return decode.finish ? decode.finish(reply) : reply;
}

function decodeJson(body: Record<string, unknown>, response: Response, source: string, decode: HttpCompletionDecode): Completion {
  const mismatch = () => decode.expectedModel !== undefined && body.model !== decode.expectedModel
    || decode.verifyModel !== undefined && !decode.verifyModel(body.model, response);
  if (decode.modelMismatch && mismatch()) throw decode.modelMismatch();
  if (body.error && hasPromptPolicySignal(body.error)) throw new PromptPolicyRefusal(`${source} refused the prompt`);
  if (!decode.modelMismatch && mismatch()) throw new SourceError('upstream', `${source} ${decode.mismatchMessage ?? 'returned unexpected model'}`);
  observeServedModel(body.model, 'response');
  const usage = object(body.usage);
  decode.body?.(body);
  decode.usage?.(usage, false);
  if (!Array.isArray(body.choices) || !body.choices.length) throw new Error('Missing choices');
  const choice = object(body.choices[0]), message = object(choice.message);
  const refused = Boolean(message.refusal || choice.finish_reason === 'content_filter');
  if ((decode.strictJsonFinish || decode.singleChoice && !refused) && body.choices.length !== 1) {
    throw new Error('Unexpected choice count');
  }
  if (refused) throw new PromptPolicyRefusal(`${source} refused the request`);
  if (decode.requireStringContent && message.content !== undefined && message.content !== null && typeof message.content !== 'string') {
    throw new Error('Invalid completion content');
  }
  if (decode.requireMessage && message !== choice.message) throw new Error('Missing message');
  if (decode.classifyQuotaNotice !== false && classifyCompletionQuotaNotice(message.content) === 'quota') throw completionQuotaError(response.status);
  const reply = decodeOpenAiChoice(choice, message, usage, {
    ...decode,
    decodeCalls(rawCalls) {
      if (decode.strictJsonFinish && !['stop', 'tool_calls'].includes(String(choice.finish_reason))) throw new Error('Unexpected completion finish');
      if (rawCalls !== undefined && !validToolCalls(rawCalls, decode.toolCalls)) {
        throw new SourceError('upstream', `${source} returned an invalid completion`, undefined, undefined, {
          ...labels, httpStatus: response.status, failureReason: 'response_tools'
        });
      }
      return rawCalls ?? [];
    }
  });
  if (reply.finishReason === 'length') return reply;
  const finishReason = decode.preserveFinish ? providerFinish(reply, choice.finish_reason) : undefined;
  if (finishReason) reply.finishReason = finishReason;
  return decode.finish ? decode.finish(reply) : reply;
}

export function decodeOpenAiChoice(
  choice: Record<string, unknown>,
  message: Record<string, unknown>,
  usage: Record<string, unknown>,
  options: Pick<HttpCompletionDecode, 'requireText' | 'rejectEmptyToolFinish' | 'servedModel'> & {
    decodeCalls: (rawCalls: unknown) => ToolCall[];
    emptyError?: () => Error;
  }
): Completion {
  const reasoning = extractReasoningText(message);
  const stamp = options.servedModel ? { servedModel: options.servedModel, free: true } : {};
  if (lengthLimited(choice.finish_reason)) {
    return truncatedCompletion(message.content, usage, choice.finish_reason, { ...stamp, ...(reasoning ? { reasoning } : {}) });
  }
  const calls = options.decodeCalls(message.tool_calls ?? undefined);
  const content = message.content;
  if ((typeof content !== 'string' || options.requireText && !content) && !calls.length
    && (options.rejectEmptyToolFinish || !claimsToolCallFinish(choice.finish_reason))) {
    throw options.emptyError?.() ?? new Error('Empty completion');
  }
  const inputTokens = count(usage.prompt_tokens) ? usage.prompt_tokens : undefined;
  const outputTokens = count(usage.completion_tokens) ? usage.completion_tokens : undefined;
  const cachedInputTokens = extractCachedInputTokens(usage, inputTokens);
  const reply: Completion = {
    ...stamp,
    text: typeof content === 'string' ? content : '',
    ...(reasoning ? { reasoning } : {}),
    ...(calls.length ? { calls } : {}),
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens })
  };
  return withEnding(reply, completionEnding(choice.finish_reason, usage, calls.length > 0));
}

// Some providers verify balances or rotate models between dispatch and decoding.
export function dispatchOpenAiCompletion(spec: Pick<OpenAiHttpCompletion,
  'source' | 'url' | 'fetcher' | 'grant' | 'credentialVersion' | 'sharedQuotaKey' | 'headers' | 'body' | 'stream' | 'dispatch' | 'beforeDispatch'
>, signal: AbortSignal) {
  signal.throwIfAborted();
  if (spec.dispatch) observeAttemptDispatch(spec.dispatch);
  spec.beforeDispatch?.();
  const version = spec.credentialVersion === false ? undefined
    : spec.credentialVersion ?? (spec.grant ? credentialFingerprint(spec.grant) : undefined);
  if (version) recordVerifiedCredential(spec.source, version);
  if (spec.sharedQuotaKey) noteCapacityDispatch(spec.sharedQuotaKey);
  return diagnosticFetch(spec.fetcher, spec.source, 'chat.completions', spec.stream)(spec.url, {
    method: 'POST', redirect: 'error', signal, headers: spec.headers, body: spec.body
  });
}

export async function executeOpenAiHttpCompletion(spec: OpenAiHttpCompletion, caller: AbortSignal, shutdown: AbortSignal, progress?: () => void, preflightDeadline?: ActivityTimeout): Promise<Completion> {
  const { source, decode, retire } = spec;
  const probe = spec.errors === 'probe';
  const closed = () => new SourceError('cancelled', spec.closedMessage);
  const stopped = () => {
    caller.throwIfAborted();
    if (retire?.aborted) throw retire.reason;
    if (shutdown.aborted) throw closed();
  };
  stopped();
  const deadline = preflightDeadline ?? createActivityTimeout(caller, retire ? AbortSignal.any([shutdown, retire]) : shutdown, spec.timeoutMs);
  const signal = deadline.signal;
  let streamingResponse = false;
  // Cancellation and timeout outrank whatever error the aborted work raised.
  const interrupted = () => {
    stopped();
    if (!signal.aborted) return;
    if (streamingResponse) {
      throw new SourceError('timeout', `${source} stream timed out`, undefined, undefined, { ...labels, httpStatus: 200, failureReason: 'deadline' });
    }
    if (probe) throw new SourceError('timeout', `${source} endpoint is unavailable`);
    throw new SourceError('timeout', `${source} response timed out`, undefined, undefined, { ...labels, failureReason: 'deadline' });
  };
  try {
    let response: Response;
    try {
      // The credential can change after routing checks the current quota hold.
      if (spec.sharedQuotaKey) {
        signal.throwIfAborted();
        const check = checkCapacityDispatch(spec.sharedQuotaKey);
        if (check) await abortable(check, signal);
      }
      response = await abortable(dispatchOpenAiCompletion(spec, signal), signal);
    } catch (error) {
      stopped();
      if (!probe) {
        interrupted();
        if (error instanceof SourceError) throw error;
      }
      const networkCode = extractNetworkCode(error), errorName = extractErrorName(error);
      throw new SourceError(signal.aborted ? 'timeout' : 'upstream', spec.unavailableMessage ?? `${source} endpoint is unavailable`, undefined, undefined, {
        ...labels, ...(networkCode ? { networkCode } : {}), ...(errorName ? { errorName } : {})
      });
    }

    let completionFailure: FailureReason | undefined;
    let completionStreamCause: StreamCause;
    try {
      if (!response.ok) {
        spec.onHttpFailure?.(response.status);
        throw await (spec.failure ?? (failed => openAiHttpFailure(failed, source, {
          grant: spec.grant, parseQuotaDelay: spec.parseQuotaDelay, sharedQuotaKey: spec.sharedQuotaKey
        })))(response);
      }
      await spec.acceptResponse?.(response);
      const eventStream = response.headers.get('content-type')?.toLowerCase().includes('text/event-stream') === true;
      if (spec.readsStream ? spec.readsStream(eventStream) : eventStream) {
        streamingResponse = true;
        deadline.touch();
        const verifyModel = decode.verifyModel;
        const usage = decode.usage;
        const textHandler = decode.onStreamText ?? (decode.clientStream ? emitStreamText : undefined);
        const reasoningHandler = decode.onStreamReasoning ?? (decode.clientStream ? emitStreamReasoning : undefined);
        const reply = await readOpenAiStream(response, decode.expectedModel, signal, {
          ...decode.stream,
          ...(spec.beforeEvent ? { beforeEvent: spec.beforeEvent } : {}),
          ...(verifyModel ? { verifyModel: model => verifyModel(model, response) } : {}),
          progress: () => { deadline.touch(); progress?.(); },
          ...(textHandler ? { text: textHandler } : {}),
          ...(reasoningHandler ? { reasoning: reasoningHandler } : {}),
          failure: (reason, streamCause) => { completionFailure = reason; completionStreamCause = streamCause; },
          cleanup: () => {
            if (probe) return;
            recordTransport({ source, outcome: 'failed', ...labels, httpStatus: response.status, failureReason: 'stream_cleanup' });
          },
          ...(decode.event ? { event: decode.event } : {}),
          ...(usage ? { result: value => usage(value, true) } : {})
        });
        signal.throwIfAborted();
        return finishStream(reply, decode);
      }
      const body = await readBoundedJson(response, signal, decode.jsonLimit ?? COMPLETION_MAX_BYTES);
      signal.throwIfAborted();
      await decode.beforeValidate?.(body, response);
      signal.throwIfAborted();
      return decode.json ? decode.json(body, response) : decodeJson(body, response, source, decode);
    } catch (error) {
      interrupted();
      let failure: unknown = error;
      if (!(error instanceof SourceError)) {
        const oversized = !probe && error instanceof ResponseTooLarge;
        const badJson = !probe && error instanceof SyntaxError;
        const reason = completionFailure ?? (oversized ? 'response_body' : badJson ? 'response_json' : undefined);
        const streamCause = probe ? undefined : completionStreamCause;
        const networkCode = probe ? undefined : extractNetworkCode(error);
        const message = oversized && decode.json
          ? `${source} response exceeded the supported size`
          : `${source} returned ${streamCause === 'error_event' ? 'an upstream stream error' : 'an invalid completion'}`;
        const invalid = new SourceError('upstream', message, undefined, undefined, !probe && (reason || streamCause || networkCode) ? {
          ...(reason ? { failureReason: reason } : {}),
          ...(streamCause ? { streamCause } : {}),
          ...(networkCode ? { networkCode } : {}),
          ...((oversized || badJson || streamingResponse && streamCause === 'error_event') ? { httpStatus: response.status } : {}),
          ...labels
        } : undefined);
        if (streamCause === 'error_event') {
          invalid.failureCause = 'transient';
          if (!hasEmittedStreamText()) invalid.replay = 'safe';
        }
        failure = invalid;
      } else if (spec.recover) {
        failure = await spec.recover(error, signal).catch((recoverError: unknown) => recoverError);
        interrupted();
      }
      throw failure;
    }
  } finally {
    if (!preflightDeadline) deadline.clear();
  }
}

export interface OpenAiChatBodyOptions {
  model: string;
  messages: ModelRequest['messages'];
  tools?: readonly Tool[] | undefined;
  toolChoice?: unknown;
  stream: boolean;
  includeStreamUsage?: boolean | undefined;
  maxTokens?: number | undefined;
  reasoning?: UpstreamReasoningCapabilities | undefined;
  effort?: ReturnType<typeof effectiveReasoningEffort> | undefined;
  extraBody?: Record<string, unknown> | undefined;
}

export function buildOpenAiChatBody(options: OpenAiChatBodyOptions): string {
  return JSON.stringify({
    model: options.model,
    messages: options.messages,
    tools: options.tools?.length ? options.tools : undefined,
    ...(options.toolChoice ? { tool_choice: options.toolChoice } : {}),
    stream: options.stream,
    ...(options.stream && options.includeStreamUsage !== false ? { stream_options: { include_usage: true } } : {}),
    ...(options.maxTokens !== undefined ? { max_tokens: options.maxTokens } : {}),
    ...upstreamReasoningParams(options.reasoning, options.effort),
    ...options.extraBody
  });
}

// The request FreeApi and DeclarativeApi's compatible mode send: one model,
// native function tools, SSE when allowed, and a clamped max_tokens.
export function compatibleHttpCompletion(options: {
  source: string;
  grant: HttpCredential;
  credentialVersion?: string | false | undefined;
  path: string;
  model: string;
  request: ModelRequest;
  limits?: ModelTokenLimits | undefined;
  reasoning?: UpstreamReasoningCapabilities | undefined;
  namedToolChoiceAsRequired?: boolean | undefined;
  allowStream: boolean;
  fetcher: typeof fetch;
  timeoutMs: number;
  closedMessage: string;
  errors: OpenAiHttpCompletion['errors'];
  onHttpFailure?: ((status: number) => void) | undefined;
  jsonLimit: number;
  extraBody?: Record<string, unknown> | undefined;
  expectedModel?: string | undefined;
  verifyModel?: ((model: unknown, response: Response) => boolean) | undefined;
  modelMismatch?: (() => Error) | undefined;
  mismatchMessage?: string | undefined;
  verifyUsage?: ((usage: Record<string, unknown>) => boolean) | undefined;
  parseQuotaDelay?: OpenAiHttpCompletion['parseQuotaDelay'] | undefined;
  preserveFinish?: boolean | undefined;
  emitClientStream?: boolean | undefined;
}): OpenAiHttpCompletion {
  const { source, request, allowStream, verifyUsage } = options;
  const messages = options.reasoning?.history ? request.messages : stripReasoningHistory(request.messages);
  const { tools, toolChoice } = upstreamToolSelection(request, options.namedToolChoiceAsRequired);
  const maxTokens = clampMaxTokens({ messages, tools, maxTokens: request.maxTokens }, options.limits);
  const checkUsage = (usage: unknown) => {
    if (verifyUsage && !verifyUsage(object(usage))) {
      throw new SourceError('upstream', `${source} returned unverified usage`, undefined, undefined, { failureReason: 'completion_billing', ...labels });
    }
  };
  return {
    source,
    url: `${options.grant.base_url}${options.path}`,
    fetcher: options.fetcher,
    grant: options.grant,
    ...(options.credentialVersion !== undefined ? { credentialVersion: options.credentialVersion } : {}),
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${options.grant.token}` },
    body: buildOpenAiChatBody({
      model: options.model,
      messages,
      tools,
      toolChoice,
      stream: allowStream,
      maxTokens,
      reasoning: options.reasoning,
      effort: effectiveReasoningEffort(request),
      extraBody: options.extraBody
    }),
    stream: allowStream,
    dispatch: { model: options.model, account: 'configured', maxOutputTokens: maxTokens },
    timeoutMs: options.timeoutMs,
    closedMessage: options.closedMessage,
    errors: options.errors,
    onHttpFailure: options.onHttpFailure,
    ...(options.parseQuotaDelay ? { parseQuotaDelay: options.parseQuotaDelay } : {}),
    decode: {
      ...(options.expectedModel !== undefined ? { expectedModel: options.expectedModel } : {}),
      ...(options.verifyModel ? { verifyModel: options.verifyModel } : {}),
      ...(options.modelMismatch ? { modelMismatch: options.modelMismatch } : {}),
      ...(options.mismatchMessage ? { mismatchMessage: options.mismatchMessage } : {}),
      ...(verifyUsage ? {
        event: record => { if (record.usage != null) checkUsage(record.usage); },
        usage: checkUsage
      } : {}),
      requireMessage: true,
      jsonLimit: options.jsonLimit,
      preserveFinish: options.preserveFinish === true,
      toolCalls: 'shape',
      stream: { strictToolArgs: false, allowAnyFinishReason: true },
      clientStream: request.stream && options.emitClientStream !== false
    }
  };
}
