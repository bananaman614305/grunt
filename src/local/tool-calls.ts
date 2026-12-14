import { isRecord } from './plain-object.js';
import type { Message, ToolCall } from './source-contract.js';

export const MAX_OPENAI_TOOL_CALLS = 128;

export function isFunctionToolCall(value: unknown): value is ToolCall {
  return isRecord(value) && value.type === 'function' && typeof value.id === 'string' && isRecord(value.function)
    && typeof value.function.name === 'string' && typeof value.function.arguments === 'string';
}

export function parseToolArguments(value: string, allowBlank = false) {
  const text = allowBlank && !value.trim() ? '{}' : value;
  const parsed: unknown = JSON.parse(text);
  return isRecord(parsed) ? { text, parsed } : undefined;
}

export function claimToolCallId(ids: Set<string>, id: string): boolean {
  if (ids.has(id)) return false;
  ids.add(id);
  return true;
}

export function historicalToolCallIds(history: readonly (readonly Message[])[], onInvalidHistory?: () => never): Set<string> {
  const ids = new Set<string>();
  for (const messages of history) {
    for (const message of messages) {
      if (onInvalidHistory && typeof message?.tool_call_id === 'string' && message.tool_call_id) ids.add(message.tool_call_id);
      if (message?.tool_calls !== undefined && !Array.isArray(message.tool_calls)) onInvalidHistory?.();
      if (!Array.isArray(message?.tool_calls)) continue;
      for (const call of message.tool_calls) {
        if (typeof call?.id === 'string' && call.id) ids.add(call.id);
      }
    }
  }
  return ids;
}

// Shape leaves function-name validation to the routing guard. Only strict mode parses arguments.
export function validToolCalls(value: unknown, check: 'strict' | 'unique' | 'shape' = 'strict'): value is ToolCall[] {
  if (!Array.isArray(value) || value.length > MAX_OPENAI_TOOL_CALLS) return false;
  const ids = new Set<string>();
  return value.every(call => {
    if (!isFunctionToolCall(call) || !call.id || !claimToolCallId(ids, call.id)) return false;
    if (check === 'shape') return true;
    if (!call.function.name) return false;
    if (check === 'unique') return true;
    try { return parseToolArguments(call.function.arguments) !== undefined; } catch { return false; }
  });
}
