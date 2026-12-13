import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer as createHttpServer } from 'node:http';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { StringDecoder } from 'node:string_decoder';
import { readBoundedJson } from './http-transport.js';
import { hasPromptPolicySignal, PromptPolicyRefusal } from './provider-error.js';
import { providerLiveness } from './provider-liveness.js';
import type { ProviderLiveness } from './provider-liveness.js';
import { cliUserMessage } from './harness.js';
import { extractUsageCounts, messageText } from './source-contract.js';
import type { Message, ModelRequest, UsageCounts } from './source-contract.js';
import { coalesceParallelToolCalls } from './tool-schema.js';

export interface CliConversation {
  marker: string;
  messages: Message[];
}

// The CLI starts a new native turn. Replace its bootstrap user message at the
// provider boundary so earlier tool results stay paired with their calls.
export function cliConversation(request: ModelRequest, prompt: string, exactPrompt = false): CliConversation | undefined {
  if (request.messages.at(-1)?.role !== 'tool') {
    return exactPrompt ? { marker: randomUUID(), messages: [{ role: 'user', content: prompt }] } : undefined;
  }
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
  beginUsage?: () => () => void;
}

const maxRequestBytes = 16 * 1024 * 1024;
const maxUsageLineChars = 256 * 1024;
const maxUsageJsonBytes = 2 * 1024 * 1024;
const hopHeaders = new Set(['accept-encoding', 'connection', 'content-length', 'host', 'keep-alive', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']);
const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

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
      if (upstream.status === 400 && injectedStreamOptions) {
        const errorBody = await readBoundedJson(upstream.clone(), active, 65536).catch(() => undefined);
        if (!hasPromptPolicySignal(errorBody)) {
          await upstream.body?.cancel().catch(() => {});
          if (hadStreamOptions) body.stream_options = originalStreamOptions;
          else delete body.stream_options;
          upstream = await fetcher(`${options.upstreamBase}/chat/completions`, {
            method: 'POST', headers, body: JSON.stringify(body), redirect: 'error', signal: active
          });
        }
      }
      if (upstream.status === 200) liveness()?.accept();
      if (upstream.status >= 400 && upstream.status < 500 && upstream.status !== 429) {
        const errorBody = await readBoundedJson(upstream.clone(), active, 65536).catch(() => undefined);
        if (hasPromptPolicySignal(errorBody)) refusal = new PromptPolicyRefusal(`${options.label} refused the prompt`);
      }
      const outgoing = Object.fromEntries(['content-type', 'retry-after'].flatMap(key => {
        const value = upstream.headers.get(key);
        return value ? [[key, value]] : [];
      }));
      response.writeHead(upstream.status, outgoing);
      if (upstream.body) {
        const captureUsage = upstream.status === 200 && Boolean(options.onUsage);
        const contentType = upstream.headers.get('content-type')?.toLowerCase() ?? '';
        const isSse = contentType.includes('text/event-stream') || (body.stream === true && !contentType.includes('application/json'));
        const decoder = captureUsage && isSse ? new StringDecoder('utf8') : undefined;
        let lineBuffer = '';
        let lineOversized = false;
        let latestUsage: UsageCounts | undefined;
        let emittedUsage = false;
        const jsonChunks: Buffer[] = [];
        let jsonBytes = 0;
        let jsonOversized = false;
        const emitUsage = (usage: UsageCounts | undefined) => {
          if (emittedUsage || !usage) return;
          emittedUsage = true;
          options.onUsage?.(usage);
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
          if (!payload.includes('"usage"')) return;
          try {
            const parsed = record(JSON.parse(payload));
            const usage = extractUsageCounts(parsed.usage ?? record(parsed.response).usage);
            if (usage) latestUsage = usage;
          } catch { /* Never fail the stream on malformed SSE chunks. */ }
        };
        const finishUsage = captureUsage ? options.beginUsage?.() : undefined;
        const activity = new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            if (chunk.length && upstream.status === 200) liveness()?.activity();
            if (captureUsage && chunk.length) {
              if (decoder) {
                const text = decoder.write(chunk);
                if (text) {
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
                }
              } else if (!jsonOversized) {
                jsonBytes += chunk.length;
                if (jsonBytes > maxUsageJsonBytes) {
                  jsonOversized = true;
                  jsonChunks.length = 0;
                } else {
                  jsonChunks.push(chunk);
                }
              }
            }
            callback(null, chunk);
          },
          flush(callback) {
            if (captureUsage) {
              if (decoder) {
                const remaining = decoder.end();
                if (!lineOversized) {
                  const full = lineBuffer + remaining;
                  if (full) {
                    for (const part of full.split('\n')) parseSseLine(part);
                  }
                }
                emitUsage(latestUsage);
              } else if (!jsonOversized && jsonChunks.length) {
                try {
                  const parsed = record(JSON.parse(Buffer.concat(jsonChunks).toString('utf8')));
                  emitUsage(extractUsageCounts(parsed.usage ?? record(parsed.response).usage));
                } catch { /* Ignore non-JSON or malformed bodies. */ }
              }
            }
            callback();
          }
        });
        try {
          await pipeline(Readable.fromWeb(upstream.body as NodeReadableStream), activity, response, { signal: active });
        } finally {
          finishUsage?.();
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
