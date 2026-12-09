import { extractCachedInputTokens, extractReasoningText, lengthLimited, truncatedCompletion, withObservedEnding, SourceError } from './source-contract.js';
import type { Completion, ModelRequest, ToolCall } from './source-contract.js';
import { classifyHttpFailure, hasAccountNoCreditSignal } from './provider-error.js';
import { observeServedModel } from './diagnostic-types.js';
import { quotaRetryAfter, readQuotaError } from './quota-timing.js';

export const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const tokens = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

export async function selectedStatus(id: string, response: Response) {
  if (response.ok) return;
  const retry = quotaRetryAfter(response.headers.get('Retry-After'));
  const status = response.status;
  const accountNoCredit = (status === 402 || status === 403) && hasAccountNoCreditSignal(await readQuotaError(response), status);
  if (!response.bodyUsed) await response.body?.cancel();
  throw classifyHttpFailure({
    source: id,
    status,
    accountNoCredit,
    ...(retry !== undefined ? { retryAfter: retry } : {}),
    paymentAsRefusal: true
  });
}

export function selectedReply(id: string, payload: unknown, request: ModelRequest, exactModel: (model: unknown) => boolean): Completion {
  const body = object(payload);
  const choice = object(Array.isArray(body.choices) && body.choices.length === 1 ? body.choices[0] : undefined), message = object(choice.message);
  const usage = object(body.usage);
  if (!exactModel(body.model) || message.refusal || (message.tool_calls != null && !Array.isArray(message.tool_calls))) {
    throw new SourceError('upstream', `${id} returned an unexpected model or completion`);
  }
  observeServedModel(body.model);
  const reasoning = extractReasoningText(message);
  if (lengthLimited(choice.finish_reason)) return truncatedCompletion(message?.content, usage, choice.finish_reason, reasoning ? { reasoning } : undefined);
  const functions = new Set(request.tools.map(tool => object(tool.function).name));
  const ids = new Set(request.messages.flatMap(message => message.tool_calls?.map(call => call.id) ?? []));
  const calls: ToolCall[] = [];
  if (Array.isArray(message.tool_calls)) for (const raw of message.tool_calls) {
    const call = object(raw), fn = object(call.function);
    const args: unknown = typeof fn.arguments === 'string' ? JSON.parse(fn.arguments) : null;
    if (call.type !== 'function' || typeof call.id !== 'string' || !call.id || ids.has(call.id)
      || typeof fn.name !== 'string' || !functions.has(fn.name) || typeof fn.arguments !== 'string'
      || args === null || typeof args !== 'object' || Array.isArray(args)) {
      throw new SourceError('upstream', `${id} returned an invalid native tool call`);
    }
    ids.add(call.id);
    calls.push({ id: call.id, type: 'function', function: { name: fn.name, arguments: fn.arguments } });
  }
  const text = typeof message.content === 'string' ? message.content : '';
  if (!text && !calls.length) throw new SourceError('upstream', `${id} returned an empty completion`);
  const inputTokens = tokens(usage.prompt_tokens), outputTokens = tokens(usage.completion_tokens);
  const cachedInputTokens = extractCachedInputTokens(usage, inputTokens);
  return withObservedEnding({ text, ...(reasoning ? { reasoning } : {}), ...(calls.length ? { calls } : {}), ...(inputTokens === undefined ? {} : { inputTokens }), ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }), ...(outputTokens === undefined ? {} : { outputTokens }) },
        choice.finish_reason, usage, calls.length > 0);
}
