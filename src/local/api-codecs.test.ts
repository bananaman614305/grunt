import { recordVerifiedCredential } from './attempt-context.js';
import { expect, it, vi } from 'vitest';
import { createLocalApp, decode } from './api.js';
import { Sources } from './source.js';
import { PoolExhaustedError, SourceError } from './source-contract.js';
import { admitListed } from './fixtures/admitted-models.js';
import { legacyKiloRegistry } from './fixtures/kilo-registry.js';
import { encode, events, wireCodec } from './api-codecs.js';

const call = { id: 'lookup', type: 'function', function: { name: 'read', arguments: '{ "x": 1 }' } } as const;
const question = { role: 'user', content: 'inspect this' };
const followup = { role: 'user', content: 'continue' };
const fixtures = [
  { api: 'chat', body: { messages: [question, { role: 'assistant', tool_calls: [call] }, { role: 'tool', tool_call_id: call.id, content: 'ok' }, followup] } },
  { api: 'messages', body: { messages: [question, { role: 'assistant', content: [{ type: 'tool_use', id: call.id, name: 'read', input: { x: 1 } }] },
    { role: 'user', content: [{ type: 'text', text: 'continue' }, { type: 'tool_result', tool_use_id: call.id, content: 'ok' }] }] } },
  { api: 'responses', body: { input: [question, { type: 'function_call', call_id: call.id, namespace: 'fs', ...call.function },
    { type: 'custom_tool_call', call_id: 'patch', name: 'edit', input: 'diff' }, followup,
    { type: 'function_call_output', call_id: call.id, output: 'ok' }, { type: 'custom_tool_call_output', call_id: 'patch', output: 'done' }],
    tools: [{ type: 'namespace', name: 'fs', tools: [{ type: 'function', name: 'read' }] }] } }
] as const;

it.each(fixtures)('frames buffered and live $api tool history and cutoff replies consistently', ({ api, body }) => {
  const codec = wireCodec(api);
  const request = codec.decodeBody(body, body);
  expect(request.userMessages).toEqual(['inspect this', 'continue']);
  expect(request.messages.map(m => m.role)).toEqual(['user', 'assistant', 'tool', ...(api === 'responses' ? ['tool'] : []), 'user']);
  const calls = request.messages[1]!.tool_calls!;
  expect(calls[0]?.id).toBe(call.id);
  for (const usage of [{}, { inputTokens: 8, outputTokens: 2 }]) {
    const completion = { text: 'partial', reasoning: 'plan', calls, finishReason: 'length' as const, ...usage };
    const live = codec.openLiveStream('grunt', request.responseNamespaces, true);
    const frames = [...live.start, ...live.delta('reasoning', 'plan'), ...live.delta('text', 'partial'), ...live.finish(completion)];
    const { value } = codec.encode(completion, 'grunt', request.responseNamespaces);
    const buffered = codec.events(value, { includeUsage: true });
    const normalize = (data: string) => data === '[DONE]' ? data : JSON.parse(data.replace(/[a-f0-9]{8}-[a-f0-9-]{27}/g, 'ID'), (key, v) => ['created', 'created_at'].includes(key) ? 0 : v);
    const actual = frames.map(frame => normalize(frame.data));
    const expected = buffered.map(frame => normalize(frame.data));
    if (api === 'messages') {
      expect(expected[0].message.usage.input_tokens).toBe(usage.inputTokens ?? 0);
      expected[0].message.usage.input_tokens = 0;
      expect(actual.at(-2).delta.stop_reason).toBe('max_tokens');
    } else if (api === 'responses') {
      expect(actual.map(frame => frame.sequence_number)).toEqual(actual.map((_, i) => i));
      expect(actual.at(-1)).toMatchObject({ type: 'response.incomplete', response: { id: 'resp_ID', output: [
        { type: 'message' }, { id: 'fc_lookup', namespace: 'fs', name: 'read', arguments: call.function.arguments }, { id: 'ctc_patch', input: 'diff' }
      ] } });
    } else {
      expect(actual.at(-3).choices[0].finish_reason).toBe('length');
      expect(actual.at(-2).usage).toEqual(usage.inputTokens ? { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 } : null);
      expect(actual.at(-1)).toBe('[DONE]');
    }
    expect(frames.map(frame => frame.event)).toEqual(buffered.map(frame => frame.event));
    expect(actual).toEqual(expected);
  }
});

it('falls back to unnumbered Responses events for an unknown protocol', () => {
  const value = encode({ text: 'hello' }, 'grunt', 'responses');
  const frames = events(value, 'other');
  expect(frames.map(frame => frame.event)).toEqual(events(value, 'responses').map(frame => frame.event));
  expect(frames.at(-1)?.event).toBe('response.completed');
  for (const frame of frames) expect(JSON.parse(frame.data)).not.toHaveProperty('sequence_number');
});

it('keeps inherited reasoning settings when rewriting image content', () => {
  const body = Object.assign(Object.create({ reasoning_effort: 'high' }), {
    messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.test/photo' } }] }]
  });
  expect(decode(body, 'chat', undefined, { omitImages: true }).reasoningEffort).toBe('high');
});

it('rejects a relative working directory before converting the model to a string', () => {
  const body = { cwd: 'relative', model: { toString: null }, messages: [question] };
  expect(() => decode(body, 'chat')).toThrow('Working directory must be an absolute path');
});

it.each([false, true])('reports only the answering credential on verification requests (stream=%s)', async stream => {
  const pool = new Sources([{ id: 'fixture', available: async () => true, complete: async () => {
    recordVerifiedCredential('fixture', 'verified-version');
    recordVerifiedCredential('other', 'unrelated-version');
    return { text: 'done' };
  } }]);
  const app = createLocalApp(pool);
  const post = (verify: boolean) => app.request('http://127.0.0.1:8788/v1/chat/completions', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Grunt-Verify-Credential': verify ? '1' : '0' },
    body: JSON.stringify({ model: 'fixture', messages: [question], stream })
  });
  try {
    const [verified, ordinary] = await Promise.all([post(true), post(false)]);
    expect(verified.headers.get('X-Grunt-Verified-Credential-Version')).toBe('verified-version');
    expect(ordinary.headers.has('X-Grunt-Verified-Credential-Version')).toBe(false);
    await Promise.all([verified.text(), ordinary.text()]);
  } finally { await pool.close(); }
});

it('matches session retry metadata to a live, admitted alternate and clears it on success', async () => {
  const pool = new Sources([{ id: 'fixture', available: async () => true, complete: async () => ({ text: 'done' }) }]);
  const app = createLocalApp(pool);
  const post = async (path: string, body: unknown, session = 'pi-test') => {
    const response = await app.request('http://127.0.0.1:8788/v1/' + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Grunt-Session-Id': session },
      body: JSON.stringify(body)
    });
    return response.json();
  };
  try {
    vi.spyOn(pool, 'complete')
      .mockRejectedValueOnce(new PoolExhaustedError('renamed', { terminal: true, requestRefusedRoutes: ['refused'], retryAfter: 2 }))
      .mockResolvedValueOnce({ text: 'done' });
    const request = { model: 'grunt', messages: [question] };
    const { error } = await post('chat/completions', request);
    expect(error.retry).toEqual({ retryable: true, reason: 'pool_exhausted', retry_after_ms: 2000,
      request_refused_routes: ['refused'], request_bytes: expect.any(Number) });
    expect(error.request_bytes).toBe(error.retry.request_bytes);
    const snapshot = pool.status();
    const retryAt = Date.now() + 60_000;
    const route = { id: 'alternate', active: 0, state: 'available' as const, routable: true, toolRoutable: true };
    snapshot.sources = [
      { ...route, id: 'refused' }, { ...route, id: 'small', maxRequestBytes: error.request_bytes - 1 },
      { ...route, id: 'learned', inputCeiling: { tokens: 99, source: 'learned' } },
      { ...route, id: 'held', toolRoutable: false, toolRetryAt: retryAt }
    ];
    vi.spyOn(pool, 'status').mockReturnValue(snapshot);
    const query = { sessionId: 'pi-test', minPromptTokens: 100, toolsRequired: true };
    expect(await post('retry-status', query)).toMatchObject({ ready: false, retryAt, lastFailure: error.retry });
    expect(await post('retry-status', { ...query, toolsRequired: false })).toMatchObject({ ready: true });
    expect(await post('retry-status', { ...query, sessionId: 'other' })).not.toHaveProperty('lastFailure');
    snapshot.sources.push({ ...route, maxInputTokens: 100, maxRequestBytes: error.request_bytes });
    expect(await post('retry-status', query)).toMatchObject({ ready: true });
    expect(await post('retry-status', { ...query, refusedRoutes: ['alternate'] })).toMatchObject({ ready: false });
    await post('chat/completions', request);
    expect(await post('retry-status', query)).not.toHaveProperty('lastFailure');
  } finally { await pool.close(); }
});

it('carries size refusals through the recovery deadline into the HTTP timeout', async () => {
  const registry = admitListed({ ...legacyKiloRegistry, adapters: legacyKiloRegistry.adapters.filter(a => ['kilo', 'zro'].includes(a.id)) });
  const pool = new Sources([
    { id: 'kilo', available: async () => true, maxRequestBytes: 1, complete: async () => ({ text: 'too small' }) },
    { id: 'zro', available: async () => true, complete: async () => {
      await new Promise(resolve => setTimeout(resolve, 40));
      throw new SourceError('upstream', 'fixture');
    } }
  ], { registry: () => registry, failedAttemptBudgetMs: 20 });
  try {
    const response = await createLocalApp(pool).request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'grunt', messages: [question] })
    });
    expect(response.status).toBe(504);
    expect(await response.json()).toMatchObject({ error: { code: 'timeout', retry: {
      retryable: true, reason: 'recovery_timeout', request_refused_routes: ['kilo'], request_bytes: expect.any(Number)
    } } });
  } finally { await pool.close(); }
});

it.each(['fixed', 'weighted'])('excludes an unregistered fallback from Pi retry readiness and dispatch (%s)', async mode => {
  const adapter = legacyKiloRegistry.adapters.find(a => a.id === 'zro')!;
  const registry = { ...legacyKiloRegistry, retired: [], adapters: [adapter, { ...adapter, id: 'kenari', model: 'unscored-fixture' }] };
  const scored = { id: 'zro', supportsFunctionTools: true, available: async () => true,
    complete: async () => { throw new SourceError('quota', 'limited', 60); } };
  const fallback = { id: 'codex', supportsFunctionTools: true, available: async () => true,
    complete: vi.fn(async () => ({ text: 'unregistered' })) };
  const unscored = { ...fallback, id: 'kenari' };
  const pool = new Sources([scored, fallback, unscored], mode === 'weighted' ? { registry: () => registry, unrouted: new Set(['codex']) } : undefined);
  if (mode === 'fixed') pool.setChainRegistry(() => registry);
  const app = createLocalApp(pool);
  const post = (path: string, body: unknown) => app.request('http://127.0.0.1:8788/v1/' + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Grunt-Session-Id': 'pi' }, body: JSON.stringify(body)
  });
  try {
    await pool.available(fallback);
    await pool.available(unscored);
    const request = { model: 'grunt', messages: [question], tools: [{ type: 'function', function: { name: 'read' } }] };
    expect((await post('chat/completions', request)).status).toBe(429);
    expect(pool.status().sources.find(row => row.id === 'codex')?.toolRoutable).toBe(true);
    const readiness = await (await post('retry-status', { sessionId: 'pi', toolsRequired: true })).json();
    expect((await post('chat/completions', request)).status).toBe(429);
    expect(fallback.complete).not.toHaveBeenCalled();
    expect(readiness.ready).toBe(false);
  } finally { await pool.close(); }
});

it.each(['long wait', 'image history'])('keeps public Pi context through retry polls without exposing it to private sessions (%s)', async scenario => {
  const image = scenario === 'image history';
  const clock = vi.spyOn(Date, 'now');
  const start = Date.now();
  const source = { id: 'zro', maxRequestBytes: 512, maxInputTokens: 256, supportsFunctionTools: true, available: async () => true,
    acceptsRequest: (request: { publicContext?: true; imageInput?: boolean }) => request.publicContext === true && !request.imageInput,
    complete: vi.fn(async () => ({ text: 'public reply' })) };
  const registry = admitListed({ ...legacyKiloRegistry, adapters: legacyKiloRegistry.adapters.filter(a => a.id === 'zro')
    .map(a => ({ ...a, modalities: ['text'] })) });
  const pool = new Sources([source], { registry: () => registry });
  const app = createLocalApp(pool);
  const post = (path: string, body: unknown, session = 'pi') => app.request('http://127.0.0.1:8788/v1/' + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Grunt-Session-Id': session,
      ...(path === 'chat/completions' ? { 'X-Grunt-Context': 'public' } : {}) }, body: JSON.stringify(body)
  });
  try {
    await pool.available(source);
    const history = [
      { role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,' + 'AAAA'.repeat(400) } }] },
      { role: 'assistant', content: 'Seen' }, question
    ];
    const request = { model: 'grunt', messages: image ? history : [question], tools: [{ type: 'function', function: { name: 'read' } }] };
    vi.spyOn(pool, 'complete').mockRejectedValueOnce(new SourceError('quota', 'limited'));
    expect((await post('chat/completions', request)).status).toBe(429);
    const ready = async (sessionId: string) => (await (await post('retry-status', { sessionId, toolsRequired: true }, sessionId)).json()).ready;
    expect(await ready('private')).toBe(false);
    if (image) {
      const check = async (limits: object) => (await (await post('retry-status', { ...limits, toolsRequired: true })).json()).ready;
      expect.soft(await check({ minPromptBytes: 513 })).toBe(false);
      expect.soft(await check({ minPromptTokens: 257 })).toBe(false);
      expect(await check({ minPromptBytes: 512, minPromptTokens: 256 })).toBe(true);
    }
    const first = await ready('pi');
    if (!image) clock.mockReturnValue(start + 60 * 60_000);
    const later = await post('retry-status', { sessionId: 'pi', toolsRequired: true }, 'pi');
    const result = await later.json();
    if (!image) expect(result).not.toHaveProperty('lastFailure');
    expect((await post('chat/completions', request)).status).toBe(200);
    expect(source.complete).toHaveBeenCalledOnce();
    expect([first, result.ready]).toEqual([true, true]);
    expect(await ready('pi')).toBe(false);
  } finally { clock.mockRestore(); await pool.close(); }
});

it.each(['grunt', 'unknown', 'fixture'])('rejects unattestable qualification target %s before routing', async model => {
  const complete = vi.fn(async () => ({ text: 'unexpected' }));
  const pool = new Sources([{ id: 'fixture', available: async () => true, complete }]);
  try {
    const response = await createLocalApp(pool).request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Grunt-Qualify': '1' },
      body: JSON.stringify({ model, messages: [question], stream: true })
    });
    expect(response.status).toBe(400);
    expect(complete).not.toHaveBeenCalled();
  } finally { await pool.close(); }
});

it('attests the requested configured source without using another available route', async () => {
  const registry = admitListed({ ...legacyKiloRegistry, adapters: legacyKiloRegistry.adapters.filter(a => ['kilo', 'zro'].includes(a.id)) });
  const alternate = vi.fn(async () => ({ text: 'alternate' }));
  const pool = new Sources([
    { id: 'kilo', available: async () => true, complete: alternate },
    { id: 'zro', available: async () => true, complete: async () => ({ text: 'confirmed' }) }
  ], { registry: () => registry });
  try {
    const response = await createLocalApp(pool).request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Grunt-Qualify': '1' },
      body: JSON.stringify({ model: 'zro', messages: [question] })
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('X-Grunt-Source')).toBe('zro');
    expect(response.headers.get('X-Grunt-Adapter-SHA256')).toMatch(/^[a-f0-9]{64}$/);
    expect(alternate).not.toHaveBeenCalled();
  } finally { await pool.close(); }
});
