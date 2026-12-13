import { providerLiveness } from './provider-liveness.js';
import { observeServedModel } from './diagnostic-types.js';
import { classifyCompletionQuotaNotice, completionQuotaError, hasPromptPolicySignal, PromptPolicyRefusal } from './provider-error.js';
import type { SafeDiagnosticMetadata } from './diagnostic-types.js';
import { claimsToolCallFinish, completionEnding, extractCachedInputTokens, withEnding, lengthLimited, rateLimit, truncatedCompletion, SourceError } from './source-contract.js';
import { httpRetryDelay, quotaBodyDelay, upstreamBusyDelay } from './quota-timing.js';
import type { Completion, ToolCall } from './source-contract.js';

const isPlainObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const object = (value: unknown): Record<string, unknown> => isPlainObject(value) ? value : {};
const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

type FailureReason = NonNullable<SafeDiagnosticMetadata['failureReason']>;
type StreamCause = NonNullable<SafeDiagnosticMetadata['streamCause']>;

const ACCEPTED_STREAM_FINISH_REASONS = new Set([
  'stop', 'end_turn', 'stop_sequence', 'eos', 'eos_token',
  'tool_calls', 'tool-calls', 'tool_use', 'function_call',
  'length', 'max_tokens', 'max_output_tokens', 'model_context_window_exceeded'
]);
const ABORTED_STREAM_FINISH_REASONS = new Set(['error', 'cancelled', 'canceled']);
const REFUSAL_STREAM_FINISH_REASONS = new Set(['content_filter', 'content-filter', 'refusal']);
const POST_DONE_METADATA_KEYS = new Set([
  'id', 'object', 'created', 'model', 'system_fingerprint', 'service_tier', 'choices', 'usage'
]);

function hasStreamError(value: unknown): boolean {
  if (value === undefined || value === null || value === false || value === '') return false;
  if (isPlainObject(value)) return Object.keys(value).length > 0;
  return true;
}

function isStreamQuotaError(err: Record<string, unknown>): boolean {
  const { code, type, status, http_status } = err;
  if (code === 429 || code === '429' || status === 429 || status === '429' || http_status === 429 || http_status === '429') return true;
  if (typeof code === 'string' && /^(?:rate_limit_exceeded|rate_limited|daily_quota_exceeded|daily_usage_exceeded|session_limit_reached|free_quota_daily|insufficient_quota|quota_exceeded|tokens_exceeded)$/i.test(code.trim())) return true;
  if (typeof type === 'string' && /^(?:rate_limit_error|rate_limit_exceeded|quota_exceeded|insufficient_quota|tokens_exceeded)$/i.test(type.trim())) return true;
  return false;
}

function isRecognizedPostDoneMetadata(chunk: Record<string, unknown>): chunk is Record<string, unknown> & { usage: Record<string, unknown> } {
  if (!isPlainObject(chunk.usage) || Object.keys(chunk.usage).length === 0) return false;
  if (chunk.choices !== undefined && chunk.choices !== null && !(Array.isArray(chunk.choices) && chunk.choices.length === 0)) return false;
  return Object.keys(chunk).every(key => POST_DONE_METADATA_KEYS.has(key));
}

function extractDataLines(raw: string): string[] {
  return raw.replace(/^\uFEFF/, '').split('\n')
    .map(line => line.endsWith('\r') ? line.slice(0, -1) : line)
    .filter(line => line.startsWith('data:'))
    .map(line => line.slice(5).trimStart());
}

function validCalls(value: unknown): value is ToolCall[] {
  return Array.isArray(value) && value.every(call => call && typeof call.id === 'string' && call.id.length > 0 && call.type === 'function'
    && typeof call.function?.name === 'string' && call.function.name.length > 0 && typeof call.function.arguments === 'string' && validArguments(call.function.arguments));
}
function validArguments(value: string): boolean {
  try { const parsed: unknown = JSON.parse(value); return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed); } catch { return false; }
}
function completion(text: string, reasoning: string, calls: ToolCall[], usage: Record<string, unknown>, finish?: unknown): Completion {
  const inputTokens = count(usage.prompt_tokens), outputTokens = count(usage.completion_tokens);
  const cachedInputTokens = extractCachedInputTokens(usage, inputTokens);
  return withEnding({ text, ...(reasoning ? { reasoning } : {}), ...(calls.length ? { calls } : {}),
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }) },
    completionEnding(finish, usage, calls.length > 0));
}

export const MAX_REASONING_ONLY_MS = 60000;

// SSE is transport even when the harness requests a non-streamed completion.
// Bound memory, assemble indexed function fragments, require an explicit finish,
// and reject errors/truncated streams instead of passing partial output as success.
export async function readPromotionalStream(response: Response, model: string | undefined, signal: AbortSignal, observe?: { failure(reason: FailureReason, streamCause?: StreamCause): void; cleanup(): void; progress?: () => void; event?: (chunk: Record<string, unknown>) => void; result?: (usage: Record<string, unknown>) => void;
  // Optional: receives each parsed chunk, reasoning or text delta, custom model verification, provider-scoped SSE tolerances, reasoning-only cap, and raises the 4 MiB stream cap for a long reply.
  chunk?: (frame: Record<string, unknown>) => void; reasoning?: (delta: string) => void; text?: (delta: string) => void; verifyModel?: (model: unknown) => boolean; quotaDelay?: (error: Record<string, unknown>) => number | undefined; strictToolArgs?: boolean; allowAnyFinishReason?: boolean; allowEmptyFinishReason?: boolean; allowPostDoneMetadata?: boolean; maxBytes?: number; maxReasoningOnlyMs?: number; now?: () => number }): Promise<Completion> {
  // Observers receive fixed reason codes only. Preserve thrown values (even
  // non-Error values), cancellation priority and all existing acceptance rules.
  const tagged = (error: unknown, reason: FailureReason, streamCause?: StreamCause) => {
    try {
      if (streamCause) observe?.failure(reason, streamCause);
      else observe?.failure(reason);
    } catch { /* Observation cannot alter failure. */ }
    return error;
  };
  const invalid = (reason: FailureReason, message: string, streamCause?: StreamCause) => tagged(new Error(message), reason, streamCause);
  const observed = <T>(reason: FailureReason, work: () => T, streamCause?: StreamCause): T => {
    try { return work(); } catch (error) { throw tagged(error, reason, streamCause); }
  };
  if (!response.headers.get('content-type')?.toLowerCase().includes('text/event-stream') || !response.body) {
    throw invalid('stream_format', 'Expected SSE', 'expected_sse');
  }
  const liveness = providerLiveness();
  let accepted = false;
  const acceptLiveness = () => {
    if (!liveness || accepted || response.status !== 200) return;
    accepted = true;
    liveness.accept();
  };
  const markLivenessOutput = () => {
    if (!liveness) return;
    if (!accepted && response.status === 200) {
      accepted = true;
      liveness.accept();
    } else {
      liveness.activity();
    }
  };
  const checkModel = observe?.verifyModel ?? (model !== undefined ? (value: unknown) => value === model : undefined);
  const requireModel = checkModel !== undefined;
  const reader = observed('stream_read', () => response.body!.getReader()), decoder = new TextDecoder();
  const cleanupFailed = () => { try { observe?.cleanup(); } catch { /* Observation cannot change cleanup. */ } };
  let cancelOnce: Promise<void> | undefined;
  const cancelReader = () => (cancelOnce ??= reader.cancel().catch(cleanupFailed));
  let pending = '', text = '', reasoning = '', bufferedText = '', bufferedReasoning = '', size = 0, finished = false, done = false, seenModel = false;
  let checkingQuotaNotice = true;
  let usage: Record<string, unknown> = {};
  let truncated = false, finishReason: unknown;
  const calls = new Map<number, ToolCall>();
  const reasoningLimit = observe?.maxReasoningOnlyMs ?? MAX_REASONING_ONLY_MS;
  const clock = observe?.now ?? (() => performance.now());
  let hasVisibleOutput = false;
  let reasoningStartedAt: number | undefined;
  let reasoningTimer: NodeJS.Timeout | undefined;
  let reasoningTimedOut: SourceError | undefined;
  const clearReasoningTimer = () => {
    if (reasoningTimer !== undefined) {
      clearTimeout(reasoningTimer);
      reasoningTimer = undefined;
    }
  };
  const reasoningTimeoutError = () => {
    const error = new SourceError('timeout', `Stream emitted only reasoning for ${reasoningLimit / 1000} seconds without visible output or tool calls`, undefined, undefined, { failureReason: 'deadline' });
    error.replay = 'safe';
    return tagged(error, 'deadline') as SourceError;
  };
  const markVisibleOutput = () => {
    hasVisibleOutput = true;
    clearReasoningTimer();
  };
  const trackReasoningOnly = () => {
    if (liveness || hasVisibleOutput || finished) return;
    const at = clock();
    if (reasoningStartedAt === undefined) {
      reasoningStartedAt = at;
      if (Number.isFinite(reasoningLimit) && reasoningLimit > 0) {
        reasoningTimer = setTimeout(() => {
          reasoningTimer = undefined;
          if (hasVisibleOutput || done || finished) return;
          reasoningTimedOut = reasoningTimeoutError();
          void cancelReader();
        }, reasoningLimit);
      }
    }
    if (at - reasoningStartedAt >= reasoningLimit) {
      clearReasoningTimer();
      reasoningTimedOut = reasoningTimeoutError();
      throw reasoningTimedOut;
    }
  };
  const flushReasoning = (delta: string) => {
    if (!observe?.reasoning) return;
    if (!requireModel || seenModel) {
      if (bufferedReasoning) {
        const queued = bufferedReasoning;
        bufferedReasoning = '';
        try { observe.reasoning(queued); } catch { /* Observation cannot alter stream validation. */ }
      }
      if (delta) {
        try { observe.reasoning(delta); } catch { /* Observation cannot alter stream validation. */ }
      }
    } else if (delta) {
      bufferedReasoning += delta;
    }
  };
  const flushText = (delta: string) => {
    if (!observe?.text) return;
    if (!requireModel || seenModel) {
      if (bufferedText) {
        const queued = bufferedText;
        bufferedText = '';
        try { observe.text(queued); } catch { /* Observation cannot alter stream validation. */ }
      }
      if (delta) {
        try { observe.text(delta); } catch { /* Observation cannot alter stream validation. */ }
      }
    } else if (delta) {
      bufferedText += delta;
    }
  };
  const processPayload = (data: string) => {
    if (!data) return;
    if (data.trim() === '[DONE]') { done = true; clearReasoningTimer(); return; }
    if (done && !observe?.allowPostDoneMetadata) {
      throw invalid('stream_format', 'Event after DONE', 'post_done_event');
    }
    let parsed: unknown;
    if (done) {
      try { parsed = JSON.parse(data); } catch {
        throw invalid('stream_format', 'Event after DONE', 'post_done_event');
      }
      if (!isPlainObject(parsed)) {
        throw invalid('stream_format', 'Event after DONE', 'post_done_event');
      }
    } else {
      parsed = observed('response_json', () => JSON.parse(data));
    }
    const chunk = object(parsed);
    if (hasStreamError(chunk.error)) {
      if (hasPromptPolicySignal(chunk.error)) throw new PromptPolicyRefusal('Provider refused the prompt');
      const errObj = object(chunk.error);
      const busyDelay = upstreamBusyDelay(response.headers, chunk);
      if (busyDelay !== undefined || isStreamQuotaError(errObj)) {
        const retry = busyDelay ?? httpRetryDelay(response.headers, 429) ?? quotaBodyDelay(chunk) ?? observe?.quotaDelay?.(errObj);
        const message = busyDelay === undefined ? 'Provider rate limited the stream' : 'Provider upstream is busy';
        const error = rateLimit(new SourceError('quota', message, retry, undefined,
          { transport: 'http', httpMethod: 'POST', endpointLabel: 'chat.completions', httpStatus: response.status, failureReason: 'stream_format', streamCause: 'error_event' }));
        if (!hasVisibleOutput) error.replay = 'safe';
        throw error;
      }
      throw invalid('stream_format', 'Stream failed', 'error_event');
    }
    // Allow callers to inspect and reject a chunk (for example, top-level billing
    // fields) before any model progress or text delta is emitted.
    observe?.chunk?.(chunk);
    if (chunk.model !== undefined) {
      if (checkModel && !checkModel(chunk.model)) throw invalid('completion_model', 'Unexpected model');
      seenModel = true;
      observeServedModel(chunk.model);
    }
    // Allow callers to inspect every parsed stream event (for example, to reject
    // nonzero monetary fields even if a later chunk overwrites usage).
    observe?.event?.(chunk);
    if (done) {
      if (Array.isArray(chunk.choices)) {
        for (const value of chunk.choices) {
          const choice = object(value), delta = object(choice.delta);
          const refusalFinish = typeof choice.finish_reason === 'string' ? choice.finish_reason.trim() : undefined;
          if (delta.refusal || (refusalFinish !== undefined && REFUSAL_STREAM_FINISH_REASONS.has(refusalFinish))) {
            throw new PromptPolicyRefusal('Provider refused the prompt');
          }
        }
      }
      if (isRecognizedPostDoneMetadata(chunk)) {
        usage = chunk.usage;
        return;
      }
      throw invalid('stream_format', 'Event after DONE', 'post_done_event');
    }
    if (seenModel && bufferedReasoning) flushReasoning('');
    if (seenModel && bufferedText) flushText('');
    if (chunk.usage) {
      const chunkUsage = object(chunk.usage);
      if (Object.keys(chunkUsage).length) usage = chunkUsage;
    }
    // A usage-only chunk may omit `choices` or set it to null; any other chunk must carry them.
    if ((chunk.choices === undefined || chunk.choices === null) && chunk.usage) return;
    if (!Array.isArray(chunk.choices)) throw invalid('response_choices', 'Invalid stream choices');
    let progressing = false;
    for (const value of chunk.choices) {
      const choice = object(value);
      if (choice.index !== 0) throw invalid('response_choices', 'Unexpected stream choice');
      const delta = object(choice.delta);
      const refusalFinish = typeof choice.finish_reason === 'string' ? choice.finish_reason.trim() : undefined;
      if (delta.refusal || (refusalFinish !== undefined && REFUSAL_STREAM_FINISH_REASONS.has(refusalFinish))) {
        throw new PromptPolicyRefusal('Provider refused the prompt');
      }
      // Providers may stream reasoning before visible answer text. Preserve
      // healthy thinking without counting comments, role events or whitespace.
      const hasReasoning = !finished && ['reasoning_content', 'reasoning'].some(field => typeof delta[field] === 'string' && delta[field].trim().length > 0);
      if (hasReasoning) progressing = true;
      const thinking = !finished ? ['reasoning_content', 'reasoning'].map(field => delta[field]).find((value): value is string => typeof value === 'string' && value.length > 0) : undefined;
      if (thinking !== undefined) {
        reasoning += thinking;
        flushReasoning(thinking);
      }
      if (delta.content !== undefined && delta.content !== null) {
        if (typeof delta.content !== 'string' || (finished && delta.content.length > 0)) throw invalid('response_content', 'Invalid stream content');
        if (delta.content.length > 0) {
          text += delta.content;
          // An emitted delta commits the route. Hold a possible notice prefix
          // across frames so quota failover can happen before that commitment.
          const notice = checkingQuotaNotice ? classifyCompletionQuotaNotice(text) : undefined;
          if (notice === 'quota') throw completionQuotaError(response.status);
          if (notice !== 'pending') {
            const visible = checkingQuotaNotice ? text : delta.content;
            checkingQuotaNotice = false;
            if (visible.trim()) {
              progressing = true;
              markVisibleOutput();
            }
            flushText(visible);
          } else if (delta.content.trim()) {
            // A possible quota notice is buffered before emitting text.
            liveness?.activity();
          }
        }
      }
      // OpenAI-compatible servers such as Cloudflare Workers AI send null for unchanged fields.
      if (delta.tool_calls !== undefined && delta.tool_calls !== null) {
        if (!Array.isArray(delta.tool_calls) || (finished && delta.tool_calls.length > 0)) throw invalid('response_tools', 'Invalid tool fragments');
        for (const fragment of delta.tool_calls) {
          const part = object(fragment), fn = object(part.function), index = count(part.index);
          if (index === undefined || index > 127 || part.type != null && part.type !== 'function') throw invalid('response_tools', 'Invalid tool index/type');
          const call = calls.get(index) ?? { id: '', type: 'function' as const, function: { name: '', arguments: '' } };
          for (const field of ['id'] as const) if (part[field] != null) { if (typeof part[field] !== 'string') throw invalid('response_tools', 'Invalid tool id'); call[field] += part[field]; }
          for (const field of ['name', 'arguments'] as const) if (fn[field] != null) { if (typeof fn[field] !== 'string') throw invalid('response_tools', 'Invalid tool function'); call.function[field] += fn[field]; }
          calls.set(index, call);
          if ([part.id, fn.name, fn.arguments].some(value => typeof value === 'string' && value.trim().length > 0)) {
            progressing = true;
            markVisibleOutput();
          }
        }
      }
      if (choice.finish_reason !== null && choice.finish_reason !== undefined) {
        if (choice.finish_reason === '' && observe?.allowEmptyFinishReason) {
          // Provider-scoped: ignore intermediate unset finish_reason serialized as empty string.
        } else {
          if (typeof choice.finish_reason !== 'string') {
            throw invalid('stream_format', 'Invalid stream finish', 'invalid_finish_reason');
          }
          const terminalFinish = choice.finish_reason.trim();
          if (!terminalFinish || ABORTED_STREAM_FINISH_REASONS.has(terminalFinish)) {
            throw invalid('stream_format', 'Invalid stream finish', 'invalid_finish_reason');
          }
          if (!observe?.allowAnyFinishReason && !ACCEPTED_STREAM_FINISH_REASONS.has(terminalFinish)) {
            throw invalid('stream_format', 'Invalid stream finish', 'invalid_finish_reason');
          }
          if (!finished) {
            truncated = lengthLimited(terminalFinish);
            finishReason = terminalFinish;
            finished = true;
          }
          clearReasoningTimer();
        }
      }
      if (hasReasoning) trackReasoningOnly();
    }
    if (progressing) {
      // Only model output accepts an SSE stream and renews its liveness window.
      markLivenessOutput();
      if (!requireModel || seenModel) {
        try { observe?.progress?.(); } catch { /* Observation cannot alter stream validation. */ }
      }
    }
  };
  const event = (raw: string) => {
    const joined = extractDataLines(raw).join('\n');
    if (!joined) return;
    processPayload(joined);
  };
  const abort = () => { clearReasoningTimer(); void cancelReader(); };
  signal.addEventListener('abort', abort, { once: true });
  try {
    while (!done) {
      signal.throwIfAborted();
      if (reasoningTimedOut) throw reasoningTimedOut;
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try { chunk = await reader.read(); } catch (error) {
        if (reasoningTimedOut) throw reasoningTimedOut;
        throw tagged(error, 'stream_read');
      }
      if (reasoningTimedOut) throw reasoningTimedOut;
      if (chunk.done) break;
      size += chunk.value.length;
      if (size > (observe?.maxBytes ?? 4 * 1024 * 1024)) throw invalid('response_body', 'Stream too large');
      pending += observed('stream_format', () => decoder.decode(chunk.value, { stream: true }), 'decode_error');
      // Normalize CRLF only after buffering, including split delimiters.
      pending = pending.replace(/\r\n/g, '\n');
      let boundary: number;
      while ((boundary = pending.indexOf('\n\n')) !== -1) { event(pending.slice(0, boundary)); pending = pending.slice(boundary + 2); }
    }
    const tail = observed('stream_format', () => decoder.decode(), 'decode_error');
    if (tail) pending += tail;
    pending = pending.replace(/\r\n/g, '\n');
    let boundary: number;
    while ((boundary = pending.indexOf('\n\n')) !== -1) { event(pending.slice(0, boundary)); pending = pending.slice(boundary + 2); }
    if (pending.trim()) {
      const trailingLines = extractDataLines(pending);
      if (done || (trailingLines.length === 1 && trailingLines[0]!.trim() === '[DONE]')) {
        event(pending);
        pending = '';
      }
    }
    const result = [...calls.entries()].sort(([a], [b]) => a - b).map(([, call]) => call);
    if (!done || !finished || (requireModel && !seenModel)) throw invalid('stream_incomplete', 'Incomplete stream');
    if (!truncated && observe?.strictToolArgs !== false && !validCalls(result)) throw invalid('response_tools', 'Incomplete stream');
    if (!truncated && !text && !result.length) {
      if (claimsToolCallFinish(finishReason)) {
        throw tagged(new SourceError('upstream', 'Source ended in a tool call but returned none', undefined, undefined, {
          transport: 'http', httpMethod: 'POST', endpointLabel: 'chat.completions',
          httpStatus: response.status, failureReason: 'response_tools'
        }), 'response_tools');
      }
      throw invalid('stream_incomplete', 'Incomplete stream');
    }
    signal.throwIfAborted();
    // The observer may reject usage it cannot accept; it never changes the reply.
    observe?.result?.(usage);
    acceptLiveness();
    if (checkingQuotaNotice && text) flushText(text);
    return truncated ? truncatedCompletion(text, usage, finishReason, reasoning ? { reasoning } : undefined) : completion(text, reasoning, result, usage, finishReason);
  } finally { clearReasoningTimer(); signal.removeEventListener('abort', abort); await cancelReader(); observed('stream_cleanup', () => reader.releaseLock()); }
}
