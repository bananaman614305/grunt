import { describe, it, expect, afterEach } from 'vitest';
import { McpToolProxy } from './mcp-tool-proxy.js';
import type { ModelRequest } from './source-contract.js';

const signal = new AbortController().signal;
const request: ModelRequest = {
  cwd: '/', model: 'local', stream: false, sessionId: 'demo',
  messages: [{ role: 'user', content: 'Read both files' }],
  tools: ['read.file', 'read_file'].map(name => ({ type: 'function', function: { name, parameters: { type: 'object' } } }))
};

function client(config: object) {
  const { url, headers } = (config as { mcpServers: { grunt: { url: string; headers: object } } }).mcpServers.grunt;
  return async (method: string, params: object) => {
    const response = await fetch(url, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    const { error, result } = await response.json();
    if (error) throw new Error(error.message);
    return result;
  };
}

describe('blocking MCP calls', () => {
  const proxy = new McpToolProxy();
  afterEach(() => proxy.close());

  it('lists caller schemas, batches parallel calls and resolves out-of-order results by ID', async () => {
    const first = await proxy.start(request, signal, 2000, async config => {
      const rpc = client(config);
      const { tools } = await rpc('tools/list', {});
      const replies = await Promise.all(tools.map(({ name }: { name: string }) => rpc('tools/call', { name: 'mcp__grunt__' + name, arguments: {} })));
      return { text: replies.map(reply => reply.content[0].text).join(',') };
    });
    expect(first.calls?.map(call => call.function.name).sort()).toEqual(['read.file', 'read_file']);
    const results = first.calls!.map(call => ({ role: 'tool', content: call.function.name, tool_call_id: call.id })).reverse();
    expect(await proxy.resume({ ...request, messages: [...request.messages, { role: 'assistant', content: '', tool_calls: first.calls }, ...results] }, signal))
      .toEqual({ text: 'read.file,read_file' });
  });

  it('requires the session bearer and refuses an invalid call before emitting it', async () => {
    const tools = [{ type: 'function', function: { name: 'read', parameters: {
      type: 'object', properties: { path: { type: 'string' } }, required: ['path']
    } } }];
    const final = await proxy.start({ ...request, tools }, signal, 1000, async config => {
      const unauthorized = await fetch(config.mcpServers.grunt.url, { method: 'POST' });
      expect(unauthorized.status).toBe(404);
      await expect(client(config)('tools/call', { name: 'read', arguments: { path: 42 } })).rejects.toThrow(/Invalid MCP tool call/);
      return { text: 'done' };
    });
    expect(final.text).toBe('done');
  });

  it('reaps the listener when aborted before CLI startup', async () => {
    await expect(proxy.start(request, AbortSignal.abort(new Error('cancelled')), 100,
      async () => { throw new Error('unexpected launch'); })).rejects.toThrow('cancelled');
    await proxy.close();
  });

  it('reaps a rewound anonymous turn when both call IDs were replaced', async () => {
    const { sessionId: _sessionId, ...anonymous } = request;
    let lifetime!: AbortSignal;
    const first = await proxy.start(anonymous, signal, 2000, async (config, runSignal) => {
      lifetime = runSignal;
      await client(config)('tools/call', { name: 'read_file' });
      return { text: 'unreachable' };
    });
    const replaced = { ...first.calls![0]!, id: 'other' };
    expect(() => proxy.resume({ ...anonymous, messages: [...anonymous.messages,
      { role: 'assistant', content: '', tool_calls: [replaced] },
      { role: 'tool', content: 'wrong', tool_call_id: replaced.id }] }, signal)).toThrow(/match/);
    expect(lifetime.aborted).toBe(true);
  });

  it.each(['rewind', 'idle', 'shutdown'])('closes a paused CLI on %s', async reason => {
    let lifetime!: AbortSignal;
    await proxy.start(request, signal, 100, async (config, runSignal) => {
      lifetime = runSignal;
      await client(config)('tools/call', { name: 'read_file' });
      return { text: 'unexpected' };
    });
    if (reason === 'idle') await new Promise<void>(resolve => lifetime.addEventListener('abort', () => resolve(), { once: true }));
    if (reason === 'rewind') expect(() => proxy.resume({ ...request, messages: [{ role: 'tool', content: 'bad', tool_call_id: 'unknown' }] }, signal)).toThrow(/match/);
    if (reason === 'shutdown') await proxy.close();
    expect(lifetime.aborted).toBe(true);
    expect(await proxy.start(request, signal, 100, async () => ({ text: 'new turn' }))).toEqual({ text: 'new turn' });
  });
});
