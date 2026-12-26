import { describe, it, expect, afterEach } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpToolProxy, type McpToolEndpoint } from './mcp-tool-proxy.js';
import { createLocalApp, decode } from './api.js';
import { observeAttemptDispatch } from './diagnostic-types.js';
import { Sources } from './source.js';
import { admitListed } from './fixtures/admitted-models.js';
import { legacyKiloRegistry } from './fixtures/kilo-registry.js';
import { encode, events } from './api-codecs.js';
import { SourceError, type ModelRequest } from './source-contract.js';

const signal = new AbortController().signal;
const request: ModelRequest = {
  cwd: '/', model: 'local', stream: false, sessionId: 'demo',
  messages: [{ role: 'user', content: 'Read both files' }],
  tools: ['read.file', 'read_file'].map(name => ({ type: 'function', function: { name, parameters: { type: 'object' } } }))
};

function client({ url, headers }: McpToolEndpoint) {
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

  it.each([true, false])('keeps only the same MCP session’s dispatch evidence across sequential native calls (known=%s)', async known => {
    const registry = admitListed({ ...legacyKiloRegistry, adapters: legacyKiloRegistry.adapters.filter(a => a.id === 'zro') });
    let launched = 0;
    const pool = new Sources([{
      id: 'zro', available: async () => true,
      complete: async (req, signal) => {
        const resumed = proxy.resume(req, signal);
        if (resumed) return resumed;
        launched++;
        if (known) observeAttemptDispatch({ account: 'local_session', model: 'selected-at-launch' });
        return proxy.start(req, signal, 5000, async endpoint => {
          const rpc = client(endpoint);
          await rpc('tools/call', { name: 'read_file', arguments: {} });
          await rpc('tools/call', { name: 'read_file', arguments: {} });
          return { text: 'finished', servedModel: 'actual-terminal-model' };
        });
      }
    }], { registry: () => registry });
    try {
      const app = createLocalApp(pool);
      const messages: ModelRequest['messages'] = [{ role: 'user', content: 'Read both files.' }];
      const models = [];
      for (let turn = 0; turn < 3; turn++) {
        const response = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
          method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Grunt-Qualify': '1' },
          body: JSON.stringify({ model: 'zro', messages, tools: request.tools, tool_choice: 'auto', stream: true })
        });
        expect(response.status).toBe(200);
        expect(response.headers.get('x-grunt-source')).toBe('zro');
        expect(response.headers.get('x-grunt-adapter-sha256')).toMatch(/^[a-f0-9]{64}$/);
        models.push(response.headers.get('x-grunt-model'));
        const body = await response.text();
        if (turn === 2) {
          expect(body).toContain('finished');
          break;
        }
        const deltas = body.split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)).choices[0].delta);
        const call = deltas.flatMap(delta => delta.tool_calls ?? [])[0];
        expect(call.function.name).toBe('read_file');
        messages.push({ role: 'assistant', content: '', tool_calls: [call] }, { role: 'tool', content: 'ok', tool_call_id: call.id });
      }
      expect(launched).toBe(1);
      const expected = known ? 'selected-at-launch' : null;
      expect(models).toEqual([expected, expected, 'actual-terminal-model']);
    } finally { await pool.close(); }
  });

  it('allows a CLI with conversation replay to start from complete tool results without a paused process', async () => {
    const call = { id: 'previous-call', type: 'function' as const, function: { name: 'read_file', arguments: '{}' } };
    const continuation: ModelRequest = { ...request, messages: [...request.messages,
      { role: 'assistant', content: '', tool_calls: [call] },
      { role: 'tool', content: 'previous result', tool_call_id: call.id }] };
    expect(proxy.resume(continuation, signal, { replayHistory: true })).toBeUndefined();
    const wrong = { ...continuation, messages: [...continuation.messages.slice(0, -1),
      { role: 'tool', content: 'wrong result', tool_call_id: 'unrelated-call' }] };
    expect(() => proxy.resume(wrong, signal, { replayHistory: true })).toThrow(/match/);
    expect(() => proxy.resume(continuation, signal)).toThrow(/match/);

    const paused = await proxy.start(request, signal, 30, async endpoint => {
      await client(endpoint)('tools/call', { name: 'read_file', arguments: {} });
      return { text: 'unreachable' };
    });
    const expired = paused.calls![0]!;
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(proxy.resume({ ...request, messages: [...request.messages,
      { role: 'assistant', content: '', tool_calls: [expired] },
      { role: 'tool', content: 'late result', tool_call_id: expired.id }] }, signal, { replayHistory: true })).toBeUndefined();
  });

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

  it('round-trips a Codex namespace and a freeform call on the same MCP session', async () => {
    const payload = {
      model: 'opencode', input: [{ type: 'message', role: 'user', content: 'Check the project' }],
      tools: [
        { type: 'function', name: 'exec_command', parameters: { type: 'object' } },
        { type: 'namespace', name: 'multi_agent_v1', tools: [{ type: 'function', name: 'wait_agent', parameters: { type: 'object' } }] },
        { type: 'custom', name: 'apply_patch', format: { type: 'text' } },
      ],
    };
    const decoded = decode(payload, 'responses', '/tmp');
    expect(decode({ ...payload, tool_choice: { type: 'custom', name: 'apply_patch' } }, 'responses', '/tmp').expectedFunctionCall)
      .toEqual({ name: 'apply_patch' });
    const input = '*** Begin Patch\n*** End Patch';
    const first = await proxy.start(decoded, signal, 3000, async endpoint => {
      const rpc = client(endpoint);
      const menu = await rpc('tools/list', {});
      expect(menu.tools.map((tool: { name: string }) => tool.name)).toEqual(['exec_command', 'multi_agent_v1__wait_agent', 'apply_patch']);
      await expect(rpc('tools/call', { name: 'apply_patch', arguments: { input: 1 } })).rejects.toThrow(/Invalid MCP tool call/);
      const result = await rpc('tools/call', { name: 'apply_patch', arguments: { input } });
      return { text: result.content[0].text };
    });
    const response = encode(first, 'opencode', 'responses', decoded.responseNamespaces);
    const [call] = 'output' in response ? response.output : [];
    expect(call).toMatchObject({ type: 'custom_tool_call', name: 'apply_patch', input, call_id: first.calls![0]!.id });
    expect(events(response, 'responses').map(event => event.event)).toContain('response.custom_tool_call_input.delta');
    const continuation = decode({
      ...payload,
      input: [...payload.input, call, { type: 'custom_tool_call_output', call_id: first.calls![0]!.id, output: 'Client result' }],
    }, 'responses', '/tmp');
    expect(await proxy.resume(continuation, signal)).toEqual({ text: 'Client result' });
  });

  it('discovers omitted, empty, and implicit object schemas through the MCP SDK', async () => {
    const tools = [{ name: 'none' }, { name: 'empty', parameters: {} },
      { name: 'nullable', parameters: { type: ['object', 'null'] } },
      { name: 'path', parameters: { properties: { path: true, forbidden: false }, required: ['path'] } }]
      .map(fn => ({ type: 'function', function: fn }));
    await proxy.start({ ...request, tools }, signal, 2000, async config => {
      const sdk = new Client({ name: 'discovery-test', version: '1' });
      const { url, headers } = config;
      try {
        await sdk.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }));
        const menu = await sdk.listTools();
        expect(menu.tools.map(tool => tool.inputSchema)).toEqual([
          { type: 'object' }, { type: 'object' }, { type: 'object' },
          { type: 'object', properties: { path: {}, forbidden: { not: {} } }, required: ['path'] }
        ]);
        await expect(client(config)('tools/call', { name: 'path', arguments: { path: 1, forbidden: null } })).rejects.toThrow(/Invalid MCP tool call/);
      } finally { await sdk.close(); }
      return { text: 'done' };
    });
  });

  it('rejects scalar tool inputs before launching the CLI', () => {
    const tools = [{ type: 'function', function: { name: 'scalar', parameters: { type: 'string' } } }];
    expect(() => proxy.start({ ...request, tools }, signal, 1000, async () => { throw Error('unexpected launch'); }))
      .toThrow(/object schema/);
  });

  it('keeps the MCP catalog available while the provider applies a new named choice', async () => {
    const selected = new McpToolProxy({ strictToolChoice: true, providerSelectsTools: true });
    try {
      const first = await selected.start({ ...request, expectedFunctionCall: { name: 'read.file' } }, signal, 2000, async endpoint => {
        const rpc = client(endpoint);
        const { tools } = await rpc('tools/list', {});
        expect(tools.map((tool: { name: string }) => tool.name)).toEqual(['grunt_alias_0', 'read_file']);
        expect(endpoint.expectedTool()).toEqual({ name: 'grunt_alias_0' });
        await rpc('tools/call', { name: 'grunt_alias_0' });
        expect(endpoint.expectedTool()).toEqual({ name: 'read_file' });
        const result = await rpc('tools/call', { name: 'read_file' });
        return { text: result.content[0].text };
      });
      expect(first.calls?.[0]?.function.name).toBe('read.file');
      const afterFirst = [...request.messages, { role: 'assistant', content: '', tool_calls: first.calls },
        { role: 'tool', content: 'first result', tool_call_id: first.calls![0]!.id }];
      const second = await selected.resume({ ...request, messages: afterFirst, expectedFunctionCall: { name: 'read_file' } }, signal);
      expect(second?.calls?.[0]?.function.name).toBe('read_file');
      const messages = [...afterFirst, { role: 'assistant', content: '', tool_calls: second!.calls },
        { role: 'tool', content: 'second result', tool_call_id: second!.calls![0]!.id }];
      await expect(selected.resume({ ...request, messages }, signal)).resolves.toEqual({ text: 'second result' });
    } finally { await selected.close(); }
  });

  it.each(['history', 'arguments'])('rejects rewritten %s even with the original call ID', async change => {
    let lifetime!: AbortSignal;
    const first = await proxy.start(request, signal, 2000, async (config, runSignal) => {
      lifetime = runSignal;
      await client(config)('tools/call', { name: 'read_file' });
      return { text: 'unreachable' };
    });
    const calls = first.calls!;
    const history = structuredClone(request.messages);
    if (change === 'history') history[0]!.content = 'Different request';
    else calls[0]!.function.arguments = '{"path":"other"}';
    expect(() => proxy.resume({ ...request, messages: [...history,
      { role: 'assistant', content: '', tool_calls: calls },
      { role: 'tool', content: 'wrong', tool_call_id: calls[0]!.id }] }, signal)).toThrow(/match/);
    expect(lifetime.aborted).toBe(true);
  });

  it.each([false, true])('checks reserialized call history across a router handoff (historical value changed: %s)', async changed => {
    const routed = { ...request, handoffPrompt: 'Read both files' };
    const first = await proxy.start(routed, signal, 2000, async config => {
      const rpc = client(config);
      for (const step of [1, 2]) await rpc('tools/call', { name: 'read_file', arguments: { path: 'a', step } });
      return { text: 'done' };
    });
    const messages = [...request.messages];
    function append(calls: NonNullable<typeof first.calls>, step: number) {
      const call = calls[0]!;
      call.function.arguments = `{ "step": ${step}, "path": "a" }`;
      messages.push({ role: 'assistant', content: '', tool_calls: calls }, { role: 'tool', content: 'ok', tool_call_id: call.id });
    }
    append(first.calls!, 1);
    const second = await proxy.resume({ ...request, messages }, signal);
    first.calls![0]!.function.arguments = JSON.stringify({ path: changed ? 'other' : 'a', step: 1 });
    append(second!.calls!, 2);
    const resume = () => proxy.resume({ ...routed, messages }, signal);
    if (changed) expect(resume).toThrow(/match/);
    else expect((await resume())?.text).toBe('done');
  });

  it.each(['http', 'native'] as const)('preserves Beeline arguments after Pi archives an earlier tool result (%s)', async transport => {
    const name = 'beeline-agent__mcp';
    const description = 'List tools with {}, inspect schemas with describe (names) or query (keyword), or call with name and arguments.';
    const parameters = { type: 'object', properties: {
      describe: { type: 'string' }, query: { type: 'string' }, name: { type: 'string' },
      arguments: { type: 'object', additionalProperties: true }
    } };
    const input = decode({ model: 'local', messages: [{ role: 'user', content: 'Inspect and search work items' }],
      tools: [{ type: 'function', function: { name, description, parameters } }] }, 'chat', '/tmp');
    const pi = { ...input, piSession: true, sessionId: 'pi-test' };
    const proxy = new McpToolProxy({ identifierToolNames: transport === 'native' });
    const firstArgs = { query: 'work items' };
    const nestedArgs = { name: 'search_work_items', arguments: { query: 'tool qualification', filters: { status: ['open'] } } };
    const run = async (call: (args: object) => Promise<unknown>) => {
      await call(firstArgs);
      await call({ describe: 'search_work_items' });
      await call(nestedArgs);
      return { text: 'done' };
    };
    try {
      const first = await (transport === 'native'
        ? proxy.startNative(pi, signal, 2000, endpoint => {
          const [tool] = endpoint.tools;
          expect(tool).toEqual({ name: 'grunt_alias_0', description, inputSchema: parameters });
          return run(args => endpoint.callTool(tool!.name, args));
        })
        : proxy.start(pi, signal, 2000, async endpoint => {
          const rpc = client(endpoint);
          expect((await rpc('tools/list', {})).tools).toEqual([{ name, description, inputSchema: parameters }]);
          return run(args => rpc('tools/call', { name, arguments: args }));
        }));
      const messages = [...pi.messages];
      function result(calls: NonNullable<typeof first.calls>, content: string) {
        messages.push({ role: 'assistant', content: '', tool_calls: calls }, { role: 'tool', content, tool_call_id: calls[0]!.id });
      }
      expect(first.calls?.[0]?.function).toEqual({ name, arguments: JSON.stringify(firstArgs) });
      result(first.calls!, 'search_work_items');
      const second = await proxy.resume({ ...pi, messages }, signal);
      messages[2] = { ...messages[2]!, content: `[Earlier tool result: ${name} ${JSON.stringify(firstArgs)} (17 bytes). See Pi transcript entry 0123abcd or rerun ${name} with the original arguments if needed.]` };
      result(second!.calls!, 'Tool schema');
      const third = await proxy.resume({ ...pi, messages }, signal);
      expect(third?.calls?.[0]?.function).toEqual({ name, arguments: JSON.stringify(nestedArgs) });

      result(third!.calls!, 'Found one work item');
      await expect(proxy.resume({ ...pi, messages }, signal)).resolves.toEqual({ text: 'done' });
    } finally { await proxy.close(); }
  });

  it('requires the session bearer and refuses an invalid call before emitting it', async () => {
    const tools = [{ type: 'function', function: { name: 'read', parameters: {
      type: 'object', properties: { path: { type: 'string' } }, required: ['path']
    } } }];
    const final = await proxy.start({ ...request, tools }, signal, 1000, async config => {
      const unauthorized = await fetch(config.url, { method: 'POST' });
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

  it.each(['wrong-tool', 'text-on-required', 'text-on-named', 'length-on-required', 'length-on-named', 'matching-named'] as const)(
    'enforces opt-in strict tool choice on resumed turns (%s)', async outcome => {
      const strictProxy = new McpToolProxy({ strictToolChoice: true });
      const tools = ['read_file', 'edit_file'].map(name => ({ type: 'function', function: { name, parameters: { type: 'object' } } }));
      const base = { ...request, tools };
      let lifetime!: AbortSignal;
      try {
        const first = await strictProxy.start({ ...base, expectedFunctionCall: {} }, signal, 2000, async (config, runSignal) => {
          lifetime = runSignal;
          const rpc = client(config);
          await rpc('tools/call', { name: 'read_file', arguments: {} });
          if (outcome === 'wrong-tool') await rpc('tools/call', { name: 'read_file', arguments: {} });
          if (outcome === 'matching-named') await rpc('tools/call', { name: 'edit_file', arguments: {} });
          return outcome.startsWith('length-') ? { text: 'partial', finishReason: 'length' } : { text: 'done' };
        });
        const resumedMessages = [...base.messages, { role: 'assistant', content: '', tool_calls: first.calls },
          { role: 'tool', content: 'ok', tool_call_id: first.calls![0]!.id }];
        const expectedFunctionCall = outcome.endsWith('-required') ? {} : { name: 'edit_file' };
        const resumed = strictProxy.resume({ ...base, messages: resumedMessages, expectedFunctionCall }, signal)!;
        if (outcome === 'matching-named') {
          const second = await resumed;
          expect(second.calls?.map(call => call.function.name)).toEqual(['edit_file']);
          const final = await strictProxy.resume({ ...base, messages: [...resumedMessages, { role: 'assistant', content: '', tool_calls: second.calls },
            { role: 'tool', content: 'edited', tool_call_id: second.calls![0]!.id }] }, signal);
          expect(final).toEqual({ text: 'done' });
        } else {
          await expect(resumed).rejects.toMatchObject({ code: 'upstream', message: expect.stringContaining('did not satisfy tool choice') });
          expect(lifetime.aborted).toBe(true);
        }
      } finally { await strictProxy.close(); }
    }
  );

  it('rejects initial-turn length cutoffs under opt-in strict tool choice while preserving default proxy behavior', async () => {
    const tools = ['read_file', 'edit_file'].map(name => ({ type: 'function', function: { name, parameters: { type: 'object' } } }));
    const base = { ...request, tools };
    const strictProxy = new McpToolProxy({ strictToolChoice: true });
    try {
      await expect(strictProxy.start({ ...base, expectedFunctionCall: { name: 'read_file' } }, signal, 2000,
        async () => ({ text: 'partial', finishReason: 'length' })))
        .rejects.toMatchObject({ code: 'upstream', message: expect.stringContaining('did not satisfy tool choice') });
    } finally { await strictProxy.close(); }

    // Default proxy preserves existing behavior for other adapters (e.g. OpenCode) on resumed turns.
    const first = await proxy.start({ ...base, expectedFunctionCall: {} }, signal, 2000, async config => {
      await client(config)('tools/call', { name: 'read_file', arguments: {} });
      return { text: 'final text' };
    });
    const resumed = await proxy.resume({
      ...base,
      expectedFunctionCall: { name: 'edit_file' },
      messages: [...base.messages, { role: 'assistant', content: '', tool_calls: first.calls },
        { role: 'tool', content: 'ok', tool_call_id: first.calls![0]!.id }]
    }, signal);
    expect(resumed).toEqual({ text: 'final text' });
  });

  it('gives colliding hyphenated and underscored tool names distinct identifier aliases when requested', async () => {
    const idProxy = new McpToolProxy({ identifierToolNames: true });
    const tools = ['read-file', 'read_file'].map(name => ({ type: 'function', function: { name, parameters: { type: 'object' } } }));
    const pairRequest = { ...request, tools };
    try {
      const first = await idProxy.start(pairRequest, signal, 2000, async config => {
        expect(config.tools).toEqual(['grunt_alias_0', 'read_file']);
        const rpc = client(config);
        const { tools: listed } = await rpc('tools/list', {});
        expect(listed.map((tool: { name: string }) => tool.name)).toEqual(['grunt_alias_0', 'read_file']);
        const replies = await Promise.all(listed.map(({ name }: { name: string }) => rpc('tools/call', { name, arguments: {} })));
        return { text: replies.map(reply => reply.content[0].text).join(',') };
      });
      expect(first.calls?.map(call => call.function.name).sort()).toEqual(['read-file', 'read_file']);
      const results = first.calls!.map(call => ({ role: 'tool', content: call.function.name, tool_call_id: call.id }));
      expect(await idProxy.resume({ ...pairRequest, messages: [...pairRequest.messages, { role: 'assistant', content: '', tool_calls: first.calls }, ...results] }, signal))
        .toEqual({ text: 'read-file,read_file' });
    } finally { await idProxy.close(); }
  });

  it.each(['http', 'native'] as const)('records distinct per-turn token usage without leakage or double-counting (%s)', async transport => {
    const tools = ['read_file'].map(name => ({ type: 'function' as const, function: { name, parameters: { type: 'object' } } }));
    const base = { ...request, tools };
    const first = await (transport === 'native'
      ? proxy.startNative(base, signal, 2000, async endpoint => {
        endpoint.recordUsage?.({ inputTokens: 110, outputTokens: 25, cachedInputTokens: 40, reasoningTokens: 7 });
        await endpoint.callTool('read_file', {});
        endpoint.recordUsage?.({ inputTokens: 220, outputTokens: 35, cachedInputTokens: 100, reasoningTokens: 9 });
        await endpoint.callTool('read_file', {});
        endpoint.recordUsage?.({ inputTokens: 330, outputTokens: 45, cachedInputTokens: 200, reasoningTokens: 5 });
        // Simulate an aggregate final export (sum of all 3 turns); Session must keep Turn 3's exact per-turn usage.
        return { text: 'all done', inputTokens: 660, outputTokens: 105 };
      })
      : proxy.start(base, signal, 2000, async endpoint => {
        const rpc = client(endpoint);
        endpoint.recordUsage({ inputTokens: 110, outputTokens: 25, cachedInputTokens: 40, reasoningTokens: 7 });
        await rpc('tools/call', { name: 'read_file', arguments: {} });
        endpoint.recordUsage({ inputTokens: 220, outputTokens: 35, cachedInputTokens: 100, reasoningTokens: 9 });
        await rpc('tools/call', { name: 'read_file', arguments: {} });
        endpoint.recordUsage({ inputTokens: 330, outputTokens: 45, cachedInputTokens: 200, reasoningTokens: 5 });
        return { text: 'all done' };
      }));

    expect(first).toMatchObject({
      finishReason: 'tool_calls',
      inputTokens: 110,
      outputTokens: 25,
      cachedInputTokens: 40,
      reasoningTokens: 7
    });

    const afterTurn1 = [...base.messages,
      { role: 'assistant', content: '', tool_calls: first.calls },
      { role: 'tool', content: 'r1', tool_call_id: first.calls![0]!.id }];
    const second = await proxy.resume({ ...base, messages: afterTurn1 }, signal);
    expect(second).toMatchObject({
      finishReason: 'tool_calls',
      inputTokens: 220,
      outputTokens: 35,
      cachedInputTokens: 100,
      reasoningTokens: 9
    });

    const afterTurn2 = [...afterTurn1,
      { role: 'assistant', content: '', tool_calls: second!.calls },
      { role: 'tool', content: 'r2', tool_call_id: second!.calls![0]!.id }];
    const third = await proxy.resume({ ...base, messages: afterTurn2 }, signal);
    expect(third).toEqual({
      text: 'all done',
      inputTokens: 330,
      outputTokens: 45,
      cachedInputTokens: 200,
      reasoningTokens: 5
    });
  });

  it('waits within the turn deadline for delayed usage (>300ms) and drops stale frames from earlier turns', async () => {
    const tools = ['read_file'].map(name => ({ type: 'function' as const, function: { name, parameters: { type: 'object' } } }));
    const base = { ...request, tools };
    let turn1Tracker: ReturnType<NonNullable<Parameters<Parameters<McpToolProxy['startNative']>[3]>[0]['beginUsage']>> | undefined;
    const first = await proxy.startNative(base, signal, 5000, async endpoint => {
      turn1Tracker = endpoint.beginUsage?.();
      setTimeout(() => {
        turn1Tracker?.record({ inputTokens: 200, outputTokens: 20 });
        turn1Tracker?.end();
      }, 320);
      await endpoint.callTool('read_file', {});
      // Simulate a stale late frame from turn 1 after turn 2 has begun.
      turn1Tracker?.record({ inputTokens: 999, outputTokens: 99 });
      const turn2Tracker = endpoint.beginUsage?.();
      turn2Tracker?.record({ inputTokens: 300, outputTokens: 30 });
      turn2Tracker?.end();
      return { text: 'done' };
    });
    expect(first).toMatchObject({ finishReason: 'tool_calls', inputTokens: 200, outputTokens: 20 });

    const second = await proxy.resume({
      ...base,
      messages: [
        ...base.messages,
        { role: 'assistant', content: '', tool_calls: first.calls },
        { role: 'tool', content: 'ok', tool_call_id: first.calls![0]!.id }
      ]
    }, signal);
    expect(second).toEqual({ text: 'done', inputTokens: 300, outputTokens: 30 });
  });

  it('waits for every contributing response in a multi-response tool turn before flushing', async () => {
    const tools = ['read_file'].map(name => ({ type: 'function' as const, function: { name, parameters: { type: 'object' } } }));
    const base = { ...request, tools };
    const first = await proxy.startNative(base, signal, 5000, async endpoint => {
      const firstResponse = endpoint.beginUsage?.();
      firstResponse?.record({ inputTokens: 90, outputTokens: 9 });
      firstResponse?.end();
      const delayedResponse = endpoint.beginUsage?.();
      setTimeout(() => {
        delayedResponse?.record({ inputTokens: 600, outputTokens: 60 });
        delayedResponse?.end();
      }, 120);
      await endpoint.callTool('read_file', {});
      return { text: 'done' };
    });
    expect(first).toMatchObject({ finishReason: 'tool_calls', inputTokens: 690, outputTokens: 69 });
  });

  it('preserves explicit cancellation and non-PTY timeouts without returning late quota errors', async () => {
    // Each fixture CLI reports when it starts, so the abort always lands while it runs. Its quota error
    // follows the abort, after the proxy has had the chance to settle the request with the abort reason.
    const lateQuotaCli = (message: string, started: () => void) => async (_config: unknown, lifetime: AbortSignal) => {
      started();
      await new Promise<void>(resolve => lifetime.addEventListener('abort', () => resolve(), { once: true }));
      await new Promise(resolve => setImmediate(resolve));
      throw new SourceError('quota', message);
    };
    for (const classifyDeadlineAbort of [false, true]) {
      const cancel = new AbortController();
      const cancelReason = new Error(`explicit cancel (${String(classifyDeadlineAbort)})`);
      const started = Promise.withResolvers<void>();
      const pending = proxy.start(request, cancel.signal, 5000, lateQuotaCli('late quota error during teardown', started.resolve), { classifyDeadlineAbort });
      await started.promise;
      cancel.abort(cancelReason);
      await expect(pending).rejects.toBe(cancelReason);
    }

    // Without classifyDeadlineAbort (non-PTY HTTP MCP), even a timeout abort closes immediately
    // rather than substituting a late quota error.
    const timeoutController = new AbortController();
    const timeoutReason = new SourceError('timeout', 'request deadline');
    const started = Promise.withResolvers<void>();
    const pendingNonPty = proxy.start(request, timeoutController.signal, 5000, lateQuotaCli('late non-pty quota error', started.resolve));
    await started.promise;
    timeoutController.abort(timeoutReason);
    await expect(pendingNonPty).rejects.toBe(timeoutReason);
  });

  it('hasPausedSession matches exact conversation key, history, tool calls, and scope so another conversation cannot reuse a paused tool ID', async () => {
    const reqA: ModelRequest = {
      ...request,
      model: 'grunt',
      sessionId: 'sess-a',
      messages: [{ role: 'user', content: 'run read_file in session A' }]
    };
    const first = await proxy.startNative(reqA, AbortSignal.timeout(5000), 5000, async endpoint => {
      const reply = await endpoint.callTool('read_file', { path: 'a.txt' });
      return { text: `done:${reply}` };
    });
    expect(first.calls).toHaveLength(1);
    const [call] = first.calls!;

    const exactResume: ModelRequest = {
      ...reqA,
      messages: [
        ...reqA.messages,
        { role: 'assistant', content: '', tool_calls: [call!] },
        { role: 'tool', tool_call_id: call!.id, content: 'contents-a' }
      ]
    };
    expect(proxy.hasPausedSession(exactResume)).toBe(true);

    // Different sessionId reusing the same tool_call_id must NOT match.
    expect(proxy.hasPausedSession({ ...exactResume, sessionId: 'sess-b' })).toBe(false);
    // Different cwd reusing the same tool_call_id must NOT match.
    expect(proxy.hasPausedSession({ ...exactResume, cwd: '/other' })).toBe(false);
    // Different prior conversation history reusing the same tool_call_id must NOT match.
    expect(proxy.hasPausedSession({
      ...exactResume,
      messages: [
        { role: 'user', content: 'different prior prompt' },
        { role: 'assistant', content: '', tool_calls: [call!] },
        { role: 'tool', tool_call_id: call!.id, content: 'contents-a' }
      ]
    })).toBe(false);
    // Non-empty assistant content or altered tool arguments must NOT match.
    expect(proxy.hasPausedSession({
      ...exactResume,
      messages: [
        ...reqA.messages,
        { role: 'assistant', content: 'extra prose', tool_calls: [call!] },
        { role: 'tool', tool_call_id: call!.id, content: 'contents-a' }
      ]
    })).toBe(false);

    // Cleanly resume and finish session A.
    const resumed = await proxy.resume(exactResume, AbortSignal.timeout(5000), { replayHistory: false });
    expect(resumed).toMatchObject({ text: 'done:contents-a' });
    expect(proxy.hasPausedSession(exactResume)).toBe(false);
  });
});
