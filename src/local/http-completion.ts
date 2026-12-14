// One request, timeout, error-classification and response-decoding lifecycle
// for OpenAI-compatible chat completions. FreeApi and both DeclarativeApi
// modes (compatible and promotional) describe their differences as a policy
// and run the same steps here.
import { emitStreamReasoning, emitStreamText, hasEmittedStreamText, recordVerifiedCredential } from './attempt-context.js';
import { attachCredentialFingerprint } from './dead-key.js';
import { credentialFingerprint } from './vault.js';
import { diagnosticFetch, extractErrorName, extractNetworkCode, observeAttemptDispatch, observeServedModel, recordTransport } from './diagnostic-types.js';
import type { SafeDiagnosticMetadata } from './diagnostic-types.js';
import { createActivityTimeout, readBoundedJson, readBoundedText } from './http-transport.js';
import { readPromotionalStream } from './promotional-api.js';
import { classifyCompletionQuotaNotice, classifyHttpFailure, completionQuotaError, hasAccountBanSignal, hasAccountNoCreditSignal, hasPromptPolicySignal, hasProviderConsentRequirement, PromptPolicyRefusal } from './provider-error.js';
import { httpRetryDelay, quotaBodyDelay, readQuotaError } from './quota-timing.js';
import {
  claimsToolCallFinish, clampMaxTokens, completionEnding, effectiveReasoningEffort, endingOf, extractCachedInputTokens, extractReasoningText,
  lengthLimited, SourceError, stripReasoningHistory, truncatedCompletion, upstreamReasoningParams, upstreamToolSelection, withEnding
} from './source-contract.js';
import type { Completion, ModelRequest, ModelTokenLimits, ToolCall, UpstreamReasoningCapabilities } from './source-contract.js';

export const COMPLETION_MAX_BYTES = 4 * 1024 * 1024;

type FailureReason = NonNullable<SafeDiagnosticMetadata['failureReason']>;
type StreamCause = SafeDiagnosticMetadata['streamCause'];
type StreamObserver = NonNullable<Parameters<typeof readPromotionalStream>[3]>;
export interface HttpCredential { base_url: string; token: string }

const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const finishReasons = ['stop', 'length', 'tool_calls', 'content_filter', 'function_call'] as const satisfies readonly Completion['finishReason'][];
const labels = { transport: 'http', httpMethod: 'POST', endpointLabel: 'chat.completions' } as const;

// 'strict' also requires object arguments, 'unique' distinct non-empty ids, and
// 'shape' only the call structure (duplicate ids are left to tool validation).
export function validToolCalls(value: unknown, check: 'strict' | 'unique' | 'shape' = 'strict'): value is ToolCall[] {
  if (!Array.isArray(value) || check !== 'shape' && value.length > 128) return false;
  const ids = new Set<string>();
  return value.every(item => {
    const call = object(item), fn = object(call.function);
    if (typeof call.id !== 'string' || call.type !== 'function' || typeof fn.name !== 'string' || typeof fn.arguments !== 'string') return false;
    if (check === 'shape') return true;
    if (!call.id || ids.has(call.id) || !fn.name) return false;
    ids.add(call.id);
    if (check === 'unique') return true;
    try {
      const parsed: unknown = JSON.parse(fn.arguments);
      return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed);
    } catch { return false; }
  });
}

export interface HttpCompletionDecode {
  // Exact model the reply must name. A verifyModel check replaces it for streams.
  expectedModel?: string;
  verifyModel?: (model: unknown, response: Response) => boolean;
  // The error for a JSON reply that names the wrong model. When set, the model
  // is checked first, before a policy error in the body is read.
  modelMismatch?: () => Error;
  // The message for a wrong model when modelMismatch is not set.
  mismatchMessage?: string;
  // Marks the reply as served free by this model.
  servedModel?: string;
  // Receives every SSE event.
  event?: (record: Record<string, unknown>) => void;
  // Receives the JSON body.
  body?: (record: Record<string, unknown>) => void;
  // Receives the final usage object.
  usage?: (usage: Record<string, unknown>, stream: boolean) => void;
  // Report the provider's finish reason on the completion.
  preserveFinish?: boolean;
  // JSON replies must carry exactly one choice that ends with stop or tool_calls.
  strictJsonFinish?: boolean;
  // How strictly JSON tool calls are checked (see validToolCalls).
  toolCalls?: 'strict' | 'unique' | 'shape';
  // A JSON reply without tool calls must have non-empty text.
  requireText?: boolean;
  // A JSON choice must carry a message object, even with a tool_calls finish.
  requireMessage?: boolean;
  // Byte cap for a JSON reply. 'unbounded' reads the whole body.
  jsonLimit?: number | 'unbounded';
  stream?: Pick<StreamObserver, 'strictToolArgs' | 'allowAnyFinishReason' | 'allowEmptyFinishReason' | 'allowPostDoneMetadata' | 'maxReasoningOnlyMs' | 'quotaDelay'>;
  // Forward text and reasoning deltas to the client stream.
  clientStream?: boolean;
  // Last check on a complete reply (not applied to a truncated JSON reply).
  finish?: (reply: Completion) => Completion;
}

export interface OpenAiHttpCompletion {
  source: string;
  url: string;
  fetcher: typeof fetch;
  grant: HttpCredential;
  headers: Record<string, string>;
  body: string;
  // Whether the request asked for SSE.
  stream: boolean;
  dispatch: { model: string; account: 'configured' | 'vaulted'; maxOutputTokens?: number | undefined };
  timeoutMs: number;
  closedMessage: string;
  // 'route' is the DeclarativeApi contract. 'probe' keeps the standalone
  // FreeApi messages: every dispatch failure is an unavailable endpoint, a
  // response timeout has no diagnostics, and other failures are a plain
  // invalid completion.
  errors: 'route' | 'probe';
  // Aborting this stops the attempt and rethrows its reason.
  retire?: AbortSignal;
  // Runs before each SSE event is processed. It may abort `retire`.
  beforeEvent?: () => void;
  // Gets each upstream failure with the attempt's signal and returns the
  // error to report. Cancellation still wins after it settles.
  recover?: (error: SourceError, signal: AbortSignal) => Promise<Error>;
  // Runs right before the request is sent. Throwing stops the request.
  beforeDispatch?: () => void;
  // Builds the error for a non-2xx reply. Defaults to openAiHttpFailure.
  failure?: (response: Response) => Promise<Error>;
  parseQuotaDelay?: (response: Response, headerRetry: number | undefined) => Promise<number | undefined>;
  // Checks response headers before the body is read. Throwing rejects the reply.
  acceptResponse?: (response: Response) => Promise<void> | void;
  // Chooses the SSE reader. Defaults to the response content type.
  readsStream?: (eventStream: boolean) => boolean;
  decode: HttpCompletionDecode;
}

// The shared classification for a non-2xx chat completion.
export async function openAiHttpFailure(response: Response, source: string, grant: HttpCredential,
  parseQuotaDelay?: OpenAiHttpCompletion['parseQuotaDelay']): Promise<Error> {
  let retry = httpRetryDelay(response.headers, response.status);
  let accountBanned = false, accountNoCredit = false, consentRequired = false;
  if (response.status === 429 && parseQuotaDelay) {
    retry = await parseQuotaDelay(response, retry);
  } else if (response.status >= 400 && response.status < 500) {
    const body = await readQuotaError(response);
    accountBanned = hasAccountBanSignal(body, response.status);
    accountNoCredit = hasAccountNoCreditSignal(body, response.status);
    consentRequired = hasProviderConsentRequirement(body);
    if (hasPromptPolicySignal(body)) {
      return new PromptPolicyRefusal(`${source} refused the prompt`, { httpStatus: response.status, ...labels, failureReason: 'refusal' });
    }
    if (response.status === 402 || response.status === 429) retry ??= quotaBodyDelay(body);
  } else await response.body?.cancel();
  return attachCredentialFingerprint(classifyHttpFailure({
    source, status: response.status, accountBanned, accountNoCredit, consentRequired,
    ...(retry === undefined ? {} : { retryAfter: retry }),
    httpMethod: 'POST', endpointLabel: 'chat.completions'
  }), grant);
}

function providerFinish(reply: Completion, finish: unknown) {
  const raw = finishReasons.find(reason => reason === finish);
  return raw === 'stop' && reply.calls?.length ? 'tool_calls' : raw;
}

function finishStream(reply: Completion, decode: HttpCompletionDecode): Completion {
  if (decode.servedModel) { reply.servedModel = decode.servedModel; reply.free = true; }
  if (reply.finishReason !== 'length') {
    if (reply.calls !== undefined && !validToolCalls(reply.calls, 'shape')) throw new Error('Invalid completion');
    if (decode.preserveFinish) {
      const ended = endingOf(reply);
      const finishReason = providerFinish(reply, ended?.providerFinish) ?? providerFinish(reply, ended?.finish);
      if (finishReason) reply.finishReason = finishReason;
    }
  }
  return decode.finish ? decode.finish(reply) : reply;
}

function decodeJson(body: Record<string, unknown>, response: Response, source: string, decode: HttpCompletionDecode): Completion {
  const mismatch = () => decode.expectedModel !== undefined && body.model !== decode.expectedModel
    || decode.verifyModel !== undefined && !decode.verifyModel(body.model, response);
  if (decode.modelMismatch && mismatch()) throw decode.modelMismatch();
  if (body.error && hasPromptPolicySignal(body.error)) throw new PromptPolicyRefusal(`${source} refused the prompt`);
  if (!decode.modelMismatch && mismatch()) throw new SourceError('upstream', `${source} ${decode.mismatchMessage ?? 'returned unexpected model'}`);
  observeServedModel(body.model);
  const usage = object(body.usage);
  decode.body?.(body);
  decode.usage?.(usage, false);
  if (!Array.isArray(body.choices) || !body.choices.length) throw new Error('Missing choices');
  if (decode.strictJsonFinish && body.choices.length !== 1) throw new Error('Unexpected choice count');
  const choice = object(body.choices[0]), message = object(choice.message);
  if (message.refusal || choice.finish_reason === 'content_filter') throw new PromptPolicyRefusal(`${source} refused the request`);
  if (decode.requireMessage && message !== choice.message) throw new Error('Missing message');
  if (classifyCompletionQuotaNotice(message.content) === 'quota') throw completionQuotaError(response.status);
  const reasoning = extractReasoningText(message);
  const stamp = decode.servedModel ? { servedModel: decode.servedModel, free: true } : {};
  if (lengthLimited(choice.finish_reason)) {
    return truncatedCompletion(message.content, usage, choice.finish_reason, { ...stamp, ...(reasoning ? { reasoning } : {}) });
  }
  if (decode.strictJsonFinish && !['stop', 'tool_calls'].includes(String(choice.finish_reason))) throw new Error('Unexpected completion finish');
  const rawCalls = message.tool_calls ?? undefined;
  if (rawCalls !== undefined && !validToolCalls(rawCalls, decode.toolCalls)) throw new Error('Invalid completion');
  const calls = rawCalls ?? [];
  const content = message.content;
  if ((typeof content !== 'string' || decode.requireText && !content) && !calls.length && !claimsToolCallFinish(choice.finish_reason)) {
    throw new Error('Empty completion');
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
  const finishReason = decode.preserveFinish ? providerFinish(reply, choice.finish_reason) : undefined;
  if (finishReason) reply.finishReason = finishReason;
  withEnding(reply, completionEnding(choice.finish_reason, usage, calls.length > 0));
  return decode.finish ? decode.finish(reply) : reply;
}

async function readJson(response: Response, signal: AbortSignal, limit: HttpCompletionDecode['jsonLimit']) {
  if (limit !== 'unbounded') return readBoundedJson(response, signal, limit ?? COMPLETION_MAX_BYTES);
  // No size cap, but the read still stops when the attempt is cancelled.
  // Like Response.json(), skip one leading UTF-8 byte order mark.
  return object(JSON.parse((await readBoundedText(response, signal, Infinity)).replace(/^\uFEFF/u, '')));
}

export async function executeOpenAiHttpCompletion(spec: OpenAiHttpCompletion, caller: AbortSignal, shutdown: AbortSignal, progress?: () => void): Promise<Completion> {
  const { source, decode, retire } = spec;
  const probe = spec.errors === 'probe';
  const closed = () => new SourceError('cancelled', spec.closedMessage);
  const stopped = () => {
    caller.throwIfAborted();
    if (retire?.aborted) throw retire.reason;
    if (shutdown.aborted) throw closed();
  };
  stopped();
  const deadline = createActivityTimeout(caller, retire ? AbortSignal.any([shutdown, retire]) : shutdown, spec.timeoutMs);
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
      observeAttemptDispatch(spec.dispatch);
      spec.beforeDispatch?.();
      if (spec.grant) recordVerifiedCredential(source, credentialFingerprint(spec.grant));
      response = await diagnosticFetch(spec.fetcher, source, 'chat.completions', spec.stream)(spec.url, {
        method: 'POST', redirect: 'error', signal, headers: spec.headers, body: spec.body
      });
    } catch (error) {
      stopped();
      if (!probe) {
        interrupted();
        if (error instanceof SourceError) throw error;
      }
      const networkCode = extractNetworkCode(error), errorName = extractErrorName(error);
      throw new SourceError(signal.aborted ? 'timeout' : 'upstream', `${source} endpoint is unavailable`, undefined, undefined, {
        ...labels, ...(networkCode ? { networkCode } : {}), ...(errorName ? { errorName } : {})
      });
    }

    let completionFailure: FailureReason | undefined;
    let completionStreamCause: StreamCause;
    try {
      if (!response.ok) throw await (spec.failure ?? (failed => openAiHttpFailure(failed, source, spec.grant, spec.parseQuotaDelay)))(response);
      await spec.acceptResponse?.(response);
      const eventStream = response.headers.get('content-type')?.toLowerCase().includes('text/event-stream') === true;
      if (spec.readsStream ? spec.readsStream(eventStream) : eventStream) {
        streamingResponse = true;
        deadline.touch();
        const verifyModel = decode.verifyModel;
        const usage = decode.usage;
        const reply = await readPromotionalStream(response, decode.expectedModel, signal, {
          ...decode.stream,
          ...(spec.beforeEvent ? { beforeEvent: spec.beforeEvent } : {}),
          ...(verifyModel ? { verifyModel: model => verifyModel(model, response) } : {}),
          progress: () => { deadline.touch(); progress?.(); },
          ...(decode.clientStream ? { text: emitStreamText, reasoning: emitStreamReasoning } : {}),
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
      const body = await readJson(response, signal, decode.jsonLimit);
      signal.throwIfAborted();
      return decodeJson(body, response, source, decode);
    } catch (error) {
      interrupted();
      let failure: unknown = error;
      if (!(error instanceof SourceError)) {
        const reason = completionFailure;
        const streamCause = probe ? undefined : completionStreamCause;
        const networkCode = probe ? undefined : extractNetworkCode(error);
        const description = streamCause === 'error_event' ? 'an upstream stream error' : 'an invalid completion';
        const invalid = new SourceError('upstream', `${source} returned ${description}`, undefined, undefined, !probe && (reason || streamCause || networkCode) ? {
          ...(reason ? { failureReason: reason } : {}),
          ...(streamCause ? { streamCause } : {}),
          ...(networkCode ? { networkCode } : {}),
          ...(streamingResponse && streamCause === 'error_event' ? { httpStatus: 200 } : {}),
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
    deadline.clear();
  }
}

// The request FreeApi and DeclarativeApi's compatible mode send: one model,
// native function tools, SSE when allowed, and a clamped max_tokens.
export function compatibleHttpCompletion(options: {
  source: string;
  grant: HttpCredential;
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
  jsonLimit: number | 'unbounded';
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
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${options.grant.token}` },
    body: JSON.stringify({
      model: options.model, messages,
      tools: tools.length ? tools : undefined,
      ...(toolChoice ? { tool_choice: toolChoice } : {}),
      stream: allowStream,
      ...(allowStream ? { stream_options: { include_usage: true } } : {}),
      max_tokens: maxTokens,
      ...upstreamReasoningParams(options.reasoning, effectiveReasoningEffort(request))
    }),
    stream: allowStream,
    dispatch: { model: options.model, account: 'configured', maxOutputTokens: maxTokens },
    timeoutMs: options.timeoutMs,
    closedMessage: options.closedMessage,
    errors: options.errors,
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
