import { withObservedEnding, SourceError } from './source-contract.js';
import type { Completion, ModelRequest } from './source-contract.js';
import { observeServedModel } from './diagnostic-types.js';
import { compileToolSchemas, validateReturnedToolCalls } from './tool-schema.js';
import { decodeOpenAiChoice, openAiHttpFailure } from './http-completion.js';
import { asRecord } from './plain-object.js';

export const object = (value: unknown): Record<string, unknown> => asRecord(value) ?? {};

export async function selectedStatus(id: string, response: Response) {
  if (response.ok) return;
  throw await openAiHttpFailure(response, id, {
    readErrorBody: response.status === 402 || response.status === 403,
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
  const reply = decodeOpenAiChoice(choice, message, usage, {
    requireText: true,
    rejectEmptyToolFinish: true,
    emptyError: () => new SourceError('upstream', `${id} returned an empty completion`),
    decodeCalls(rawCalls) {
      if (!Array.isArray(rawCalls) || !rawCalls.length) return [];
      const validators = compileToolSchemas(request.tools, `${id} returned an invalid native tool schema`);
      return validateReturnedToolCalls(rawCalls, validators, {
        historyMessages: [request.messages],
        onInvalidCalls: () => { throw new SourceError('upstream', `${id} returned an invalid native tool call`); },
        onInvalidArguments: () => { throw new SourceError('upstream', `${id} returned malformed tool-call JSON`); }
      });
    }
  });
  return reply.finishReason === 'length' ? reply : withObservedEnding(reply, choice.finish_reason, usage, !!reply.calls?.length);
}
