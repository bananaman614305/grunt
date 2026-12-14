import type { ValidateFunction } from 'ajv';
import { RequestError, SourceError, claimsToolCallFinish, endingOf, withEnding } from './source-contract.js';
import type { Completion, ModelRequest } from './source-contract.js';
import { ToolSchemaCompiler } from './tool-schema.js';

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
