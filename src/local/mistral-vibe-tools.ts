import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createSocketServer } from 'node:net';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { readBoundedJson } from './http-transport.js';
import type { NativeToolEndpoint } from './mcp-tool-proxy.js';
import { hasPromptPolicySignal, PromptPolicyRefusal } from './provider-error.js';

export const MISTRAL_VIBE_API = 'https://api.mistral.ai/v1';
const toolPrefix = 'grunt_';
const namespace = 'grunt';
const internalToolPrefix = `${namespace}.${toolPrefix}`;
const maxRequestBytes = 16 * 1024 * 1024;
const hopHeaders = new Set(['accept-encoding', 'connection', 'content-length', 'host', 'keep-alive', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']);
const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

// Vibe's MCP transport exposes programmatic search and execution helpers. The
// agent socket exposes the client's functions directly, even when they have
// the same names as Vibe's file tools. Use distinct names on Vibe's wire.
export async function withVibeToolSession<T>(endpoint: NativeToolEndpoint, model: string, signal: AbortSignal,
  run: (socketPath: string, apiBase: string) => Promise<T>, fetcher = fetch): Promise<T> {
  const parent = Buffer.byteLength(join(tmpdir(), 'grunt-vibe-XXXXXX', 'agent.sock')) < 104 ? tmpdir() : '/tmp';
  const dir = await mkdtemp(join(parent, 'grunt-vibe-'));
  const path = join(dir, 'agent.sock');
  const route = `/${randomUUID()}/v1`;
  const permitted = new Set(endpoint.tools.map(tool => toolPrefix + tool.name));
  const connections = new Set<Socket>();
  let refusal: PromptPolicyRefusal | undefined;
  const socket = createSocketServer(connection => {
    connections.add(connection);
    connection.once('close', () => connections.delete(connection));
    connection.on('error', () => {});
    connection.setEncoding('utf8');
    let line = '', received = 0;
    const handle = async (input: string) => {
      const request = record(JSON.parse(input));
      const params = record(request.params);
      let result: unknown;
      if (request.method === 'agent/initialize' && params.protocolVersion === 2) {
        result = { protocolVersion: 2, toolTimeoutSeconds: Math.ceil(endpoint.timeoutMs / 1000) + 1,
          tools: endpoint.tools.map(tool => ({ namespace, name: toolPrefix + tool.name, modelAccess: 'direct',
            description: tool.description ?? '', inputSchema: tool.inputSchema })) };
      } else if (request.method === 'tools/call' && typeof params.name === 'string' && params.name.startsWith(internalToolPrefix)) {
        result = { output: await endpoint.callTool(params.name.slice(internalToolPrefix.length), params.input), annotations: {}, error: null };
      }
      connection.end(JSON.stringify({ jsonrpc: '2.0', id: request.id,
        ...(result ? { result } : { error: { code: -32601, message: 'Unsupported Vibe tool method' } }) }) + '\n');
    };
    const read = (chunk: string) => {
      received += Buffer.byteLength(chunk);
      if (received > maxRequestBytes) { connection.destroy(); return; }
      line += chunk;
      const end = line.indexOf('\n');
      if (end < 0) return;
      connection.off('data', read);
      void handle(line.slice(0, end)).catch(() => connection.destroy());
    };
    connection.on('data', read);
  });
  // Vibe 3.1.2 still presents built-ins to the model even with the CLI tool
  // allowlist. Forward only socket tools and use the provider's native choice.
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
      if (body.model !== model) { response.writeHead(400).end(); return; }
      const expected = endpoint.expectedTool();
      const selected = expected?.name && toolPrefix + expected.name;
      const tools = Array.isArray(body.tools) ? body.tools.filter((tool: unknown) => {
        const name = record(record(tool).function).name;
        return typeof name === 'string' && permitted.has(name) && (!selected || selected === name);
      }) : [];
      if (expected && !tools.length) { response.writeHead(400).end(); return; }
      body.tools = tools.length ? tools : undefined;
      body.tool_choice = expected ? 'required' : undefined;
      const headers = new Headers();
      for (const [key, value] of Object.entries(request.headers)) {
        if (!hopHeaders.has(key) && typeof value === 'string') headers.set(key, value);
      }
      const upstream = await fetcher(`${MISTRAL_VIBE_API}/chat/completions`, {
        method: 'POST', headers, body: JSON.stringify(body), redirect: 'error', signal: active
      });
      if (upstream.status >= 400 && upstream.status < 500 && upstream.status !== 429) {
        const errorBody = await readBoundedJson(upstream.clone(), active, 65536).catch(() => undefined);
        if (hasPromptPolicySignal(errorBody)) refusal = new PromptPolicyRefusal('Mistral Vibe refused the prompt');
      }
      const outgoing = Object.fromEntries(['content-type', 'retry-after'].flatMap(key => {
        const value = upstream.headers.get(key);
        return value ? [[key, value]] : [];
      }));
      response.writeHead(upstream.status, outgoing);
      if (upstream.body) await pipeline(Readable.fromWeb(upstream.body as NodeReadableStream), response, { signal: active });
      else response.end();
    } catch {
      if (!response.headersSent) response.writeHead(502).end();
      else response.destroy();
    }
  });
  try {
    socket.listen(path);
    http.listen(0, '127.0.0.1');
    await Promise.all([once(socket, 'listening', { signal }), once(http, 'listening', { signal })]);
    await chmod(path, 0o600);
    const address = http.address();
    if (!address || typeof address === 'string') throw new Error('Vibe tool listener failed');
    try { return await run(path, `http://127.0.0.1:${address.port}${route}`); }
    finally { if (refusal) throw refusal; }
  } finally {
    for (const connection of connections) connection.destroy();
    socket.close();
    http.closeAllConnections();
    http.close();
    await rm(dir, { recursive: true, force: true });
  }
}
