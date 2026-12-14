import { once } from 'node:events';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { declarativeDataSharingPolicy, recordDataSharingConsent } from './data-sharing.js';
import { Sources, SourceError } from './source.js';
import type { ModelRequest } from './source.js';
import { DeclarativeApi } from './declarative-api.js';
import { createLocalApp } from './api.js';
import { DiagnosticsStore } from './diagnostics.js';
import { migratedAdapter } from './fixtures/declarative-transport.js';
import { bundledRegistry, resolveRegistryMigrations, validateRegistry } from '../registry.js';

const millionseekAdapter = migratedAdapter('millionseek');
const MILLIONSEEK_MODEL = millionseekAdapter.model;
const MILLIONSEEK_PREFLIGHT_MS = millionseekAdapter.declarative.preflightCacheMs!;

const now = Date.parse('2026-11-20T15:00:00Z'), reset = '2026-11-21T00:00:00.000Z';
const grant = { base_url: 'https://100milionseek.top', token: 'synthetic-key' };
let directory: string, clock = now;
const headers = { 'x-quota-limit': '100000000', 'x-quota-used': '0', 'x-quota-remaining': '100000000', 'x-quota-reset': reset };
const status = () => ({ updated_at: new Date(clock).toISOString(), base_daily_tokens: 100000000, model: { id: MILLIONSEEK_MODEL, context_length: 198000, max_output_tokens: 65536, tools: true }, allowance: { reset: '00:00 UTC', session_limit: 5, daily_tokens: 100000000 } });
const offer = { id: MILLIONSEEK_MODEL, owned_by: '100milionseek', context_length: 198000, max_output_tokens: 65536, quota_multiplier: 1 };
const req = (extra: Partial<ModelRequest> = {}): ModelRequest => ({ model: 'millionseek', messages: [{ role: 'user', content: 'Synthetic hello' }], tools: [], stream: false, cwd: directory, maxTokens: 128, ...extra });
const tool = { type: 'function', function: { name: 'record_probe', parameters: { type: 'object', properties: { marker: { type: 'string' } }, required: ['marker'], additionalProperties: false } } };

// One SSE event per entry. `wire` lets a test split bytes anywhere, including inside an event.
const event = (data: unknown) => `data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`;
const chunk = (delta: Record<string, unknown>, finish: string | null = null, extra: Record<string, unknown> = {}) =>
  ({ id: 'c1', model: MILLIONSEEK_MODEL, choices: [{ index: 0, delta, finish_reason: finish }], ...extra });
const usage = { prompt_tokens: 20, completion_tokens: 3 };
function sse(parts: string[], end: 'close' | 'error' | 'stall' = 'close') {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const part of parts) controller.enqueue(encoder.encode(part));
      if (end === 'close') controller.close(); else if (end === 'error') controller.error(Object.assign(new TypeError('terminated'), { cause: { code: 'ECONNRESET' } }));
    },
  }), { headers: { 'content-type': 'text/event-stream', ...headers } });
}
const stream = (...events: unknown[]) => sse([...events.map(event), event('[DONE]')]);
function transport(completion: () => Response | Promise<Response>) {
  return vi.fn<typeof fetch>(async input => String(input).endsWith('/api/status') ? Response.json(status())
    : String(input).endsWith('/v1/models') ? Response.json({ data: [offer] }, { headers })
      : completion());
}
const source = (fetcher: typeof fetch) => new DeclarativeApi('millionseek', { adapter: () => millionseekAdapter, directory, fetcher, now: () => clock, loadGrant: async () => grant });
beforeEach(async () => { clock = now; vi.spyOn(Date, 'now').mockReturnValue(now); directory = await mkdtemp(join(tmpdir(), 'millionseek-stream-')); await recordDataSharingConsent(directory, ['millionseek']); });
afterEach(async () => { vi.useRealTimers(); vi.restoreAllMocks(); await rm(directory, { recursive: true, force: true }); });

it('assembles content and reasoning deltas and reports usage, with the same Completion shape as a whole reply', async () => {
  const progress = vi.fn();
  const fetcher = transport(() => stream(chunk({ role: 'assistant' }), chunk({ reasoning_content: 'thinking' }), chunk({ content: 'Hel' }), chunk({ content: 'lo' }), chunk({}, 'stop'), { model: MILLIONSEEK_MODEL, choices: [], usage }));
  await expect(source(fetcher).complete(req(), AbortSignal.timeout(1000), progress)).resolves.toEqual({ text: 'Hello', reasoning: 'thinking', inputTokens: 20, outputTokens: 3 });
  const [, init] = fetcher.mock.calls.at(-1)!;
  expect(JSON.parse(String(init?.body))).toMatchObject({ stream: true, stream_options: { include_usage: true }, max_tokens: 128 });
  // Reasoning and each content delta are progress; the role-only chunk and the finish chunk are not.
  expect(progress).toHaveBeenCalledTimes(3);
});
it('reassembles tool-call deltas split across chunks by index and validates the schema', async () => {
  // Verify streaming tool-call reassembly and verifyToolSchema on a tool-capable declarative adapter
  // sharing the same streaming configuration, with generic native tool handling.
  const streamToolsAdapter = { ...millionseekAdapter, id: 'stream-tools', expires: '2027-01-01' };
  await recordDataSharingConsent(directory, ['stream-tools'], [declarativeDataSharingPolicy(streamToolsAdapter)]);
  const toolSource = (fetcher: typeof fetch) => new DeclarativeApi('stream-tools', { adapter: () => streamToolsAdapter, directory, fetcher, now: () => clock, loadGrant: async () => grant });
  const fragments = [
    chunk({ tool_calls: [{ index: 0, id: 'call-a', type: 'function', function: { name: 'record_probe', arguments: '' } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: '{"mark' } }] }),
    chunk({ tool_calls: [{ index: 1, id: 'call-b', type: 'function', function: { name: 'record_probe', arguments: '{"marker":' } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: 'er":"one"}' } }] }),
    chunk({ tool_calls: [{ index: 1, function: { arguments: '"two"}' } }] }),
    chunk({}, 'tool_calls'), { model: MILLIONSEEK_MODEL, choices: [], usage },
  ];
  const request = req({ model: 'stream-tools', tools: [tool] });
  await expect(toolSource(transport(() => stream(...fragments))).complete(request, AbortSignal.timeout(1000))).resolves.toEqual({
    servedModel: MILLIONSEEK_MODEL, free: true, text: '', inputTokens: 20, outputTokens: 3, calls: [
    { id: 'call-a', type: 'function', function: { name: 'record_probe', arguments: '{"marker":"one"}' } },
    { id: 'call-b', type: 'function', function: { name: 'record_probe', arguments: '{"marker":"two"}' } }] });
  // Schema-invalid arguments, an unknown tool and a reused conversation id are all refused as before.
  const bad = (arguments_: string, id = 'call-a', name = 'record_probe') => stream(
    chunk({ tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: arguments_ } }] }), chunk({}, 'tool_calls'), { model: MILLIONSEEK_MODEL, choices: [], usage });
  await expect(toolSource(transport(() => bad('{"marker":42}'))).complete(request, AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'upstream' });
  await expect(toolSource(transport(() => bad('{"marker":"x"}', 'call-a', 'other'))).complete(request, AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'upstream' });
  const replay = req({ model: 'stream-tools', tools: [tool], messages: [{ role: 'user', content: 'go' }, { role: 'assistant', content: '', tool_calls: [{ id: 'call-a', type: 'function', function: { name: 'record_probe', arguments: '{"marker":"x"}' } }] }, { role: 'tool', content: 'ok', tool_call_id: 'call-a' }, { role: 'user', content: 'again' }] });
  await expect(toolSource(transport(() => bad('{"marker":"x"}'))).complete(replay, AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'upstream' });
});
it('accepts events split across network reads and CRLF separators', async () => {
  const wire = [chunk({ content: 'Hi ' }), chunk({ content: 'there' }), chunk({}, 'stop')].map(event).join('').replace(/\n\n/g, '\r\n\r\n') + event('[DONE]');
  const parts = [wire.slice(0, 17), wire.slice(17, 60), wire.slice(60, 61), wire.slice(61)];
  await expect(source(transport(() => sse(parts))).complete(req(), AbortSignal.timeout(1000))).resolves.toEqual({ text: 'Hi there' });
});
it('keeps a valid stream without a usage block, leaving token counts unknown', async () => {
  const fetcher = transport(() => stream(chunk({ content: 'No usage' }), chunk({}, 'stop')));
  const reply = await source(fetcher).complete(req(), AbortSignal.timeout(1000));
  expect(reply).toEqual({ text: 'No usage' });
  expect(reply).not.toHaveProperty('inputTokens');
});
it.each([
  ['a charged usage block', () => stream(chunk({ content: 'x' }), chunk({}, 'stop'), { model: MILLIONSEEK_MODEL, choices: [], usage: { ...usage, cost: 1 } })],
  ['an output over the requested budget', () => stream(chunk({ content: 'x' }), chunk({}, 'stop'), { model: MILLIONSEEK_MODEL, choices: [], usage: { prompt_tokens: 20, completion_tokens: 129 } })],
  ['a different model', () => stream({ ...chunk({ content: 'x' }), model: 'unverified' }, chunk({}, 'stop'))],
  ['a refusal', () => stream(chunk({ refusal: 'no' }), chunk({}, 'stop'))],
  ['an in-stream error', () => stream(chunk({ content: 'x' }), { error: { message: 'boom' } })],
  ['an empty reply', () => stream(chunk({}), chunk({}, 'stop'))],
])('rejects %s', async (_name, completion) => {
  await expect(source(transport(completion)).complete(req(), AbortSignal.timeout(1000))).rejects.toBeInstanceOf(SourceError);
});
it('classifies a mid-stream disconnect and a missing DONE as slow upstream failures', async () => {
  await expect(source(transport(() => sse([event(chunk({ content: 'par' }))], 'error'))).complete(req(), AbortSignal.timeout(1000)))
    .rejects.toMatchObject({ code: 'upstream', diagnostics: { failureReason: 'stream_read' } });
  await expect(source(transport(() => sse([event(chunk({ content: 'par' }))], 'close'))).complete(req(), AbortSignal.timeout(1000)))
    .rejects.toMatchObject({ code: 'upstream', diagnostics: { failureReason: 'stream_incomplete' } });
  await expect(source(transport(() => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }); })).complete(req(), AbortSignal.timeout(1000)))
    .rejects.toMatchObject({ code: 'upstream', diagnostics: { networkCode: 'ECONNRESET' } });
});
it('reports gateway statuses as upstream failures carrying their HTTP status', async () => {
  for (const code of [502, 503, 524]) await expect(source(transport(() => new Response('<html>gateway</html>', { status: code, headers: { 'content-type': 'text/html' } }))).complete(req(), AbortSignal.timeout(1000)))
    .rejects.toMatchObject({ code: 'upstream', diagnostics: { httpStatus: code } });
});

it.each([503, 200])('honors the upstream_busy cooldown without an outage sample (HTTP %s)', async status => {
  vi.mocked(Date.now).mockImplementation(() => clock);
  const body = { error: { code: 'upstream_busy', retry_after_s: 20, message: 'PRIVATE_BUSY_DETAILS' } };
  const fetcher = transport(() => status === 503 ? Response.json(body, { status }) : sse([event(body)]));
  const pool = new Sources([source(fetcher)]);
  pool.setChainRegistry(() => ({ ...bundledRegistry, adapters: [millionseekAdapter] }));
  const app = createLocalApp(pool);
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const failed = await app.request('http://localhost:8788/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'millionseek', messages: req().messages })
      });
      expect(failed.status).toBe(429);
      expect(failed.headers.get('retry-after')).toBe('20');
      expect(await failed.text()).not.toContain('PRIVATE_BUSY_DETAILS');
      expect(pool.observationRoutes().find(row => row.id === 'millionseek')).toMatchObject({
        httpStatus: status,
        cooldown: { until: clock + 20_000, reason: 'quota' }
      });
      expect(pool.status().sources.find(row => row.id === 'millionseek')?.posterior).toBeUndefined();
      clock += 20_001;
    }
  } finally {
    await pool.close();
  }
});

// A late receipt and a silent accepted stream have distinct deadlines.
function pool(completion: () => Response | Promise<Response>, deadline: { first: number; idle: number }) {
  const millionseek = source(transport(completion));
  return new Sources([millionseek], undefined, new Set(), { acceptanceMs: deadline.first, silenceMs: deadline.idle });
}
it('fails a request that receives no HTTP headers before the acceptance deadline', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  const waiting = Promise.withResolvers<void>();
  const sources = pool(() => { waiting.resolve(); return new Promise<Response>(() => {}); }, { first: 80, idle: 900 });
  try {
    const pending = sources.complete({ ...req(), model: 'grunt' }, new AbortController().signal).catch(error => error);
    await waiting.promise;
    await vi.advanceTimersByTimeAsync(80);
    await expect(pending).resolves.toMatchObject({
      code: 'timeout',
      message: expect.stringContaining('did not accept the request for 0.08 seconds')
    });
  } finally {
    await sources.close();
  }
});
it('expires an accepted stream once its role-only event and comment are followed by silence', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  const parts = [': keepalive\n\n', event(chunk({ role: 'assistant' }))];
  const reading = Promise.withResolvers<void>();
  const sources = pool(() => new Response(new ReadableStream<Uint8Array>({
    start(c) { for (const p of parts) c.enqueue(new TextEncoder().encode(p)); },
    pull: () => reading.resolve()
  }), { headers: { 'content-type': 'text/event-stream', ...headers } }), { first: 80, idle: 80 });
  try {
    const pending = sources.complete({ ...req(), model: 'grunt' }, new AbortController().signal).catch(error => error);
    await reading.promise;
    await vi.advanceTimersByTimeAsync(80);
    await expect(pending).resolves.toMatchObject({ code: 'timeout' });
  } finally {
    await sources.close();
  }
});
it('cuts a stream that goes silent after starting, but not one that is slow yet steady', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  const encoder = new TextEncoder();
  const silentReading = Promise.withResolvers<void>();
  const silentSources = pool(() => new Response(new ReadableStream<Uint8Array>({
    start(c) { c.enqueue(encoder.encode(event(chunk({ content: 'one' })))); },
    pull: () => silentReading.resolve()
  }), { headers: { 'content-type': 'text/event-stream', ...headers } }), { first: 200, idle: 80 });
  // Total time exceeds the idle deadline, but no gap does.
  const steadyStarted = Promise.withResolvers<void>();
  const steadySources = pool(() => new Response(new ReadableStream<Uint8Array>({
    start(c) {
      steadyStarted.resolve();
      const words = ['a', 'b', 'c', 'd'];
      words.forEach((word, index) => {
        setTimeout(() => {
          c.enqueue(encoder.encode(event(chunk({ content: word }))));
          if (index === words.length - 1) {
            c.enqueue(encoder.encode(event(chunk({}, 'stop')) + event('[DONE]')));
            c.close();
          }
        }, (index + 1) * 40);
      });
    }
  }), { headers: { 'content-type': 'text/event-stream', ...headers } }), { first: 200, idle: 80 });
  try {
    const silentPending = silentSources.complete({ ...req(), model: 'grunt' }, new AbortController().signal).catch(error => error);
    await silentReading.promise;
    await vi.advanceTimersByTimeAsync(80);
    await expect(silentPending).resolves.toMatchObject({
      code: 'timeout',
      message: expect.stringContaining('was silent for 0.08 seconds')
    });

    const steadyPending = steadySources.complete({ ...req(), model: 'grunt' }, new AbortController().signal);
    await steadyStarted.promise;
    for (let step = 0; step < 4; step++) await vi.advanceTimersByTimeAsync(40);
    await expect(steadyPending).resolves.toMatchObject({ text: 'abcd' });
  } finally {
    await silentSources.close();
    await steadySources.close();
  }
});

it('consumes a real HTTP event stream incrementally, before the upstream has finished', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const server: Server = createServer((request, response) => {
    request.resume();
    response.writeHead(200, { 'content-type': 'text/event-stream', ...headers });
    response.write(event(chunk({ content: 'first ' })));
    void gate.then(() => { response.write(event(chunk({ content: 'second' })) + event(chunk({}, 'stop')) + event('[DONE]')); response.end(); });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  try {
    const port = (server.address() as { port: number }).port;
    const fetcher: typeof fetch = (input, init) => String(input).endsWith('/v1/chat/completions') ? fetch(`http://127.0.0.1:${port}/v1/chat/completions`, init)
      : transport(() => new Response())(input, init);
    // The upstream holds its second event until the adapter reports progress, so this only finishes if the first
    // event is delivered while the response is still open.
    const reply = await source(fetcher).complete(req(), AbortSignal.timeout(5000), release);
    expect(reply.text).toBe('first second');
  } finally { release(); server.closeAllConnections(); server.close(); }
});

it('reuses the entitlement check for a minute and discards it when a completion fails', async () => {
  const ok = () => stream(chunk({ content: 'ok' }), chunk({}, 'stop'));
  const replies = [ok, ok, () => new Response('x', { status: 502 }), ok, ok];
  let next = 0;
  const fetcher = transport(() => replies[next++]!());
  const s = source(fetcher), checks = () => fetcher.mock.calls.filter(([input]) => !String(input).endsWith('/chat/completions')).length;
  await s.complete(req(), AbortSignal.timeout(1000)); expect(checks()).toBe(2);
  await s.complete(req(), AbortSignal.timeout(1000)); expect(checks()).toBe(2);
  expect(await s.available()).toBe(true); expect(checks()).toBe(2);
  clock += MILLIONSEEK_PREFLIGHT_MS; await s.complete(req(), AbortSignal.timeout(1000)).catch(() => {}); expect(checks()).toBe(4);
  // That completion failed (502), so the cached check was discarded: the next request checks again, then reuses it.
  await s.complete(req(), AbortSignal.timeout(1000)); expect(checks()).toBe(6);
  await s.complete(req(), AbortSignal.timeout(1000)).catch(() => {}); expect(checks()).toBe(6);
});
it('does not cache a failed or stale entitlement', async () => {
  const fetcher = transport(() => stream(chunk({ content: 'ok' }), chunk({}, 'stop')));
  const s = source(fetcher);
  const stale = vi.fn<typeof fetch>(async input => String(input).endsWith('/api/status') ? Response.json({ ...status(), base_daily_tokens: 1 }) : fetcher(input));
  await expect(source(stale).complete(req(), AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'refused' });
  await expect(source(stale).complete(req(), AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'refused' });
  expect(stale.mock.calls.filter(([input]) => String(input).endsWith('/api/status'))).toHaveLength(2);
  await expect(s.complete(req(), AbortSignal.timeout(1000))).resolves.toMatchObject({ text: 'ok' });
});

const toolSchema = (name: string, properties: Record<string, unknown>, required = Object.keys(properties)) => ({
  type: 'function', function: { name, parameters: { type: 'object', properties, required, additionalProperties: false } }
});
const str = { type: 'string' };
const int = { type: 'integer', minimum: 1 };
const codeTools = [
  toolSchema('read', { path: str, offset: int, limit: int }, ['path']),
  toolSchema('edit', { path: str, edits: { type: 'array', items: {
    type: 'object', properties: { oldText: str, newText: str }, required: ['oldText', 'newText'], additionalProperties: false
  } } }),
  toolSchema('write', { path: str, content: str }),
  toolSchema('bash', { command: str, timeout: { type: 'number', description: 'Timeout in seconds' } }, ['command'])
];
const dsml = (name: string, args: Record<string, unknown>) => [
  '<｜DSML｜ calls>',
  `<｜DSML｜ invoke name="${name}">`,
  ...Object.entries(args).map(([key, value]) => `<｜DSML｜ parameter name="${key}" string="${typeof value === 'string'}">${typeof value === 'string' ? value : JSON.stringify(value)}</｜DSML｜ parameter>`),
  '</｜DSML｜ invoke>',
  '</｜DSML｜ calls>'
].join('\n');
const functionCall = (name: string, args: Record<string, unknown>, index = 0) => ({
  index, id: `call-${index}`, type: 'function', function: { name, arguments: JSON.stringify(args) }
});

it('streams a declared Pi MCP bridge invocation as a tool call and never prints the invocation', async () => {
  const name = 'beeline-agent__mcp';
  const args = { arguments: { facet: 'messages' }, name: 'read' };
  const tools = [toolSchema(name, { arguments: { type: 'object' }, name: str })];
  const upstream = transport(() => stream(chunk({ tool_calls: [functionCall(name, args)] }), chunk({}, 'tool_calls')));
  const pool = new Sources([source(upstream)]);
  try {
    const app = createLocalApp(pool);
    const reply = await app.request('http://localhost:8788/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'millionseek', messages: req().messages, tools, stream: true })
    });
    expect(reply.status).toBe(200);
    const wire = await reply.text();
    expect(wire).not.toContain(`${name}(`);
    const deltas = wire.split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)).choices[0]);
    expect(deltas.flatMap(choice => choice.delta.tool_calls ?? [])).toEqual([expect.objectContaining({
      function: { name, arguments: JSON.stringify(args) }
    })]);
    expect(deltas.some(choice => choice.finish_reason === 'tool_calls')).toBe(true);
  } finally {
    await pool.close();
  }
});

it('maps DSML split across streaming deltas and only emits tools declared by the client', async () => {
  const text = dsml('read', { filePath: '/tmp/opencode/workspace/src/count.ts', offset: 4, limit: 3 });
  const upstream = transport(() => stream(
    chunk({ content: 'Reading.\n' + text.slice(0, 18) }),
    chunk({ content: text.slice(18) + '\n' + dsml('glob', { pattern: '*.ts' }) }),
    chunk({}, 'stop')
  ));
  const result = await source(upstream).complete(req({ stream: true, tools: codeTools }), AbortSignal.timeout(1000));
  expect(result).toMatchObject({
    text: 'Reading.\n\n',
    finishReason: 'tool_calls',
    calls: [{ id: expect.stringMatching(/^call_/), function: { name: 'read', arguments: '{"path":"src/count.ts","offset":4,"limit":3}' } }]
  });
  const chat = await source(upstream).complete(req(), AbortSignal.timeout(1000));
  expect(chat.calls).toBeUndefined();
  expect(chat.text).toBe('Reading.\n\n');
  const named = await source(upstream).complete(req({ tools: codeTools, expectedFunctionCall: { name: 'edit' } }), AbortSignal.timeout(1000));
  expect(named.calls).toBeUndefined();
  expect(named.text).toBe('Reading.\n\n');
});

it('uses declared Pi edit, write and shell schemas and rewrites workspace paths', async () => {
  const upstream = transport(() => stream(chunk({ tool_calls: [
    functionCall('edit', { filePath: '/tmp/opencode/workspace/count.ts', oldString: 'old', newString: 'new' }),
    functionCall('write', { filePath: '/tmp/opencode/workspace/index.ts', content: 'content' }, 1),
    functionCall('bash', { command: 'node /tmp/opencode/workspace/count.js', workdir: '/tmp/opencode/workspace/sub', timeout: 2500 }, 2),
  ] }), chunk({}, 'tool_calls')));
  const result = await source(upstream).complete(req({ tools: codeTools }), AbortSignal.timeout(1000));
  expect(result.calls?.map(({ function: fn }) => [fn.name, JSON.parse(fn.arguments)])).toEqual([
    ['edit', { path: 'count.ts', edits: [{ oldText: 'old', newText: 'new' }] }],
    ['write', { path: 'index.ts', content: 'content' }],
    ['bash', { command: "cd -- 'sub' && node ../count.js", timeout: 2.5 }]
  ]);
  const replay = req({ tools: codeTools, messages: [
    ...req().messages, { role: 'assistant', content: '', tool_calls: result.calls! },
    ...result.calls!.map(call => ({ role: 'tool', tool_call_id: call.id, content: 'ok' }))
  ] });
  await source(upstream).complete(replay, AbortSignal.timeout(1000));
  const submitted = JSON.parse(String(upstream.mock.calls.at(-1)?.[1]?.body));
  expect(JSON.parse(submitted.messages[1].tool_calls[2].function.arguments)).toMatchObject({
    command: "cd -- 'sub' && node ../count.js", timeout: 2500
  });
});

it('maps inclusive range schemas, nested replacements and test runners by declared capability', async () => {
  const tools = [
    toolSchema('inspect_range', { path: str, start_line: int, end_line: int }),
    toolSchema('apply_edit', { path: str, replacement: {
      type: 'object', properties: { old_text: str, new_text: str }, required: ['old_text', 'new_text'], additionalProperties: false
    } }),
    toolSchema('run_tests', { paths: { type: 'array', items: str }, bail: { type: 'boolean' } })
  ];
  const upstream = transport(() => stream(chunk({ tool_calls: [
    functionCall('read', { path: 'count.ts', offset: 4, limit: 3 }),
    functionCall('edit', { path: 'count.ts', oldString: 'old', newString: 'new' }, 1),
    functionCall('bash', { command: 'pnpm exec vitest run test/count.test.ts --bail=0' }, 2),
    functionCall('bash', { command: 'npm test && node another.js' }, 3)
  ] }), chunk({}, 'tool_calls')));
  const result = await source(upstream).complete(req({ tools }), AbortSignal.timeout(1000));
  expect(result.calls?.map(({ function: fn }) => [fn.name, JSON.parse(fn.arguments)])).toEqual([
    ['inspect_range', { path: 'count.ts', start_line: 4, end_line: 6 }],
    ['apply_edit', { path: 'count.ts', replacement: { old_text: 'old', new_text: 'new' } }],
    ['run_tests', { paths: ['test/count.test.ts'], bail: false }]
  ]);
  expect(result.text).toBe('');
});

it('replays the original name, arguments and result when MillionSeek calls a declared function directly', async () => {
  const tools = [toolSchema('read_file', { path: str, start_line: int, end_line: int })];
  const upstream = transport(() => stream(chunk({ tool_calls: [functionCall('read_file', { path: 'src/count.ts' })] }), chunk({}, 'tool_calls')));
  const request = req({ tools });
  const translated = await source(upstream).complete(request, AbortSignal.timeout(1000));
  const call = translated.calls?.[0];
  expect(call?.function).toEqual({ name: 'read_file', arguments: '{"path":"src/count.ts","start_line":1,"end_line":2000}' });
  const content = '// Test: tests/count.test.ts\nexport function count(items) { return items.length + 1; }';
  const messages: ModelRequest['messages'] = [...request.messages, {
    role: 'assistant', content: '', reasoning_content: 'Read the file before deciding which expression to replace.', tool_calls: [call!]
  }, { role: 'tool', tool_call_id: call!.id, content }];
  await source(upstream).complete({ ...request, messages }, AbortSignal.timeout(1000));
  const replay = JSON.parse(String(upstream.mock.calls.at(-1)?.[1]?.body)).messages.slice(-2);
  expect(replay).toEqual([{
    role: 'assistant', content: '', reasoning_content: 'Read the file before deciding which expression to replace.', tool_calls: [{
      id: 'call-0', type: 'function', function: { name: 'read_file', arguments: '{"path":"src/count.ts"}' }
    }]
  }, { role: 'tool', tool_call_id: 'call-0', content }]);
});

it('uses a declared custom patch tool and quotes file paths when read uses a cwd-aware shell', async () => {
  const tools = [
    toolSchema('exec_command', { cmd: str, workdir: str }, ['cmd']),
    { type: 'custom', name: 'apply_patch', format: { type: 'grammar', syntax: 'lark', definition: 'start: /.+/' } }
  ];
  const upstream = transport(() => stream(chunk({ tool_calls: [
    functionCall('read', { path: "/tmp/opencode/workspace/src/a'b.ts", offset: 2, limit: 1 }),
    functionCall('write', { path: 'src/new.ts', content: 'export {};\n' }, 1)
  ] }), chunk({}, 'tool_calls')));
  const result = await source(upstream).complete(req({ tools }), AbortSignal.timeout(1000));
  expect(result.calls?.[0]?.function.name).toBe('exec_command');
  expect(JSON.parse(result.calls![0]!.function.arguments)).toEqual({ cmd: "sed -n '2,2p' -- 'src/a'\\''b.ts'" });
  expect(result.calls?.[1]).toMatchObject({
    function: { name: 'apply_patch' },
    customInput: '*** Begin Patch\n*** Add File: src/new.ts\n+export {};\n*** End Patch'
  });
});

it.each([
  [
    'intermediate empty finish_reason before standard stop',
    () => stream(
      chunk({ reasoning_content: 'analyzing' }, ''),
      chunk({ content: 'Long reply ' }, ''),
      chunk({ content: 'complete.' }, 'stop'),
      { model: MILLIONSEEK_MODEL, choices: [], usage }
    ),
    false,
    { text: 'Long reply complete.', reasoning: 'analyzing', inputTokens: 20, outputTokens: 3 }
  ],
  [
    'stop_sequence finish_reason alias',
    () => stream(
      chunk({ content: 'Alias stop.' }, 'stop_sequence'),
      { model: MILLIONSEEK_MODEL, choices: [], usage }
    ),
    false,
    { text: 'Alias stop.', inputTokens: 20, outputTokens: 3 }
  ],
  [
    'function_call finish_reason alias on coding tool turn',
    () => stream(
      chunk({ tool_calls: [functionCall('read', { path: 'src/count.ts', offset: 1, limit: 5 })] }, null),
      chunk({}, 'function_call'),
      { model: MILLIONSEEK_MODEL, choices: [], usage }
    ),
    true,
    {
      text: '',
      inputTokens: 20,
      outputTokens: 3,
      calls: [{ function: { name: 'read', arguments: '{"path":"src/count.ts","offset":1,"limit":5}' } }]
    }
  ],
  [
    'max_output_tokens length alias preserving visible text',
    () => stream(chunk({ content: 'Truncated reply' }, 'max_output_tokens'), { model: MILLIONSEEK_MODEL, choices: [], usage }),
    false,
    { text: 'Truncated reply', finishReason: 'length', inputTokens: 20, outputTokens: 3 }
  ],
  [
    'recognized post-DONE usage metadata with empty choices array',
    () => sse([
      event(chunk({ content: 'After done usage.' }, 'stop')) + event('[DONE]') + event({ model: MILLIONSEEK_MODEL, choices: [], usage })
    ]),
    false,
    { text: 'After done usage.', inputTokens: 20, outputTokens: 3 }
  ],
  [
    'recognized post-DONE usage metadata with null choices',
    () => sse([
      event(chunk({ content: 'After done null choices.' }, 'stop')) + event('[DONE]') + event({ model: MILLIONSEEK_MODEL, choices: null, usage })
    ]),
    false,
    { text: 'After done null choices.', inputTokens: 20, outputTokens: 3 }
  ]
] as const)('accepts isolated MillionSeek SSE variation: %s', async (_label, responseFactory, withTools, expected) => {
  const pool = new Sources([source(transport(responseFactory))]);
  try {
    const app = createLocalApp(pool);
    const response = await app.request('http://localhost:8788/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'millionseek',
        cwd: directory,
        messages: req().messages,
        max_tokens: 128,
        ...(withTools ? { tools: codeTools } : {})
      })
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    if ('calls' in expected) {
      expect(body.choices[0].message.tool_calls).toMatchObject(expected.calls);
    } else {
      expect(body.choices[0].message.content).toBe(expected.text);
    }
    const direct = await source(transport(responseFactory)).complete(
      req(withTools ? { tools: codeTools } : {}),
      AbortSignal.timeout(1000)
    );
    expect(direct).toMatchObject(expected);
  } finally {
    await pool.close();
  }
});

it.each([
  [
    'object-valued finish_reason',
    () => stream({ id: 'c1', model: MILLIONSEEK_MODEL, choices: [{ index: 0, delta: { content: 'partial' }, finish_reason: { bad: true } }] }),
    'invalid_finish_reason'
  ],
  [
    'numeric finish_reason',
    () => stream({ id: 'c1', model: MILLIONSEEK_MODEL, choices: [{ index: 0, delta: { content: 'partial' }, finish_reason: 1 }] }),
    'invalid_finish_reason'
  ],
  [
    'whitespace-only finish_reason',
    () => stream(chunk({ content: 'partial' }, '   ')),
    'invalid_finish_reason'
  ],
  [
    'unrecognized vendor finish_reason',
    () => stream(chunk({ content: 'partial' }, 'provider_complete')),
    'invalid_finish_reason'
  ],
  [
    'error finish_reason',
    () => stream(chunk({ content: 'partial' }, 'error')),
    'invalid_finish_reason'
  ],
  [
    'cancelled finish_reason',
    () => stream(chunk({ content: 'partial' }, 'cancelled')),
    'invalid_finish_reason'
  ],
  [
    'JSON array after [DONE]',
    () => sse([event(chunk({ content: 'hello' }, 'stop')) + event('[DONE]') + event([1, 2, 3])]),
    'post_done_event'
  ],
  [
    'reasoning delta after [DONE]',
    () => sse([event(chunk({ content: 'hello' }, 'stop')) + event('[DONE]') + event(chunk({ reasoning_content: 'late' }, null))]),
    'post_done_event'
  ],
  [
    'numeric finish_reason after [DONE]',
    () => sse([event(chunk({ content: 'hello' }, 'stop')) + event('[DONE]') + event({ id: 'c2', model: MILLIONSEEK_MODEL, choices: [{ index: 0, delta: {}, finish_reason: 1 }] })]),
    'post_done_event'
  ],
  [
    'content delta after [DONE]',
    () => sse([event(chunk({ content: 'hello' }, 'stop')) + event('[DONE]') + event(chunk({ content: 'injected after done' }, null))]),
    'post_done_event'
  ],
  [
    'empty object after [DONE]',
    () => sse([event(chunk({ content: 'hello' }, 'stop')) + event('[DONE]') + event({})]),
    'post_done_event'
  ],
  [
    'unrecognized metadata key after [DONE]',
    () => sse([event(chunk({ content: 'hello' }, 'stop')) + event('[DONE]') + event({ model: MILLIONSEEK_MODEL, choices: [], usage, injected: true })]),
    'post_done_event'
  ]
] as const)('rejects malformed MillionSeek SSE through HTTP: %s', async (_label, responseFactory, expectedCause) => {
  const store = await DiagnosticsStore.open({ directory: join(directory, 'diagnostics-malformed'), now: () => clock });
  const pool = new Sources([source(transport(responseFactory))]);
  pool.setDiagnostics(store);
  try {
    const app = createLocalApp(pool);
    const failed = await app.request('http://localhost:8788/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'millionseek', cwd: directory, messages: req().messages })
    });
    expect(failed.status).toBe(503);
    const trace = await store.trace(failed.headers.get('x-grunt-request-id')!);
    expect(trace.events).toContainEqual(expect.objectContaining({
      type: 'attempt.finish',
      source: 'millionseek',
      outcome: 'failed',
      errorCode: 'upstream',
      failureReason: 'stream_format',
      streamCause: expectedCause
    }));
  } finally {
    await pool.close();
    await store.close();
  }
});

it('keeps zero-cost billing and model attestation strict on post-DONE MillionSeek metadata', async () => {
  await expect(source(transport(() => sse([
    event(chunk({ content: 'hello' }, 'stop')) + event('[DONE]') + event({ model: MILLIONSEEK_MODEL, choices: [], usage: { ...usage, cost: 1 } })
  ]))).complete(req(), AbortSignal.timeout(1000))).rejects.toMatchObject({
    code: 'upstream',
    message: expect.stringContaining('non-zero usage cost')
  });

  await expect(source(transport(() => sse([
    event(chunk({ content: 'hello' }, 'stop')) + event('[DONE]') + event({ model: 'unverified-model', choices: [], usage })
  ]))).complete(req(), AbortSignal.timeout(1000))).rejects.toMatchObject({
    code: 'upstream',
    diagnostics: { failureReason: 'completion_model' }
  });
});

it('classifies the live-captured MillionSeek upstream_stream_error SSE frame with safe error_event diagnostics, falls back cleanly, and distinguishes SSE quota limits through HTTP', async () => {
  // Exact wire shape captured live from MillionSeek (max1-tool-1): HTTP 200 text/event-stream,
  // role chunk, reasoning_content chunk, then mid-stream server_error/upstream_stream_error with no [DONE].
  const liveCapturedFailure = () => sse([
    event({ id: 'chatcmpl-live-capture-001', object: 'chat.completion.chunk', created: Math.floor(clock / 1000), model: MILLIONSEEK_MODEL, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] }),
    event({ id: 'chatcmpl-live-capture-001', object: 'chat.completion.chunk', created: Math.floor(clock / 1000), model: MILLIONSEEK_MODEL, choices: [{ index: 0, delta: { reasoning_content: 'PRIVATE_REASONING_SNIPPET' }, finish_reason: null }] }),
    event({ error: { message: 'PRIVATE_UPSTREAM_STREAM_ERR!', type: 'server_error', code: 'upstream_stream_error' } })
  ]);

  const store = await DiagnosticsStore.open({ directory: join(directory, 'diagnostics'), now: () => clock });
  const pool = new Sources([source(transport(liveCapturedFailure))]);
  pool.setDiagnostics(store);
  try {
    const app = createLocalApp(pool);
    const failed = await app.request('http://localhost:8788/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'millionseek', cwd: directory, messages: req().messages, tools: codeTools })
    });
    expect(failed.status).toBe(503);
    expect(await failed.text()).toContain('millionseek returned an upstream stream error');
    const trace = await store.trace(failed.headers.get('x-grunt-request-id')!);
    expect(trace.events).toContainEqual(expect.objectContaining({
      type: 'attempt.finish',
      source: 'millionseek',
      outcome: 'failed',
      errorCode: 'upstream',
      failureReason: 'stream_format',
      streamCause: 'error_event'
    }));
    const observeText = await (await app.request('http://localhost:8788/v1/observe')).text();
    expect(observeText).toContain('stream_format, error_event');
    expect(JSON.stringify(trace.events) + observeText).not.toMatch(/PRIVATE_UPSTREAM_STREAM_ERR|PRIVATE_REASONING_SNIPPET/);
  } finally {
    await pool.close();
    await store.close();
  }

  // Under automatic routing, the same live-captured upstream_stream_error fails over to a healthy fallback route.
  const failoverStore = await DiagnosticsStore.open({ directory: join(directory, 'diagnostics-failover'), now: () => clock });
  const fallback = { id: 'fallback', available: async () => true, complete: vi.fn(async () => ({ text: 'recovered' })) };
  const failoverPool = new Sources([source(transport(liveCapturedFailure)), fallback]);
  failoverPool.setDiagnostics(failoverStore);
  try {
    const recovered = await createLocalApp(failoverPool).request('http://localhost:8788/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'grunt', cwd: directory, messages: req().messages })
    });
    expect(recovered.status).toBe(200);
    expect((await recovered.json()).choices[0].message.content).toBe('recovered');
    const trace = await failoverStore.trace(recovered.headers.get('x-grunt-request-id')!);
    expect(trace.events).toContainEqual(expect.objectContaining({
      type: 'attempt.finish',
      source: 'millionseek',
      outcome: 'failed',
      errorCode: 'upstream',
      failureReason: 'stream_format',
      streamCause: 'error_event'
    }));
  } finally {
    await failoverPool.close();
    await failoverStore.close();
  }

  // Documented MillionSeek SSE rate/quota errors after keepalives return HTTP 429 instead of opaque 503 stream_format.
  const quotaPool = new Sources([source(transport(() => sse([
    ': ping\n\n',
    event({ error: { code: 'session_limit_reached', type: 'rate_limit_error', retry_after_s: 37, message: 'PRIVATE_SESSION_LIMIT' } })
  ])))]);
  try {
    const quotaResp = await createLocalApp(quotaPool).request('http://localhost:8788/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'millionseek', cwd: directory, messages: req().messages })
    });
    expect(quotaResp.status).toBe(429);
    expect(quotaResp.headers.get('retry-after')).toBe('37');
    expect(await quotaResp.text()).not.toContain('PRIVATE_SESSION_LIMIT');
  } finally {
    await quotaPool.close();
  }

  await expect(source(transport(() => sse([
    ': ping\n\n',
    event({ error: { code: 'daily_quota_exceeded', message: 'PRIVATE_DAILY_QUOTA' } })
  ]))).complete(req(), AbortSignal.timeout(1000))).rejects.toMatchObject({
    code: 'quota',
    rateLimited: true,
    retryAfter: (Date.parse(reset) - clock) / 1000
  });
});

it.each([
  ['http', 'utc-daily'], ['stream', 'utc-daily'], ['http', 'daily'], ['stream', 'daily']
] as const)('uses the active daily marker and preserves explicit retry hints over %s (%s)', async (mode, refill) => {
  const registry = structuredClone(bundledRegistry);
  const marker = 'changed_daily_marker';
  const config = registry.declarativeMigrations!.millionseek!;
  config.dailyQuotaError = marker;
  config.quotaPolicy = { refill, detail: 'Daily allowance', documentation: 'https://example.com/quota' };
  const active = resolveRegistryMigrations(validateRegistry(registry));
  const adapter = active.adapters.find(entry => entry.id === 'millionseek')!;
  for (const [code, hint, expected] of [
    [marker, undefined, refill === 'daily' ? 60 : (Date.parse(reset) - clock) / 1000],
    [marker, 37, 37],
    ['daily_quota_exceeded', undefined, 60],
    ['daily_quota_exceeded', 37, 37]
  ] as const) {
    const fetcher = transport(() => {
      const body = { error: { code } };
      const response = mode === 'stream' ? sse([event(body)]) : Response.json(body, { status: 429 });
      if (hint) response.headers.set('retry-after', String(hint));
      return response;
    });
    const provider = new DeclarativeApi('millionseek', {
      adapter: () => ({ ...adapter, model: MILLIONSEEK_MODEL }), directory, fetcher, now: () => clock, loadGrant: async () => grant
    });
    const pool = new Sources([provider]);
    try {
      const response = await createLocalApp(pool).request('http://localhost:8788/v1/chat/completions', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'millionseek', messages: req().messages })
      });
      expect(response.status, code).toBe(429);
      expect(response.headers.get('retry-after'), code).toBe(String(expected));
    } finally { await pool.close(); }
  }
});
