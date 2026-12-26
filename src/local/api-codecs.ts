import { httpsUrl } from '../validation-constants.js';
import { randomUUID } from 'node:crypto';
import { codexProjectPrefix, userText } from './harness.js';
import {
  PoolExhaustedError, REASONING_EFFORTS, RequestError, clientTextBlocks, effectiveReasoningEffort, endingOf,
  estimatedRequestBytes, extractCachedInputTokens, extractReasoningText, extractReasoningTokens, isHostedSearchToolType, validCachedInputTokens, validReasoningTokens
} from './source-contract.js';
import type { ClientOutputKind, RequestComposition } from './diagnostic-types.js';
import type { Completion, ContentPart, ImageContentPart, Message, MessageContent, ModelRequest, ReasoningEffort, SourceError, Tool, ToolCall } from './source-contract.js';
import { rememberImageLabel } from './image-input.js';
import { asRecord } from './plain-object.js';

type Obj = Record<string, unknown>;
export const object = (value: unknown): Obj => asRecord(value) ?? {};
const array = (v: unknown): unknown[] => Array.isArray(v) ? v : [];

export type InferenceEndpoint = 'chat' | 'messages' | 'responses';
type Namespaces = ReadonlyMap<string, { namespace: string; name: string }>;
type DecodedBody = Omit<ModelRequest, 'cwd' | 'model' | 'reasoningEffort'> & { userMessages: string[]; responseNamespaces?: Namespaces };
export type Frame = { event?: string; data: string; output?: ClientOutputKind };
interface LiveStream {
  responseId?: string;
  // Responses repeats the complete text in its terminal event.
  includesFinalText?: boolean;
  start: Frame[];
  delta(kind: 'text' | 'reasoning', text: string): Frame[];
  finish(result: Completion): Frame[];
  fail(error: SourceError): Frame;
}
// Messages omits object on the wire, but callers can read it on the encoded union.
type EncodedValue = ReturnType<typeof chatValue | typeof responseValue>
  | (ReturnType<typeof messageValue> & { object?: never });
interface WireCodec {
  api: InferenceEndpoint;
  allowsSetupProbe?: boolean;
  capturesVerifiedCredentials?: boolean;
  allowsPiSession?: boolean;
  allowsCodexCwdMarker?: boolean;
  previousResponseId?(body: Obj): unknown;
  includeUsage?(body: Obj): boolean;
  bodyHasImage(body: Obj): boolean;
  withoutImages(body: Obj): Obj;
  measureComposition(body: Obj): RequestComposition | undefined;
  decodeBody(body: Obj, original: Obj): DecodedBody;
  validateToolChoice?(body: Obj): void;
  encode(result: Completion, model: string, namespaces?: Namespaces): { value: EncodedValue; responseId?: string };
  events(value: Obj, options: { includeUsage?: boolean }): Frame[];
  openLiveStream(model: string, namespaces: Namespaces | undefined, includeUsage: boolean): LiveStream;
  invalidRequestBody(error: unknown): Obj;
  errorBody(error: SourceError, request: ModelRequest): { error: ReturnType<typeof sourceError> };
  invalidSetupBody?: Obj;
}

function parseReasoningEffort(value: unknown): ReasoningEffort | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase();
  return (REASONING_EFFORTS as readonly string[]).includes(normalized) ? normalized as ReasoningEffort : undefined;
}
function decodeReasoningEffort(body: Obj): ReasoningEffort | undefined {
  const direct = parseReasoningEffort(body.reasoning_effort);
  if (direct !== undefined) return direct;
  const reasoning = object(body.reasoning);
  const nestedEffort = parseReasoningEffort(reasoning.effort);
  if (nestedEffort !== undefined) return nestedEffort;
  if (reasoning.enabled === false) return 'none';
  if (reasoning.enabled === true) return 'medium';
  const directThinking = parseReasoningEffort(body.thinking);
  if (directThinking !== undefined) return directThinking;
  const thinking = object(body.thinking);
  if (thinking.type === 'disabled') return 'none';
  if (thinking.type === 'enabled' || thinking.type === 'adaptive') {
    return parseReasoningEffort(object(body.output_config).effort) ?? 'medium';
  }
  return undefined;
}
function assistantReasoning(message: Obj): string | undefined {
  return String(message.role) === 'assistant' ? extractReasoningText(message) : undefined;
}
// A saved conversation can hold a call whose arguments were never a JSON object: a reply cut off by its
// output limit and stored by the client, or an empty or non-object value. The client already ran or
// rejected that call, so only the unusable arguments are replaced, by "{}"; id, name and result stay.
// Valid arguments pass through byte for byte, so the same history always yields the same request.
function historicalArguments(value: unknown): string {
  if (typeof value === 'string') {
    try { const parsed: unknown = JSON.parse(value); if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return value; } catch { /* Replaced below. */ }
  } else if (value && typeof value === 'object' && !Array.isArray(value)) return JSON.stringify(value);
  return '{}';
}
function historicalCalls(calls: unknown): ToolCall[] {
  if (!Array.isArray(calls)) throw new Error('Message tool_calls must be an array');
  return calls.map(call => {
    const fn = object(call).function;
    return fn && typeof fn === 'object' && !Array.isArray(fn) ? { ...call, function: { ...fn, arguments: historicalArguments((fn as Obj).arguments) } } : call;
  });
}
// Normalize images from all three wire formats into OpenAI-style content parts.
const IMAGE_BLOCKS = new Set(['image', 'input_image', 'image_url']);
const IMAGE_DATA_URL = /^data:image\/[a-z0-9.+-]{1,40}(?:;[^,;]*)*;base64,[A-Za-z0-9+/=\s]+$/i;
const IMAGE_MEDIA_TYPE = /^image\/[a-z0-9.+-]{1,40}$/i;
const IMAGE_DETAILS = new Set(['auto', 'low', 'high']);
const isImage = (block: unknown) => IMAGE_BLOCKS.has(String(object(block).type));
const hasImage = (content: unknown): boolean => Array.isArray(content) && content.some(block => isImage(block) || object(block).type === 'tool_result' && hasImage(object(block).content));

function imageFields(field: 'input' | 'messages') {
  return {
    bodyHasImage(body: Obj) {
      const turns = body[field];
      return Array.isArray(turns) && turns.some(value => {
        const m = object(value);
        return hasImage(m.content) || hasImage(m.output);
      });
    },
    // Rewrite content only. Tool arguments can contain arbitrary image-shaped objects.
    withoutImages(body: Obj) {
      const turns = body[field];
      if (!Array.isArray(turns)) return body;
      const swapped = turns.map(value => {
        const m = object(value);
        if (!hasImage(m.content) && !hasImage(m.output)) return value;
        return { ...m, ...(hasImage(m.content) ? { content: noImages(m.content) } : {}), ...(hasImage(m.output) ? { output: text(noImages(m.output)) } : {}) };
      });
      return { ...body, [field]: swapped };
    }
  };
}
function supportedImageUrl(url: string): boolean {
  return IMAGE_DATA_URL.test(url) || httpsUrl(url);
}
function imagePart(block: unknown): ImageContentPart | undefined {
  const b = object(block);
  if (b.type === 'image') {
    const source = object(b.source);
    if (source.type === 'base64') {
      const mediaType = typeof source.media_type === 'string' && IMAGE_MEDIA_TYPE.test(source.media_type) ? source.media_type.toLowerCase() : undefined;
      const data = typeof source.data === 'string' ? source.data.trim() : '';
      if (!mediaType || !data || !/^[A-Za-z0-9+/=\s]+$/.test(data)) return undefined;
      return { type: 'image_url', image_url: { url: `data:${mediaType};base64,${data}` } };
    }
    if (source.type === 'url' && typeof source.url === 'string' && supportedImageUrl(source.url)) {
      return { type: 'image_url', image_url: { url: source.url } };
    }
    return undefined;
  }
  if (b.type === 'image_url' || b.type === 'input_image') {
    const ref = object(b.image_url);
    const url = typeof b.image_url === 'string' ? b.image_url : typeof ref.url === 'string' ? ref.url : undefined;
    if (!url || !supportedImageUrl(url)) return undefined;
    const rawDetail = typeof b.detail === 'string' ? b.detail : typeof ref.detail === 'string' ? ref.detail : undefined;
    const detail = rawDetail && IMAGE_DETAILS.has(rawDetail) ? rawDetail as 'auto' | 'low' | 'high' : undefined;
    return { type: 'image_url', image_url: { url, ...(detail ? { detail } : {}) } };
  }
  return undefined;
}
function imageNote(block: unknown): string {
  const b = object(block), source = object(b.source), ref = object(b.image_url);
  const url = typeof b.image_url === 'string' ? b.image_url : typeof ref.url === 'string' ? ref.url : undefined;
  const embedded = url === undefined ? undefined : /^data:([a-z]+\/[a-z0-9.+-]{1,40})?(?:;[^,;]*)*;base64,/i.exec(url);
  const mediaType = typeof source.media_type === 'string' && /^[a-z]+\/[a-z0-9.+-]{1,40}$/i.test(source.media_type) ? source.media_type : embedded?.[1];
  const data = typeof source.data === 'string' ? source.data : embedded && url ? url.slice(embedded[0].length) : undefined;
  const bytes = data !== undefined && /^[A-Za-z0-9+/]*={0,2}$/.test(data) && data.length % 4 === 0 ? data.length / 4 * 3 - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0) : undefined;
  const detail = [mediaType?.toLowerCase(), bytes === undefined ? undefined : `${bytes} bytes`].filter(Boolean).join(', ');
  return `[image omitted${detail ? ` (${detail})` : ''}: no free source on this route accepts images; inspect it with tools instead]`;
}
function noImages(content: unknown): unknown {
  if (!hasImage(content)) return content;
  return (content as unknown[]).map(block => isImage(block) ? { type: 'text', text: imageNote(block) }
    : object(block).type === 'tool_result' ? { ...object(block), content: noImages(object(block).content) } : block);
}
function text(v: unknown): string {
  if (typeof v === 'string') return v;
  return array(v).flatMap(b => {
    const p = object(b);
    if (p.type === 'text' || p.type === 'input_text' || p.type === 'output_text') return String(p.text ?? '');
    if (p.type === 'tool_result') return text(p.content);
    if (p.type === 'tool_use') return `[tool ${p.name}] ${JSON.stringify(p.input)}`;
    return [];
  }).join('\n');
}
function decodeContent(v: unknown): MessageContent {
  if (typeof v === 'string' || !hasImage(v)) return text(v);
  const parts: ContentPart[] = [];
  let hasValidImage = false;
  for (const block of array(v)) {
    const p = object(block);
    if (p.type === 'text' || p.type === 'input_text' || p.type === 'output_text') {
      const value = String(p.text ?? '');
      if (value) parts.push({ type: 'text', text: value });
    } else if (isImage(p)) {
      const part = imagePart(p);
      if (part) {
        const ref = object(p.image_url), source = object(p.source);
        rememberImageLabel(part, p.alt, p.filename, ref.alt, ref.filename, source.alt, source.filename);
        parts.push(part);
        hasValidImage = true;
      }
    } else if (p.type === 'tool_result') {
      const nested = decodeContent(p.content);
      if (typeof nested === 'string') { if (nested) parts.push({ type: 'text', text: nested }); }
      else { parts.push(...nested); if (nested.some(part => part.type === 'image_url')) hasValidImage = true; }
    } else if (p.type === 'tool_use') {
      parts.push({ type: 'text', text: `[tool ${p.name}] ${JSON.stringify(p.input)}` });
    }
  }
  return hasValidImage ? parts : text(v);
}
function wireUserTextBlocks(content: unknown): string[] {
  return array(content).map(object).filter(block => block.type === 'text' || block.type === 'input_text')
    .map(block => String(block.text ?? ''));
}
function decodeMessageContent(role: string, raw: unknown): Pick<Message, 'content' | typeof clientTextBlocks> {
  const content = decodeContent(raw);
  if (role !== 'user' || !Array.isArray(raw) || raw.length < 2) return { content };
  const blocks = wireUserTextBlocks(raw);
  return blocks.some(block => block.startsWith(codexProjectPrefix)) ? { content, [clientTextBlocks]: blocks } : { content };
}
function measuredCachedTokens(cached: unknown, input: unknown): number | undefined {
  const validInput = typeof input === 'number' && Number.isSafeInteger(input) && input >= 0 ? input : undefined;
  if (validInput === undefined) return undefined;
  return validCachedInputTokens(cached, validInput);
}
function completionReasoningTokens(result: Completion): number | undefined {
  return validReasoningTokens(result.reasoningTokens ?? endingOf(result)?.reasoningTokens);
}

function invalidRequestBody(e: unknown) {
  return { error: { type: 'invalid_request_error', message: e instanceof Error ? e.message : 'Invalid request' } };
}
export function retryDisposition(err: SourceError, request: ModelRequest) {
  const pool = err instanceof PoolExhaustedError;
  const reason = err.retryReason ?? (pool && err.terminal ? 'pool_exhausted' : err.code);
  const retryable = !(err instanceof RequestError) && err.replay !== 'unsafe'
    && (pool || reason === 'quota' || reason === 'task_busy' || reason === 'recovery_timeout');
  return {
    retryable, reason,
    ...(err.retryAfter !== undefined ? { retry_after_ms: Math.ceil(err.retryAfter * 1000) } : {}),
    ...(err.requestRefusedRoutes?.length ? { request_refused_routes: err.requestRefusedRoutes } : {}),
    ...(pool || retryable ? { request_bytes: estimatedRequestBytes(request) } : {})
  };
}

function sourceError(err: SourceError, request: ModelRequest, fallback = 'server_error') {
  const exhausted = err instanceof PoolExhaustedError && err.terminal;
  return {
    type: err instanceof RequestError ? 'invalid_request_error' : exhausted ? 'pool_exhausted' : fallback,
    code: exhausted ? 'globally_exhausted' : err.code,
    message: err.message,
    retry: retryDisposition(err, request)
  };
}

function decodeTool(t: Obj): Tool[] {
  const f = object(t.function ?? t);
  if (t.type && t.type !== 'function' && !t.input_schema) {
    if (t.type === 'custom' && (typeof t.name !== 'string' || !t.name.trim())) {
      throw new Error('Custom tool requires a non-empty name');
    }
    return [t as Tool];
  }
  if (typeof f.name !== 'string' || !f.name.trim()) {
    throw new Error('Function tool requires a non-empty name');
  }
  return [{ type: 'function', function: { name: f.name, parameters: f.parameters ?? f.input_schema ?? {}, ...(typeof f.description === 'string' ? { description: f.description } : {}) } }];
}

function decodeTurns(body: Obj, decodeTurn: (m: Obj) => Message[]): Message[] {
  const messages = array(body.messages).flatMap(v => decodeTurn(object(v)));
  if (body.system) messages.unshift({ role: 'system', content: text(body.system) });
  return messages;
}
function plainTurn(m: Obj): Message[] {
  const role = String(m.role);
  const reasoning = assistantReasoning(m);
  return [{
    role, ...decodeMessageContent(role, m.content),
    ...(reasoning ? { reasoning_content: reasoning } : {}),
    ...(m.tool_calls != null ? { tool_calls: historicalCalls(m.tool_calls) } : {}),
    ...(m.tool_call_id ? { tool_call_id: String(m.tool_call_id) } : {})
  }];
}

function decoded(body: Obj, messages: Message[], users: Obj[], tools: Tool[], anyFunction: boolean, name?: unknown): DecodedBody {
  const userMessages = users
    .map(m => userText(typeof m.content === 'string' ? m.content : wireUserTextBlocks(m.content)))
    .filter(t => t.length > 0);
  const tokens = body.max_tokens ?? body.max_output_tokens ?? body.max_completion_tokens;
  const imageInput = messages.some(message => Array.isArray(message.content) && message.content.some(part => part.type === 'image_url'));
  const choice = object(body.tool_choice);
  const selectedName = choice.type === 'function' ? object(choice.function).name ?? choice.name : name;
  const namedFunction = typeof selectedName === 'string' && tools.some(tool => choice.type === 'custom'
    ? tool.type === 'custom' && 'name' in tool && tool.name === selectedName
    : tool.type === 'function' && object(tool.function).name === selectedName);
  const expectedFunctionCall = namedFunction ? { name: selectedName } : anyFunction ? {} : undefined;
  return {
    messages, userMessages, tools, ...(expectedFunctionCall ? { expectedFunctionCall } : {}),
    stream: body.stream === true, ...(imageInput ? { imageInput: true } : {}),
    ...(typeof tokens === 'number' ? { maxTokens: tokens } : {})
  };
}

// Model conversion can throw, so resolve these settings after working directory validation.
export function decodeModelSettings(body: Obj, original: Obj, { messages, tools }: DecodedBody) {
  const model = String(body.model ?? 'grunt');
  const reasoningEffort = effectiveReasoningEffort({ model, messages, tools, reasoningEffort: decodeReasoningEffort(original) });
  return { model, ...(reasoningEffort !== undefined ? { reasoningEffort } : {}) };
}

function decodeConversation(body: Obj, original: Obj, turn: (m: Obj) => Message[], required: boolean, name?: unknown) {
  const messages = decodeTurns(body, turn);
  if (!messages.length) throw new Error('Provide messages or input');
  const tools = array(body.tools).flatMap(v => decodeTool(object(v)));
  const users = array(original.messages).map(object).filter(m => m.role === 'user');
  return decoded(body, messages, users, tools, required && tools.length > 0 && tools.every(t => t.type === 'function'), name);
}

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
// Count compact UTF-8 JSON for each inbound message or instruction value, before
// decoding or routing can remove fields. Exclude the top-level request envelope.
function measure(body: Obj, count: (composition: RequestComposition) => void): RequestComposition | undefined {
  try {
    const tools = array(body.tools);
    const composition: RequestComposition = {
      systemBytes: 0, userBytes: 0, assistantBytes: 0, toolResultBytes: 0, otherMessageBytes: 0,
      toolDefinitionBytes: tools.length ? jsonBytes(tools) : 0,
      toolCount: tools.length
    };
    count(composition);
    return composition;
  } catch {
    // Very deeply nested JSON can parse successfully but fail to serialize.
    // Diagnostics must never interfere with handling the request.
    return undefined;
  }
}
function countMessage(composition: RequestComposition, role: unknown, payload: unknown) {
  const bytes = jsonBytes(payload);
  switch (role) {
    case 'system': case 'developer': composition.systemBytes += bytes; break;
    case 'user': composition.userBytes += bytes; break;
    case 'assistant': composition.assistantBytes += bytes; break;
    case 'tool': case 'function': composition.toolResultBytes += bytes; break;
    default: composition.otherMessageBytes += bytes;
  }
}

const frame = (event: string, data: Obj, output?: ClientOutputKind): Frame => ({ event, data: JSON.stringify({ type: event, ...data }), ...(output ? { output } : {}) });
const visibleText = (text: unknown) => typeof text === 'string' && /\S/.test(text) ? 'text' as const : undefined;

// Chat Completions
interface ChatUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  prompt_tokens_details?: { cached_tokens: number };
  completion_tokens_details?: { reasoning_tokens: number };
}
// Preserve the legacy JSON encoding without presenting its fallback zeros as
// measured token counts to streaming clients. Entries die with their response.
const encodedChatUsage = new WeakMap<Obj, ChatUsage | null>();
function measuredChatUsage(input: unknown, output: unknown, cached?: unknown, reasoning?: unknown): ChatUsage | null {
  if (typeof input !== 'number' || !Number.isSafeInteger(input) || input < 0
    || typeof output !== 'number' || !Number.isSafeInteger(output) || output < 0
    || !Number.isSafeInteger(input + output)) return null;
  const cachedTokens = measuredCachedTokens(cached, input);
  const reasoningTokens = validReasoningTokens(reasoning);
  return {
    prompt_tokens: input,
    completion_tokens: output,
    total_tokens: input + output,
    ...(cachedTokens === undefined ? {} : { prompt_tokens_details: { cached_tokens: cachedTokens } }),
    ...(reasoningTokens === undefined ? {} : { completion_tokens_details: { reasoning_tokens: reasoningTokens } })
  };
}

function chatValue(result: Completion, model: string, id = randomUUID(), created = Math.floor(Date.now() / 1000)) {
  const input = result.inputTokens ?? 0, output = result.outputTokens ?? 0;
  const cachedChat = measuredCachedTokens(result.cachedInputTokens, result.inputTokens);
  const reasoningTokens = completionReasoningTokens(result);
  const reasoningContent = typeof result.reasoning === 'string' && result.reasoning.length > 0 ? result.reasoning : undefined;
  const value = {
    id: `chatcmpl-${id}`, object: 'chat.completion', created, model,
    choices: [{
      index: 0,
      message: {
        role: 'assistant', content: result.text || null,
        ...(reasoningContent !== undefined ? { reasoning_content: reasoningContent } : {}),
        ...(result.calls?.length ? { tool_calls: result.calls } : {})
      },
      finish_reason: result.finishReason ?? (result.calls?.length ? 'tool_calls' : 'stop')
    }],
    usage: {
      prompt_tokens: input, completion_tokens: output, total_tokens: input + output,
      ...(cachedChat === undefined ? {} : { prompt_tokens_details: { cached_tokens: cachedChat } }),
      ...(reasoningTokens === undefined ? {} : { completion_tokens_details: { reasoning_tokens: reasoningTokens } })
    }
  };
  encodedChatUsage.set(value, measuredChatUsage(result.inputTokens, result.outputTokens, result.cachedInputTokens, reasoningTokens));
  return value;
}

function chatFrames(value: Obj, includeUsage: boolean) {
  const base = { id: value.id, object: 'chat.completion.chunk', created: value.created, model: value.model };
  const chunk = (delta: Obj, finish: unknown = null, output: ClientOutputKind | undefined = visibleText(delta.content)): Frame => ({
    data: JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }], ...(includeUsage ? { usage: null } : {}) }),
    ...(output ? { output } : {})
  });
  function finish(result: Obj, emittedReasoning = false, live = false) {
    const choice = object(array(result.choices)[0]), message = object(choice.message);
    const out: Frame[] = [];
    if (!emittedReasoning && typeof message.reasoning_content === 'string' && message.reasoning_content) out.push(chunk({ reasoning_content: message.reasoning_content }));
    if (!live && message.content) out.push(chunk({ content: message.content }));
    array(message.tool_calls).forEach((c, index) => out.push(chunk({ tool_calls: [{ ...object(c), index }] }, null, 'tool')));
    out.push(chunk({}, choice.finish_reason));
    if (includeUsage) {
      const raw = object(result.usage);
      const rawInput = typeof raw.prompt_tokens === 'number' ? raw.prompt_tokens : undefined;
      const usage = encodedChatUsage.has(result) ? encodedChatUsage.get(result)!
        : measuredChatUsage(raw.prompt_tokens, raw.completion_tokens, extractCachedInputTokens(raw, rawInput), extractReasoningTokens(raw));
      out.push({ data: JSON.stringify({ ...base, choices: [], usage }) });
    }
    out.push({ data: '[DONE]' });
    return out;
  }
  return { start: [chunk({ role: 'assistant', content: '' })], chunk, finish };
}

const chatCodec: WireCodec = {
  api: 'chat',
  allowsSetupProbe: true,
  capturesVerifiedCredentials: true,
  allowsPiSession: true,
  includeUsage: body => object(body.stream_options).include_usage === true,
  ...imageFields('messages'),
  measureComposition: body => measure(body, totals => {
    for (const value of array(body.messages)) countMessage(totals, object(value).role, value);
  }),
  decodeBody: (body, original) => decodeConversation(body, original, plainTurn, body.tool_choice === 'required'),
  encode: (result, model) => ({ value: chatValue(result, model) }),
  events(value, options) {
    const frames = chatFrames(value, !!options.includeUsage);
    return [...frames.start, ...frames.finish(value)];
  },
  openLiveStream(model, _, includeUsage) {
    const id = randomUUID(), created = Math.floor(Date.now() / 1000);
    const frames = chatFrames({ id: `chatcmpl-${id}`, created, model }, includeUsage);
    let emittedReasoning = false;
    return {
      start: frames.start,
      delta(kind, text) {
        if (kind === 'text') return [frames.chunk({ content: text })];
        emittedReasoning = true;
        return [frames.chunk({ reasoning_content: text })];
      },
      finish: result => frames.finish(chatValue(result, model, id, created), emittedReasoning, true),
      fail: err => ({ data: JSON.stringify({ error: { type: 'server_error', code: err.code, message: err.message } }) })
    };
  },
  invalidRequestBody,
  invalidSetupBody: { error: { type: 'server_error', code: 'invalid_setup_call', message: 'Invalid setup tool reply' } },
  errorBody(err, request) {
    const error = sourceError(err, request);
    const { request_refused_routes, request_bytes } = error.retry;
    return { error: {
      ...error,
      ...(request_refused_routes ? { request_refused_routes } : {}),
      ...(err instanceof PoolExhaustedError ? { request_bytes } : {})
    } };
  }
};

// Messages
function messagesTurn(m: Obj): Message[] {
  if (typeof m.content === 'string') return plainTurn(m);
  const role = String(m.role);
  const reasoning = assistantReasoning(m);
  const blocks = array(m.content).map(object);
  const thinking = role === 'assistant'
    ? blocks.filter(b => b.type === 'thinking' && typeof b.thinking === 'string' && b.thinking.length > 0).map(b => String(b.thinking)).join('\n') || undefined
    : undefined;
  const calls: ToolCall[] = blocks.filter(b => b.type === 'tool_use').map(b => ({ id: String(b.id), type: 'function', function: { name: String(b.name), arguments: historicalArguments(b.input) } }));
  const message = decodeMessageContent(role, blocks.filter(b => b.type !== 'tool_use' && b.type !== 'tool_result'));
  const { content } = message;
  const hasContent = content.length > 0;
  const reasoningContent = reasoning ?? thinking;
  const turn: Message[] = hasContent || calls.length ? [{ role, ...message, ...(reasoningContent ? { reasoning_content: reasoningContent } : {}), ...(calls.length ? { tool_calls: calls } : {}) }] : [];
  // Results answer the assistant's tool calls, so they must directly follow them. Claude Code adds
  // reminders and queued commands as text blocks beside the results; that text comes after them.
  return [...blocks.filter(b => b.type === 'tool_result').map(b => ({ role: 'tool', content: decodeContent(b.content), tool_call_id: String(b.tool_use_id) })), ...turn];
}
function toolInput(arguments_: string): unknown {
  try { return JSON.parse(arguments_ || '{}'); } catch { return arguments_; }
}
function messageValue(result: Completion, model: string, id = randomUUID()) {
  const input = result.inputTokens ?? 0, output = result.outputTokens ?? 0;
  return {
    id: `msg_${id}`, type: 'message', role: 'assistant', model,
    content: [
      ...(result.text ? [{ type: 'text', text: result.text }] : []),
      ...(result.calls ?? []).map(c => ({ type: 'tool_use', id: c.id, name: c.function.name, input: toolInput(c.function.arguments) }))
    ],
    stop_reason: result.finishReason === 'length' ? 'max_tokens' : result.calls?.length ? 'tool_use' : 'end_turn',
    stop_sequence: null, usage: { input_tokens: input, output_tokens: output }
  };
}
function messageStart(value: Obj) {
  return frame('message_start', { message: { ...value, content: [], stop_reason: null, usage: { ...object(value.usage), output_tokens: 0 } } });
}
const blockStart = (index: number, content_block: Obj) => frame('content_block_start', { index, content_block });
const blockDelta = (index: number, delta: Obj) => frame('content_block_delta', { index, delta });
const blockStop = (index: number, output?: ClientOutputKind) => frame('content_block_stop', { index }, output);
const emptyText = { type: 'text', text: '' };
const textDelta = (index: number, text: unknown) => frame('content_block_delta', { index, delta: { type: 'text_delta', text } }, visibleText(text));

function messageFinish(value: Obj, offset = 0): Frame[] {
  const out: Frame[] = [];
  array(value.content).forEach((v, i) => {
    const b = object(v), tool = b.type === 'tool_use', index = i + offset;
    out.push(blockStart(index, tool ? { ...b, input: {} } : emptyText),
      tool ? blockDelta(index, { type: 'input_json_delta', partial_json: JSON.stringify(b.input) }) : textDelta(index, b.text),
      blockStop(index, tool ? 'tool' : undefined));
  });
  out.push(frame('message_delta', { delta: { stop_reason: value.stop_reason, stop_sequence: null }, usage: { output_tokens: object(value.usage).output_tokens } }),
    frame('message_stop', {}));
  return out;
}

const messagesCodec: WireCodec = {
  api: 'messages',
  ...imageFields('messages'),
  measureComposition: body => measure(body, composition => {
    if (body.system != null) composition.systemBytes += jsonBytes(body.system);
    for (const value of array(body.messages)) {
      const message = object(value);
      let payload = value;
      if (Array.isArray(message.content)) {
        const content = message.content.filter(block => {
          if (object(block).type !== 'tool_result') return true;
          composition.toolResultBytes += jsonBytes(block);
          return false;
        });
        if (content.length !== message.content.length) {
          if (!content.length) continue;
          payload = { ...message, content };
        }
      }
      countMessage(composition, message.role, payload);
    }
  }),
  decodeBody(body, original) {
    const choice = object(body.tool_choice);
    return decodeConversation(body, original, messagesTurn, body.tool_choice === 'required' || choice.type === 'any', choice.type === 'tool' ? choice.name : undefined);
  },
  encode: (result, model) => ({ value: messageValue(result, model) }),
  events: value => [messageStart(value), ...messageFinish(value)],
  openLiveStream(model) {
    const id = randomUUID();
    return {
      start: [messageStart(messageValue({ text: '' }, model, id)), blockStart(0, emptyText)],
      delta: (kind, text) => kind === 'text' ? [textDelta(0, text)] : [],
      finish: result => [blockStop(0), ...messageFinish(messageValue({ ...result, text: '' }, model, id), 1)],
      fail: err => frame('error', { error: { type: 'api_error', message: err.message } })
    };
  },
  invalidRequestBody: err => ({ type: 'error', ...invalidRequestBody(err) }),
  errorBody: (err, request) => ({ type: 'error', error: sourceError(err, request, 'api_error') })
};

// Responses
// Responses input is a flat item list. Parallel function_call items form one assistant turn, and message
// items that arrive while calls are unanswered wait until the matching outputs, so results stay adjacent.
function responsesMessages(items: unknown[]): Message[] {
  const out: Message[] = [], pending = new Set<string>(), held: Message[] = [];
  const flush = () => { if (!pending.size) out.push(...held.splice(0)); };
  for (const v of items) {
    const m = object(v);
    if (m.type === 'function_call_output' || m.type === 'custom_tool_call_output') {
      pending.delete(String(m.call_id));
      const content = typeof m.output === 'string' ? m.output : hasImage(m.output) ? decodeContent(m.output) : JSON.stringify(m.output) ?? '';
      out.push({ role: 'tool', content, tool_call_id: String(m.call_id) });
      flush();
    } else if (m.type === 'function_call' || m.type === 'custom_tool_call') {
      if (m.type === 'custom_tool_call' && (typeof m.call_id !== 'string' || typeof m.name !== 'string' || typeof m.input !== 'string')) continue;
      const customInput = m.type === 'custom_tool_call' && typeof m.input === 'string' ? m.input : undefined;
      const call: ToolCall = { id: String(m.call_id), type: 'function', function: {
        name: typeof m.namespace === 'string' ? `${m.namespace}__${String(m.name)}` : String(m.name),
        arguments: customInput === undefined ? historicalArguments(m.arguments) : JSON.stringify({ input: customInput }),
      }, ...(customInput === undefined ? {} : { customInput }) };
      const last = out.at(-1);
      if (last?.role === 'assistant' && last.tool_calls?.length && !held.length && !last.content) last.tool_calls.push(call);
      else out.push({ role: 'assistant', content: '', tool_calls: [call] });
      pending.add(call.id);
    } else if (!m.type || m.type === 'message') {
      const role = String(m.role ?? 'user');
      const message: Message = { role, ...decodeMessageContent(role, m.content) };
      if (pending.size) held.push(message); else out.push(message);
    }
  }
  out.push(...held);
  return out;
}
function decodeResponses(body: Obj, original: Obj): DecodedBody {
  const messages: Message[] = typeof body.input === 'string' ? [{ role: 'user', content: body.input }] : responsesMessages(array(body.input));
  if (body.instructions) messages.unshift({ role: 'developer', content: text(body.instructions) });
  if (!messages.length) throw new Error('Provide messages or input');
  const responseNamespaces = new Map<string, { namespace: string; name: string }>();
  const tools: Tool[] = array(body.tools).flatMap((v): Tool[] => {
    const t = object(v);
    if (t.type === 'namespace' && typeof t.name === 'string') {
      const namespace = t.name;
      return array(t.tools).flatMap((value): Tool[] => {
        const child = object(value);
        if (child.type !== 'function' || typeof child.name !== 'string') return [];
        const name = `${namespace}__${child.name}`;
        responseNamespaces.set(name, { namespace, name: child.name });
        return [{ type: 'function', function: { name, parameters: child.parameters ?? {}, ...(typeof child.description === 'string' ? { description: child.description } : {}) } }];
      });
    }
    return decodeTool(t);
  });
  const turns = typeof original.input === 'string' ? [{ role: 'user', content: original.input }] : array(original.input);
  const users = turns.map(object).filter(m => m.role === 'user' || (!m.role && !m.type));
  const choice = object(body.tool_choice);
  const required = body.tool_choice === 'required' && tools.some(t => t.type === 'function' || t.type === 'custom');
  const request = decoded(body, messages, users, tools, required, choice.type === 'custom' ? choice.name : undefined);
  if (responseNamespaces.size) request.responseNamespaces = responseNamespaces;
  return request;
}
function responsesUsage(result: Completion) {
  const input = result.inputTokens ?? 0, output = result.outputTokens ?? 0;
  // OpenAI Responses clients expect input_tokens_details.cached_tokens to stay present;
  // substitute real measurements whenever available and fall back to 0 when unknown.
  const cached = measuredCachedTokens(result.cachedInputTokens, result.inputTokens) ?? 0;
  const reasoning = completionReasoningTokens(result) ?? 0;
  return {
    input_tokens: input,
    output_tokens: output,
    total_tokens: input + output,
    input_tokens_details: { cached_tokens: cached },
    output_tokens_details: { reasoning_tokens: reasoning }
  };
}
function responsesCallItem(call: ToolCall, status: string, namespaces?: Namespaces): Obj {
  const name = namespaces?.get(call.function.name) ?? { name: call.function.name };
  if (call.customInput !== undefined) return { id: `ctc_${call.id}`, type: 'custom_tool_call', status, call_id: call.id, ...name, input: call.customInput };
  return { id: `fc_${call.id}`, type: 'function_call', status, call_id: call.id, ...name, arguments: call.function.arguments };
}

function responseValue(result: Completion, model: string, namespaces?: Namespaces, id = randomUUID(), created = Math.floor(Date.now() / 1000), live = false) {
  const status = result.finishReason === 'length' ? 'incomplete' : 'completed';
  return {
    id: `resp_${id}`, object: 'response', created_at: created, status, error: null,
    incomplete_details: status === 'incomplete' ? { reason: 'max_output_tokens' } : null, model,
    output: [
      ...(live || result.text ? [{
        id: `msg_${id}`, type: 'message', status, role: 'assistant',
        content: [{ type: 'output_text', text: result.text, annotations: [] }]
      }] : []),
      ...(result.calls ?? []).map(c => responsesCallItem(c, status, namespaces))
    ],
    usage: responsesUsage(result), parallel_tool_calls: true, tools: [], tool_choice: 'auto'
  };
}

function numberedResponseFrame(): typeof frame {
  let sequence = 0;
  return (event, data, output) => frame(event, { ...data, sequence_number: sequence++ }, output);
}

function responseFrames(emit = numberedResponseFrame()) {
  const start = (value: Obj) => ['response.created', 'response.in_progress'].map(event =>
    emit(event, { response: { ...value, status: 'in_progress', incomplete_details: null, output: [], usage: null } }));
  function itemFrames(item: Obj, output_index: number) {
    const common = { item_id: item.id, output_index, content_index: 0 };
    const part = object(array(item.content)[0]);
    const custom = item.type === 'custom_tool_call', tool = custom || item.type === 'function_call';
    const field = custom ? 'input' : 'arguments';
    const event = custom ? 'response.custom_tool_call_input' : 'response.function_call_arguments';
    return {
      start: () => [emit('response.output_item.added', { output_index, item: { ...item, status: 'in_progress', [tool ? field : 'content']: tool ? '' : [] } }),
        ...(tool ? [] : [emit('response.content_part.added', { ...common, part: { ...part, text: '' } })])],
      delta: (text = part.text) => tool ? emit(`${event}.delta`, { ...common, delta: item[field] })
        : emit('response.output_text.delta', { ...common, delta: text, logprobs: [] }, visibleText(text)),
      finish: () => [
        ...(tool ? [emit(`${event}.done`, { ...common, [field]: item[field] })] : [
          emit('response.output_text.done', { ...common, text: part.text, logprobs: [] }),
          emit('response.content_part.done', { ...common, part })
        ]),
        emit('response.output_item.done', { output_index, item }, tool ? 'tool' : undefined)
      ]
    };
  }
  function finish(value: Obj, live = false) {
    const out = array(value.output).flatMap((v, index) => {
      const item = itemFrames(object(v), index);
      if (live && index === 0) return item.finish();
      return [...item.start(), item.delta(), ...item.finish()];
    });
    out.push(emit(value.status === 'incomplete' ? 'response.incomplete' : 'response.completed', { response: value }));
    return out;
  }
  return { start, itemFrames, finish, emit };
}

function responseEvents(value: Obj, frames = responseFrames()) {
  return [...frames.start(value), ...frames.finish(value)];
}

const responsesCodec: WireCodec = {
  api: 'responses',
  allowsCodexCwdMarker: true,
  previousResponseId: body => body.previous_response_id,
  ...imageFields('input'),
  measureComposition: body => measure(body, composition => {
    composition.toolCount = array(body.tools).reduce<number>((count, value) => {
      const tool = object(value);
      return count + (tool.type === 'namespace' ? array(tool.tools).length : 1);
    }, 0);
    if (body.instructions != null) composition.systemBytes += jsonBytes(body.instructions);
    if (typeof body.input === 'string') composition.userBytes += jsonBytes(body.input);
    for (const value of array(body.input)) {
      const message = object(value);
      let role = message.role;
      switch (message.type) {
        case 'function_call_output': case 'custom_tool_call_output': role = 'tool'; break;
        case 'function_call': case 'custom_tool_call': case 'reasoning': role = 'assistant'; break;
        case 'message': case undefined: role ??= 'user'; break;
      }
      countMessage(composition, role, value);
    }
  }),
  decodeBody: decodeResponses,
  validateToolChoice(body) {
    const { type } = object(body.tool_choice);
    if (isHostedSearchToolType(type)) throw new Error(`Unsupported tool choice "${type}"`);
  },
  encode(result, model, namespaces) {
    const value = responseValue(result, model, namespaces);
    return { value, responseId: value.id };
  },
  events: value => responseEvents(value),
  openLiveStream(model, namespaces) {
    const id = randomUUID(), created = Math.floor(Date.now() / 1000);
    const value = (result: Completion) => responseValue(result, model, namespaces, id, created, true);
    const initial = value({ text: '' });
    const frames = responseFrames();
    const message = frames.itemFrames(object(initial.output[0]), 0);
    return {
      responseId: initial.id,
      includesFinalText: true,
      start: [...frames.start(initial), ...message.start()],
      delta: (kind, text) => kind === 'text' ? [message.delta(text)] : [],
      finish: result => frames.finish(value(result), true),
      fail: err => frames.emit('error', { code: err.code, message: err.message })
    };
  },
  invalidRequestBody,
  errorBody: (err, request) => ({ error: sourceError(err, request) })
};

export function wireCodec(api: string): WireCodec {
  if (api === 'messages') return messagesCodec;
  if (api === 'responses') return responsesCodec;
  return chatCodec;
}

export function encode(result: Completion, model: string, api: string, namespaces?: Namespaces) {
  return wireCodec(api).encode(result, model, namespaces).value;
}
export function events(value: Obj, api: string, options: { includeUsage?: boolean } = {}): Frame[] {
  const codec = wireCodec(api);
  // Historically only events uses unnumbered Responses framing for unknown protocols.
  return codec.api === api ? codec.events(value, options) : responseEvents(value, responseFrames(frame));
}
