import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createLocalApp } from './api.js';
import { emitStreamReasoning } from './attempt-context.js';
import { DiagnosticsStore } from './diagnostics.js';
import { observeAttemptDispatch, observeAttemptQueue } from './diagnostic-types.js';
import { MAX_OBSERVATION_BYTES } from './daemon-client.js';
import { observeCommand } from './observe-cli.js';
import type { Observation } from './observe.js';
import { readOpenAiStream } from './openai-stream.js';
import { emitStreamText, SourceError, Sources, truncatedCompletion } from './source.js';
import type { Source } from './source.js';

const host = 'http://127.0.0.1:8788';
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0)) await clean();
});

async function localApp(routes: Source[], options: { maxEvents?: number } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-observe-'));
  const store = await DiagnosticsStore.open({ directory, runtimeVersion: '1.2.3', ...options });
  const sources = new Sources(routes);
  sources.setDiagnostics(store);
  cleanups.push(async () => { await sources.close(); await store.close(); await rm(directory, { recursive: true, force: true }); });
  const app = createLocalApp(sources, { cwd: directory, observation: () => ({
    version: '1.2.3', startedAt: Date.now() - 1500, port: 8788, config: {
      telemetry: false, backgroundAccountAcquisition: false, registry: 'custom',
      redactedSettings: ['OPENCODE_URL']
    }
  }) });
  return { app, store, directory };
}

it('shows a live queue, failed route, dispatch and first progress before the response settles', async () => {
  const entered = Promise.withResolvers<void>(), proceed = Promise.withResolvers<void>();
  const progressed = Promise.withResolvers<void>(), reply = Promise.withResolvers<void>();
  const prompt = 'private-prompt-é', answer = 'private-answer-é';
  const storedSecret = 'sk-never-share-this-secret';
  let position = 2;
  const denied: Source = { id: 'denied', acceptsRequest: () => false, available: vi.fn(), complete: vi.fn() };
  const quota: Source = { id: 'quota', available: async () => true, complete: async () => {
    observeAttemptDispatch({ model: 'quota-model', account: 'vaulted' });
    throw new SourceError('quota', `provider echoed ${storedSecret} and ${prompt}`, 60, undefined, { httpStatus: 429 });
  } };
  const fallback: Source = { id: 'fallback', available: async () => true, reportsProgress: true, complete: async (_request, _signal, progress) => {
    observeAttemptQueue(() => position);
    entered.resolve();
    await proceed.promise;
    observeAttemptDispatch({ model: 'served/model', account: 'anonymous', maxOutputTokens: 4096 });
    progress?.();
    progressed.resolve();
    await reply.promise;
    return truncatedCompletion(answer, { prompt_tokens: 17, completion_tokens: 8,
      ...{ completion_tokens_details: { reasoning_tokens: 3 } } }, 'max_tokens');
  } };
  const { app, store } = await localApp([denied, quota, fallback]);
  const turn = app.request(`${host}/v1/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json',
    'X-Grunt-Caller': 'beeline-ruby', Authorization: `Bearer ${storedSecret}` },
    body: JSON.stringify({ model: 'grunt', max_tokens: 4096, messages: [{ role: 'user', content: prompt }] }) });
  const read = async () => {
    const response = await app.request(`${host}/v1/observe?limit=1`);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const json = await response.text();
    for (const secret of [storedSecret, prompt, answer, 'provider echoed']) expect(json).not.toContain(secret);
    return JSON.parse(json) as Observation;
  };
  try {
    await entered.promise;
    expect(await read()).toMatchObject({
      version: 1,
      daemon: { version: '1.2.3', uptimeMs: expect.any(Number), readiness: 'ready', config: {
        host: '127.0.0.1', port: 8788, routing: 'ordered_chain', redactedSettings: ['OPENCODE_URL']
      } },
      diagnostics: { historyAvailable: true, health: { available: true, droppedEvents: 0 },
        losses: { persistentDroppedEvents: 0, droppedLateEvents: 0, overflowEvents: 0 } },
      inFlight: [{ caller: 'beeline-ruby', endpoint: 'chat', model: 'grunt', selectedRoute: 'fallback',
        state: 'queued', stateDurationMs: expect.any(Number), queuePosition: 2, promptBytes: Buffer.byteLength(prompt), responseBytes: null,
        maxOutputTokens: 4096, attempts: [
          { provider: 'quota', model: 'quota-model', account: 'vaulted', startedAt: expect.any(Number), firstTokenAt: null, endedAt: expect.any(Number),
            outcome: 'failed', errorCode: 'quota', httpStatus: 429, errorText: 'Provider quota or rate limit was reached (HTTP 429)', retryAfterSeconds: 60 },
          { provider: 'fallback', endedAt: null, outcome: null, account: null }
        ],
        routeDecisions: expect.arrayContaining([{ route: 'denied', decision: 'skipped', reason: 'context_not_approved', at: expect.any(Number) }])
      }],
      completed: [],
      routes: expect.arrayContaining([expect.objectContaining({ id: 'quota', state: 'limited', retryAt: expect.any(Number) })])
    });
    expect(denied.complete).not.toHaveBeenCalled();
    position = 1;
    expect((await read()).inFlight[0]?.queuePosition).toBe(1);
    proceed.resolve();
    await progressed.promise;
    const live = (await read()).inFlight[0]!;
    expect(live).toMatchObject({ state: 'receiving_output', queuePosition: null });
    expect(live.attempts[1]).toMatchObject({ account: 'anonymous', model: 'served/model', firstTokenAt: expect.any(Number),
      lastProgressAt: live.attempts[1]!.firstTokenAt, maxOutputTokens: 4096 });

    reply.resolve();
    const response = await turn;
    expect(response.status).toBe(200);
    const report = await read();
    expect(report.inFlight).toEqual([]);
    expect(report.completed).toMatchObject([{ id: response.headers.get('X-Grunt-Request-Id'), outcome: 'passed', endedAt: expect.any(Number),
      responseBytes: Buffer.byteLength(answer), attempts: [{ outcome: 'failed' }, {
        outcome: 'passed', endedAt: expect.any(Number), firstTokenAt: live.attempts[1]!.firstTokenAt,
        finishReason: 'length', providerFinishReason: 'max_tokens', tokens: { input: 17, output: 8, reasoning: 3, outputExcludingReasoning: 5 }
      }]
    }]);
    expect(JSON.stringify(await store.trace(live.id))).not.toMatch(/private-prompt|private-answer|never-share/);
  } finally {
    proceed.resolve();
    reply.resolve();
    await turn;
  }
});

const outputFormats = [
  { path: 'chat/completions', conversation: 'messages', tools: { tools: [{ type: 'function', function: { name: 'lookup' } }], tool_choice: 'required' }, terminal: '[DONE]' },
  { path: 'messages', conversation: 'messages', tools: { tools: [{ name: 'lookup', input_schema: { type: 'object' } }], tool_choice: { type: 'any' } }, terminal: 'event: message_stop' },
  { path: 'responses', conversation: 'input', tools: { tools: [{ type: 'function', name: 'lookup' }], tool_choice: 'required' }, terminal: 'event: response.completed' }
];

it.each(outputFormats)('observes delivered output for $path across live, buffered and JSON replies', async ({ path, conversation, tools, terminal }) => {
  const { app, store } = await localApp([{ id: 'output-fixture', supportsFunctionTools: true, available: async () => true,
    complete: async request => {
      const call = { id: 'call_test', type: 'function' as const, function: { name: 'lookup', arguments: '{"path":"private-argument"}' } };
      if (request.stream && request.tools.length) {
        emitStreamText('discarded-preamble');
        return { text: '', calls: [call] };
      }
      if (request.stream) {
        emitStreamText('   ');
        emitStreamReasoning('invisible-plan');
        emitStreamText('first-visible');
        emitStreamText(' second-visible');
      }
      return { text: 'first-visible second-visible', ...(!request.stream ? { calls: [call] } : {}) };
    } }]);
  const turnId = randomUUID();
  const call = async (mode: 'json' | 'live' | 'buffered') => {
    const stream = mode !== 'json';
    const response = await app.request(`${host}/v1/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Grunt-Turn-Id': turnId },
      body: JSON.stringify({ model: 'grunt', stream, [conversation]: [{ role: 'user', content: 'Inspect the fixture.' }], ...(mode === 'live' ? {} : tools) }) });
    expect(response.status).toBe(200);
    const body = await response.text();
    if (stream) {
      expect(response.headers.get('Content-Type')).toBe('text/event-stream');
      expect(response.headers.get('Cache-Control')).toBe('no-cache');
      expect(body).toContain(terminal);
    }
    expect(body.includes('first-visible')).toBe(mode !== 'buffered');
    expect(body.includes('call_test')).toBe(mode !== 'live');
    expect(body).not.toContain('discarded-preamble');
    const id = response.headers.get('X-Grunt-Request-Id')!;
    const { events } = await store.trace(id);
    expect(events.find(event => event.type === 'request.start')?.turnId).toBe(turnId);
    const writes = events.filter(event => event.type === 'request.first_text' || event.type === 'request.first_tool');
    expect(writes.map(event => event.type)).toEqual(mode === 'json' ? ['request.first_text', 'request.first_tool']
      : mode === 'live' ? ['request.first_text'] : ['request.first_tool']);
    expect(writes.every(event => event.outputDelivery === (stream ? 'sse' : 'json') && event.durationMs! >= 0)).toBe(true);
    expect(JSON.stringify(events)).not.toMatch(/discarded-preamble|first-visible|private-argument|invisible-plan/);
    const observed = (await (await app.request(`${host}/v1/observe`)).json() as Observation).completed.find(request => request.id === id);
    expect(observed).toMatchObject({ turnId, usableOutputObserved: true,
      firstTextMs: writes.find(event => event.type === 'request.first_text')?.durationMs ?? null,
      firstToolMs: writes.find(event => event.type === 'request.first_tool')?.durationMs ?? null,
      firstUsableOutputMs: writes[0]?.durationMs, outputDelivery: stream ? 'sse' : 'json' });
    return id;
  };
  expect(new Set([await call('live'), await call('buffered'), await call('json')]).size).toBe(3);
});

it.each(outputFormats)('omits $path output for rejected tool calls, reasoning and buffered preambles', async ({ path, conversation, tools }) => {
  const { app, store } = await localApp([{ id: 'tool-fixture', supportsFunctionTools: true, available: async () => true,
    complete: async () => {
      emitStreamReasoning('private-reasoning');
      emitStreamText('discarded-preamble');
      return { text: '', calls: [{ id: 'call_bad', type: 'function', function: { name: 'lookup', arguments: '{"unfinished":' } }] };
    } }]);
  const response = await app.request(`${host}/v1/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'grunt', stream: true, [conversation]: [{ role: 'user', content: 'Inspect the fixture.' }], ...tools }) });
  expect(response.status).toBeGreaterThanOrEqual(400);
  expect(await response.text()).not.toMatch(/discarded-preamble|private-reasoning|call_bad|unfinished/);
  const { events } = await store.trace(response.headers.get('X-Grunt-Request-Id')!);
  expect(events.find(event => event.type === 'attempt.finish')).toMatchObject({ failureReason: 'response_tools' });
  expect(events.find(event => event.type === 'request.finish')).toMatchObject({ outcome: 'failed', usableOutputObserved: false });
  expect(events.some(event => event.type === 'request.first_text' || event.type === 'request.first_tool')).toBe(false);
});

it.each([false, true])('cancels the provider on disconnect and preserves only output already written (visible=%s)', async visible => {
  const cancelled = Promise.withResolvers<void>();
  const { app, store } = await localApp([{ id: 'waiting-fixture', available: async () => true, complete: async (_request, signal) => {
    emitStreamText('   ');
    emitStreamText('visible-text');
    await new Promise<void>(resolve => signal.addEventListener('abort', () => { cancelled.resolve(); resolve(); }, { once: true }));
    signal.throwIfAborted();
    return { text: '' };
  } }]);
  const response = await app.request(`${host}/v1/${visible ? 'chat/completions' : 'responses'}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Grunt-Turn-Id': 'private-turn' },
    body: JSON.stringify({ model: 'grunt', stream: true, [visible ? 'messages' : 'input']: [{ role: 'user', content: 'Inspect the fixture.' }] }) });
  const reader = response.body!.getReader();
  await reader.read();
  if (visible) expect(new TextDecoder().decode((await reader.read()).value)).toContain('visible-text');
  const waiting = visible ? reader.read() : undefined;
  await reader.cancel();
  await cancelled.promise;
  if (waiting) await expect(waiting).resolves.toMatchObject({ done: true });
  const { events } = await store.trace(response.headers.get('X-Grunt-Request-Id')!);
  expect(events.find(event => event.type === 'request.finish')).toMatchObject({ outcome: 'cancelled', usableOutputObserved: visible });
  expect(events.some(event => event.type === 'request.first_text')).toBe(visible);
  expect(events[0]).not.toHaveProperty('turnId');
});

it('excludes a failed client write even when the provider returned valid output', async () => {
  const { app, store } = await localApp([{ id: 'write-fixture', available: async () => true, complete: async () => ({ text: 'never-written' }) }]);
  const original = WritableStreamDefaultWriter.prototype.write;
  const write = vi.spyOn(WritableStreamDefaultWriter.prototype, 'write').mockImplementation(function (this: WritableStreamDefaultWriter, value: unknown) {
    if (value instanceof Uint8Array && new TextDecoder().decode(value).includes('never-written')) return Promise.reject(new Error('scripted write failure'));
    return original.call(this, value);
  });
  try {
    const response = await app.request(`${host}/v1/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'grunt', stream: true, messages: [{ role: 'user', content: 'Inspect the fixture.' }] }) });
    expect(await response.text()).not.toContain('never-written');
    const { events } = await store.trace(response.headers.get('X-Grunt-Request-Id')!);
    expect(events.find(event => event.type === 'request.finish')).toMatchObject({ outcome: 'failed', usableOutputObserved: false });
    expect(events.map(event => event.type)).toContain('request.output');
    expect(events.map(event => event.type)).not.toContain('request.first_text');
  } finally { write.mockRestore(); }
});

it('keeps visible output and typed attempt failure when the upstream stream drops', async () => {
  const { app, store } = await localApp([{ id: 'dropping-fixture', available: async () => true, complete: async () => {
    emitStreamText('visible-before-drop');
    const error = new SourceError('upstream', 'private-error', undefined, undefined, { failureReason: 'stream_cleanup' });
    error.replay = 'unsafe';
    error.failureCause = 'transient';
    throw error;
  } }]);
  const response = await app.request(`${host}/v1/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'grunt', stream: true, messages: [{ role: 'user', content: 'Inspect the fixture.' }] }) });
  expect(await response.text()).toContain('visible-before-drop');
  const id = response.headers.get('X-Grunt-Request-Id')!;
  const { events } = await store.trace(id);
  expect(events.find(event => event.type === 'request.finish')).toMatchObject({ outcome: 'failed', usableOutputObserved: true });
  const observed = (await (await app.request(`${host}/v1/observe`)).json() as Observation).completed.find(request => request.id === id);
  expect(observed).toMatchObject({ firstUsableOutputMs: expect.any(Number), poolState: expect.any(String),
    lastAttemptFailure: { errorCode: 'upstream', failureReason: 'stream_cleanup', providerFailureCause: 'transient' } });
});

it('uses the existing journal for recent history and the same local response for CLI output', async () => {
  const { app, store, directory } = await localApp([{ id: 'fixture', available: async () => true, complete: async () => ({ text: 'response' }) }]);
  const oldest = randomUUID(), newest = randomUUID(), priorProcess = randomUUID(), at = Date.now() - 100;
  for (const [requestId, type, offset] of [[oldest, 'request.start', 0], [newest, 'request.start', 5],
    [newest, 'request.finish', 10], [oldest, 'request.finish', 15]] as const) {
    store.record({ version: 1, id: randomUUID(), type, requestId, at: at + offset, kind: 'user', actor: 'client' });
  }
  await store.flush();
  const sibling = await DiagnosticsStore.open({ directory });
  try { sibling.record({ version: 1, id: randomUUID(), requestId: priorProcess, type: 'request.start', at: at + 20, kind: 'user', actor: 'client' }); }
  finally { await sibling.close(); }
  const output = vi.fn();
  const fetcher: typeof fetch = async input => app.request(String(input));
  await observeCommand(['--json', '--limit', '1', '--port', '8788'], { output, fetcher });
  const report = JSON.parse(output.mock.calls[0]![0] as string) as Observation;
  expect(report.inFlight).toEqual([]);
  expect(report.completed.map(item => item.id)).toEqual([oldest]);
  await observeCommand(['--limit', '2'], { output, fetcher, env: { GRUNT_PORT: '8788' } });
  expect(output.mock.calls[1]?.[0]).toContain('Completed (2)');
  expect(output.mock.calls[1]?.[0]).toContain(newest);
  expect(output.mock.calls[1]?.[0]).not.toContain(priorProcess);
  const liveOnly = await app.request(`${host}/v1/observe?limit=0`);
  expect(await liveOnly.json()).toMatchObject({ completed: [] });
  expect((await app.request(`${host}/v1/observe?limit=-1`)).status).toBe(400);
  expect((await app.request(`${host}/v1/observe`, { headers: { Origin: 'https://external.example' } })).status).toBe(403);
  expect((await app.request('http://external.example/v1/observe')).status).toBe(403);
  await expect(observeCommand(['--port', '8788'], {
    output,
    fetcher: async () => new Response('{}', {
      status: 200,
      headers: { 'Content-Length': String(MAX_OBSERVATION_BYTES + 1) }
    })
  })).rejects.toThrow('response too large');
});

it('reports the winning upstream model in response headers and observation history', async () => {
  const model = '@cf/vendor/model-v2', prompt = 'private-input', answer = 'private-output';
  const quota: Source = { id: 'quota', available: async () => true, complete: async () => {
    observeAttemptDispatch({ model: 'failed-model' });
    throw new SourceError('quota', 'Quota exhausted', 60);
  } };
  const winner: Source = { id: 'winner', available: async () => true, complete: async (request, signal) => {
    observeAttemptDispatch({ model: 'requested-alias' });
    const chunk = JSON.stringify({ model, choices: [{ index: 0, delta: { content: answer }, finish_reason: 'stop' }] });
    const upstream = new Response(`data: ${chunk}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
    return readOpenAiStream(upstream, 'requested-alias', signal, {
      failure: () => {}, cleanup: () => {}, verifyModel: value => value === model,
      ...(request.stream ? { text: emitStreamText } : {})
    });
  } };
  const { app, store } = await localApp([quota, winner]);
  for (const stream of [false, true]) {
    const response = await app.request(`${host}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'grunt', stream, messages: [{ role: 'user', content: prompt }] }) });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain(answer);
    const id = response.headers.get('X-Grunt-Request-Id')!;
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(response.headers.get('X-Grunt-Source')).toBe('winner');
    expect(response.headers.get('X-Grunt-Model')).toBe(model);
    await store.flush();
    const observed = await (await app.request(`${host}/v1/observe?limit=2`)).text();
    expect(JSON.parse(observed)).toMatchObject({ completed: expect.arrayContaining([
      expect.objectContaining({ id, model: 'grunt', selectedRoute: 'winner', upstreamModel: model, outcome: 'passed' })
    ]) });
    expect(observed).not.toContain(prompt);
    expect(observed).not.toContain(answer);
  }
  const output = vi.fn();
  await observeCommand(['--limit', '1', '--port', '8788'], { output, fetcher: async input => app.request(String(input)) });
  expect(output.mock.calls[0]?.[0]).toContain(`grunt → winner / ${model}`);
});

it('shows a request completed across separate batches when incidents fill the journal', async () => {
  const maxEvents = 50;
  const fixture: Source = { id: 'fixture', available: async () => true, complete: async () => ({ text: 'response' }) };
  const { app, store } = await localApp([fixture], { maxEvents });
  const at = Date.now() - 100;
  store.record({ version: 1, id: randomUUID(), requestId: randomUUID(), type: 'request.finish', at,
    kind: 'user', actor: 'client', outcome: 'failed' });
  for (let i = 1; i < maxEvents; i++) {
    store.record({ version: 1, id: randomUUID(), requestId: randomUUID(), type: 'transport.finish', at,
      kind: 'diagnostic', outcome: 'failed' });
  }
  const fullJournal = (await store.list()).events;
  expect(fullJournal).toHaveLength(maxEvents);
  expect(fullJournal.every(event => event.outcome === 'failed')).toBe(true);

  const requestId = randomUUID(), startedAt = at + 10, endedAt = at + 20;
  store.record({ version: 1, id: randomUUID(), requestId, type: 'request.start', at: startedAt, kind: 'user', actor: 'client' });
  await store.flush();
  store.record({ version: 1, id: randomUUID(), requestId, type: 'request.finish', at: endedAt,
    kind: 'user', actor: 'client', outcome: 'passed' });
  await store.flush();

  const response = await app.request(`${host}/v1/observe?limit=1`);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ completed: [{ id: requestId, outcome: 'passed', startedAt, endedAt }] });
  expect((await store.list()).events).toHaveLength(maxEvents);
});

it('attributes request cachedInputTokens to the winning attempt rather than a later-started hedge, and omits when ambiguous', async () => {
  const fixture: Source = { id: 'primary', available: async () => true, complete: async () => ({ text: 'ok' }) };
  const { app, store } = await localApp([fixture]);
  const baseAt = Date.now() - 500;

  // Case 1: Earlier-started primary wins with cachedInputTokens: 800 while a later-started hedge
  // finishes earlier with cachedInputTokens: 50. Request tokens must report primary's 800, not hedge's 50.
  const req1 = randomUUID(), primary1 = randomUUID(), hedge1 = randomUUID();
  store.record({ version: 1, id: randomUUID(), requestId: req1, type: 'request.start', at: baseAt, kind: 'user', actor: 'client' });
  store.record({ version: 1, id: randomUUID(), requestId: req1, attemptId: primary1, source: 'primary', type: 'attempt.start', at: baseAt + 1, kind: 'user' });
  store.record({ version: 1, id: randomUUID(), requestId: req1, attemptId: hedge1, source: 'hedge', type: 'attempt.start', at: baseAt + 5, kind: 'user' });
  store.record({ version: 1, id: randomUUID(), requestId: req1, attemptId: hedge1, source: 'hedge', type: 'attempt.finish', outcome: 'passed', at: baseAt + 10, kind: 'user', inputTokens: 1000, cachedInputTokens: 50, outputTokens: 20, responseBytes: 40 });
  store.record({ version: 1, id: randomUUID(), requestId: req1, attemptId: primary1, source: 'primary', type: 'attempt.finish', outcome: 'passed', at: baseAt + 15, kind: 'user', inputTokens: 1000, cachedInputTokens: 800, outputTokens: 20, responseBytes: 40 });
  store.record({ version: 1, id: randomUUID(), requestId: req1, source: 'primary', type: 'request.finish', outcome: 'passed', at: baseAt + 20, kind: 'user', inputTokens: 1000, outputTokens: 20, responseBytes: 40 });

  // Case 2: Earlier-started primary wins WITHOUT cache measurements while later-started hedge reports cachedInputTokens: 50.
  // Must NOT attach hedge's 50 against primary's input total.
  const req2 = randomUUID(), primary2 = randomUUID(), hedge2 = randomUUID();
  store.record({ version: 1, id: randomUUID(), requestId: req2, type: 'request.start', at: baseAt + 30, kind: 'user', actor: 'client' });
  store.record({ version: 1, id: randomUUID(), requestId: req2, attemptId: primary2, source: 'primary', type: 'attempt.start', at: baseAt + 31, kind: 'user' });
  store.record({ version: 1, id: randomUUID(), requestId: req2, attemptId: hedge2, source: 'hedge', type: 'attempt.start', at: baseAt + 35, kind: 'user' });
  store.record({ version: 1, id: randomUUID(), requestId: req2, attemptId: hedge2, source: 'hedge', type: 'attempt.finish', outcome: 'passed', at: baseAt + 40, kind: 'user', inputTokens: 1000, cachedInputTokens: 50, outputTokens: 20, responseBytes: 40 });
  store.record({ version: 1, id: randomUUID(), requestId: req2, attemptId: primary2, source: 'primary', type: 'attempt.finish', outcome: 'passed', at: baseAt + 45, kind: 'user', inputTokens: 1000, outputTokens: 20, responseBytes: 40 });
  store.record({ version: 1, id: randomUUID(), requestId: req2, source: 'primary', type: 'request.finish', outcome: 'passed', at: baseAt + 50, kind: 'user', inputTokens: 1000, outputTokens: 20, responseBytes: 40 });

  // Case 3: Ambiguous winner (two passed attempts on the same source with matching input/output/bytes and differing cache reads).
  const req3 = randomUUID(), attA = randomUUID(), attB = randomUUID();
  store.record({ version: 1, id: randomUUID(), requestId: req3, type: 'request.start', at: baseAt + 60, kind: 'user', actor: 'client' });
  store.record({ version: 1, id: randomUUID(), requestId: req3, attemptId: attA, source: 'primary', type: 'attempt.start', at: baseAt + 61, kind: 'user' });
  store.record({ version: 1, id: randomUUID(), requestId: req3, attemptId: attB, source: 'primary', type: 'attempt.start', at: baseAt + 62, kind: 'user' });
  store.record({ version: 1, id: randomUUID(), requestId: req3, attemptId: attA, source: 'primary', type: 'attempt.finish', outcome: 'passed', at: baseAt + 65, kind: 'user', inputTokens: 1000, cachedInputTokens: 700, outputTokens: 20, responseBytes: 40 });
  store.record({ version: 1, id: randomUUID(), requestId: req3, attemptId: attB, source: 'primary', type: 'attempt.finish', outcome: 'passed', at: baseAt + 68, kind: 'user', inputTokens: 1000, cachedInputTokens: 100, outputTokens: 20, responseBytes: 40 });
  store.record({ version: 1, id: randomUUID(), requestId: req3, source: 'primary', type: 'request.finish', outcome: 'passed', at: baseAt + 70, kind: 'user', inputTokens: 1000, outputTokens: 20, responseBytes: 40 });

  await store.flush();
  const response = await app.request(`${host}/v1/observe?limit=5`);
  expect(response.status).toBe(200);
  const report = await response.json() as Observation;
  const byId = new Map(report.completed.map(req => [req.id, req]));

  expect(byId.get(req1)?.tokens).toEqual({ input: 1000, cachedInput: 800, uncachedInput: 200, output: 20, reasoning: null, outputExcludingReasoning: null });
  expect(byId.get(req2)?.tokens).toEqual({ input: 1000, cachedInput: null, uncachedInput: null, output: 20, reasoning: null, outputExcludingReasoning: null });
  expect(byId.get(req3)?.tokens).toEqual({ input: 1000, cachedInput: null, uncachedInput: null, output: 20, reasoning: null, outputExcludingReasoning: null });
});
