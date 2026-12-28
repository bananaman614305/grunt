import { KILO_FIXTURE_MODEL, legacyKiloRegistry } from './fixtures/kilo-registry.js';
import { DeclarativeApi } from './declarative-api.js';
import { admitListed } from './fixtures/admitted-models.js';
import { RUNCRATE_DEEPSEEK, ZRO_DEEPSEEK } from './fixtures/compatible-api.js';
import { serve } from '@hono/node-server';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { createLocalApp } from './api.js';
import { recordDataSharingConsent } from './data-sharing.js';
import { DiagnosticsStore } from './diagnostics.js';
import { FreeApi } from './free-api.js';
import { Kilo, KILO_ORIGIN } from './kilo.js';
import { RoutingHistory } from './routing-history.js';
import { Sources, SourceError, emitStreamText } from './source.js';
import type { Completion, Source } from './source.js';

const servers: ReturnType<typeof serve>[] = [];
const dirs: string[] = [];
const pools: Sources[] = [];

afterEach(async () => {
  await Promise.all(pools.splice(0).map(pool => pool.close()));
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))));
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
  vi.restoreAllMocks();
});

async function startLocal(sources: Sources) {
  pools.push(sources);
  let port = 0;
  const app = createLocalApp(sources, { cwd: tmpdir(), get port() { return port; } });
  const server = serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch });
  servers.push(server);
  await new Promise<void>(resolve => server.once('listening', resolve));
  port = (server.address() as { port: number }).port;
  return { port, url: (path: string) => `http://127.0.0.1:${port}/v1/${path}` };
}

function sse(frames: string[]) {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(`data: ${frame}\n\n`));
      controller.close();
    }
  }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

it.each([
  ['chat/completions', 'chat'],
  ['messages', 'messages'],
  ['responses', 'responses']
] as const)('emits incremental SSE tokens on %s before the upstream stream finishes', async (endpoint, api) => {
  const encoder = new TextEncoder();
  let releaseSecond!: () => void;
  const secondGate = new Promise<void>(resolve => { releaseSecond = resolve; });
  const grant = { base_url: 'https://grant.test/zro', token: 'synthetic-grant', free_account_verified: true as const, verified_at: '2026-11-24T00:00:00Z' };
  const fetcher = vi.fn<typeof fetch>(async () => new Response(new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(encoder.encode(`data: ${JSON.stringify({ model: ZRO_DEEPSEEK, choices: [{ index: 0, delta: { role: 'assistant', content: 'Hello ' }, finish_reason: null }] })}\n\n`));
      await secondGate;
      controller.enqueue(encoder.encode(`data: ${JSON.stringify({ model: ZRO_DEEPSEEK, choices: [{ index: 0, delta: { content: 'world' }, finish_reason: null }] })}\n\n`));
      controller.enqueue(encoder.encode(`data: ${JSON.stringify({ model: ZRO_DEEPSEEK, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 2 } })}\n\n`));
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();
    }
  }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } }));

  const zro = new DeclarativeApi('zro', { loadGrant: async () => grant, fetcher });
  const local = await startLocal(new Sources([zro]));
  const body = api === 'responses'
    ? { model: 'grunt', input: 'Say hello', stream: true }
    : { model: 'grunt', messages: [{ role: 'user', content: 'Say hello' }], stream: true, ...(api === 'chat' ? { stream_options: { include_usage: true } } : {}) };
  const response = await fetch(local.url(endpoint), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });

  expect(response.status).toBe(200);
  expect(response.headers.get('x-grunt-source')).toBe('zro');
  expect(response.headers.get('content-type')).toContain('text/event-stream');

  // Prove the first chunk reaches the client while the upstream stream is still blocked on secondGate.
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let received = '';
  while (!received.includes('Hello ')) {
    const part = await reader.read();
    expect(part.done).toBe(false);
    received += decoder.decode(part.value, { stream: true });
  }
  expect(received).not.toContain('world');

  // Unblock upstream and drain the rest of the stream.
  releaseSecond();
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    received += decoder.decode(part.value, { stream: true });
  }
  expect(received).toContain('world');
  if (api === 'chat') {
    expect(received).toContain('"prompt_tokens":10');
    expect(received).toContain('data: [DONE]');
  } else if (api === 'messages') {
    expect(received).toContain('event: content_block_delta');
    expect(received).toContain('event: message_stop');
  } else {
    expect(received).toContain('event: response.output_text.delta');
    expect(received).toContain('event: response.completed');
  }
  expect(JSON.parse(String(fetcher.mock.calls[0]![1]?.body))).toMatchObject({ stream: true, stream_options: { include_usage: true } });
});

it('fails over cleanly on pre-first-delta 429 before committing SSE headers', async () => {
  const grant = { base_url: 'https://grant.test/p', token: 'synthetic-grant' };
  const limited = new FreeApi('zro', {
    loadGrant: async () => grant,
    fetcher: vi.fn<typeof fetch>(async () => new Response(null, { status: 429, headers: { 'Retry-After': '30' } }))
  });
  const backup = new FreeApi('runcrate', {
    endpoint: { model: RUNCRATE_DEEPSEEK, path: '/v1/chat/completions' },
    loadGrant: async () => grant,
    fetcher: vi.fn<typeof fetch>(async () => sse([
      JSON.stringify({ model: 'deepseek-ai/DeepSeek-V4.1-Flash', choices: [{ index: 0, delta: { content: 'Recovered ' }, finish_reason: null }] }),
      JSON.stringify({ model: 'deepseek-ai/DeepSeek-V4.1-Flash', choices: [{ index: 0, delta: { content: 'stream' }, finish_reason: 'stop' }] }),
      '[DONE]'
    ]))
  });
  const local = await startLocal(new Sources([limited, backup]));
  const response = await fetch(local.url('chat/completions'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'grunt', messages: [{ role: 'user', content: 'hi' }], stream: true })
  });
  expect(response.status).toBe(200);
  expect(response.headers.get('x-grunt-source')).toBe('runcrate');
  const wire = await response.text();
  expect(wire).toContain('Recovered ');
  expect(wire).toContain('stream');
  expect(wire).toContain('data: [DONE]');
});

it.each([
  { stream: false, finish: 'stop' },
  { stream: true, finish: 'stop' },
  { stream: false, finish: 'length' },
  { stream: true, finish: 'length' }
])('falls back after reasoning only (finish=$finish, stream=$stream)', async ({ stream, finish }) => {
  const grant = { base_url: 'https://grant.test/zro', token: 'synthetic-grant', free_account_verified: true as const, verified_at: '2026-11-24T00:00:00Z' };
  const usage = { prompt_tokens: 32687, completion_tokens: 182, completion_tokens_details: { reasoning_tokens: 182 } };
  const fetcher = vi.fn<typeof fetch>(async () => stream || finish === 'stop' ? sse([
    JSON.stringify({ model: ZRO_DEEPSEEK, choices: [{ index: 0, delta: { reasoning_content: 'Private reasoning' }, finish_reason: null }] }),
    JSON.stringify({ model: ZRO_DEEPSEEK, choices: [{ index: 0, delta: { content: finish === 'length' ? '' : '\n\n' }, finish_reason: finish }], usage }),
    '[DONE]'
  ]) : Response.json({ model: ZRO_DEEPSEEK, choices: [{ finish_reason: finish, message: { content: '', reasoning_content: 'Private reasoning' } }], usage }));
  const primary = new DeclarativeApi('zro', { loadGrant: async () => grant, fetcher });
  vi.spyOn(primary, 'available').mockResolvedValue(true);
  const complete = vi.fn(async () => {
    if (stream) {
      emitStreamText('  ');
      emitStreamText('Recovered');
    }
    return { text: '  Recovered' };
  });
  const registry = { ...legacyKiloRegistry, adapters: legacyKiloRegistry.adapters.filter(adapter => ['zro', 'runcrate'].includes(adapter.id)) };
  const pool = new Sources([primary, { id: 'runcrate', supportsFunctionTools: true, available: async () => true, complete }],
    stream || finish === 'length' ? { registry: () => registry, random: () => 0 } : undefined);
  const directory = await mkdtemp(join(tmpdir(), 'grunt-empty-length-'));
  const store = await DiagnosticsStore.open({ directory });
  const history = await RoutingHistory.open(directory);
  onTestFinished(async () => { await store.close(); await history.close(); await rm(directory, { recursive: true, force: true }); });
  pool.setDiagnostics(store);
  await pool.setRoutingHistory(history);
  const local = await startLocal(pool);
  // Reproduction R-empty-length-32k. With no catalog ceiling, Zro receives the large turn.
  const coding = finish === 'length' ? {
    messages: [{ role: 'user', content: 'const route = routes.find(route => route.active);\n'.repeat(2200) }],
    tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }]
  } : { messages: [{ role: 'user', content: 'hi' }] };
  const response = await fetch(local.url('chat/completions'), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'grunt', stream, ...coding })
  });
  expect(response.status).toBe(200);
  const wire = await response.text();
  expect(response.headers.get('x-grunt-source')).toBe('runcrate');
  expect(wire).not.toContain('Private reasoning');
  if (stream) {
    expect(wire).toContain('"content":"  Recovered"');
    expect(wire).toContain('data: [DONE]');
  } else {
    const body = JSON.parse(wire);
    expect(body.choices[0].message.content).toBe('  Recovered');
    expect(body.choices[0].message).not.toHaveProperty('reasoning_content');
  }
  const events = (await store.trace(response.headers.get('x-grunt-request-id')!)).events;
  const attempt = events.find(event => event.type === 'attempt.finish' && event.source === 'zro');
  expect(fetcher).toHaveBeenCalledOnce();
  expect(attempt).toMatchObject({ outcome: 'failed', errorCode: 'upstream', httpStatus: 200,
    failureReason: finish === 'length' ? 'length' : 'response_empty' });
  if (finish === 'length') {
    const saved = await history.snapshot();
    expect(saved.gates?.find(gate => gate.source === 'zro')?.strikes ?? 0).toBe(0);
    // An output-limit cut is not a context error, so it teaches no input limit.
    expect(saved.inputLimits).toBeUndefined();
    expect(saved.performance.some(row => row.source === 'zro')).toBe(false);
    expect(saved.backoff.some(row => row.source === 'zro')).toBe(false);
  }
  expect(complete).toHaveBeenCalledOnce();
});

it('reports an output-limit cut on a named model as an output limit, not a context refusal', async () => {
  const grant = { base_url: 'https://grant.test/zro', token: 'synthetic-grant', free_account_verified: true as const, verified_at: '2026-11-24T00:00:00Z' };
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({ model: ZRO_DEEPSEEK,
    choices: [{ finish_reason: 'length', message: { content: '', reasoning_content: 'Private reasoning' } }],
    usage: { prompt_tokens: 7, completion_tokens: 20, completion_tokens_details: { reasoning_tokens: 20 } } }));
  const primary = new DeclarativeApi('zro', { loadGrant: async () => grant, fetcher });
  vi.spyOn(primary, 'available').mockResolvedValue(true);
  const complete = vi.fn(async () => ({ text: 'other route' }));
  const registry = { ...legacyKiloRegistry, adapters: legacyKiloRegistry.adapters.filter(adapter => ['zro', 'runcrate'].includes(adapter.id)) };
  const pool = new Sources([primary, { id: 'runcrate', supportsFunctionTools: true, available: async () => true, complete }],
    { registry: () => registry, random: () => 0 });
  const local = await startLocal(pool);
  // Reproduction size-refusal: a reasoning model spends max_tokens 20 on reasoning for "say hi".
  const response = await fetch(local.url('chat/completions'), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'zro', max_tokens: 20, messages: [{ role: 'user', content: 'say hi' }] })
  });
  const wire = await response.text();
  expect(wire).not.toContain('context or size limit');
  expect(JSON.parse(wire).error.code).toBe('upstream');
  expect(wire).not.toContain('Private reasoning');
  expect(complete).not.toHaveBeenCalled();
});

it('buffers streamed tool-call arguments until validated by guardToolCalls, and rejects malformed tool calls before committing headers', async () => {
  const grant = { base_url: 'https://grant.test/p', token: 'synthetic-grant' };
  const badTool = new FreeApi('zro', {
    loadGrant: async () => grant,
    fetcher: vi.fn<typeof fetch>(async () => sse([
      JSON.stringify({ model: ZRO_DEEPSEEK, choices: [{ index: 0, delta: { content: 'é'.repeat(128) }, finish_reason: null }] }),
      JSON.stringify({ model: ZRO_DEEPSEEK, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_bad', type: 'function', function: { name: 'read_file', arguments: '{"path":' } }] }, finish_reason: null }] }),
      JSON.stringify({ model: ZRO_DEEPSEEK, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }),
      '[DONE]'
    ]))
  });
  const goodTool = new FreeApi('runcrate', {
    endpoint: { model: RUNCRATE_DEEPSEEK, path: '/v1/chat/completions' },
    loadGrant: async () => grant,
    fetcher: vi.fn<typeof fetch>(async () => sse([
      JSON.stringify({ model: 'deepseek-ai/DeepSeek-V4.1-Flash', choices: [{ index: 0, delta: { content: 'Checking file.' }, finish_reason: null }] }),
      JSON.stringify({ model: 'deepseek-ai/DeepSeek-V4.1-Flash', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_ok', type: 'function', function: { name: 'read_file', arguments: '{"path":' } }] }, finish_reason: null }] }),
      JSON.stringify({ model: 'deepseek-ai/DeepSeek-V4.1-Flash', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"README.md"}' } }] }, finish_reason: null }] }),
      JSON.stringify({ model: 'deepseek-ai/DeepSeek-V4.1-Flash', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }),
      '[DONE]'
    ]))
  });
  const local = await startLocal(new Sources([badTool, goodTool]));
  const response = await fetch(local.url('chat/completions'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'grunt',
      messages: [{ role: 'user', content: 'read README' }],
      tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } } } } }],
      stream: true
    })
  });
  expect(response.status).toBe(200);
  expect(response.headers.get('x-grunt-source')).toBe('runcrate');
  const wire = await response.text();
  expect(wire).not.toContain('é');
  expect(wire).not.toContain('call_bad');
  expect(wire).toContain('Checking file.');
  expect(wire).toContain('"id":"call_ok"');
  expect(wire).toContain('\\"path\\":\\"README.md\\"');
  expect(wire).toContain('"finish_reason":"tool_calls"');
});

it('streams incremental tokens from Kilo while still verifying model identity and zero-cost usage', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'grunt-kilo-stream-'));
  dirs.push(dir);
  await recordDataSharingConsent(dir, ['kilo']);
  const encoder = new TextEncoder();
  let releaseSecond!: () => void;
  const gate = new Promise<void>(resolve => { releaseSecond = resolve; });
  const fetcher = vi.fn<typeof fetch>(async url => {
    if (String(url) === `${KILO_ORIGIN}/models`) {
      return Response.json({ data: [{ id: KILO_FIXTURE_MODEL, isFree: true, pricing: { prompt: '0', completion: '0' }, context_length: 1048576, supported_parameters: ['tools', 'max_tokens'] }] });
    }
    return new Response(new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ model: KILO_FIXTURE_MODEL, choices: [{ index: 0, delta: { content: 'Kilo ' }, finish_reason: null }] })}\n\n`));
        await gate;
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ model: KILO_FIXTURE_MODEL, choices: [{ index: 0, delta: { content: 'streams!' }, finish_reason: 'stop' }] })}\n\n`));
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ model: KILO_FIXTURE_MODEL, choices: [], usage: { prompt_tokens: 12, completion_tokens: 3, cost: 0, cost_details: { upstream_inference_cost: 0, upstream_inference_prompt_cost: 0, upstream_inference_completions_cost: 0 } } })}\n\n`));
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      }
    }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  });
  const kilo = new Kilo({ registry: () => legacyKiloRegistry, directory: dir, fetcher });
  const local = await startLocal(new Sources([kilo]));
  const response = await fetch(local.url('chat/completions'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'kilo', messages: [{ role: 'user', content: 'hi' }], stream: true, stream_options: { include_usage: true } })
  });
  expect(response.status).toBe(200);
  expect(response.headers.get('x-grunt-source')).toBe('kilo');
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let received = '';
  while (!received.includes('Kilo ')) {
    const part = await reader.read();
    expect(part.done).toBe(false);
    received += decoder.decode(part.value, { stream: true });
  }
  expect(received).not.toContain('streams!');
  releaseSecond();
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    received += decoder.decode(part.value, { stream: true });
  }
  expect(received).toContain('streams!');
  expect(received).toContain('"total_tokens":15');
  expect(received).toContain('data: [DONE]');
});

it.each([
  ...['chat/completions', 'messages', 'responses'].flatMap(endpoint =>
    [false, true].map(cancel => ({ endpoint, text: 'Hello', tools: [], cancel }))),
  { endpoint: 'chat/completions', text: 'é'.repeat(128) + '!', tools: [{ type: 'function', function: { name: 'read_file' } }], cancel: false }
])('records $endpoint failure or cancellation ($cancel) after the first delta', async ({ endpoint, text, tools, cancel }) => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const first: Source = {
    id: 'first',
    supportsFunctionTools: true,
    available: async () => true,
    complete: async (): Promise<Completion> => {
      emitStreamText(text);
      await gate;
      throw new SourceError('upstream', 'cut stream', undefined, undefined, { failureReason: 'stream_incomplete' });
    }
  };
  const backup: Source = {
    id: 'backup',
    supportsFunctionTools: true,
    available: async () => true,
    complete: vi.fn(async (): Promise<Completion> => ({ text: 'should not run' }))
  };
  const pool = new Sources([first, backup]);
  const directory = await mkdtemp(join(tmpdir(), 'grunt-stream-diagnostics-'));
  dirs.push(directory);
  const store = await DiagnosticsStore.open({ directory });
  onTestFinished(() => store.close());
  pool.setDiagnostics(store);
  const records = vi.spyOn(store, 'record');
  const finishes = () => records.mock.calls.map(([event]) => event).filter(event => event.type === 'request.finish');
  const local = await startLocal(pool);
  const client = new AbortController();
  const response = await fetch(local.url(endpoint), {
    signal: client.signal,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'grunt', ...(endpoint === 'responses' ? { input: 'hi' } : { messages: [{ role: 'user', content: 'hi' }] }), tools, stream: true })
  });
  const beforeFailure = finishes();
  if (cancel) {
    client.abort();
    try {
      await vi.waitFor(() => expect(finishes()).toEqual([expect.objectContaining({ outcome: 'cancelled' })]));
    } finally { release(); }
    return;
  }
  release();
  expect(response.status).toBe(200);
  const wire = await response.text();
  expect(wire).toContain(text);
  const error = endpoint === 'messages' ? { type: 'error', error: { type: 'api_error', message: 'cut stream' } }
    : endpoint === 'responses' ? { type: 'error', code: 'upstream', message: 'cut stream', sequence_number: 5 }
    : { error: { type: 'server_error', code: 'upstream', message: 'cut stream' } };
  expect(wire.trim().split('\n\n').at(-1)).toBe((endpoint === 'chat/completions' ? '' : 'event: error\n') + 'data: ' + JSON.stringify(error));
  expect(beforeFailure).toEqual([]);
  expect(finishes()).toEqual([expect.objectContaining({ outcome: 'failed', errorCode: 'upstream', responseBytes: Buffer.byteLength(text), httpStatus: 200 })]);
  expect(wire).not.toContain('should not run');
  expect(wire).not.toContain('data: [DONE]');
  expect(backup.complete).not.toHaveBeenCalled();
});

async function kiloWithStream(reply: () => Response) {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-stream-recovery-'));
  dirs.push(directory);
  await recordDataSharingConsent(directory, ['kilo']);
  return new Kilo({ registry: () => legacyKiloRegistry, directory, anonymous: () => true, fetcher: async url => String(url) === `${KILO_ORIGIN}/models`
    ? Response.json({ data: [{ id: KILO_FIXTURE_MODEL, isFree: true, pricing: { prompt: '0', completion: '0' }, context_length: 1048576, supported_parameters: ['tools', 'max_tokens'] }] })
    : reply() });
}

it('discards the rejected Kilo sample before buffering the retry preamble', async () => {
  const rejected = 'x'.repeat(200), accepted = 'y'.repeat(200);
  let samples = 0;
  const kilo = await kiloWithStream(() => {
    const first = ++samples === 1;
    return sse([
      JSON.stringify({ model: KILO_FIXTURE_MODEL, choices: [{ index: 0, delta: { content: first ? rejected : accepted }, finish_reason: first ? 'tool_calls' : 'stop' }] }),
      JSON.stringify({ model: KILO_FIXTURE_MODEL, choices: [], usage: { prompt_tokens: 3, completion_tokens: 1, cost: 0, cost_details: { upstream_inference_cost: 0, upstream_inference_prompt_cost: 0, upstream_inference_completions_cost: 0 } } }),
      '[DONE]'
    ]);
  });
  const local = await startLocal(new Sources([kilo]));
  const response = await fetch(local.url('chat/completions'), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'kilo', stream: true, messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object', properties: {} } } }] })
  });
  const wire = await response.text();
  expect(samples).toBe(2);
  expect(wire).not.toContain(rejected);
  expect(wire).toContain(accepted);
  expect(wire).toContain('data: [DONE]');
});

it.each(['kilo', 'runcrate'])('cuts off an open %s stream after its first token', async id => {
  const reply = () => new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      const frame = { model: KILO_FIXTURE_MODEL, choices: [{ index: 0, delta: { content: 'Hello' }, finish_reason: null }] };
      controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`));
    }
  }), { headers: { 'Content-Type': 'text/event-stream' } });
  const source = id === 'kilo' ? await kiloWithStream(reply) : new FreeApi('runcrate', {
    endpoint: { model: RUNCRATE_DEEPSEEK, path: '/v1/chat/completions' },
    loadGrant: async () => ({ base_url: 'https://grant.test/p', token: 'synthetic' }), fetcher: async () => reply()
  });
  const local = await startLocal(new Sources([source], undefined, new Set(), 150));
  const response = await fetch(local.url('chat/completions'), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(2000),
    body: JSON.stringify({ model: id, stream: true, messages: [{ role: 'user', content: 'hi' }] })
  });
  const wire = await response.text();
  expect(wire).toContain('Hello');
  expect(wire).toContain('"code":"timeout"');
  expect(wire).not.toContain('data: [DONE]');
});

it('fails over from an SSE stream sending only keepalives and skips it on client retries', async () => {
  const adapter = legacyKiloRegistry.adapters.find(entry => entry.id === 'cheapllm')!;
  const model = 'deepseek-v4.1-flash-1017';
  const registry = admitListed({
    ...legacyKiloRegistry,
    adapters: [adapter, legacyKiloRegistry.adapters.find(entry => entry.id === 'opencode')!]
  });
  const encoder = new TextEncoder();
  const closeStalledStream = vi.fn();
  const stall = vi.fn(() => {
    let heartbeat: NodeJS.Timeout;
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        const role = { model, choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] };
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(role)}\n\n`));
        heartbeat = setInterval(() => controller.enqueue(encoder.encode(': keepalive\n\n')), 10);
      },
      cancel() {
        clearInterval(heartbeat);
        closeStalledStream();
      }
    }), { headers: { 'Content-Type': 'text/event-stream' } });
  });
  const primary = new DeclarativeApi(adapter.id, {
    registry: () => registry,
    now: () => Date.parse('2026-12-09T00:00:00Z'),
    loadGrant: async () => ({ base_url: 'https://cheapllm.shop', token: 'fixture-token' }),
    fetcher: async (_url, init) => init?.method === 'POST' ? stall()
      : Response.json({ data: [{ id: model, context_length: 262144 }] })
  });
  const backup: Source = { id: 'opencode', available: async () => true, complete: async () => ({ text: 'fallback answer' }) };
  const pool = new Sources([primary, backup], { registry: () => registry, random: () => 0 },
    new Set(), { acceptanceMs: 300, silenceMs: 150 });
  const local = await startLocal(pool);
  expect(await pool.available(primary)).toBe(true);
  expect(await pool.available(backup)).toBe(true);

  const complete = (session: string) => fetch(local.url('chat/completions'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-grunt-session-id': session },
    signal: AbortSignal.timeout(1000),
    body: JSON.stringify({ model: 'grunt', stream: true, messages: [{ role: 'user', content: 'Finish the task' }] })
  });
  const first = await complete('retry-session');
  expect(first.status).toBe(200);
  expect(first.headers.get('x-grunt-source')).toBe('opencode');
  expect(await first.text()).toContain('fallback answer');
  expect(closeStalledStream).toHaveBeenCalledOnce();
  expect(pool.observationRoutes().find(route => route.id === primary.id)?.cooldown).toMatchObject({ reason: 'timeout' });

  for (const session of ['retry-session', 'retry-session', 'fresh-session']) {
    const retry = await complete(session);
    expect(retry.headers.get('x-grunt-source')).toBe('opencode');
    expect(await retry.text()).toContain('fallback answer');
  }
  expect(stall).toHaveBeenCalledOnce();
});

it.each([
  ['cost', { cost: 0.01 }, 'first'],
  ['total_cost', { total_cost: 0.02 }, 'first'],
  ['credits_charged', { credits_charged: 1 }, 'first'],
  ['cost', { cost: 0.01 }, 'trailing'],
  ['total_cost', { total_cost: 0.02 }, 'trailing'],
  ['credits_charged', { credits_charged: 1 }, 'trailing']
] as const)('rejects a Kilo SSE stream carrying nonzero top-level %s on a %s chunk', async (_field, billingPatch, position) => {
  const dir = await mkdtemp(join(tmpdir(), 'grunt-kilo-stream-billing-'));
  dirs.push(dir);
  await recordDataSharingConsent(dir, ['kilo']);
  const fetcher = vi.fn<typeof fetch>(async url => {
    if (String(url) === `${KILO_ORIGIN}/models`) {
      return Response.json({ data: [{ id: KILO_FIXTURE_MODEL, isFree: true, pricing: { prompt: '0', completion: '0' }, context_length: 1048576, supported_parameters: ['tools', 'max_tokens'] }] });
    }
    const zeroUsage = { prompt_tokens: 12, completion_tokens: 3, cost: 0, cost_details: { upstream_inference_cost: 0, upstream_inference_prompt_cost: 0, upstream_inference_completions_cost: 0 } };
    return sse([
      JSON.stringify({ ...(position === 'first' ? billingPatch : {}), model: KILO_FIXTURE_MODEL, choices: [{ index: 0, delta: { content: 'Charged?' }, finish_reason: 'stop' }] }),
      JSON.stringify({ ...(position === 'trailing' ? billingPatch : {}), model: KILO_FIXTURE_MODEL, choices: [], usage: zeroUsage }),
      '[DONE]'
    ]);
  });
  const kilo = new Kilo({ registry: () => legacyKiloRegistry, directory: dir, fetcher });
  await expect(kilo.complete({ model: 'kilo', messages: [{ role: 'user', content: 'hi' }], tools: [], cwd: dir, stream: true }, AbortSignal.timeout(5000)))
    .rejects.toMatchObject({ code: 'refused', diagnostics: { failureReason: 'completion_billing' } });
  await kilo.close();
});

it('records replaySafe: false in attempt.failure diagnostics when a committed SSE stream times out', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'grunt-stream-replay-diag-'));
  dirs.push(dir);
  const store = await DiagnosticsStore.open({ directory: dir });
  onTestFinished(() => store.close());
  const encoder = new TextEncoder();
  const stalling = new FreeApi('cloudflare', {
    endpoint: { model: '@cf/google/gemma-4-26b-a4b-it', path: '/v1/chat/completions' },
    loadGrant: async () => ({ base_url: 'https://grant.test/cf', token: 'synthetic' }),
    fetcher: async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        // Emit >256 bytes so the HTTP 200 SSE stream commits before stalling.
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ model: '@cf/google/gemma-4-26b-a4b-it', choices: [{ index: 0, delta: { content: 'x'.repeat(300) }, finish_reason: null }] })}\n\n`));
      }
    }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
  });
  const backup = vi.fn(async () => ({ text: 'backup' }));
  const pool = new Sources([stalling, { id: 'backup', supportsFunctionTools: true, available: async () => true, complete: backup }], undefined, new Set(), 80);
  pool.setDiagnostics(store);
  const local = await startLocal(pool);
  const response = await fetch(local.url('chat/completions'), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(2000),
    body: JSON.stringify({ model: 'grunt', stream: true, messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'read', parameters: { type: 'object' } } }] })
  });
  const wire = await response.text();
  expect(wire).toContain('x'.repeat(300));
  expect(wire).toContain('"code":"timeout"');
  expect(backup).not.toHaveBeenCalled();
  await store.flush();
  const { events } = await store.list({ includeDetails: true });
  const failure = events.find(event => event.type === 'attempt.failure' && event.source === 'cloudflare');
  expect(failure).toBeDefined();
  expect(failure?.replaySafe).toBe(false);
});
