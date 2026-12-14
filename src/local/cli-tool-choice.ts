import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer as createHttpServer } from 'node:http';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { StringDecoder } from 'node:string_decoder';
import { abortable, readBoundedJson } from './http-transport.js';
import type { UsageTracker } from './mcp-tool-proxy.js';
import { hasPromptPolicySignal, PromptPolicyRefusal } from './provider-error.js';
import { providerLiveness } from './provider-liveness.js';
import type { ProviderLiveness } from './provider-liveness.js';
import { cliUserMessage } from './harness.js';
import { createJsonUsageScanner, extractJsonErrorFields, extractJsonErrorFieldsFromObject, extractUsageCounts, messageText } from './source-contract.js';
import type { Message, ModelRequest, UsageCounts } from './source-contract.js';
import { coalesceParallelToolCalls } from './tool-schema.js';

export interface CliConversation {
  marker: string;
  messages: Message[];
}

// The CLI starts a new native turn. Replace its bootstrap user message at the
// provider boundary when replaying prior history or preserving verbatim text.
export function cliConversation(request: ModelRequest, prompt: string, exactPrompt = false): CliConversation | undefined {
  const messages: Message[] = [];
  const ids = new Map<string, string>();
  let nextId = 0;
  for (const message of coalesceParallelToolCalls(request.messages)) {
    const { role } = message;
    if (role === 'user') {
      const content = cliUserMessage(message);
      if (content) messages.push({ role, content });
    } else if (role === 'assistant') {
      const tool_calls = message.tool_calls?.map(({ id, type, function: fn }) => {
        // Mistral's history requires nine alphanumeric characters per call ID.
        const wireId = 'g' + (++nextId).toString(36).padStart(8, '0');
        ids.set(id, wireId);
        return { id: wireId, type, function: fn };
      });
      messages.push({ role, content: messageText(message.content), ...(tool_calls?.length ? { tool_calls } : {}) });
    } else if (role === 'tool') {
      const id = message.tool_call_id!;
      messages.push({ role, content: messageText(message.content), tool_call_id: ids.get(id) ?? id });
    }
  }
  if (!messages.length || (messages.length === 1 && messages[0]!.role === 'user')) {
    return exactPrompt ? { marker: randomUUID(), messages: [{ role: 'user', content: prompt }] } : undefined;
  }
  return { marker: randomUUID(), messages };
}

interface CliToolChoiceOptions {
  upstreamBase: string;
  label: string;
  model: string;
  toolNames: readonly string[];
  expectedTool(): { name?: string } | undefined;
  wireName(name: string): string;
  liveness?: () => ProviderLiveness | undefined;
  workingDirectory?: { sandbox: string; request: string };
  conversation?: CliConversation | undefined;
  onUsage?: (usage: UsageCounts) => void;
  beginUsage?: () => UsageTracker;
}

const maxRequestBytes = 16 * 1024 * 1024;
const maxUsageLineChars = 256 * 1024;
const maxErrorInspectBytes = 65536;
const hopHeaders = new Set(['accept-encoding', 'connection', 'content-length', 'host', 'keep-alive', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']);
const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

interface ResponsePrefix {
  text: string;
  json: Record<string, unknown> | undefined;
  complete: boolean;
  isJsonContentType: boolean;
  toStream(): ReadableStream<Uint8Array> | null;
  cancel(): Promise<void>;
}

async function peekResponsePrefix(response: Response, signal: AbortSignal, maxBytes: number): Promise<ResponsePrefix> {
  const isJsonContentType = (response.headers.get('content-type') ?? '').toLowerCase().includes('json');
  if (!response.body) {
    return { text: '', json: undefined, complete: true, isJsonContentType, toStream: () => null, cancel: async () => {} };
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let done = false;
  try {
    while (total <= maxBytes) {
      const part = await abortable(reader.read(), signal);
      if (part.done) { done = true; break; }
      if (part.value.byteLength) {
        chunks.push(part.value);
        total += part.value.byteLength;
      }
    }
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  }
  const combined = Buffer.concat(chunks);
  const text = combined.subarray(0, maxBytes).toString('utf8');
  const complete = done && total <= maxBytes;
  let json: Record<string, unknown> | undefined;
  if (complete && text.trim()) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        json = parsed as Record<string, unknown>;
      }
    } catch { /* Malformed or non-JSON error body. */ }
  }
  const cancel = async () => {
    try { await reader.cancel(); } catch { /* Reader already closed. */ }
    try { reader.releaseLock(); } catch { /* Lock already released. */ }
  };
  const toStream = () => new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      if (done) {
        try { reader.releaseLock(); } catch { /* Lock already released. */ }
        controller.close();
      }
    },
    async pull(controller) {
      if (done) return;
      try {
        const part = await reader.read();
        if (part.done) {
          done = true;
          try { reader.releaseLock(); } catch { /* Lock already released. */ }
          controller.close();
        } else {
          controller.enqueue(part.value);
        }
      } catch (error) {
        controller.error(error);
      }
    },
    cancel(reason) {
      return reader.cancel(reason).catch(() => {});
    }
  });
  return { text, json, complete, isJsonContentType, toStream, cancel };
}

const streamOptionsFieldRe = /^(?:stream_options(?:\.include_usage)?|include_usage)$/i;
const streamOptionsBeforeRe = /(?:unknown|unrecognized|unsupported|unexpected|invalid|forbidden|disallowed|extra(?:\s+inputs?)?|additional\s+propert(?:y|ies)|not\s+(?:permitted|allowed|supported)|does\s+not\s+support|cannot\s+(?:be\s+used|use)|rejected?)[^\n.{}]{0,60}\b(?:stream_options(?:\.include_usage)?|include_usage)\b/i;
const streamOptionsAfterRe = /\b(?:stream_options(?:\.include_usage)?|include_usage)\b[^\n.{}]{0,60}(?:unknown|unrecognized|unsupported|unexpected|invalid|forbidden|disallowed|extra(?:\s+inputs?)?|additional\s+propert(?:y|ies)|not\s+(?:permitted|allowed|supported)|does\s+not\s+support|cannot\s+(?:be\s+used|use)|rejected?)/i;
const structuredPolicyCodeRe = /^(?:content[ _-](?:policy(?:[ _-](?:refused|violation))?|filter(?:ed)?|safety)|prompt[ _-]policy(?:[ _-](?:refused|violation))?|ContentFilterError|PolicyError|policy[ _-](?:refused|violation))$/i;

function matchesStreamOptionsMessage(text: string): boolean {
  return streamOptionsBeforeRe.test(text) || streamOptionsAfterRe.test(text);
}

function isStructuredPolicyCode(value: string): boolean {
  const trimmed = value.trim();
  return structuredPolicyCodeRe.test(trimmed) || hasPromptPolicySignal(trimmed);
}

function isStreamOptionsRejection(prefix: ResponsePrefix): boolean {
  const trimmed = prefix.text.trimStart();
  const looksLikeJson = prefix.isJsonContentType || trimmed.startsWith('{') || trimmed.startsWith('[');
  let fields;
  if (prefix.complete) {
    if (prefix.json) {
      fields = extractJsonErrorFieldsFromObject(prefix.json);
    } else if (looksLikeJson) {
      return false;
    } else {
      if (hasPromptPolicySignal(prefix.text)) return false;
      return matchesStreamOptionsMessage(prefix.text);
    }
  } else {
    fields = extractJsonErrorFields(prefix.text);
    if (!fields.isJsonObject) {
      if (looksLikeJson) return false;
      if (hasPromptPolicySignal(prefix.text)) return false;
      return matchesStreamOptionsMessage(prefix.text);
    }
  }
  if (fields.malformed) return false;
  if (fields.types.some(isStructuredPolicyCode)) return false;
  if (fields.details.some(d => (d.type !== undefined && isStructuredPolicyCode(d.type)) || (d.msg !== undefined && hasPromptPolicySignal(d.msg)))) {
    return false;
  }
  if (fields.messages.some(hasPromptPolicySignal)) return false;
  if (fields.param && streamOptionsFieldRe.test(fields.param.trim())) return true;
  for (const detail of fields.details) {
    const targetsField = detail.loc.some(part => streamOptionsFieldRe.test(part));
    const detailText = `${detail.type ?? ''} ${detail.msg ?? ''}`;
    if (targetsField && /(?:extra|forbidden|unknown|unrecognized|unsupported|unexpected|invalid|not\s+(?:permitted|allowed|supported))/i.test(detailText)) {
      return true;
    }
    if (detail.msg && matchesStreamOptionsMessage(detail.msg)) return true;
  }
  return fields.messages.some(matchesStreamOptionsMessage);
}

// Keep the CLI's native authentication and conversation. Translate tool choice
// at its pinned provider endpoint, where the model's tool catalog is available.
export async function withCliToolChoice<T>(options: CliToolChoiceOptions, signal: AbortSignal,
  run: (apiBase: string) => Promise<T>, fetcher = fetch): Promise<T> {
  const route = `/${randomUUID()}/v1`;
  const permitted = new Set(options.toolNames.map(options.wireName));
  const liveness = options.liveness ?? providerLiveness;
  let refusal: PromptPolicyRefusal | undefined;
  const http = createHttpServer(async (request, response) => {
    if (refusal || request.method !== 'POST' || request.url !== `${route}/chat/completions`) {
      response.writeHead(refusal ? 403 : 404).end();
      return;
    }
    const cutoff = new AbortController();
    response.once('close', () => cutoff.abort());
    const active = AbortSignal.any([signal, cutoff.signal]);
    try {
      const input = new Response(Readable.toWeb(request) as ReadableStream<Uint8Array>);
      const body = await readBoundedJson(input, active, maxRequestBytes);
      if (body.model !== options.model) { response.writeHead(400).end(); return; }
      const conversation = options.conversation;
      if (conversation && Array.isArray(body.messages)) {
        body.messages = body.messages.flatMap((value: unknown) => {
          const message = record(value);
          return message.role === 'user' && message.content === conversation.marker ? conversation.messages : [value];
        });
      }
      const cwd = options.workingDirectory;
      if (cwd && Array.isArray(body.messages)) {
        // Hermes emits this line in its native system prompt even with rules disabled.
        const sandboxLine = `Current working directory: ${cwd.sandbox}`;
        for (const value of body.messages) {
          const message = record(value);
          if (message.role === 'system' && typeof message.content === 'string') {
            message.content = message.content.split('\n').map(line => line === sandboxLine
              ? `Current working directory: ${cwd.request}` : line).join('\n');
          }
        }
      }
      const expected = options.expectedTool();
      const selected = expected?.name && options.wireName(expected.name);
      const tools = Array.isArray(body.tools) ? body.tools.filter((tool: unknown) => {
        const name = record(record(tool).function).name;
        return typeof name === 'string' && permitted.has(name) && (!selected || selected === name);
      }) : [];
      if (expected && !tools.length) { response.writeHead(400).end(); return; }
      body.tools = tools.length ? tools : undefined;
      body.tool_choice = expected ? 'required' : undefined;
      let injectedStreamOptions = false;
      let hadStreamOptions = false;
      let originalStreamOptions: unknown;
      if (body.stream === true) {
        const currentStreamOptions = record(body.stream_options);
        if (currentStreamOptions.include_usage !== false && currentStreamOptions.include_usage !== true) {
          hadStreamOptions = Object.hasOwn(body, 'stream_options');
          originalStreamOptions = body.stream_options;
          body.stream_options = { ...currentStreamOptions, include_usage: true };
          injectedStreamOptions = true;
        }
      }
      const headers = new Headers();
      for (const [key, value] of Object.entries(request.headers)) {
        if (!hopHeaders.has(key) && typeof value === 'string') headers.set(key, value);
      }
      if (body.stream === true) liveness()?.awaitAcceptance();
      let upstream = await fetcher(`${options.upstreamBase}/chat/completions`, {
        method: 'POST', headers, body: JSON.stringify(body), redirect: 'error', signal: active
      });
      let inspected: ResponsePrefix | undefined;
      if (upstream.status === 400 && injectedStreamOptions) {
        inspected = await peekResponsePrefix(upstream, active, maxErrorInspectBytes).catch(() => undefined);
        if (inspected && isStreamOptionsRejection(inspected)) {
          void inspected.cancel();
          inspected = undefined;
          if (hadStreamOptions) body.stream_options = originalStreamOptions;
          else delete body.stream_options;
          upstream = await fetcher(`${options.upstreamBase}/chat/completions`, {
            method: 'POST', headers, body: JSON.stringify(body), redirect: 'error', signal: active
          });
        }
      }
      if (upstream.status === 200) liveness()?.accept();
      if (upstream.status >= 400 && upstream.status < 500 && upstream.status !== 429) {
        inspected ??= await peekResponsePrefix(upstream, active, maxErrorInspectBytes).catch(() => undefined);
        if (inspected && hasPromptPolicySignal(inspected.json ?? inspected.text)) {
          refusal = new PromptPolicyRefusal(`${options.label} refused the prompt`);
        }
      }
      const outgoing = Object.fromEntries(['content-type', 'retry-after'].flatMap(key => {
        const value = upstream.headers.get(key);
        return value ? [[key, value]] : [];
      }));
      response.writeHead(upstream.status, outgoing);
      const upstreamBody = inspected ? inspected.toStream() : upstream.body;
      if (upstreamBody) {
        const captureUsage = upstream.status === 200 && Boolean(options.beginUsage || options.onUsage);
        const contentType = upstream.headers.get('content-type')?.toLowerCase() ?? '';
        const isSse = contentType.includes('text/event-stream') || (body.stream === true && !contentType.includes('application/json'));
        const decoder = captureUsage ? new StringDecoder('utf8') : undefined;
        const jsonScanner = captureUsage && !isSse ? createJsonUsageScanner() : undefined;
        let lineBuffer = '';
        let lineOversized = false;
        let latestUsage: UsageCounts | undefined;
        let emittedUsage = false;
        const tracker = captureUsage ? options.beginUsage?.() : undefined;
        const emitUsage = (usage: UsageCounts | undefined) => {
          if (emittedUsage || !usage) return;
          emittedUsage = true;
          if (tracker) tracker.record(usage);
          else options.onUsage?.(usage);
        };
        const parseSseLine = (rawLine: string) => {
          const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
          if (!line.startsWith('data:')) return;
          const payload = line.slice(5).trim();
          if (!payload) return;
          if (payload === '[DONE]') {
            emitUsage(latestUsage);
            return;
          }
          try {
            const parsed = record(JSON.parse(payload));
            const usage = extractUsageCounts(parsed.usage ?? record(parsed.response).usage);
            if (usage) latestUsage = usage;
          } catch { /* Never fail the stream on malformed SSE chunks. */ }
        };
        const activity = new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            if (chunk.length && upstream.status === 200) liveness()?.activity();
            if (captureUsage && chunk.length && decoder) {
              const text = decoder.write(chunk);
              if (text) {
                if (isSse) {
                  const parts = text.split('\n');
                  if (parts.length === 1) {
                    if (!lineOversized) {
                      lineBuffer += parts[0]!;
                      if (lineBuffer.length > maxUsageLineChars) {
                        lineBuffer = '';
                        lineOversized = true;
                      }
                    }
                  } else {
                    if (!lineOversized) parseSseLine(lineBuffer + parts[0]!);
                    lineBuffer = '';
                    lineOversized = false;
                    for (let i = 1; i < parts.length - 1; i++) parseSseLine(parts[i]!);
                    const tail = parts.at(-1)!;
                    if (tail.length > maxUsageLineChars) lineOversized = true;
                    else lineBuffer = tail;
                  }
                } else {
                  jsonScanner?.write(text);
                }
              }
            }
            callback(null, chunk);
          },
          flush(callback) {
            if (captureUsage && decoder) {
              const remaining = decoder.end();
              if (isSse) {
                if (!lineOversized) {
                  const full = lineBuffer + remaining;
                  if (full) {
                    for (const part of full.split('\n')) parseSseLine(part);
                  }
                }
                emitUsage(latestUsage);
              } else if (jsonScanner) {
                if (remaining) jsonScanner.write(remaining);
                const scanned = jsonScanner.result();
                if (scanned) emitUsage(extractUsageCounts(scanned.usage ?? scanned.response?.usage));
              }
            }
            callback();
          }
        });
        try {
          await pipeline(Readable.fromWeb(upstreamBody as NodeReadableStream), activity, response, { signal: active });
        } finally {
          tracker?.end();
        }
      } else response.end();
    } catch {
      if (!response.headersSent) response.writeHead(502).end();
      else response.destroy();
    }
  });
  try {
    http.listen(0, '127.0.0.1');
    await once(http, 'listening', { signal });
    const address = http.address();
    if (!address || typeof address === 'string') throw new Error('CLI tool choice listener failed');
    try { return await run(`http://127.0.0.1:${address.port}${route}`); }
    finally { if (refusal) throw refusal; }
  } finally {
    http.closeAllConnections();
    http.close();
  }
}
