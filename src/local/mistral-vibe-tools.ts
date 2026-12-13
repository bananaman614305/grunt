import { once } from 'node:events';
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { createServer as createSocketServer } from 'node:net';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withCliToolChoice } from './cli-tool-choice.js';
import type { CliConversation } from './cli-tool-choice.js';
import type { NativeToolEndpoint } from './mcp-tool-proxy.js';

export const MISTRAL_VIBE_API = 'https://api.mistral.ai/v1';
const toolPrefix = 'grunt_';
const namespace = 'grunt';
const internalToolPrefix = `${namespace}.${toolPrefix}`;
const maxRequestBytes = 16 * 1024 * 1024;
const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

// Vibe's MCP transport exposes programmatic search and execution helpers. The
// agent socket exposes the client's functions directly, even when they have
// the same names as Vibe's file tools. Use distinct names on Vibe's wire.
export async function withVibeToolSession<T>(endpoint: NativeToolEndpoint, model: string, signal: AbortSignal,
  run: (socketPath: string, apiBase: string) => Promise<T>, fetcher = fetch, conversation?: CliConversation): Promise<T> {
  const parent = Buffer.byteLength(join(tmpdir(), 'grunt-vibe-XXXXXX', 'agent.sock')) < 104 ? tmpdir() : '/tmp';
  const dir = await mkdtemp(join(parent, 'grunt-vibe-'));
  const path = join(dir, 'agent.sock');
  const connections = new Set<Socket>();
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
  try {
    socket.listen(path);
    await once(socket, 'listening', { signal });
    await chmod(path, 0o600);
    // Vibe still sends its built-ins in the model request. Filter them at the API.
    return await withCliToolChoice({
      upstreamBase: MISTRAL_VIBE_API, label: 'Mistral Vibe', model,
      toolNames: endpoint.tools.map(tool => tool.name), expectedTool: endpoint.expectedTool,
      ...(endpoint.liveness ? { liveness: endpoint.liveness } : {}),
      ...(endpoint.recordUsage ? { onUsage: usage => endpoint.recordUsage?.(usage) } : {}),
      ...(endpoint.beginUsage ? { beginUsage: () => endpoint.beginUsage!() } : {}),
      wireName: name => toolPrefix + name,
      conversation
    }, signal, apiBase => run(path, apiBase), fetcher);
  } finally {
    for (const connection of connections) connection.destroy();
    socket.close();
    await rm(dir, { recursive: true, force: true });
  }
}
