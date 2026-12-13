import { publicRepositoryLookup } from './public-repository.js';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { codexProjectPrefix, housekeeping, taskTurns, userText } from './harness.js';
import { PoolExhaustedError, REASONING_EFFORTS, RequestError, SourceError, answeredBy, answeredModel, clientTextBlocks, completionResponseBytes, effectiveReasoningEffort, endingOf, estimatedRequestBytes, extractCachedInputTokens, extractReasoningText, extractReasoningTokens, isHostedSearchToolType, messageText, needsFunctionTools, observeRequestInput, validCachedInputTokens, validReasoningTokens } from './source-contract.js';
import { currentStreamReplyId, takeBufferedStreamReasoning } from './attempt-context.js';
import { AccountParkingError } from './provider-error.js';
import type { Sources } from './source.js';
import type { Completion, ContentPart, ImageContentPart, Message, MessageContent, ModelRequest, ReasoningEffort, Tool, ToolCall } from './source-contract.js';
import type { StreamTextObserver } from './attempt-context.js';
import { currentDiagnosticContext, withDiagnosticContext } from './diagnostic-types.js';
import type { DiagnosticContext, RequestComposition } from './diagnostic-types.js';
import { OBSERVATION_PATH, observationLimit, observeDaemon } from './observe.js';
import type { ObservationRuntime } from './observe.js';
import { rememberImageLabel } from './image-input.js';
type Obj = Record<string, unknown>;
const object = (v: unknown): Obj => v && typeof v === 'object' && !Array.isArray(v) ? v as Obj : {};
const array = (v: unknown): unknown[] => Array.isArray(v) ? v : [];
// Retry times for pool exhaustion when the router has no future reset to report.
const EXHAUSTED_RETRY_AFTER_SECONDS = 60;
const TRANSIENT_RETRY_AFTER_SECONDS = 1;
// A source that refused, is not installed or is not signed in is a setup problem, not an outage.
// 424 keeps it out of 5xx retry loops while the body code names the cause.
const sourceConfigurationCodes = new Set<string>(['refused', 'logged_out', 'not_installed']);
const SESSION_ID_MAX = 256;
const SESSION_ID_CONTROL = /[\u0000-\u001f\u007f]/;
const SESSION_HEADERS = [
  'x-grunt-session-id',
  'x-claude-code-session-id',
  'x-opencode-session-id',
  'x-opencode-session',
  'x-session-id',
  'session-id',
  'session_id',
  'x-session-affinity',
  'thread-id'
] as const;
function cleanSessionId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > SESSION_ID_MAX || SESSION_ID_CONTROL.test(trimmed)) return undefined;
  return trimmed;
}
function claudeMetadataSessionId(userId: unknown): string | undefined {
  if (typeof userId !== 'string') return undefined;
  const trimmed = userId.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('{')) {
    try { return cleanSessionId(object(JSON.parse(trimmed)).session_id); }
    catch { return undefined; }
  }
  const match = /_session_([^\s]+)$/.exec(trimmed);
  return match ? cleanSessionId(match[1]) : undefined;
}
function conversationSessionId(value: unknown): string | undefined {
  if (typeof value === 'string') return cleanSessionId(value);
  return cleanSessionId(object(value).id);
}
function bodySessionId(body: Obj): string | undefined {
  const metadata = object(body.metadata);
  const clientMetadata = object(body.client_metadata);
  return cleanSessionId(body.session_id)
    ?? cleanSessionId(body.prompt_cache_key)
    ?? conversationSessionId(body.conversation)
    ?? cleanSessionId(metadata.session_id)
    ?? claudeMetadataSessionId(metadata.user_id)
    ?? cleanSessionId(clientMetadata.session_id)
    ?? cleanSessionId(body.previous_response_id);
}
function headerSessionId(c: Context): string | undefined {
  for (const name of SESSION_HEADERS) {
    const value = cleanSessionId(c.req.header(name));
    if (value) return value;
  }
  return undefined;
}
function scratchCwd(seed: string): string {
  return join(process.env.XDG_STATE_HOME || join(homedir(), '.local/state'), 'grunt/scratch', createHash('sha256').update(seed).digest('hex').slice(0, 24));
}
// A saved conversation can hold a call whose arguments were never a JSON object: a reply cut off by its
// output limit and stored by the client, or an empty or non-object value. The client already ran or
// rejected that call, so only the unusable arguments are replaced, by "{}"; id, name and result stay.
// Valid arguments pass through byte for byte, so the same history always yields the same request.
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
function bodyHasImage(body: Obj, api: string): boolean {
  const turns = api === 'responses' ? body.input : body.messages;
  return Array.isArray(turns) && turns.some(value => {
    const m = object(value);
    return hasImage(m.content) || hasImage(m.output);
  });
}
function supportedImageUrl(url: string): boolean {
  if (IMAGE_DATA_URL.test(url)) return true;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password;
  } catch { return false; }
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
// Content positions only: tool arguments that happen to hold {"type":"image"} are never touched.
function withoutImages(body: Obj, api: string): Obj {
  const turns = api === 'responses' ? body.input : body.messages;
  if (!Array.isArray(turns)) return body;
  const swapped = turns.map(value => {
    const m = object(value);
    if (!hasImage(m.content) && !hasImage(m.output)) return value;
    return { ...m, ...(hasImage(m.content) ? { content: noImages(m.content) } : {}), ...(hasImage(m.output) ? { output: text(noImages(m.output)) } : {}) };
  });
  return { ...body, [api === 'responses' ? 'input' : 'messages']: swapped };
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
function workingDirectory(context: string) {
  const matches = [...context.matchAll(/(?:<cwd>\s*([^<\n]+)\s*<\/cwd>|(?:Working directory|Current working directory|Primary working directory|cwd):\s*([^\n<]+))/gi)];
  const absolute = matches.filter(m => isAbsolute((m[1] ?? m[2] ?? '').trim()));
  const inferred = absolute.find(m => /^Primary working directory:/i.test(m[0])) ?? absolute[0];
  return (inferred?.[1] ?? inferred?.[2])?.trim();
}

// Codex appends UserPromptSubmit output as a developer message after the user's turn.
function takeCodexDirectoryMarker(request: ModelRequest): string | undefined {
  const prefix = 'grunt-codex-cwd=';
  let marker: string | undefined;
  request.messages = request.messages.filter(message => {
    if (message.role === 'user') marker = undefined;
    if (message.role !== 'developer' || typeof message.content !== 'string' || !message.content.startsWith(prefix)) return true;
    marker = marker === undefined ? message.content.slice(prefix.length) : '';
    return false;
  });
  return marker;
}

export function decode(original: Obj, api: string, fallback?: string, options: { omitImages?: boolean } = {}): ModelRequest & {
  cwdSource: 'request' | 'fallback' | 'scratch';
  responseNamespaces?: ReadonlyMap<string, { namespace: string; name: string }>;
} {
  // Only the messages are rewritten. The task key (userMessages) still comes from the original turns, so stickiness is the same
  // with or without the note.
  const body = options.omitImages ? withoutImages(original, api) : original;
  let messages: Message[];
  if (api === 'responses') {
    messages = typeof body.input === 'string' ? [{ role: 'user', content: body.input }] : responsesMessages(array(body.input));
    if (body.instructions) messages.unshift({ role: 'developer', content: text(body.instructions) });
  } else {
    messages = array(body.messages).flatMap(v => {
      const m = object(v);
      const role = String(m.role);
      const reasoning = assistantReasoning(m);
      if (api !== 'messages' || typeof m.content === 'string') return [{ role, ...decodeMessageContent(role, m.content), ...(reasoning ? { reasoning_content: reasoning } : {}), ...(m.tool_calls !== undefined && m.tool_calls !== null ? { tool_calls: historicalCalls(m.tool_calls) } : {}), ...(m.tool_call_id ? { tool_call_id: String(m.tool_call_id) } : {}) }];
      const blocks = array(m.content).map(object);
      const thinking = role === 'assistant'
        ? blocks.filter(b => b.type === 'thinking' && typeof b.thinking === 'string' && b.thinking.length > 0).map(b => String(b.thinking)).join('\n') || undefined
        : undefined;
      const calls: ToolCall[] = blocks.filter(b => b.type === 'tool_use').map(b => ({ id: String(b.id), type: 'function', function: { name: String(b.name), arguments: historicalArguments(b.input) } }));
      const message = decodeMessageContent(role, blocks.filter(b => b.type !== 'tool_use' && b.type !== 'tool_result'));
      const { content } = message;
      const hasContent = typeof content === 'string' ? content.length > 0 : content.length > 0;
      const reasoningContent = reasoning ?? thinking;
      const turn: Message[] = hasContent || calls.length ? [{ role, ...message, ...(reasoningContent ? { reasoning_content: reasoningContent } : {}), ...(calls.length ? { tool_calls: calls } : {}) }] : [];
      // Results answer the assistant's tool calls, so they must directly follow them. Claude Code adds
      // reminders and queued commands as text blocks beside the results; that text comes after them.
      return [...blocks.filter(b => b.type === 'tool_result').map(b => ({ role: 'tool', content: decodeContent(b.content), tool_call_id: String(b.tool_use_id) })), ...turn];
    });
    if (body.system) messages.unshift({ role: 'system', content: text(body.system) });
  }
  if (!messages.length) throw new Error('Provide messages or input');
  const responseNamespaces = new Map<string, { namespace: string; name: string }>();
  const tools: Tool[] = array(body.tools).flatMap((v): Tool[] => {
    const t = object(v), f = object(t.function ?? t);
    if (api === 'responses' && t.type === 'namespace' && typeof t.name === 'string') {
      const namespace = t.name;
      return array(t.tools).flatMap((value): Tool[] => {
        const child = object(value);
        if (child.type !== 'function' || typeof child.name !== 'string') return [];
        const name = `${namespace}__${child.name}`;
        responseNamespaces.set(name, { namespace, name: child.name });
        return [{ type: 'function', function: { name, parameters: child.parameters ?? {}, ...(typeof child.description === 'string' ? { description: child.description } : {}) } }];
      });
    }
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
  });
  const context = messages.filter(m => ['system', 'developer'].includes(m.role) || /<environment_context>|# Environment/.test(messageText(m.content))).map(m => messageText(m.content)).join('\n');
  const namedCwd = typeof body.cwd === 'string' ? body.cwd : workingDirectory(context);
  const rawTurns = api === 'responses' ? (typeof original.input === 'string' ? [{ role: 'user', content: original.input }] : array(original.input)) : array(original.messages);
  const userMessages = rawTurns.map(object).filter(m => (m.role === 'user' || (api === 'responses' && !m.role && !m.type)))
    .map(m => userText(typeof m.content === 'string' ? m.content : wireUserTextBlocks(m.content)))
    .filter(t => t.length > 0);
  const sessionId = bodySessionId(original);
  const cwdSource = namedCwd !== undefined ? 'request' : fallback !== undefined ? 'fallback' : 'scratch';
  const cwd = namedCwd ?? fallback ?? scratchCwd(sessionId ? `session:${sessionId}` : (userMessages[0] ?? ''));
  if (!isAbsolute(cwd)) throw new Error('Working directory must be an absolute path');
  const tokens = body.max_tokens ?? body.max_output_tokens ?? body.max_completion_tokens;
  const model = String(body.model ?? 'grunt');
  const reasoningEffort = effectiveReasoningEffort({ model, messages, tools, reasoningEffort: decodeReasoningEffort(original) });
  const imageInput = !options.omitImages && messages.some(message => Array.isArray(message.content) && message.content.some(part => part.type === 'image_url'));
  const choice = object(body.tool_choice);
  if (api === 'responses' && isHostedSearchToolType(choice.type)) throw new Error(`Unsupported tool choice "${choice.type}"`);
  const anyFunction = (body.tool_choice === 'required' || api === 'messages' && choice.type === 'any')
    && (api === 'responses' ? tools.some(tool => tool.type === 'function' || tool.type === 'custom')
      : tools.length > 0 && tools.every(tool => tool.type === 'function'));
  const selectedName = choice.type === 'function' ? object(choice.function).name ?? choice.name
    : api === 'messages' && choice.type === 'tool' || api === 'responses' && choice.type === 'custom' ? choice.name : undefined;
  const namedFunction = typeof selectedName === 'string' && tools.some(tool => choice.type === 'custom'
    ? tool.type === 'custom' && 'name' in tool && tool.name === selectedName
    : tool.type === 'function' && object(tool.function).name === selectedName);
  const expectedFunctionCall = namedFunction ? { name: selectedName } : anyFunction ? {} : undefined;
  return { model, messages, userMessages, tools, cwd, cwdSource, ...(sessionId ? { sessionId } : {}), ...(expectedFunctionCall ? { expectedFunctionCall } : {}), ...(responseNamespaces.size ? { responseNamespaces } : {}), stream: body.stream === true, ...(imageInput ? { imageInput: true } : {}), ...(typeof tokens === 'number' ? { maxTokens: tokens } : {}), ...(reasoningEffort !== undefined ? { reasoningEffort } : {}) };
}
function toolInput(arguments_: string): unknown {
  try { return JSON.parse(arguments_ || '{}'); } catch { return arguments_; }
}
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
function measuredCachedTokens(cached: unknown, input: unknown): number | undefined {
  const validInput = typeof input === 'number' && Number.isSafeInteger(input) && input >= 0 ? input : undefined;
  if (validInput === undefined) return undefined;
  return validCachedInputTokens(cached, validInput);
}
function completionReasoningTokens(result: Completion): number | undefined {
  return validReasoningTokens(result.reasoningTokens ?? endingOf(result)?.reasoningTokens);
}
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
function responsesCallItem(call: ToolCall, status: string, namespaces?: ReadonlyMap<string, { namespace: string; name: string }>): Obj {
  const name = namespaces?.get(call.function.name) ?? { name: call.function.name };
  if (call.customInput !== undefined) return { id: `ctc_${call.id}`, type: 'custom_tool_call', status, call_id: call.id, ...name, input: call.customInput };
  return { id: `fc_${call.id}`, type: 'function_call', status, call_id: call.id, ...name, arguments: call.function.arguments };
}

export function encode(result: Completion, model: string, api: string, namespaces?: ReadonlyMap<string, { namespace: string; name: string }>) {
  const id = randomUUID(), input = result.inputTokens ?? 0, output = result.outputTokens ?? 0;
  if (api === 'messages') return { id: `msg_${id}`, type: 'message', role: 'assistant', model, content: [...(result.text ? [{ type: 'text', text: result.text }] : []), ...(result.calls ?? []).map(c => ({ type: 'tool_use', id: c.id, name: c.function.name, input: toolInput(c.function.arguments) }))], stop_reason: result.finishReason === 'length' ? 'max_tokens' : result.calls?.length ? 'tool_use' : 'end_turn', stop_sequence: null, usage: { input_tokens: input, output_tokens: output } };
  const status = result.finishReason === 'length' ? 'incomplete' : 'completed';
  if (api === 'responses') return { id: `resp_${id}`, object: 'response', created_at: Math.floor(Date.now() / 1000), status, error: null, incomplete_details: status === 'incomplete' ? { reason: 'max_output_tokens' } : null, model, output: [...(result.text ? [{ id: `msg_${id}`, type: 'message', status, role: 'assistant', content: [{ type: 'output_text', text: result.text, annotations: [] }] }] : []), ...(result.calls ?? []).map(c => responsesCallItem(c, status, namespaces))], usage: responsesUsage(result), parallel_tool_calls: true, tools: [], tool_choice: 'auto' };
  const cachedChat = measuredCachedTokens(result.cachedInputTokens, result.inputTokens);
  const reasoningTokens = completionReasoningTokens(result);
  const reasoningContent = typeof result.reasoning === 'string' && result.reasoning.length > 0 ? result.reasoning : undefined;
  const value = { id: `chatcmpl-${id}`, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model, choices: [{ index: 0, message: { role: 'assistant', content: result.text || null, ...(reasoningContent !== undefined ? { reasoning_content: reasoningContent } : {}), ...(result.calls?.length ? { tool_calls: result.calls } : {}) }, finish_reason: result.finishReason ?? (result.calls?.length ? 'tool_calls' : 'stop') }], usage: { prompt_tokens: input, completion_tokens: output, total_tokens: input + output, ...(cachedChat === undefined ? {} : { prompt_tokens_details: { cached_tokens: cachedChat } }), ...(reasoningTokens === undefined ? {} : { completion_tokens_details: { reasoning_tokens: reasoningTokens } }) } };
  encodedChatUsage.set(value, measuredChatUsage(result.inputTokens, result.outputTokens, result.cachedInputTokens, reasoningTokens));
  return value;
}
export function events(value: Obj, api: string, options: { includeUsage?: boolean } = {}): { event?: string; data: string }[] {
  const out: { event?: string; data: string }[] = [];
  let seq = 0;
  const push = (event: string, data: Obj) => out.push({ ...(api !== 'chat' ? { event } : {}), data: JSON.stringify(api === 'responses' ? { ...data, sequence_number: seq++ } : data) });
  if (api === 'chat') {
    const choice = object(array(value.choices)[0]), message = object(choice.message);
    const base = { id: value.id, object: 'chat.completion.chunk', created: value.created, model: value.model };
    const chunk = (delta: Obj, finish: unknown = null) => push('', { ...base, choices: [{ index: 0, delta, finish_reason: finish }], ...(options.includeUsage ? { usage: null } : {}) });
    chunk({ role: 'assistant', content: '' });
    if (typeof message.reasoning_content === 'string' && message.reasoning_content.length > 0) chunk({ reasoning_content: message.reasoning_content });
    if (message.content) chunk({ content: message.content });
    array(message.tool_calls).forEach((c, index) => chunk({ tool_calls: [{ ...object(c), index }] }));
    chunk({}, choice.finish_reason);
    if (options.includeUsage) {
      const raw = object(value.usage);
      const rawInput = typeof raw.prompt_tokens === 'number' ? raw.prompt_tokens : undefined;
      const usage = encodedChatUsage.has(value) ? encodedChatUsage.get(value)!
        : measuredChatUsage(raw.prompt_tokens, raw.completion_tokens, extractCachedInputTokens(raw, rawInput), extractReasoningTokens(raw));
      push('', { ...base, choices: [], usage });
    }
    out.push({ data: '[DONE]' });
  } else if (api === 'messages') {
    push('message_start', { type: 'message_start', message: { ...value, content: [], stop_reason: null, usage: { ...object(value.usage), output_tokens: 0 } } });
    array(value.content).forEach((v, index) => {
      const b = object(v), tool = b.type === 'tool_use';
      push('content_block_start', { type: 'content_block_start', index, content_block: tool ? { ...b, input: {} } : { type: 'text', text: '' } });
      push('content_block_delta', { type: 'content_block_delta', index, delta: tool ? { type: 'input_json_delta', partial_json: JSON.stringify(b.input) } : { type: 'text_delta', text: b.text } });
      push('content_block_stop', { type: 'content_block_stop', index });
    });
    push('message_delta', { type: 'message_delta', delta: { stop_reason: value.stop_reason, stop_sequence: null }, usage: { output_tokens: object(value.usage).output_tokens } });
    push('message_stop', { type: 'message_stop' });
  } else {
    for (const type of ['response.created', 'response.in_progress']) push(type, { type, response: { ...value, status: 'in_progress', incomplete_details: null, output: [], usage: null } });
    array(value.output).forEach((v, output_index) => {
      const item = object(v), custom = item.type === 'custom_tool_call', tool = custom || item.type === 'function_call';
      const field = custom ? 'input' : 'arguments';
      push('response.output_item.added', { type: 'response.output_item.added', output_index, item: tool ? { ...item, status: 'in_progress', [field]: '' } : { ...item, status: 'in_progress', content: [] } });
      const common = { item_id: item.id, output_index, content_index: 0 };
      if (tool) {
        const event = custom ? 'response.custom_tool_call_input' : 'response.function_call_arguments';
        push(`${event}.delta`, { type: `${event}.delta`, ...common, delta: item[field] });
        push(`${event}.done`, { type: `${event}.done`, ...common, [field]: item[field] });
      } else {
        const part = object(array(item.content)[0]);
        push('response.content_part.added', { type: 'response.content_part.added', ...common, part: { ...part, text: '' } });
        push('response.output_text.delta', { type: 'response.output_text.delta', ...common, delta: part.text, logprobs: [] });
        push('response.output_text.done', { type: 'response.output_text.done', ...common, text: part.text, logprobs: [] });
        push('response.content_part.done', { type: 'response.content_part.done', ...common, part });
      }
      push('response.output_item.done', { type: 'response.output_item.done', output_index, item });
    });
    const terminal = value.status === 'incomplete' ? 'response.incomplete' : 'response.completed';
    push(terminal, { type: terminal, response: value });
  }
  return out;
}
const removedWorkers = (c: Context) => {
  c.header('Cache-Control', 'no-store');
  return c.json({ ok: false, code: 'unavailable', error: { type: 'removed', message: 'Grunt subworkers were removed. Use your coding harness\'s own subagents; update or stop the installed grunt_delegate/grunt_spawn tools.' } }, 410);
};
type InferenceEndpoint = 'chat' | 'messages' | 'responses';
const inferenceEndpoints = new Map<string, InferenceEndpoint>([
  ['/v1/chat/completions', 'chat'], ['/v1/messages', 'messages'], ['/v1/responses', 'responses']
]);
const callerAgents = [['claude-code', /\bclaude-cli\b|\bclaude-code\b/i], ['codex', /\bcodex(?:[-_][\w-]+)?\b/i],
  ['opencode', /\bopencode\b/i], ['beeline', /\bbeeline\b/i], ['pi', /\bpi-coding-agent\b/i]] as const;

// Count compact UTF-8 JSON for each inbound message or instruction value, before
// decoding or routing can remove fields. Exclude the top-level request envelope.
function measureRequestComposition(body: Obj, api: InferenceEndpoint): RequestComposition | undefined {
  try {
    const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
    const tools = array(body.tools);
    const composition: RequestComposition = {
      systemBytes: 0, userBytes: 0, assistantBytes: 0, toolResultBytes: 0, otherMessageBytes: 0,
      toolDefinitionBytes: tools.length ? jsonBytes(tools) : 0,
      toolCount: tools.reduce<number>((count, value) => {
        const tool = object(value);
        return count + (api === 'responses' && tool.type === 'namespace' ? array(tool.tools).length : 1);
      }, 0)
    };
    const instructions = api === 'responses' ? body.instructions : api === 'messages' ? body.system : undefined;
    if (instructions != null) composition.systemBytes += jsonBytes(instructions);
    const input = api === 'responses' ? body.input : body.messages;
    if (api === 'responses' && typeof input === 'string') composition.userBytes += jsonBytes(input);
    for (const value of array(input)) {
      const message = object(value);
      let role = message.role;
      if (api === 'responses') {
        switch (message.type) {
          case 'function_call_output': case 'custom_tool_call_output': role = 'tool'; break;
          case 'function_call': case 'custom_tool_call': case 'reasoning': role = 'assistant'; break;
          case 'message': case undefined: role ??= 'user'; break;
        }
      }
      let payload = value;
      if (api === 'messages' && Array.isArray(message.content)) {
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
      const bytes = jsonBytes(payload);
      switch (role) {
        case 'system': case 'developer': composition.systemBytes += bytes; break;
        case 'user': composition.userBytes += bytes; break;
        case 'assistant': composition.assistantBytes += bytes; break;
        case 'tool': case 'function': composition.toolResultBytes += bytes; break;
        default: composition.otherMessageBytes += bytes;
      }
    }
    return composition;
  } catch {
    // Very deeply nested JSON can parse successfully but fail to serialize.
    // Diagnostics must never interfere with handling the request.
    return undefined;
  }
}

export function createLocalApp(sources: Sources, options: { cwd?: string; port?: number; log?: (cwd: string) => void; observation?: () => ObservationRuntime } = {}) {
  const app = new Hono<{ Variables: { streamFinished?: Promise<boolean>; inferenceBody: { body: Obj } | { error: unknown } } }>();
  const startedAt = Date.now();
  // Maps Responses API response IDs (resp_...) back to their root session, conversation anchor,
  // and scratch directory so multi-turn previous_response_id chains stay pinned under daemon defaults.
  const responseSessions = new Map<string, { sessionId?: string; conversationAnchor?: string; scratchCwd?: string }>();
  const publicRepository = publicRepositoryLookup();
  const rememberResponseSession = (respId: string, request: ModelRequest & { cwdSource?: 'request' | 'fallback' | 'scratch' }) => {
    const anchor = request.conversationAnchor ?? taskTurns(request)[0];
    responseSessions.set(respId, {
      ...(request.sessionId ? { sessionId: request.sessionId } : {}),
      ...(anchor !== undefined ? { conversationAnchor: anchor } : {}),
      ...(request.cwdSource === 'scratch' ? { scratchCwd: request.cwd } : {})
    });
    if (responseSessions.size > 1024) {
      const oldest = responseSessions.keys().next().value;
      if (oldest !== undefined) responseSessions.delete(oldest);
    }
  };
  app.use('*', async (c, next) => {
    const port = options.port ?? 8788;
    const host = c.req.header('host') ?? new URL(c.req.url).host;
    if (![ `127.0.0.1:${port}`, `localhost:${port}` ].includes(host) || c.req.raw.headers.has('origin')) return c.json({ error: { message: 'Forbidden local request' } }, 403);
    const endpoint = c.req.method === 'POST' ? inferenceEndpoints.get(c.req.path) : undefined;
    const tracked = endpoint !== undefined;
    const store = sources.diagnosticStore(), requestId = randomUUID(), started = Date.now(), startedMono = performance.now();
    const context: DiagnosticContext = { requestId, kind: 'user', actor: 'client', requestRecorded: true, ...(store ? { sink: store } : {}) };
    const json = c.req.header('content-type')?.split(';')[0]?.trim().toLowerCase() === 'application/json';
    if (tracked) {
      c.header('X-Grunt-Request-Id', requestId);
      const caller = c.req.header('x-grunt-caller')?.toLowerCase()
        ?? callerAgents.find(([, pattern]) => pattern.test(c.req.header('user-agent') ?? ''))?.[0];
      const parsed = json ? await c.req.json().then(body => ({ body: object(body) }), (error: unknown) => ({ error })) : undefined;
      if (parsed) c.set('inferenceBody', parsed);
      const composition = store && parsed && 'body' in parsed ? measureRequestComposition(parsed.body, endpoint) : undefined;
      store?.record({ version: 1, id: randomUUID(), at: started, requestId, kind: 'user', actor: 'client', type: 'request.start', endpoint,
        ...(caller === undefined ? {} : { caller }), ...(composition ? { requestComposition: composition } : {}) });
    }
    let status: number | undefined;
    const run = async () => {
      try {
        if (c.req.method === 'POST' && !json) { status = 415; return c.json({ error: { message: 'Content-Type must be application/json' } }, 415); }
        await next();
      } catch (error) { status = 500; throw error; }
      finally {
        const finish = (cancelled: boolean) => {
          const httpStatus = status ?? c.res.status, source = c.res.headers.get('X-Grunt-Source'), model = c.res.headers.get('X-Grunt-Model');
          store?.record({ version: 1, id: randomUUID(), at: Date.now(), requestId, kind: context.kind, type: 'request.finish', httpStatus,
            durationMs: Math.max(0, performance.now() - startedMono), outcome: (cancelled || c.req.raw.signal.aborted) ? 'cancelled' : httpStatus >= 400 || context.errorCode ? 'failed' : 'passed',
            ...(source ? { source } : {}), ...(model ? { model } : {}), ...(context.local ? { reason: 'local' } : {}), ...(context.errorCode ? { errorCode: context.errorCode } : {}),
            ...(context.scoredPoolDepth === undefined ? {} : { scoredPoolDepth: context.scoredPoolDepth }),
            ...(context.sessionExhaustionMs === undefined ? {} : { sessionExhaustionMs: context.sessionExhaustionMs }),
            ...(context.responseBytes === undefined ? {} : { responseBytes: context.responseBytes }),
            ...(context.incomplete ? { failureReason: 'length' } : context.localLimit ? { failureReason: context.localLimit } : {}) });
        };
        if (tracked) {
          const pending = c.get('streamFinished');
          if (pending) void pending.then(finish);
          else finish(false);
        }
      }
    };
    return tracked ? withDiagnosticContext(context, run) : run();
  });
  app.get('/v1/status', c => {
    c.header('Cache-Control', 'no-store');
    return c.json(sources.status());
  });
  app.get(OBSERVATION_PATH, async c => {
    c.header('Cache-Control', 'no-store');
    let limit: number;
    try { limit = observationLimit(c.req.query('limit')); }
    catch { return c.json({ error: 'Observation limit must be a nonnegative integer' }, 400); }
    return c.json(await observeDaemon(sources, limit, options.observation?.() ?? { port: options.port ?? 8788, startedAt }));
  });
  // Grunt subworkers were removed. Older installed Pi extensions and MCP servers get a clear
  // error shaped like their old failure response (code 'unavailable') instead of a bare 404.
  app.all('/v1/workers/*', removedWorkers);
  app.all('/v1/workers', removedWorkers);
  app.get('/v1/diagnostics/events', async c => {
    c.header('Cache-Control', 'no-store'); const store = sources.diagnosticStore();
    if (!store) return c.json({ error: 'Diagnostics are not enabled' }, 503);
    try {
      const after = c.req.query('after'), source = c.req.query('source'), requestId = c.req.query('requestId'), limit = c.req.query('limit');
      return c.json(await store.list({ ...(after === undefined ? {} : { after }), ...(source === undefined ? {} : { source }), ...(requestId === undefined ? {} : { requestId }),
        ...(limit === undefined ? {} : { limit: Number(limit) }), includeDetails: c.req.query('details') === '1' }));
    } catch { return c.json({ error: 'Invalid diagnostic filter' }, 400); }
  });
  app.get('/v1/diagnostics/summary', async c => {
    c.header('Cache-Control', 'no-store'); const store = sources.diagnosticStore();
    if (!store) return c.json({ error: 'Diagnostics are not enabled' }, 503);
    try { const since = c.req.query('since'); return c.json(await store.summary(since === undefined ? {} : { since: Number(since) })); }
    catch { return c.json({ error: 'Invalid diagnostic time' }, 400); }
  });
  app.get('/v1/diagnostics/metrics', async c => {
    c.header('Cache-Control', 'no-store'); const store = sources.diagnosticStore();
    if (!store) return c.json({ error: 'Diagnostics are not enabled' }, 503);
    try {
      const since = c.req.query('since'), until = c.req.query('until');
      const result = await store.metrics({ ...(since === undefined ? {} : { since: Number(since) }), ...(until === undefined ? {} : { until: Number(until) }) });
      return c.json({ ...result, adapters: sources.auditAdapters() }, result.coverage.available ? 200 : 503);
    } catch { return c.json({ error: 'Invalid diagnostic metrics window' }, 400); }
  });
  app.get('/v1/diagnostics/traces/:id', async c => {
    c.header('Cache-Control', 'no-store'); const store = sources.diagnosticStore();
    if (!store) return c.json({ error: 'Diagnostics are not enabled' }, 503);
    try { return c.json(await store.trace(c.req.param('id'))); }
    catch { return c.json({ error: 'Invalid diagnostic identifier' }, 400); }
  });
  app.get('/v1/models', async c => c.json({ object: 'list', data: (await sources.models()).map(id => ({ id, object: 'model', created: 0, owned_by: 'grunt' })) }));
  for (const [path, api] of [['chat/completions', 'chat'], ['messages', 'messages'], ['responses', 'responses']] as const) {
    app.post(`/v1/${path}`, async c => {
      let request: ReturnType<typeof decode>;
      let includeUsage = false;
      let previousResponseId: string | undefined;
      try {
        const parsed = c.get('inferenceBody');
        if ('error' in parsed) throw parsed.error;
        const { body } = parsed;
        previousResponseId = api === 'responses' ? cleanSessionId(body.previous_response_id) : undefined;
        request = decode(body, api, options.cwd);
        // Keep the text note for image references that carry no forwardable data or URL.
        if (!request.imageInput && bodyHasImage(body, api)) {
          request = decode(body, api, options.cwd, { omitImages: true });
        }
        const contextHeader = c.req.header('x-grunt-context');
        // Only client metadata may identify the repository for public routing.
        const cwdHeader = c.req.header('x-grunt-cwd');
        const codexMetadata = api === 'responses' && c.req.header('x-grunt-cwd-source') === 'codex-hook';
        const marker = codexMetadata ? takeCodexDirectoryMarker(request) : undefined;
        const clientCwd = cwdHeader ?? (typeof body.cwd === 'string' ? body.cwd : request.cwdSource === 'fallback' ? options.cwd
          : workingDirectory(request.messages.filter(m => ['system', 'developer'].includes(m.role)).map(m => messageText(m.content)).join('\n')));
        const matchesCwd = codexMetadata
          ? (marker !== undefined || cwdHeader !== undefined)
            && (marker === undefined || marker === Buffer.from(request.cwd).toString('base64url'))
            && (cwdHeader === undefined || cwdHeader === request.cwd)
          : clientCwd === request.cwd;
        if (contextHeader === 'public' || (contextHeader === undefined && matchesCwd && await publicRepository(request.cwd))) {
          request.publicContext = true;
        }
        includeUsage = api === 'chat' && object(body.stream_options).include_usage === true;
      }
      catch (e) { return c.json({ ...(api === 'messages' ? { type: 'error' } : {}), error: { type: 'invalid_request_error', message: e instanceof Error ? e.message : 'Invalid request' } }, 400); }
      if (api === 'chat' && request.model === 'grunt' && !request.stream && c.req.header('X-Grunt-Setup-Probe') === '1') {
        request.setupProbe = { invalidReply: false };
      }
      observeRequestInput(request);
      if (c.req.header('x-grunt-require-image') === '1') request.requireImage = true;
      const fromHeader = headerSessionId(c);
      if (fromHeader) {
        request.sessionId = fromHeader;
        if (api === 'chat' && cleanSessionId(c.req.header('x-grunt-session-id')) === fromHeader) request.piSession = true;
        if (request.cwdSource === 'scratch') request.cwd = scratchCwd(`session:${fromHeader}`);
      } else if (previousResponseId && request.sessionId === previousResponseId) {
        const linked = responseSessions.get(previousResponseId);
        if (linked) {
          if (linked.sessionId) request.sessionId = linked.sessionId;
          else {
            delete request.sessionId;
            request.conversationAnchor = linked.conversationAnchor ?? '';
          }
          if (request.cwdSource === 'scratch' && linked.scratchCwd) request.cwd = linked.scratchCwd;
        }
      }
      const local = request.requireImage || request.expectedFunctionCall || request.setupProbe ? undefined : housekeeping(request);
      if (local !== undefined) { const context = currentDiagnosticContext(); if (context) context.local = true; }
      options.log?.(`${request.cwd}; cwd=${request.cwdSource}; classification=${local === undefined ? 'user' : 'housekeeping'}`);
      const complete = (signal: AbortSignal, onStreamText?: StreamTextObserver): Promise<Completion> => local === undefined ? sources.complete(request, signal, onStreamText) : Promise.resolve({ text: local });
      const controller = new AbortController();
      const signal = AbortSignal.any([c.req.raw.signal, controller.signal]);
      const context = currentDiagnosticContext();
      const qualification = c.req.header('X-Grunt-Qualify') === '1' ? sources.qualificationConfig(request.model) : undefined;
      const replyHeaders = (source?: string, model?: string) => {
        if (qualification && source === request.model && sources.qualificationConfig(source) === qualification) {
          c.header('X-Grunt-Adapter-SHA256', qualification);
        }
        if (source) c.header('X-Grunt-Source', source);
        if (model) c.header('X-Grunt-Model', model);
        c.header('X-Grunt-Pool-State', sources.poolState());
        if (sources.preparing.size) c.header('X-Grunt-Preparing', [...sources.preparing].join(','));
      };
      const sendStream = (write: Parameters<typeof streamSSE>[1]) => {
        let finish!: (cancelled: boolean) => void;
        c.set('streamFinished', new Promise<boolean>(resolve => { finish = resolve; }));
        return streamSSE(c, async stream => {
          const abort = () => stream.abort();
          stream.onAbort(() => { controller.abort(); finish(true); });
          c.req.raw.signal.addEventListener('abort', abort, { once: true });
          try {
            if (signal.aborted) abort();
            else await write(stream);
          } catch (error) {
            if (context) context.errorCode = 'upstream';
            throw error;
          } finally {
            c.req.raw.signal.removeEventListener('abort', abort);
            finish(signal.aborted);
          }
        });
      };
      const failure = (e: unknown) => {
        const err = e instanceof SourceError ? e : new SourceError('upstream', 'grunt source failed');
        if (context) context.errorCode = signal.aborted ? 'cancelled' : err.code;
        const reason = err.diagnostics?.failureReason;
        if (context && !signal.aborted && err.code === 'quota' && (reason === 'local_pacing' || reason === 'local_busy')) context.localLimit = reason;
        const invalid = err instanceof RequestError;
        const exhausted = err instanceof PoolExhaustedError && err.terminal;
        const type = invalid ? 'invalid_request_error' : exhausted ? 'pool_exhausted' : api === 'messages' ? 'api_error' : 'server_error';
        const code = exhausted ? 'globally_exhausted' : err.code;
        const requestRefusedRoutes = api === 'chat' && err instanceof PoolExhaustedError ? err.requestRefusedRoutes : [];
        const requestBytes = api === 'chat' && err instanceof PoolExhaustedError ? estimatedRequestBytes(request) : undefined;
        const error = {
          type,
          code,
          message: err.message,
          ...(requestRefusedRoutes.length ? { request_refused_routes: requestRefusedRoutes } : {}),
          ...(requestBytes !== undefined ? { request_bytes: requestBytes } : {})
        };
        return { err, exhausted, body: { ...(api === 'messages' ? { type: 'error' } : {}), error } };
      };
      try {
        if (request.cwdSource === 'scratch') await mkdir(request.cwd, { recursive: true });
        if (request.stream && local === undefined) {
          const bufferPreamble = needsFunctionTools(request);
          const preambles = new Map<symbol, string>();
          const defaultPreambleKey = Symbol('preamble');
          const queue: { kind: 'text' | 'reasoning'; text: string }[] = [];
          let wake: (() => void) | undefined;
          let startedSource: string | undefined;
          let startedModel: string | undefined;
          let streamStarted = false;
          let done = false;
          let completionResult: Completion | undefined;
          let completionError: unknown;
          let resolveReady!: () => void;
          const ready = new Promise<void>(resolve => { resolveReady = resolve; });
          const notify = () => { wake?.(); wake = undefined; };
          const onText: StreamTextObserver = (sourceId, delta, kind = 'text') => {
            if (!delta || signal.aborted) return false;
            if (kind === 'reasoning') {
              if (!streamStarted) return false;
              queue.push({ kind: 'reasoning', text: delta });
              notify();
              return true;
            }
            if (!streamStarted && bufferPreamble) {
              const replyId = currentStreamReplyId() ?? defaultPreambleKey;
              const preamble = (preambles.get(replyId) ?? '') + delta;
              preambles.set(replyId, preamble);
              // Required/named tool turns stay buffered until completion validates the tool call;
              // ordinary auto tool turns buffer short preambles (<= 256 bytes) before committing.
              if (request.expectedFunctionCall !== undefined || Buffer.byteLength(preamble) <= 256) return false;
              delta = preamble;
              preambles.clear();
            }
            if (!streamStarted) {
              preambles.clear();
              const bufferedReasoning = takeBufferedStreamReasoning();
              if (bufferedReasoning) queue.push({ kind: 'reasoning', text: bufferedReasoning });
            }
            queue.push({ kind: 'text', text: delta });
            if (!streamStarted) {
              streamStarted = true;
              startedSource = sourceId;
              const attemptModel = currentDiagnosticContext()?.attemptModel;
              startedModel = attemptModel?.served ?? attemptModel?.dispatched;
              resolveReady();
            } else notify();
            return true;
          };
          void complete(signal, onText).then(
            result => { completionResult = result; done = true; resolveReady(); notify(); },
            error => { completionError = error; done = true; resolveReady(); notify(); }
          );
          await ready;
          if (!streamStarted) {
            if (completionError !== undefined) throw completionError;
            signal.throwIfAborted();
            const completion = completionResult!;
            if (context) context.responseBytes = completionResponseBytes(completion);
            replyHeaders(answeredBy.get(completion), answeredModel.get(completion));
            const result = encode(completion, request.model, api, request.responseNamespaces);
            if (api === 'responses' && typeof result.id === 'string') rememberResponseSession(result.id, request);
            return sendStream(async stream => {
              for (const event of events(result, api, { includeUsage })) await stream.writeSSE(event);
            });
          }
          replyHeaders(startedSource, startedModel);
          return sendStream(async stream => {
            stream.onAbort(notify);
            const nextChunk = async (): Promise<{ kind: 'text' | 'reasoning'; text: string } | undefined> => {
              while (!queue.length && !done && !signal.aborted) {
                await new Promise<void>(resolve => { wake = resolve; });
              }
              const item = queue.shift();
              if (context && item?.kind === 'text') context.responseBytes = (context.responseBytes ?? 0) + Buffer.byteLength(item.text);
              return item;
            };
            const nextTextDelta = async (): Promise<string | undefined> => {
              for (let item = await nextChunk(); item !== undefined; item = await nextChunk()) {
                if (item.kind === 'text') return item.text;
              }
              return undefined;
            };
            const id = randomUUID(), created = Math.floor(Date.now() / 1000);
            if (api === 'chat') {
              const base = { id: `chatcmpl-${id}`, object: 'chat.completion.chunk', created, model: request.model };
              const writeChunk = (delta: Obj, finish: unknown = null) => stream.writeSSE({
                data: JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }], ...(includeUsage ? { usage: null } : {}) })
              });
              let emittedReasoning = false;
              await writeChunk({ role: 'assistant', content: '' });
              for (let item = await nextChunk(); item !== undefined; item = await nextChunk()) {
                if (item.kind === 'reasoning') {
                  emittedReasoning = true;
                  await writeChunk({ reasoning_content: item.text });
                } else {
                  await writeChunk({ content: item.text });
                }
              }
              if (signal.aborted) return;
              if (completionError !== undefined || !completionResult) {
                const { err } = failure(completionError);
                await stream.writeSSE({ data: JSON.stringify({ error: { type: 'server_error', code: err.code, message: err.message } }) });
                return;
              }
              if (!emittedReasoning && typeof completionResult.reasoning === 'string' && completionResult.reasoning.length > 0) {
                await writeChunk({ reasoning_content: completionResult.reasoning });
              }
              if (context) context.responseBytes = completionResponseBytes(completionResult, context.responseBytes);
              for (let index = 0; index < (completionResult.calls?.length ?? 0); index++) {
                await writeChunk({ tool_calls: [{ ...completionResult.calls![index]!, index }] });
              }
              const finishReason = completionResult.finishReason ?? (completionResult.calls?.length ? 'tool_calls' : 'stop');
              await writeChunk({}, finishReason);
              if (includeUsage) {
                const usage = measuredChatUsage(completionResult.inputTokens, completionResult.outputTokens, completionResult.cachedInputTokens, completionReasoningTokens(completionResult));
                await stream.writeSSE({ data: JSON.stringify({ ...base, choices: [], usage }) });
              }
              await stream.writeSSE({ data: '[DONE]' });
            } else if (api === 'messages') {
              const msgId = `msg_${id}`;
              await stream.writeSSE({ event: 'message_start', data: JSON.stringify({ type: 'message_start', message: { id: msgId, type: 'message', role: 'assistant', model: request.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } }) });
              await stream.writeSSE({ event: 'content_block_start', data: JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }) });
              for (let delta = await nextTextDelta(); delta !== undefined; delta = await nextTextDelta()) {
                await stream.writeSSE({ event: 'content_block_delta', data: JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: delta } }) });
              }
              if (signal.aborted) return;
              if (completionError !== undefined || !completionResult) {
                const { err } = failure(completionError);
                await stream.writeSSE({ event: 'error', data: JSON.stringify({ type: 'error', error: { type: 'api_error', message: err.message } }) });
                return;
              }
              if (context) context.responseBytes = completionResponseBytes(completionResult, context.responseBytes);
              await stream.writeSSE({ event: 'content_block_stop', data: JSON.stringify({ type: 'content_block_stop', index: 0 }) });
              for (let i = 0; i < (completionResult.calls?.length ?? 0); i++) {
                const call = completionResult.calls![i]!, index = i + 1;
                await stream.writeSSE({ event: 'content_block_start', data: JSON.stringify({ type: 'content_block_start', index, content_block: { type: 'tool_use', id: call.id, name: call.function.name, input: {} } }) });
                await stream.writeSSE({ event: 'content_block_delta', data: JSON.stringify({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(toolInput(call.function.arguments)) } }) });
                await stream.writeSSE({ event: 'content_block_stop', data: JSON.stringify({ type: 'content_block_stop', index }) });
              }
              const stopReason = completionResult.finishReason === 'length' ? 'max_tokens' : completionResult.calls?.length ? 'tool_use' : 'end_turn';
              await stream.writeSSE({ event: 'message_delta', data: JSON.stringify({ type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: completionResult.outputTokens ?? 0 } }) });
              await stream.writeSSE({ event: 'message_stop', data: JSON.stringify({ type: 'message_stop' }) });
            } else {
              let seq = 0;
              const respId = `resp_${id}`, msgId = `msg_${id}`;
              rememberResponseSession(respId, request);
              const push = (event: string, data: Obj) => stream.writeSSE({ event, data: JSON.stringify({ ...data, sequence_number: seq++ }) });
              const inProgress = { id: respId, object: 'response', created_at: created, status: 'in_progress', error: null, incomplete_details: null, model: request.model, output: [], usage: null, parallel_tool_calls: true, tools: [], tool_choice: 'auto' };
              await push('response.created', { type: 'response.created', response: inProgress });
              await push('response.in_progress', { type: 'response.in_progress', response: inProgress });
              await push('response.output_item.added', { type: 'response.output_item.added', output_index: 0, item: { id: msgId, type: 'message', status: 'in_progress', role: 'assistant', content: [] } });
              await push('response.content_part.added', { type: 'response.content_part.added', item_id: msgId, output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
              for (let delta = await nextTextDelta(); delta !== undefined; delta = await nextTextDelta()) {
                await push('response.output_text.delta', { type: 'response.output_text.delta', item_id: msgId, output_index: 0, content_index: 0, delta, logprobs: [] });
              }
              if (signal.aborted) return;
              if (completionError !== undefined || !completionResult) {
                const { err } = failure(completionError);
                await push('error', { type: 'error', code: err.code, message: err.message });
                return;
              }
              if (context) context.responseBytes = completionResponseBytes(completionResult);
              const status = completionResult.finishReason === 'length' ? 'incomplete' : 'completed';
              const part = { type: 'output_text', text: completionResult.text, annotations: [] };
              const msgItem = { id: msgId, type: 'message', status, role: 'assistant', content: [part] };
              await push('response.output_text.done', { type: 'response.output_text.done', item_id: msgId, output_index: 0, content_index: 0, text: completionResult.text, logprobs: [] });
              await push('response.content_part.done', { type: 'response.content_part.done', item_id: msgId, output_index: 0, content_index: 0, part });
              await push('response.output_item.done', { type: 'response.output_item.done', output_index: 0, item: msgItem });
              const outputItems: Obj[] = [msgItem];
              for (let i = 0; i < (completionResult.calls?.length ?? 0); i++) {
                const call = completionResult.calls![i]!, outputIndex = i + 1;
                const fcItem = responsesCallItem(call, status, request.responseNamespaces);
                outputItems.push(fcItem);
                const field = call.customInput === undefined ? 'arguments' : 'input';
                const event = call.customInput === undefined ? 'response.function_call_arguments' : 'response.custom_tool_call_input';
                await push('response.output_item.added', { type: 'response.output_item.added', output_index: outputIndex, item: { ...fcItem, status: 'in_progress', [field]: '' } });
                const common = { item_id: fcItem.id, output_index: outputIndex, content_index: 0 };
                await push(`${event}.delta`, { type: `${event}.delta`, ...common, delta: fcItem[field] });
                await push(`${event}.done`, { type: `${event}.done`, ...common, [field]: fcItem[field] });
                await push('response.output_item.done', { type: 'response.output_item.done', output_index: outputIndex, item: fcItem });
              }
              const finalResponse = { ...inProgress, status, incomplete_details: status === 'incomplete' ? { reason: 'max_output_tokens' } : null, output: outputItems, usage: responsesUsage(completionResult) };
              const terminal = status === 'incomplete' ? 'response.incomplete' : 'response.completed';
              await push(terminal, { type: terminal, response: finalResponse });
            }
          });
        }
        const completion = await complete(signal);
        signal.throwIfAborted();
        if (context) context.responseBytes = completionResponseBytes(completion);
        replyHeaders(answeredBy.get(completion), answeredModel.get(completion));
        const result = encode(completion, request.model, api, request.responseNamespaces);
        if (api === 'responses' && typeof result.id === 'string') rememberResponseSession(result.id, request);
        if (request.stream) return sendStream(async stream => {
          for (const event of events(result, api, { includeUsage })) await stream.writeSSE(event);
        });
        return c.json(result);
      } catch (e) {
        if (request.setupProbe?.invalidReply && !signal.aborted) {
          return c.json({ error: { type: 'server_error', code: 'invalid_setup_call', message: 'Invalid setup tool reply' } }, 502);
        }
        const { err, exhausted, body } = failure(e);
        if (sources.preparing.size) c.header('X-Grunt-Preparing', [...sources.preparing].join(','));
        const poolState = err instanceof PoolExhaustedError ? err.poolState : sources.poolState();
        c.header('X-Grunt-Pool-State', poolState);
        if (err instanceof AccountParkingError) return c.json(body, 403);
        // An empty or benched pool is a wait, not a payment demand: benches are short and clients such as
        // Claude Code and Codex stop on 402, so answer 429 with a retry time.
        if (exhausted || err instanceof PoolExhaustedError && err.code === 'quota') {
          const fallback = exhausted ? EXHAUSTED_RETRY_AFTER_SECONDS : TRANSIENT_RETRY_AFTER_SECONDS;
          c.header('Retry-After', String(Math.max(1, Math.ceil(err.retryAfter ?? fallback))));
          return c.json(body, 429);
        }
        if (err.retryAfter !== undefined) c.header('Retry-After', String(Math.max(1, Math.ceil(err.retryAfter))));
        return c.json(body, err instanceof RequestError ? 400 : err.code === 'quota' ? 429 : err.code === 'timeout' ? 504
          : sourceConfigurationCodes.has(err.code) ? 424 : 503);
      }
    });
  }
  return app;
}
