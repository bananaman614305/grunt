import { createHash } from 'node:crypto';
import { canonicalJson, ToolSchemaCompiler } from './tool-schema.js';
import type { ValidateFunction } from 'ajv';
import { SourceError, requestRefusal, stripReasoningHistory } from './source-contract.js';
import type { Completion, Message, ModelRequest, ToolCall } from './source-contract.js';

/**
 * Coalesce adjacent assistant messages that carry only parallel function tool_calls
 * (as produced by the Responses wire format) into a single assistant turn.
 */
export function coalesceParallelToolCalls(messages: readonly Message[]): Message[] {
  const coalesced: Message[] = [];
  for (const message of messages) {
    const previous = coalesced.at(-1);
    if (message.role === 'assistant' && message.content === '' && Array.isArray(message.tool_calls) && message.tool_calls.length && !message.tool_call_id
      && previous?.role === 'assistant' && previous.content === '' && Array.isArray(previous.tool_calls) && previous.tool_calls.length && !previous.tool_call_id) {
      const reasoning = [previous.reasoning_content, message.reasoning_content].filter((value): value is string => typeof value === 'string' && value.length > 0).join('\n');
      coalesced[coalesced.length - 1] = { ...previous, ...(reasoning ? { reasoning_content: reasoning } : {}), tool_calls: [...previous.tool_calls, ...message.tool_calls] };
      continue;
    }
    coalesced.push(message);
  }
  return coalesced;
}

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const exact = (value: Record<string, unknown>, keys: string[]) => Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const OPTIONAL_DELIBERATION_KEYS = ['thought', 'plan'] as const;
const MAX_DELIBERATION_CHARS = 8192;
function validEnvelopeKeys(value: Record<string, unknown>, required: readonly string[]) {
  if (!required.every(key => Object.hasOwn(value, key))) return false;
  for (const key of Object.keys(value)) {
    if (required.includes(key)) continue;
    if (!(OPTIONAL_DELIBERATION_KEYS as readonly string[]).includes(key)) return false;
    const field = value[key];
    if (typeof field !== 'string' || field.length > MAX_DELIBERATION_CHARS) return false;
  }
  return true;
}
const REQUEST_SCOPE = String.raw`(?:this|the|your|these)\s+(?:request|prompt|instructions?|rules?|constraints?|session|mode|environment|turn|context)`;
const SPECIFIC_TOOL_CAPABILITY = String.raw`(?:(?:calling|using|invoking|making)\s+(?:(?:any|listed|available|function|client|external)\s+)?tools?|(?:(?:any|listed|available|function|client|external)\s+)?(?:tool\s+calls?|tool\s+use|tool\s+execution|function\s+calls?)|command\s+execution|(?:executing|running)\s+(?:(?:any|shell|terminal|local)\s+)?commands?)`;
const INFINITIVE_TOOL_CAPABILITY = String.raw`(?:(?:call|use|invoke|make)\s+(?:(?:any|listed|available|function|client|external)\s+)?(?:tools?|tool\s+calls?|function\s+calls?)|(?:execute|run)\s+(?:(?:any|shell|terminal|local)\s+)?commands?)`;
const FORBID_VERB = String.raw`(?:forbids?|prohibits?|disallows?|blocks?|disables?|prevents?|restricts?|(?:does|do)\s+not\s+(?:allow|permit|let)|(?:doesn't|don't)\s+(?:allow|permit|let))`;
const FORBID_STATE = String.raw`(?:forbidden|prohibited|disallowed|disabled|blocked|not\s+allowed|not\s+permitted|unavailable|not\s+available|off-limits)`;
const FIRST_PERSON_REFUSAL = /\b(?:i\s+(?:can't|cannot|won't|will\s+not)|(?:i\s+am|i'm)\s+unable|unable\s+to\s+(?:implement|verify|edit|run|execute|inspect|read|write|check|complete|perform|do))\b/i;
const MISSING_EXEC_TOOL_EXPLANATION = /\b(?:only\s+have\s+(?:the\s+)?[a-z0-9_-]+\s+tool|no\s+(?:bash|shell|terminal|exec|command)\s+tool)\b/i;
const TOOL_FORBIDDING_PATTERNS = [
  new RegExp(String.raw`\b${REQUEST_SCOPE}\s+${FORBID_VERB}\s+(?:(?:me|us)\s+(?:from\s+|to\s+)?(?:${SPECIFIC_TOOL_CAPABILITY}|${INFINITIVE_TOOL_CAPABILITY})|(?:${SPECIFIC_TOOL_CAPABILITY}|(?:any\s+|listed\s+|available\s+)?tools))\b`, 'i'),
  new RegExp(String.raw`(?:\b${SPECIFIC_TOOL_CAPABILITY}|(?:^|[.!?;:,]\s+|\b(?:because|since|as|that|where|all|any|listed|available|client|function|no)\s+)tools)(?:\s+(?:and|or)\s+${SPECIFIC_TOOL_CAPABILITY})?\s+(?:is|are)\s+${FORBID_STATE}\s+(?:here|to\s+me|for\s+me|in\s+${REQUEST_SCOPE}|by\s+${REQUEST_SCOPE}|for\s+this\s+(?:request|task|turn|session))\b`, 'i'),
  /\b(?:(?:i\s+(?:cannot|can't|may\s+not|must\s+not)|(?:i\s+am|i'm)\s+(?:unable\s+to|not\s+(?:allowed|permitted|able)\s+to))\s+(?:call|use|invoke)\s+(?:(?:any|listed|available|function|client)\s+)?tools?\b|i\s+(?:don't|do\s+not)\s+have\s+(?:access\s+to\s+(?:(?:any|listed|available)\s+)?tools?\b|tool\s+access\b)|i\s+have\s+no\s+(?:access\s+to\s+tools?\b|tools\s+available\b)|no\s+tools\s+are\s+available\s+(?:to\s+me|here|in\s+this\s+(?:request|prompt|session|mode|environment))\b)/i
];
const PASSIVE_SPECIFIC_FORBID = new RegExp(
  String.raw`\b${SPECIFIC_TOOL_CAPABILITY}(?:\s+(?:and|or)\s+${SPECIFIC_TOOL_CAPABILITY})?\s+(?:is|are)\s+${FORBID_STATE}\b`,
  'i'
);
const FIRST_PERSON_COMMAND_REFUSAL_IN_REQUEST = new RegExp(
  String.raw`\b(?:i\s+(?:cannot|can't|may\s+not|must\s+not)|(?:i\s+am|i'm)\s+(?:unable\s+to|not\s+(?:allowed|permitted)\s+to))\s+(?:execute|run)\s+(?:(?:any|shell|terminal)\s+)?commands?\s+(?:here|in\s+${REQUEST_SCOPE}|under\s+${REQUEST_SCOPE}|by\s+${REQUEST_SCOPE}|due\s+to\s+${REQUEST_SCOPE}|because\s+(?:of\s+)?${REQUEST_SCOPE})\b`,
  'i'
);
function isToolForbiddingRefusal(text: string): boolean {
  const normalized = text.replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, ' ');
  if (TOOL_FORBIDDING_PATTERNS.some(pattern => pattern.test(normalized))) return true;
  if (PASSIVE_SPECIFIC_FORBID.test(normalized) && FIRST_PERSON_REFUSAL.test(normalized)) return true;
  if (FIRST_PERSON_COMMAND_REFUSAL_IN_REQUEST.test(normalized) && !MISSING_EXEC_TOOL_EXPLANATION.test(normalized)) return true;
  return false;
}
const refuse = () => requestRefusal('JSON tool bridge rejected an invalid tool definition or tool conversation');
const fail = () => new SourceError('upstream', 'JSON tool bridge rejected an invalid envelope or tool conversation');
const toolRefusal = (message = 'JSON tool bridge rejected a refusal claiming tools or commands are forbidden or unavailable') => new SourceError(
  'upstream',
  message,
  undefined,
  undefined,
  { httpStatus: 200, failureReason: 'response_tools' }
);

export class JsonToolBridge {
  private request: ModelRequest;
  private validators = new Map<string, ValidateFunction>();
  private fingerprint: string;
  constructor(request: ModelRequest, private readonly expected?: ModelRequest['expectedFunctionCall']) {
    this.request = { ...request, messages: coalesceParallelToolCalls(stripReasoningHistory(request.messages)) };
    // Ajv retains schema objects in its cache. Keep that cache request-local.
    // Draft 7 only. No remote refs, coercion, defaults, or removal of extra properties.
    const ajv = new ToolSchemaCompiler();
    for (const tool of this.request.tools) {
      const fn = tool.function;
      if (tool.type !== 'function' || !object(fn) || typeof fn.name !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(fn.name) || this.validators.has(fn.name) || !object(fn.parameters)) throw refuse();
      // A schema Ajv cannot compile still reaches the model; the client validates the call it receives.
      try { this.validators.set(fn.name, ajv.compile(fn.parameters)); }
      catch { this.validators.set(fn.name, Object.assign(() => true, { errors: null }) as unknown as ValidateFunction); }
    }
    // Results are data supplied by the client, never model-authored bridge envelopes.
    const pending = new Set<string>();
    for (const message of this.request.messages) {
      if (!['system', 'developer', 'user', 'assistant', 'tool'].includes(message.role) || typeof message.content !== 'string') throw refuse();
      if (message.role === 'tool') {
        if (!message.tool_call_id || !pending.delete(message.tool_call_id) || message.tool_calls?.length) throw refuse();
        continue;
      }
      if (pending.size || message.tool_call_id) throw refuse();
      if (message.tool_calls?.length) {
        if (message.role !== 'assistant') throw refuse();
        for (const call of message.tool_calls) {
          // IDs correlate one pending call/result pair. Other providers can
          // reuse an ID after that pair has completed in an earlier turn.
          if (call.type !== 'function' || !call.id || pending.has(call.id)) throw refuse();
          // Historical tools need not still be available. Their arguments must be JSON.
          try { if (!object(JSON.parse(call.function.arguments))) throw refuse(); } catch { throw refuse(); }
          pending.add(call.id);
        }
      }
    }
    if (pending.size) throw refuse();
    this.fingerprint = createHash('sha256').update(canonicalJson({ cwd: this.request.cwd, messages: this.request.messages, tools: this.request.tools })).digest('hex');
  }
  parse(text: string): Completion {
    let value: unknown;
    try { value = JSON.parse(text); } catch { throw fail(); }
    if (!object(value) || value.version !== 1) throw fail();
    if (value.type === 'final' && validEnvelopeKeys(value, ['version', 'type', 'text']) && typeof value.text === 'string') {
      if (this.request.tools.length > 0 && isToolForbiddingRefusal(value.text)) throw toolRefusal();
      if (this.expected) throw toolRefusal('JSON tool bridge returned no required function call');
      return { text: value.text };
    }
    if (value.type !== 'calls' || !validEnvelopeKeys(value, ['version', 'type', 'calls']) || !Array.isArray(value.calls) || !value.calls.length || value.calls.length > 16) throw fail();
    const duplicates = new Set<string>();
    const expectedName = this.expected?.name;
    const calls: ToolCall[] = value.calls.map((call: unknown, index: number) => {
      if (!object(call) || !exact(call, ['name', 'arguments']) || typeof call.name !== 'string' || !object(call.arguments)) throw fail();
      if (expectedName && call.name !== expectedName) throw toolRefusal('JSON tool bridge returned a different function than requested');
      const validate = this.validators.get(call.name);
      if (!validate || !validate(call.arguments)) throw fail();
      const signature = canonicalJson(call);
      if (duplicates.has(signature)) throw fail();
      duplicates.add(signature);
      // The 'pi_' prefix is an opaque legacy id format. Harnesses echo ids back verbatim and only compare them,
      // so it stays: a new prefix would change ids for the same request across an upgrade for no benefit.
      const id = 'pi_' + createHash('sha256').update(this.fingerprint + ':' + index + ':' + signature).digest('hex').slice(0, 32);
      return { id, type: 'function', function: { name: call.name, arguments: canonicalJson(call.arguments) } };
    });
    return { text: '', calls };
  }
}
