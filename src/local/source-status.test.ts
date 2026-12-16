import { legacyKiloRegistry } from './fixtures/kilo-registry.js';
import { afterEach, expect, it, vi } from 'vitest';
import { NO_TOOL_SOURCE, requestRefusal, Sources, SourceError } from './source.js';
import type { Completion, ModelRequest, Source } from './source.js';
import { admitListed } from './fixtures/admitted-models.js';
import { historicalAdapter } from './fixtures/declarative-transport.js';
import { admittedModels, modelEvaluations } from '../registry.js';
import { forgetServedContexts, noteServedContext } from '../model-gate.js';
import { createLocalApp } from './api.js';
import { parseStatus } from './daemon-client.js';
import { SourceRecovery } from './recovery.js';
import { SourceStatus } from './source-status.js';
import { OWNER_ACTION_REASONS, setupFailureReason } from './setup-failure.js';
import { ROUTING_HISTORY_TTL_MS, RoutingHistory } from './routing-history.js';
import { recordDataSharingConsent } from './data-sharing.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const request: ModelRequest = { model: 'grunt', messages: [{ role: 'user', content: 'private prompt contents' }], cwd: '/tmp', tools: [], stream: false };
const fake = (id: string): Source => ({ id, available: vi.fn(async () => true), healthCheck: vi.fn(async () => true), complete: vi.fn(async () => ({ text: 'private response' })) });
const registry = admitListed({ ...legacyKiloRegistry, adapters: ['opencode', 'kilo'].map(id => ({ ...legacyKiloRegistry.adapters.find(a => a.id === id)!, weight: 0.5 })) });
afterEach(() => vi.restoreAllMocks());

it('reports exact catalog windows and prefers the stricter learned input ceiling in status', async () => {
  const opencode = { ...fake('opencode'), maxInputTokens: 150000 };
  const pool = new Sources([opencode, fake('kilo')], { registry: () => registry });
  const app = createLocalApp(pool);
  const status = () => app.request('http://127.0.0.1:8788/v1/status').then(response => response.json());
  noteServedContext('opencode', 'deepseek-v4.1-flash-free', 200000);
  try {
    expect((await status()).sources).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'opencode', contextWindows: [
        { model: 'deepseek-v4.1-flash-free', tokens: 200000, source: 'catalog-advertised' }
      ], inputCeiling: { tokens: 150000, source: 'catalog-advertised', unit: 'estimated-tokens' } }),
      expect.objectContaining({ id: 'kilo', inputCeiling: { source: 'unknown' } })
    ]));
    vi.mocked(opencode.complete).mockRejectedValueOnce(requestRefusal('Rejected input size', 'request_context'));
    await expect(pool.complete({ ...request, model: 'opencode' }, AbortSignal.timeout(1000))).rejects.toThrow();
    const reported = (await status()).sources.find((row: { id: string }) => row.id === 'opencode');
    expect(reported.inputCeiling).toEqual({ tokens: expect.any(Number), source: 'learned', unit: 'estimated-tokens' });
    expect(reported.inputCeiling.tokens).toBeLessThan(reported.maxInputTokens);
    expect(reported.contextWindows[0].tokens).toBe(200000);
  } finally {
    forgetServedContexts();
    await pool.close();
  }
});

it.each(['repin', 'expiry'] as const)('dispatches a formerly oversized request after %s (input-limit-catch22)', async recovery => {
  let now = Date.now();
  const path = await mkdtemp(join(tmpdir(), 'grunt-input-limit-'));
  const newModel = 'deepseek/deepseek-v4.1-flash-free';
  const adapter = { ...historicalAdapter('orcarouter'), model: recovery === 'repin' ? 'hy4-preview' : newModel };
  let currentRegistry = admitListed({ ...legacyKiloRegistry, adapters: [adapter] });
  const orca = fake(adapter.id);
  const pools: Sources[] = [], stores: RoutingHistory[] = [];
  const start = async () => {
    const pool = new Sources([orca], { registry: () => currentRegistry, now: () => now });
    const store = await RoutingHistory.open(path);
    pools.push(pool); stores.push(store);
    await pool.setRoutingHistory(store);
    return createLocalApp(pool);
  };
  try {
    let app = await start();
    const send = (model: string) => app.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'abc'.repeat(100) }] })
    });
    const ceiling = async () => (await (await app.request('http://127.0.0.1:8788/v1/status')).json()).sources[0].inputCeiling;
    vi.mocked(orca.complete).mockRejectedValueOnce(requestRefusal('Rejected input size', 'request_context'));
    expect((await send(orca.id)).ok).toBe(false);
    expect(await ceiling()).toMatchObject({ source: 'learned' });
    expect((await send('grunt')).ok).toBe(false);
    expect(orca.complete).toHaveBeenCalledOnce();

    let liveCeiling;
    if (recovery === 'repin') {
      currentRegistry = admitListed({ ...currentRegistry, adapters: [{ ...adapter, model: newModel }] });
      liveCeiling = await ceiling();
      app = await start();
    } else {
      now += ROUTING_HISTORY_TTL_MS;
      expect(await ceiling()).toMatchObject({ source: 'learned' });
      expect((await send('grunt')).ok).toBe(false);
      expect(orca.complete).toHaveBeenCalledOnce();
      now++;
    }
    const advertisedCeiling = await ceiling();
    const recovered = await send('grunt');
    expect(recovered.status, await recovered.text()).toBe(200);
    expect(recovered.headers.get('X-Grunt-Source')).toBe('orcarouter');
    if (recovery === 'repin') expect(liveCeiling).toEqual({ source: 'unknown' });
    expect(advertisedCeiling).toEqual({ source: 'unknown' });
    expect(orca.complete).toHaveBeenCalledTimes(2);
  } finally {
    await Promise.all(pools.map(pool => pool.close()));
    await Promise.all(stores.map(store => store.close()));
    await rm(path, { recursive: true, force: true });
  }
});

it.each(['rotation membership', 'local override'] as const)('resets a learned ceiling when %s changes', async change => {
  const opencode = fake('opencode');
  const adapter = registry.adapters.find(item => item.id === opencode.id)!;
  const models = ['deepseek-v4.1-flash-free', 'big-pickle'];
  const rotation = (models: string[]) => ({ ...registry, adapters: [{ ...adapter, models }] });
  let currentRegistry = rotation(models);
  let override = change === 'local override' ? models[0] : undefined;
  const pool = new Sources([opencode], { registry: () => currentRegistry }, undefined, undefined, () => override);
  try {
    vi.mocked(opencode.complete).mockRejectedValueOnce(requestRefusal('Rejected input size', 'request_context'));
    await expect(pool.complete({ ...request, model: opencode.id }, AbortSignal.timeout(1000))).rejects.toThrow();
    const ceiling = pool.status().sources[0].inputCeiling;
    expect(ceiling).toMatchObject({ source: 'learned' });
    currentRegistry = rotation([...models].reverse());
    expect(pool.status().sources[0].inputCeiling).toEqual(ceiling);
    if (change === 'rotation membership') currentRegistry = rotation(models.slice(0, 1));
    else override = models[1];
    expect(pool.status().sources[0].inputCeiling).toEqual({ source: 'unknown' });
  } finally { await pool.close(); }
});

it('clears the status ceiling after repinning a named trial route (input-limit-trial-repin)', async () => {
  const originalModel = 'orca-trial-original', newModel = 'orca-trial-repin';
  const adapter = historicalAdapter('orcarouter');
  const pinned = (model: string) => ({ ...legacyKiloRegistry, adapters: [{ ...adapter, model }] });
  let currentRegistry = pinned(originalModel);
  const orca = fake(adapter.id);
  const pool = new Sources([orca], { registry: () => currentRegistry });
  const app = createLocalApp(pool);
  const status = async () => (await (await app.request('http://127.0.0.1:8788/v1/status')).json()).sources[0];
  try {
    expect(modelEvaluations(adapter.id, currentRegistry)).toMatchObject([{ model: originalModel, evaluation: { score: 0 } }]);
    vi.mocked(orca.complete).mockRejectedValueOnce(requestRefusal('Rejected input size', 'request_context'));
    const refusal = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: adapter.id, messages: request.messages })
    });
    expect(refusal.status).toBe(400);
    expect(orca.complete).toHaveBeenCalledOnce();
    expect(await status()).toMatchObject({ inputCeiling: { source: 'learned' }, routable: false });
    currentRegistry = pinned(newModel);
    expect(modelEvaluations(adapter.id, currentRegistry)).toMatchObject([{ model: newModel, evaluation: { score: 0 } }]);
    expect(await status()).toMatchObject({ model: newModel, inputCeiling: { source: 'unknown' }, routable: false });
  } finally { await pool.close(); }
});

it('dispatches a formerly oversized request to the remaining admitted rotation model (input-limit-admission-change)', async () => {
  const models = ['deepseek-v4.1-flash-free', 'big-pickle'];
  const adapter = { ...registry.adapters.find(item => item.id === 'opencode')!, models };
  const rotation = admitListed({ ...registry, adapters: [adapter] });
  const complete = vi.fn<Source['complete']>(async () => {
    const eligible = admittedModels(adapter, rotation);
    expect(eligible).toEqual(['big-pickle']);
    return { text: 'Remaining model answered', servedModel: 'big-pickle' };
  }).mockRejectedValueOnce(requestRefusal('Rejected input size', 'request_context'));
  const pool = new Sources([{ ...fake(adapter.id), complete }], { registry: () => rotation });
  const app = createLocalApp(pool);
  const send = () => app.request('http://127.0.0.1:8788/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(request)
  });
  try {
    const refusal = await send();
    expect(refusal.status).toBe(400);
    const skipped = await send();
    expect(skipped.status).toBe(400);
    expect(complete).toHaveBeenCalledOnce();
    noteServedContext(adapter.id, 'deepseek-v4.1-flash-free', 32_000);
    const recovered = await send();
    expect(recovered.status, await recovered.text()).toBe(200);
    expect(recovered.headers.get('X-Grunt-Source')).toBe('opencode');
    expect(recovered.headers.get('X-Grunt-Model')).toBe('big-pickle');
    expect(complete).toHaveBeenCalledTimes(2);
  } finally {
    forgetServedContexts();
    await pool.close();
  }
});

it.each<Completion>([
  { text: 'Partial answer', finishReason: 'length' },
  { text: '', finishReason: 'length', calls: [{ id: 'call_read', type: 'function', function: { name: 'read', arguments: '{}' } }] }
])('rejects an empty truncation and accepts a usable one ($text, $calls)', async reply => {
  const complete = vi.fn<Source['complete']>()
    .mockResolvedValueOnce({ text: '  \n', reasoning: 'Private reasoning', finishReason: 'length' })
    .mockResolvedValueOnce(reply);
  const source = { ...fake('zro'), complete };
  const status = new SourceStatus([source.id]);
  const input = reply.calls?.length ? { ...request, expectedFunctionCall: { name: 'read' } } : request;
  await expect(status.complete(source, input, AbortSignal.timeout(1000))).rejects.toMatchObject({
    code: 'upstream', diagnostics: { failureReason: 'length', httpStatus: 200 }
  });
  await expect(status.complete(source, input, AbortSignal.timeout(1000))).resolves.toEqual(reply);
});

it('returns an empty length stop to Pi when context clamping leaves one output token', async () => {
  const source: Source = { ...fake('opencode'), supportsFunctionTools: true,
    complete: async () => ({ text: '', finishReason: 'length', inputTokens: 62_590, outputTokens: 1 }) };
  const pool = new Sources([source], { registry: () => registry });
  const app = createLocalApp(pool);
  try {
    const response = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Grunt-Session-Id': 'pi-near-context-limit' },
      body: JSON.stringify({ model: 'grunt', messages: [{ role: 'user', content: 'Continue the coding task.' }],
        tools: [{ type: 'function', function: { name: 'read', parameters: { type: 'object' } } }],
        max_completion_tokens: 1, stream: true })
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('"finish_reason":"length"');
  } finally { await pool.close(); }
});

it('does not reward Thompson Sampling or clear routing holds on a length-truncated reply while preserving reply and anomaly reporting', async () => {
  let now = 10_000;
  const feedback = vi.fn();
  const complete = vi.fn<Source['complete']>()
    .mockResolvedValueOnce({ text: 'Partial summary', finishReason: 'length' })
    .mockResolvedValueOnce({ text: 'Complete summary', finishReason: 'stop' });
  const source = { ...fake('zro'), complete };
  const status = new SourceStatus([source.id], () => now);
  status.setFeedback(feedback);
  await status.failureBackoff('zro', new SourceError('refused', 'temporary refusal'), 10, false);
  now += 11_000;

  expect(status.localEvidence('zro').wins).toBe(0);
  await expect(status.complete(source, request, AbortSignal.timeout(1000))).resolves.toEqual({ text: 'Partial summary', finishReason: 'length' });
  expect(feedback).toHaveBeenLastCalledWith('zro', 'ok', expect.any(Number), false, expect.any(Number), undefined, false, true);
  expect(status.localEvidence('zro').wins).toBe(0);
  expect(status.routingBackoff('zro')).toBeDefined();

  now += 1_000;
  await expect(status.complete(source, request, AbortSignal.timeout(1000))).resolves.toEqual({ text: 'Complete summary', finishReason: 'stop' });
  expect(feedback).toHaveBeenLastCalledWith('zro', 'ok', expect.any(Number), false, expect.any(Number), undefined, false, false);
  expect(status.localEvidence('zro').wins).toBeGreaterThan(0);
  expect(status.routingBackoff('zro')).toBeUndefined();
});

it('serves a cached status without probes, inference, private content, or mutable snapshot references', async () => {
  const source = fake('kilo'), sources = new Sources([source], { registry: () => registry }, new Set(['apinex']));
  const app = createLocalApp(sources);
  for (let i = 0; i < 4; i++) {
    const result = await app.request('http://127.0.0.1:8788/v1/status');
    expect(result.status).toBe(200);
    expect(result.headers.get('cache-control')).toBe('no-store');
    expect((await result.json()).sources).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'kilo', state: 'unknown', modelKind: 'registry' }),
      expect.objectContaining({ id: 'apinex', state: 'disabled' })
    ]));
  }
  expect(source.available).not.toHaveBeenCalled(); expect(source.healthCheck).not.toHaveBeenCalled(); expect(source.complete).not.toHaveBeenCalled();
  const snapshot = sources.status(); snapshot.sources[0]!.state = 'error';
  expect(sources.status().sources[0]!.state).toBe('unknown');
});

it('keeps the existing host and origin protections on cached status', async () => {
  const source = fake('kilo'), app = createLocalApp(new Sources([source]));
  expect((await app.request('http://attacker.invalid:8788/v1/status')).status).toBe(403);
  expect((await app.request('http://127.0.0.1:8788/v1/status', { headers: { origin: 'https://attacker.invalid' } })).status).toBe(403);
  expect(source.available).not.toHaveBeenCalled();
});

it('keeps a streamed tool request’s 429 message to its first sentence', async () => {
  const ids = ['beatapi', 'perch', 'mistral-vibe', 'numes', 'opencode'];
  const adapters = ids.map(id => legacyKiloRegistry.adapters.find(adapter => adapter.id === id)!);
  const [beatapi, perch, vibe, numes, opencode] = ids.map(id => ({ ...fake(id), supportsFunctionTools: id !== 'opencode' })) as [Source, Source, Source, Source, Source];
  vi.mocked(beatapi.available).mockResolvedValue(false);
  vi.mocked(perch.available).mockResolvedValue(false);
  vi.mocked(vibe.complete).mockRejectedValue(new SourceError('refused', 'private refusal detail'));
  vi.mocked(numes.complete).mockRejectedValue(new SourceError('quota', 'private quota detail', 45));
  const sources = new Sources([beatapi, perch, vibe, numes, opencode], { registry: () => ({ ...legacyKiloRegistry, adapters }) });
  sources.setSetupFailure('beatapi', 'browser could not continue; private browser detail');
  sources.setSetupFailure('perch', 'startup isolation check failed');
  const app = createLocalApp(sources);
  try {
    const response = await app.request('http://127.0.0.1:8788/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'grunt', stream: true, messages: request.messages,
        tools: [{ type: 'function', function: { name: 'probe', parameters: { type: 'object', properties: {} } } }] }) });
    expect(response.status).toBe(429);
    const { error } = await response.json();
    expect(error.message).toBe(NO_TOOL_SOURCE);
  } finally { await sources.close(); }
});

it('probes a route again right after its background signup succeeds', async () => {
  const source = fake('pollinations');
  vi.mocked(source.available).mockResolvedValue(false);
  const now = 1000;
  const sources = new Sources([source], { registry: () => legacyKiloRegistry, now: () => now });
  try {
    expect(await sources.available(source)).toBe(false);
    vi.mocked(source.available).mockResolvedValue(true);
    // Within the negative window the stale probe still answers...
    expect(await sources.available(source)).toBe(false);
    // ...until the signup that opened the route settles.
    sources.setSetupFailure('pollinations', undefined);
    expect(await sources.available(source)).toBe(true);
  } finally { await sources.close(); }
});

it('shows failed background setup in owner status and clears it when the route becomes available', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-setup-status-'));
  const source = fake('beatapi');
  vi.mocked(source.available).mockResolvedValue(false);
  let now = 1000;
  const sources = new Sources([source], { registry: () => legacyKiloRegistry, now: () => now });
  await sources.available(source);
  const recovery = new SourceRecovery({ directory, candidates: async () => ['beatapi'], open: async () => 0,
    setup: async options => {
      await options.onAttemptResult?.({ id: 'beatapi', status: 'failed', reused: false, stage: 'acquire', reason: 'provider refused; private browser detail' });
      return { unavailable: ['beatapi'] };
    },
    settled: (id, reason) => sources.setSetupFailure(id, reason),
    notify: () => {} });
  try {
    // BeatAPI needs the existing grouped consent to be eligible for recovery.
    await recordDataSharingConsent(directory, ['beatapi']);
    recovery.trigger();
    const app = createLocalApp(sources);
    await vi.waitFor(async () => {
      const response = await app.request('http://127.0.0.1:8788/v1/status');
      const body = await response.json();
      expect(body.sources[0].detail).toContain('setup incomplete: provider refused access; check provider access and rerun usegrunt setup');
      expect(body.sources[0].detail).not.toContain('private');
    });
    now += 31000;
    vi.mocked(source.available).mockResolvedValue(true);
    await sources.available(source);
    expect(sources.status().sources[0]).toMatchObject({ state: 'available', detail: expect.not.stringContaining('setup incomplete') });
  } finally {
    await recovery.close();
    await sources.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('distinguishes availability from a verified reply and tracks concurrent activity without storing text', async () => {
  let now = 1000;
  const source = fake('kilo'), sources = new Sources([source], { registry: () => registry, now: () => now });
  await sources.models();
  expect(sources.status().sources[0]).toMatchObject({ state: 'available', active: 0 });
  let resolve!: (value: Completion) => void;
  vi.mocked(source.complete).mockImplementation(() => new Promise<Completion>(done => { resolve = done; }));
  const running = sources.complete(request, new AbortController().signal);
  await vi.waitFor(() => expect(source.complete).toHaveBeenCalledOnce());
  expect(sources.status()).toMatchObject({ activeRequests: 1, sources: [{ state: 'answering', active: 1 }] });
  now = 1750; resolve({ text: 'synthetic-secret-output' }); await running;
  expect(sources.status()).toMatchObject({ activeRequests: 0, sources: [{ state: 'ready', active: 0, lastReplyMs: 750, lastSuccessAt: 1750 }] });
  expect(JSON.stringify(sources.status())).not.toMatch(/private prompt|synthetic-secret-output|\/tmp/);
});

it('counts simultaneous calls independently and does not clear the answering state until the last finishes', async () => {
  const source = fake('custom'), sources = new Sources([source]);
  const resolve: ((value: Completion) => void)[] = [];
  vi.mocked(source.complete).mockImplementation(() => new Promise<Completion>(done => { resolve.push(done); }));
  const first = sources.complete(request, new AbortController().signal), second = sources.complete(request, new AbortController().signal);
  await vi.waitFor(() => expect(source.complete).toHaveBeenCalledTimes(2));
  expect(sources.status()).toMatchObject({ activeRequests: 2, sources: [{ active: 2, state: 'answering' }] });
  resolve[0]!({ text: 'one' }); await first;
  expect(sources.status()).toMatchObject({ activeRequests: 1, sources: [{ active: 1, state: 'answering' }] });
  resolve[1]!({ text: 'two' }); await second;
  expect(sources.status()).toMatchObject({ activeRequests: 0, sources: [{ active: 0, state: 'ready' }] });
});

it('reflects failover cooldown, sanitizes raw errors, and reports expiry without issuing a probe', async () => {
  let now = 1000;
  const a = fake('opencode'), b = fake('kilo'), sources = new Sources([a, b], { registry: () => registry, random: () => 0, now: () => now });
  vi.mocked(a.complete).mockRejectedValue(new SourceError('quota', 'synthetic-secret-error https://private.invalid', 120, 'synthetic-secret-output'));
  await sources.complete(request, new AbortController().signal);
  expect(sources.status().sources).toEqual([
    expect.objectContaining({ id: 'opencode', state: 'limited', errorCode: 'quota', retryAt: 121000, active: 0, model: 'Free model rotation' }),
    expect.objectContaining({ id: 'kilo', state: 'ready', active: 0 })
  ]);
  const calls = vi.mocked(a.available).mock.calls.length;
  expect(JSON.stringify(sources.status())).not.toMatch(/synthetic-secret|private.invalid|private prompt|\/tmp|Infinity/);
  now = 121001;
  expect(sources.status().sources[0]).toMatchObject({ state: 'available' });
  expect(sources.status().sources[0]).not.toHaveProperty('retryAt');
  expect(a.available).toHaveBeenCalledTimes(calls);
});

it('shows login barriers without serializing Infinity and clears them only with existing recovery paths', async () => {
  const a = fake('opencode'), b = fake('kilo'), sources = new Sources([a, b], { registry: () => registry, random: () => 0 });
  vi.mocked(a.complete).mockRejectedValue(new SourceError('logged_out', 'synthetic credential'));
  await sources.complete(request, new AbortController().signal);
  expect(sources.status().sources[0]).toMatchObject({ state: 'unavailable', errorCode: 'logged_out' });
  expect(sources.status().sources[0]).not.toHaveProperty('retryAt');
  sources.healthy('opencode');
  expect(sources.status().sources[0]).toMatchObject({ state: 'available' });
  expect(sources.status().sources[0]).not.toHaveProperty('errorCode');
});

it('keeps a route eligible when the provider did not report a reset time', async () => {
  const now = 1000;
  const a = fake('opencode'), b = fake('kilo'), sources = new Sources([a, b], { registry: () => registry, random: () => 0, now: () => now });
  vi.mocked(a.complete).mockRejectedValue(new SourceError('quota', 'synthetic quota'));
  await sources.complete(request, new AbortController().signal);
  expect(sources.dispatchEligible('opencode')).toBe(true);
  expect(sources.status().sources[0]).not.toHaveProperty('retryAt');
});

it('renders setup gates and retired or removed sources without touching native clients', () => {
  let current = registry;
  const a = fake('opencode'), b = fake('kilo'), sources = new Sources([a, b], { registry: () => current }, new Set(['clixad', 'apinex']));
  sources.pending.add('opencode'); sources.pending.add('kilo'); sources.verifying.add('kilo');
  expect(sources.status().sources).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: 'opencode', state: 'connecting' }), expect.objectContaining({ id: 'kilo', state: 'verifying' }),
    expect.objectContaining({ id: 'clixad', state: 'disabled' }), expect.objectContaining({ id: 'apinex', state: 'disabled' })
  ]));
  current = { ...registry, adapters: [registry.adapters[1]!] };
  expect(sources.status().sources[0]).toMatchObject({ state: 'disabled' });
  expect(a.available).not.toHaveBeenCalled(); expect(b.available).not.toHaveBeenCalled();
});

it('does not let a cancelled call erase a successful observation or become an error', async () => {
  const source = fake('custom'), sources = new Sources([source]);
  await sources.complete(request, new AbortController().signal);
  const controller = new AbortController();
  vi.mocked(source.complete).mockImplementation(async () => { controller.abort(); throw new SourceError('cancelled', 'synthetic cancellation'); });
  await expect(sources.complete(request, controller.signal)).rejects.toThrow();
  expect(sources.status().sources[0]).toMatchObject({ state: 'ready', active: 0 });
  expect(sources.status().sources[0]).not.toHaveProperty('errorCode');
});

it('marks a previously ready source unavailable when a later availability probe rejects', async () => {
  const source = fake('custom'), sources = new Sources([source]);
  await sources.complete(request, new AbortController().signal);
  expect(sources.status().sources[0]).toMatchObject({ state: 'ready' });
  vi.mocked(source.available).mockRejectedValue(new Error('synthetic-private-probe-error'));
  await expect(sources.models()).rejects.toThrow('synthetic-private-probe-error');
  expect(sources.status().sources[0]).toMatchObject({ state: 'unavailable', active: 0 });
  expect(JSON.stringify(sources.status())).not.toContain('synthetic-private-probe-error');
});

it.each(['reject', 'false'] as const)('ignores a stale availability %s after a newer successful reply', async outcome => {
  const source = fake('custom'), sources = new Sources([source]);
  let finish!: () => void;
  vi.mocked(source.available).mockImplementation(() => new Promise<boolean>((resolve, reject) => {
    finish = () => outcome === 'reject' ? reject(new Error('synthetic old probe')) : resolve(false);
  }));
  const probe = sources.models();
  // Observe both outcomes immediately so the rejected probe cannot become an
  // unhandled rejection while the independent successful request finishes.
  const settled = probe.then(() => undefined, () => undefined);
  await sources.complete(request, new AbortController().signal);
  finish(); await settled;
  expect(sources.status().sources[0]).toMatchObject({ state: 'ready', active: 0 });
});

it('keeps an active setup probe verifying until its successful reply is admitted', async () => {
  const source = fake('kilo'), sources = new Sources([source], { registry: () => registry });
  let finish!: (value: Completion) => void;
  vi.mocked(source.complete).mockImplementation(() => new Promise<Completion>(resolve => { finish = resolve; }));
  sources.pending.add('kilo'); sources.verifying.add('kilo');
  const checking = sources.complete({ ...request, model: 'kilo' }, new AbortController().signal);
  expect(sources.status()).toMatchObject({ activeRequests: 1, sources: [{ state: 'verifying', active: 1 }] });
  expect(sources.status().sources[0]).not.toHaveProperty('lastSuccessAt');
  finish({ text: 'verified setup reply' }); await checking;
  expect(sources.status().sources[0]).toMatchObject({ state: 'verifying', active: 0, lastSuccessAt: expect.any(Number) });
  sources.pending.delete('kilo'); sources.verifying.delete('kilo');
  expect(sources.status().sources[0]).toMatchObject({ state: 'ready', active: 0 });
});

it.each([...OWNER_ACTION_REASONS])('surfaces %s as approval in GET /v1/status (w5-1)', async reason => {
  const source = fake('darus');
  vi.mocked(source.available).mockResolvedValue(false);
  const sources = new Sources([source], { registry: () => legacyKiloRegistry });
  try {
    await sources.available(source);
    const app = createLocalApp(sources);
    sources.setSetupFailure('darus', `${setupFailureReason(new Error(reason))}; private browser detail`);
    const response = await app.request('http://127.0.0.1:8788/v1/status');
    const row = parseStatus(await response.json()).sources.find(item => item.id === 'darus')!;
    expect(row.state).toBe('approval');
    expect(row.detail).toContain(reason === 'Squire sign-in required' ? 'npx usegrunt setup' : 'usegrunt add darus');
    expect(row.detail).not.toContain('private browser detail');
    sources.healthy('darus');
    expect(sources.status().sources.find(item => item.id === 'darus')?.state).toBe('available');
  } finally { await sources.close(); }
});

it('surfaces Squire unavailable as approval while keeping browser hiccups and retired routes unavailable', async () => {
  const zro = fake('zro');
  const beatapi = fake('beatapi');
  vi.mocked(zro.available).mockResolvedValue(false);
  vi.mocked(beatapi.available).mockResolvedValue(false);
  const sources = new Sources([zro, beatapi], { registry: () => legacyKiloRegistry });
  try {
    await sources.available(zro);
    await sources.available(beatapi);
    sources.setSetupFailure('zro', 'Squire unavailable; private detail');
    sources.setSetupFailure('beatapi', 'browser could not continue; private detail');
    const app = createLocalApp(sources);
    const snap = parseStatus(await (await app.request('http://127.0.0.1:8788/v1/status')).json());
    const zroRow = snap.sources.find(item => item.id === 'zro')!;
    const beatapiRow = snap.sources.find(item => item.id === 'beatapi')!;
    expect(zroRow.state).toBe('approval');
    expect(zroRow.detail).toContain('npx usegrunt setup');
    expect(zroRow.detail).not.toContain('private detail');
    expect(beatapiRow.state).toBe('unavailable');
    expect(beatapiRow.detail).not.toContain('private detail');

    sources.healthy('zro');
    expect(sources.status().sources.find(item => item.id === 'zro')?.state).toBe('available');
  } finally { await sources.close(); }

  const retiredStatus = new SourceStatus(['zro']);
  retiredStatus.setSetupFailure('zro', 'Squire unavailable');
  const retiredSnap = retiredStatus.snapshot({
    ids: ['zro'],
    disabled: new Set(),
    pending: new Set(),
    verifying: new Set(),
    preparing: new Set(),
    retired: id => id === 'zro'
  });
  expect(retiredSnap.sources[0]?.state).toBe('unavailable');
});

it('computes toolRoutable, toolRetryAt, maxInputTokens, and maxRequestBytes accurately on /v1/status', async () => {
  let now = 10_000;
  let releaseActive!: () => void;
  const zro: Source = {
    ...fake('zro'),
    supportsFunctionTools: true,
    maxInputTokens: 128000,
    maxRequestBytes: 512000,
    complete: vi.fn(async () => new Promise<Completion>(resolve => { releaseActive = () => resolve({ text: 'text ok' }); }))
  };
  const limited: Source = { ...fake('numes'), supportsFunctionTools: true, maxInputTokens: 28000 };
  const mcp: Source = { ...fake('mistral-vibe'), supportsFunctionTools: true };
  const native: Source = { ...fake('beatapi'), supportsFunctionTools: true };
  const publicOnly: Source = { ...fake('freepi'), supportsFunctionTools: true, acceptsRequest: req => req.publicContext === true };
  const noTools: Source = { ...fake('opencode'), supportsFunctionTools: false };
  const routes = [zro, limited, mcp, native, publicOnly, noTools];
  const adapters = routes.map(source => legacyKiloRegistry.adapters.find(adapter => adapter.id === source.id)!);
  const sources = new Sources(routes, {
    registry: () => ({ ...legacyKiloRegistry, adapters }),
    now: () => now
  });
  const app = createLocalApp(sources);
  try {
    for (const s of routes) await sources.available(s);
    const initial = await (await app.request('http://127.0.0.1:8788/v1/status')).json() as { pool: Record<string, unknown>; sources: Record<string, unknown>[] };
    const byId = (rows: Record<string, unknown>[], id: string) => rows.find(row => row.id === id);

    expect(initial.pool).toMatchObject({
      readyCount: 6,
      toolReadyCount: 4,
      detail: '6 routes ready (4 coding/tool-ready, 2 non-tool fallback).'
    });
    expect(parseStatus(initial).pool).toMatchObject({ readyCount: 6, toolReadyCount: 4 });

    expect(byId(initial.sources, 'zro')).toMatchObject({
      routable: true, toolRoutable: true, supportsFunctionTools: true, maxInputTokens: 128000, maxRequestBytes: 512000
    });
    expect(byId(initial.sources, 'numes')).toMatchObject({
      routable: true, toolRoutable: true, supportsFunctionTools: true, maxInputTokens: 28000
    });
    expect(byId(initial.sources, 'mistral-vibe')).toMatchObject({
      routable: true, toolRoutable: true, supportsFunctionTools: true
    });
    expect(byId(initial.sources, 'beatapi')).toMatchObject({
      routable: true, toolRoutable: true, supportsFunctionTools: true
    });
    expect(byId(initial.sources, 'freepi')).toMatchObject({
      routable: true, toolRoutable: false, acceptsPrivateContext: false
    });
    expect(byId(initial.sources, 'opencode')).toMatchObject({
      routable: true, toolRoutable: false, supportsFunctionTools: false
    });

    // Trigger a toolHold on zro via response_tools bad sample (30s tool-only cooldown), then start an active plain-text call
    // so row.state stays 'answering' (routable: true, retryAt: undefined) while toolRoutable is false and toolRetryAt is exposed.
    vi.mocked(zro.complete).mockRejectedValueOnce(new SourceError('upstream', 'bad tool call', undefined, undefined, { httpStatus: 200, failureReason: 'response_tools' }));
    await expect(sources.complete({
      ...request,
      model: 'zro',
      tools: [{ type: 'function', function: { name: 'read', parameters: { type: 'object' } } }]
    }, AbortSignal.timeout(1000))).rejects.toThrow();

    const cooled = await (await app.request('http://127.0.0.1:8788/v1/status')).json() as { sources: Record<string, unknown>[] };
    expect(byId(cooled.sources, 'zro')).toMatchObject({ routable: false, toolRoutable: false, retryAt: now + 30_000 });

    const inFlightText = sources.complete({ ...request, model: 'zro', tools: [] }, AbortSignal.timeout(1000));
    await vi.waitFor(() => expect(releaseActive).toBeTypeOf('function'));
    const answering = await (await app.request('http://127.0.0.1:8788/v1/status')).json() as { sources: Record<string, unknown>[] };
    expect(byId(answering.sources, 'zro')).toMatchObject({
      state: 'answering',
      routable: true,
      toolRoutable: false,
      toolRetryAt: now + 30_000
    });
    expect(byId(answering.sources, 'zro')).not.toHaveProperty('retryAt');
    releaseActive();
    await inFlightText;

    // After the toolHold expires, toolRoutable flips back to true.
    now += 31_000;
    const recovered = await (await app.request('http://127.0.0.1:8788/v1/status')).json() as { sources: Record<string, unknown>[] };
    expect(byId(recovered.sources, 'zro')).toMatchObject({ routable: true, toolRoutable: true });
    expect(byId(recovered.sources, 'zro')).not.toHaveProperty('toolRetryAt');
  } finally { await sources.close(); }
});

it('marks vanilla-blocked routes non-routable in status and readyCount while keeping named requests available', async () => {
  const kenariOnly = { ...legacyKiloRegistry, retired: [], adapters: [{ ...historicalAdapter('kenari'), model: 'kenari-fixture-auto' }] };

  const vanillaSource = { ...fake('kenari'), supportsFunctionTools: true };
  const vanillaPool = new Sources([vanillaSource], { registry: () => kenariOnly });
  const vanillaApp = createLocalApp(vanillaPool);
  try {
    expect(await vanillaPool.available(vanillaSource)).toBe(true);
    expect(vanillaPool.readyRoute('kenari')).toBe(false);
    expect(vanillaPool.dispatchEligible('kenari', request)).toBe(false);
    expect(vanillaPool.dispatchEligible('kenari', { ...request, model: 'kenari' })).toBe(true);

    const status = await (await vanillaApp.request('http://127.0.0.1:8788/v1/status')).json() as {
      pool: { readyCount: number; toolReadyCount: number };
      sources: Record<string, unknown>[];
    };
    expect(status.pool.readyCount).toBe(0);
    expect(status.pool.toolReadyCount).toBe(0);
    expect(status.sources[0]).toMatchObject({
      id: 'kenari',
      routable: false,
      toolRoutable: false,
      admission: { score: 0, reason: expect.stringContaining('skipped in automatic routing') }
    });

    // Named request still works through the HTTP API.
    const named = await vanillaApp.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'kenari', messages: [{ role: 'user', content: 'hi' }] })
    });
    expect(named.status).toBe(200);
    expect(named.headers.get('X-Grunt-Source')).toBe('kenari');
  } finally { await vanillaPool.close(); }

  const scoredKenari = admitListed(kenariOnly);
  const scoredSource = { ...fake('kenari'), supportsFunctionTools: true };
  const scoredPool = new Sources([scoredSource], { registry: () => scoredKenari });
  const scoredApp = createLocalApp(scoredPool);
  try {
    expect(await scoredPool.available(scoredSource)).toBe(true);
    expect(scoredPool.readyRoute('kenari')).toBe(true);
    const status = await (await scoredApp.request('http://127.0.0.1:8788/v1/status')).json() as {
      pool: { readyCount: number; toolReadyCount: number };
      sources: Record<string, unknown>[];
    };
    expect(status.pool.readyCount).toBe(1);
    expect(status.pool.toolReadyCount).toBe(1);
    expect(status.sources[0]).toMatchObject({ id: 'kenari', routable: true, toolRoutable: true });
  } finally { await scoredPool.close(); }
});

it('shares stalled availability across routed requests, /v1/models, and reserve counts while keeping maintenance proof checks isolated and completion authorization fresh', async () => {
  let releaseAvailability!: (available: boolean) => void;
  let releaseProof!: (reply: Completion) => void;
  const kilo: Source = {
    id: 'kilo',
    supportsFunctionTools: true,
    available: vi.fn<Source['available']>(async () => true).mockImplementationOnce(() => new Promise<boolean>(resolve => { releaseAvailability = resolve; })),
    complete: vi.fn<Source['complete']>(async () => ({ text: 'routed reply' })).mockImplementationOnce(() => new Promise<Completion>(resolve => { releaseProof = resolve; }))
  };
  const kiloOnly = admitListed({ ...legacyKiloRegistry, adapters: [legacyKiloRegistry.adapters.find(a => a.id === 'kilo')!] });
  const sources = new Sources([kilo], { registry: () => kiloOnly });
  const app = createLocalApp(sources);
  try {
    const routed = app.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'grunt', messages: [{ role: 'user', content: 'hello' }] })
    });
    await vi.waitFor(() => expect(kilo.available).toHaveBeenCalledOnce());

    const models = app.request('http://127.0.0.1:8788/v1/models').then(res => res.json() as Promise<{ data: { id: string }[] }>);
    const reserve = sources.available(kilo);
    const maintenanceFirst = sources.check('kilo', new AbortController().signal);
    await vi.waitFor(() => expect(kilo.complete).toHaveBeenCalledOnce());
    const maintenanceConcurrent = await sources.check('kilo', new AbortController().signal);
    expect(maintenanceConcurrent).toEqual({ outcome: 'deferred', code: 'busy' });
    expect(kilo.available).toHaveBeenCalledOnce();
    expect(kilo.complete).toHaveBeenCalledOnce();

    releaseProof({ text: 'maintenance proof' });
    expect(await maintenanceFirst).toMatchObject({ outcome: 'passed', evidence: 'reply' });

    vi.mocked(kilo.complete).mockResolvedValueOnce({ text: 'routed reply' });
    releaseAvailability(true);
    expect((await models).data.map(entry => entry.id)).toEqual(['grunt', 'kilo']);
    expect(await reserve).toBe(true);
    expect((await routed).status).toBe(200);
    expect(kilo.available).toHaveBeenCalledOnce();

    // Positive metadata still never bypasses fresh completion-time authorization.
    expect(await sources.available(kilo)).toBe(true);
    vi.mocked(kilo.complete).mockRejectedValueOnce(new SourceError('refused', 'consent revoked'));
    const refused = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'kilo', messages: [{ role: 'user', content: 'hello again' }] })
    });
    expect(refused.status).toBe(424);
    await expect(refused.json()).resolves.toMatchObject({ error: { code: 'refused' } });
  } finally { await sources.close(); }
});

it.each(['models_timeout', 'cancelled_reserve'] as const)(
  'keeps an unsettled %s read in-slot without blocking a healthy route on completion',
  async mode => {
    let releaseAvailability!: (available: boolean) => void;
    const kilo: Source = {
      id: 'kilo',
      supportsFunctionTools: true,
      availabilityTimeoutMs: mode === 'models_timeout' ? 15 : 5000,
      available: vi.fn<Source['available']>(() => new Promise<boolean>(resolve => { releaseAvailability = resolve; })),
      complete: vi.fn<Source['complete']>(async () => ({ text: 'healthy answer' }))
    };
    const kiloOnly = admitListed({ ...legacyKiloRegistry, adapters: [legacyKiloRegistry.adapters.find(a => a.id === 'kilo')!] });
    const sources = new Sources([kilo], { registry: () => kiloOnly });
    const app = createLocalApp(sources);
    try {
      if (mode === 'models_timeout') {
        const models = await app.request('http://127.0.0.1:8788/v1/models');
        expect(models.status).toBe(200);
        expect((await models.json() as { data: { id: string }[] }).data.map(entry => entry.id)).toEqual(['grunt']);
      } else {
        const caller = new AbortController();
        const reserve = sources.available(kilo, caller.signal);
        await vi.waitFor(() => expect(kilo.available).toHaveBeenCalledOnce());
        caller.abort(new Error('reserve cancelled'));
        await expect(reserve).rejects.toThrow('reserve cancelled');
      }

      const reply = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'grunt', messages: [{ role: 'user', content: 'route through completion guards' }] })
      });
      expect(reply.status).toBe(200);
      expect(kilo.available).toHaveBeenCalledOnce();
      expect(kilo.complete).toHaveBeenCalledOnce();
      releaseAvailability(true);
    } finally { await sources.close(); }
  }
);

it('shares one metadata read across /v1/models, reserve counting, and metadata-only idle maintenance while preserving ObservationGuard', async () => {
  let releaseAvailability!: (available: boolean) => void;
  const kilo: Source = {
    id: 'kilo',
    metadataOnlyMaintenance: true,
    supportsFunctionTools: true,
    available: vi.fn<Source['available']>(() => new Promise<boolean>(resolve => { releaseAvailability = resolve; })),
    complete: vi.fn<Source['complete']>(async () => ({ text: 'unused' }))
  };
  const kiloOnly = admitListed({ ...legacyKiloRegistry, adapters: [legacyKiloRegistry.adapters.find(a => a.id === 'kilo')!] });
  const sources = new Sources([kilo], { registry: () => kiloOnly });
  const app = createLocalApp(sources);
  try {
    const models = app.request('http://127.0.0.1:8788/v1/models').then(res => res.json() as Promise<{ data: { id: string }[] }>);
    const reserve = sources.available(kilo);
    const maintenance = sources.check('kilo', new AbortController().signal);
    await vi.waitFor(() => expect(kilo.available).toHaveBeenCalledOnce());
    expect(kilo.complete).not.toHaveBeenCalled();

    releaseAvailability(true);
    expect((await models).data.map(entry => entry.id)).toEqual(['grunt', 'kilo']);
    expect(await reserve).toBe(true);
    expect(await maintenance).toEqual({ outcome: 'passed', evidence: 'metadata' });
    expect(kilo.available).toHaveBeenCalledOnce();

    // If a live request fails while the shared metadata-only check is in flight, ObservationGuard preserves the failure.
    let releaseLate!: (available: boolean) => void;
    vi.mocked(kilo.available).mockImplementationOnce(() => new Promise<boolean>(resolve => { releaseLate = resolve; }));
    const guardedMaintenance = sources.check('kilo', new AbortController().signal);
    await vi.waitFor(() => expect(kilo.available).toHaveBeenCalledTimes(2));
    vi.mocked(kilo.complete).mockRejectedValueOnce(new SourceError('upstream', 'live outage'));
    await expect(sources.complete({ ...request, model: 'kilo' }, new AbortController().signal)).rejects.toThrow('live outage');
    releaseLate(true);
    expect(await guardedMaintenance).toMatchObject({ outcome: 'deferred', code: 'upstream' });
    expect(sources.status().sources[0]).toMatchObject({ state: 'error', errorCode: 'upstream' });
  } finally { await sources.close(); }
});

it('cancels a waiting request with HTTP 503 instead of route exhaustion when the pool closes during stalled admission', async () => {
  const kilo: Source = {
    id: 'kilo',
    supportsFunctionTools: true,
    available: vi.fn<Source['available']>(() => new Promise<boolean>(() => {})),
    complete: vi.fn<Source['complete']>(async () => ({ text: 'should not dispatch' }))
  };
  const kiloOnly = admitListed({ ...legacyKiloRegistry, adapters: [legacyKiloRegistry.adapters.find(a => a.id === 'kilo')!] });
  const sources = new Sources([kilo], { registry: () => kiloOnly });
  const app = createLocalApp(sources);
  const waiting = app.request('http://127.0.0.1:8788/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'grunt', messages: [{ role: 'user', content: 'waiting during shutdown' }] })
  });
  await vi.waitFor(() => expect(kilo.available).toHaveBeenCalledOnce());
  await sources.close();

  const response = await waiting;
  expect(response.status).toBe(503);
  await expect(response.json()).resolves.toMatchObject({ error: { code: 'cancelled' } });
  expect(kilo.complete).not.toHaveBeenCalled();
});

it('shares one read across /v1/models, reserve counting, and metadata-only maintenance for delegating healthCheck adapters', async () => {
  let releaseAvailability!: (available: boolean) => void;
  const available = vi.fn<Source['available']>(() => new Promise<boolean>(resolve => { releaseAvailability = resolve; }));
  const delegating: Source = {
    id: 'beatapi',
    metadataOnlyMaintenance: true,
    supportsFunctionTools: true,
    available,
    healthCheck() { return this.available(); },
    complete: vi.fn<Source['complete']>(async () => ({ text: 'unused' }))
  };
  const beatapiOnly = admitListed({ ...legacyKiloRegistry, adapters: [legacyKiloRegistry.adapters.find(a => a.id === 'beatapi')!] });
  const sources = new Sources([delegating], { registry: () => beatapiOnly });
  const app = createLocalApp(sources);
  try {
    // Maintenance starts first via healthCheck() -> available(), then models() and reserve join the same flight.
    const maintenance = sources.check('beatapi', new AbortController().signal);
    await vi.waitFor(() => expect(available).toHaveBeenCalledOnce());
    const models = app.request('http://127.0.0.1:8788/v1/models').then(res => res.json() as Promise<{ data: { id: string }[] }>);
    const reserve = sources.available(delegating);
    expect(available).toHaveBeenCalledOnce();
    expect(delegating.complete).not.toHaveBeenCalled();

    releaseAvailability(true);
    expect(await maintenance).toEqual({ outcome: 'passed', evidence: 'metadata' });
    expect((await models).data.map(entry => entry.id)).toEqual(['grunt', 'beatapi']);
    expect(await reserve).toBe(true);
    expect(available).toHaveBeenCalledOnce();
  } finally { await sources.close(); }
});

it('does not let a late shared waiter overwrite newer reply readiness and emits one low-quota notification per shared read', async () => {
  let releaseStale!: (available: boolean) => void;
  const kilo: Source = {
    id: 'kilo',
    supportsFunctionTools: true,
    available: vi.fn<Source['available']>(() => new Promise<boolean>(resolve => { releaseStale = resolve; })),
    complete: vi.fn<Source['complete']>(async () => ({ text: 'fresh success' }))
  };
  const kiloOnly = admitListed({ ...legacyKiloRegistry, adapters: [legacyKiloRegistry.adapters.find(a => a.id === 'kilo')!] });
  const sources = new Sources([kilo], { registry: () => kiloOnly });
  try {
    const reserve = sources.available(kilo);
    await vi.waitFor(() => expect(kilo.available).toHaveBeenCalledOnce());

    // Succeed on a named request while the reserve read is still stalled.
    await expect(sources.complete({ ...request, model: 'kilo' }, new AbortController().signal)).resolves.toEqual({ text: 'fresh success' });
    expect(sources.status().sources[0]).toMatchObject({ state: 'ready' });

    // A late waiter joining the old flight before it settles must not overwrite the newer ready state.
    const models = sources.models();
    releaseStale(false);
    expect(await reserve).toBe(false);
    expect(await models).toEqual(['grunt']);
    expect(sources.status().sources[0]).toMatchObject({ state: 'ready' });
  } finally { await sources.close(); }

  // Three concurrent waiters sharing one positive low-quota read emit exactly one low_quota notification.
  let releaseLow!: (available: boolean) => void;
  const lowQuotaCalls: string[] = [];
  const lowSource: Source = {
    id: 'kilo',
    supportsFunctionTools: true,
    quotaObserved: () => ({ unit: 'tokens', limit: 1000, remaining: 100, observedAt: Date.now(), source: 'provider_header' }),
    available: vi.fn<Source['available']>(() => new Promise<boolean>(resolve => { releaseLow = resolve; })),
    complete: vi.fn<Source['complete']>(async () => ({ text: 'ok' }))
  };
  const lowPool = new Sources([lowSource], { registry: () => kiloOnly });
  lowPool.setDemandPressure(event => { if (event.reason === 'low_quota') lowQuotaCalls.push(event.source.id); });
  try {
    const caller = new AbortController();
    const first = lowPool.available(lowSource, caller.signal);
    const second = lowPool.models();
    const third = lowPool.available(lowSource);
    await vi.waitFor(() => expect(lowSource.available).toHaveBeenCalledOnce());
    caller.abort(new Error('first cancelled'));
    await expect(first).rejects.toThrow('first cancelled');

    releaseLow(true);
    expect(await second).toEqual(['grunt', 'kilo']);
    expect(await third).toBe(true);
    expect(lowQuotaCalls).toEqual(['kilo']);
    expect(lowSource.available).toHaveBeenCalledOnce();
  } finally { await lowPool.close(); }
});

it('preserves live upstream failures across joined maintenance, avoids busy on shared negative reads, and emits one low_quota with maintenance', async () => {
  const beatapiOnly = admitListed({ ...legacyKiloRegistry, adapters: [legacyKiloRegistry.adapters.find(a => a.id === 'beatapi')!] });

  // 1. Maintenance joining an older reserve read after a live upstream failure preserves upstream.
  let releaseReserve!: (available: boolean) => void;
  const upstreamSource: Source = {
    id: 'beatapi',
    metadataOnlyMaintenance: true,
    supportsFunctionTools: true,
    available: vi.fn<Source['available']>(() => new Promise<boolean>(resolve => { releaseReserve = resolve; })),
    complete: vi.fn<Source['complete']>(async () => { throw new SourceError('upstream', 'live failure'); })
  };
  const poolA = new Sources([upstreamSource], { registry: () => beatapiOnly });
  try {
    const reserve = poolA.available(upstreamSource);
    await vi.waitFor(() => expect(upstreamSource.available).toHaveBeenCalledOnce());
    await expect(poolA.complete({ ...request, model: 'beatapi' }, new AbortController().signal)).rejects.toThrow('live failure');
    const maint = poolA.check('beatapi', new AbortController().signal);
    releaseReserve(false);
    expect(await reserve).toBe(false);
    expect(await maint).toMatchObject({ outcome: 'deferred', code: 'upstream' });
    expect(poolA.status().sources[0]).toMatchObject({ state: 'error', errorCode: 'upstream' });
  } finally { await poolA.close(); }

  // 2. Shared negative read does not cause maintenance to treat the flight's own update as newer/busy.
  let releaseNeg!: (available: boolean) => void;
  const negSource: Source = {
    id: 'beatapi',
    metadataOnlyMaintenance: true,
    supportsFunctionTools: true,
    available: vi.fn<Source['available']>(() => new Promise<boolean>(resolve => { releaseNeg = resolve; })),
    complete: vi.fn<Source['complete']>(async () => ({ text: 'unused' }))
  };
  const poolB = new Sources([negSource], { registry: () => beatapiOnly });
  try {
    const reserve = poolB.available(negSource);
    const maint = poolB.check('beatapi', new AbortController().signal);
    await vi.waitFor(() => expect(negSource.available).toHaveBeenCalledOnce());
    releaseNeg(false);
    expect(await reserve).toBe(false);
    expect(await maint).toEqual({ outcome: 'failed', code: 'not_installed' });
  } finally { await poolB.close(); }

  // 3. Shared positive read across models(), reserve, and metadata-only maintenance emits exactly one low_quota notification.
  let releasePos!: (available: boolean) => void;
  const lowEvents: string[] = [];
  const lowSource: Source = {
    id: 'beatapi',
    metadataOnlyMaintenance: true,
    supportsFunctionTools: true,
    quotaObserved: () => ({ unit: 'tokens', limit: 1000, remaining: 100, observedAt: Date.now(), source: 'provider_header' }),
    available: vi.fn<Source['available']>(() => new Promise<boolean>(resolve => { releasePos = resolve; })),
    complete: vi.fn<Source['complete']>(async () => ({ text: 'unused' }))
  };
  const poolC = new Sources([lowSource], { registry: () => beatapiOnly });
  poolC.setDemandPressure(event => { if (event.reason === 'low_quota') lowEvents.push(event.source.id); });
  try {
    const models = poolC.models();
    const reserve = poolC.available(lowSource);
    const maint = poolC.check('beatapi', new AbortController().signal);
    await vi.waitFor(() => expect(lowSource.available).toHaveBeenCalledOnce());
    releasePos(true);
    expect(await models).toEqual(['grunt', 'beatapi']);
    expect(await reserve).toBe(true);
    expect(await maint).toEqual({ outcome: 'passed', evidence: 'metadata' });
    expect(lowEvents).toEqual(['beatapi']);
  } finally { await poolC.close(); }
});

it('preserves the maintenance deadline above 5s while letting shorter metadata callers time out independently', async () => {
  vi.useFakeTimers();
  try {
    const beatapiOnly = admitListed({ ...legacyKiloRegistry, adapters: [legacyKiloRegistry.adapters.find(a => a.id === 'beatapi')!] });
    const source: Source = {
      id: 'beatapi',
      metadataOnlyMaintenance: true,
      supportsFunctionTools: true,
      available: vi.fn<Source['available']>(() => new Promise<boolean>(resolve => {
        setTimeout(() => resolve(true), 5200);
      })),
      complete: vi.fn<Source['complete']>(async () => ({ text: 'unused' }))
    };
    const sources = new Sources([source], { registry: () => beatapiOnly });
    try {
      const maint = sources.check('beatapi', new AbortController().signal);
      const shortProbe = sources.available(source);
      const shortTimedOut = expect(shortProbe).rejects.toMatchObject({ code: 'timeout' });

      await vi.advanceTimersByTimeAsync(5001);
      await shortTimedOut;

      await vi.advanceTimersByTimeAsync(200);
      expect(await maint).toEqual({ outcome: 'passed', evidence: 'metadata' });
      expect(source.available).toHaveBeenCalledOnce();
    } finally { await sources.close(); }
  } finally { vi.useRealTimers(); }
});

it('aborts stalled /v1/models read at its original deadline despite staggered calls and recovers on a fresh probe', async () => {
  vi.useFakeTimers();
  try {
    const beatapiOnly = admitListed({ ...legacyKiloRegistry, adapters: [legacyKiloRegistry.adapters.find(a => a.id === 'beatapi')!] });
    const signals: AbortSignal[] = [];
    const source: Source = {
      id: 'beatapi',
      supportsFunctionTools: true,
      available: vi.fn<Source['available']>(async signal => {
        signals.push(signal!);
        if (signals.length === 1) {
          return await new Promise<boolean>((_resolve, reject) => {
            signal!.addEventListener('abort', () => reject(signal!.reason), { once: true });
          });
        }
        return true;
      }),
      complete: vi.fn<Source['complete']>(async () => ({ text: 'ok' }))
    };
    const sources = new Sources([source], { registry: () => beatapiOnly });
    try {
      const first = sources.models();
      await vi.advanceTimersByTimeAsync(3000);
      const second = sources.models();
      await vi.advanceTimersByTimeAsync(2000);

      expect(await first).toEqual(['grunt']);
      expect(await second).toEqual(['grunt']);
      expect(signals[0]?.aborted).toBe(true);

      await vi.advanceTimersByTimeAsync(0);
      expect(await sources.models()).toEqual(['grunt', 'beatapi']);
      expect(source.available).toHaveBeenCalledTimes(2);
    } finally { await sources.close(); }
  } finally { vi.useRealTimers(); }
});

it('does not let a foreground admission timeout invalidate an active longer maintenance read', async () => {
  vi.useFakeTimers();
  try {
    const beatapiOnly = admitListed({ ...legacyKiloRegistry, adapters: [legacyKiloRegistry.adapters.find(a => a.id === 'beatapi')!] });
    const source: Source = {
      id: 'beatapi',
      metadataOnlyMaintenance: true,
      supportsFunctionTools: true,
      available: vi.fn<Source['available']>(() => new Promise<boolean>(resolve => {
        setTimeout(() => resolve(true), 5500);
      })),
      complete: vi.fn<Source['complete']>((_req, signal) => new Promise((_resolve, reject) => {
        if (signal.aborted) { reject(signal.reason); return; }
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      }))
    };
    const sources = new Sources([source], { registry: () => beatapiOnly });
    try {
      const maint = sources.check('beatapi', new AbortController().signal);
      const routedAc = new AbortController();
      const routed = sources.complete({
        model: 'grunt',
        messages: [{ role: 'user', content: 'hi' }],
        cwd: '/tmp',
        tools: [],
        stream: false
      }, routedAc.signal);
      const routedCancelled = expect(routed).rejects.toMatchObject({ code: 'cancelled' });

      await vi.advanceTimersByTimeAsync(5001);
      expect(sources.status().sources.find(s => s.id === 'beatapi')?.errorCode).toBeUndefined();
      routedAc.abort(new SourceError('cancelled', 'caller left after slow admission'));
      await routedCancelled;

      await vi.advanceTimersByTimeAsync(500);
      expect(await maint).toEqual({ outcome: 'passed', evidence: 'metadata' });
      const status = sources.status().sources.find(s => s.id === 'beatapi');
      expect(status?.state).toBe('available');
      expect(status?.routable).toBe(true);
      expect(status?.errorCode).toBeUndefined();
      expect(source.available).toHaveBeenCalledOnce();
    } finally { await sources.close(); }
  } finally { vi.useRealTimers(); }
});

it('does not let maintenance overwrite a newer upstream outage with an old unsettled probe timeout', async () => {
  vi.useFakeTimers();
  try {
    const beatapiOnly = admitListed({ ...legacyKiloRegistry, adapters: [legacyKiloRegistry.adapters.find(a => a.id === 'beatapi')!] });
    let releaseStalled!: (value: boolean) => void;
    let calls = 0;
    const source: Source = {
      id: 'beatapi',
      metadataOnlyMaintenance: true,
      supportsFunctionTools: true,
      available: vi.fn<Source['available']>(() => {
        calls++;
        if (calls === 1) return new Promise<boolean>(resolve => { releaseStalled = resolve; });
        return Promise.resolve(true);
      }),
      complete: vi.fn<Source['complete']>(async () => {
        throw new SourceError('upstream', 'live upstream outage');
      })
    };
    const sources = new Sources([source], { registry: () => beatapiOnly });
    try {
      const models = sources.models();
      await vi.advanceTimersByTimeAsync(5001);
      expect(await models).toEqual(['grunt']);

      await expect(sources.complete({
        model: 'beatapi',
        messages: [{ role: 'user', content: 'hi' }],
        cwd: '/tmp',
        tools: [],
        stream: false
      }, new AbortController().signal)).rejects.toMatchObject({ code: 'upstream' });
      expect(sources.status().sources.find(s => s.id === 'beatapi')?.errorCode).toBe('upstream');

      const maint = await sources.check('beatapi', new AbortController().signal);
      expect(maint).toMatchObject({ outcome: 'deferred', code: 'upstream' });
      expect(sources.status().sources.find(s => s.id === 'beatapi')?.errorCode).toBe('upstream');

      releaseStalled(false);
      await vi.advanceTimersByTimeAsync(0);
    } finally { await sources.close(); }
  } finally { vi.useRealTimers(); }
});

it('keeps the flight revision attached until cleanup releases the aborted flight slot', async () => {
  vi.useFakeTimers();
  try {
    const beatapiOnly = admitListed({ ...legacyKiloRegistry, adapters: [legacyKiloRegistry.adapters.find(a => a.id === 'beatapi')!] });
    let releaseStalled!: (value: boolean) => void;
    let calls = 0;
    const source: Source = {
      id: 'beatapi',
      metadataOnlyMaintenance: true,
      supportsFunctionTools: true,
      available: vi.fn<Source['available']>(() => {
        calls++;
        if (calls === 1) return new Promise<boolean>(resolve => { releaseStalled = resolve; });
        return Promise.resolve(true);
      }),
      complete: vi.fn<Source['complete']>(async () => {
        throw new SourceError('upstream', 'live upstream outage');
      })
    };
    const sources = new Sources([source], { registry: () => beatapiOnly });
    try {
      const models = sources.models();
      await vi.advanceTimersByTimeAsync(5001);
      expect(await models).toEqual(['grunt']);

      await expect(sources.complete({
        model: 'beatapi',
        messages: [{ role: 'user', content: 'hi' }],
        cwd: '/tmp',
        tools: [],
        stream: false
      }, new AbortController().signal)).rejects.toMatchObject({ code: 'upstream' });

      // Trigger cleanup of the timed-out probe and advance microtasks into the
      // cleanup gap before MetadataFlights releases the slot, then join maintenance.
      releaseStalled(false);
      await Promise.resolve();
      await Promise.resolve();
      const maint = sources.check('beatapi', new AbortController().signal);
      await vi.advanceTimersByTimeAsync(0);

      expect(await maint).toMatchObject({ outcome: 'deferred', code: 'upstream' });
      expect(sources.status().sources.find(s => s.id === 'beatapi')?.errorCode).toBe('upstream');
    } finally { await sources.close(); }
  } finally { vi.useRealTimers(); }
});

it('recomputes the shared deadline on /v1/models after concurrent maintenance cancels and recovers on a fresh listing', async () => {
  vi.useFakeTimers();
  try {
    const beatapiOnly = admitListed({ ...legacyKiloRegistry, adapters: [legacyKiloRegistry.adapters.find(a => a.id === 'beatapi')!] });
    const signals: AbortSignal[] = [];
    const source: Source = {
      id: 'beatapi',
      metadataOnlyMaintenance: true,
      supportsFunctionTools: true,
      available: vi.fn<Source['available']>(async signal => {
        signals.push(signal!);
        if (signals.length === 1) {
          return await new Promise<boolean>((_resolve, reject) => {
            signal!.addEventListener('abort', () => reject(signal!.reason), { once: true });
          });
        }
        return true;
      }),
      complete: vi.fn<Source['complete']>(async () => ({ text: 'ok' }))
    };
    const sources = new Sources([source], { registry: () => beatapiOnly });
    try {
      const firstModels = sources.models();
      await vi.advanceTimersByTimeAsync(1000);

      const maintAc = new AbortController();
      const maint = sources.check('beatapi', maintAc.signal);
      await vi.advanceTimersByTimeAsync(500);

      maintAc.abort(new SourceError('cancelled', 'cancelled by user'));
      await expect(maint).rejects.toMatchObject({ code: 'cancelled' });
      await vi.advanceTimersByTimeAsync(1500);

      const secondModels = sources.models();
      await vi.advanceTimersByTimeAsync(1999);
      expect(signals[0]?.aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      expect(await firstModels).toEqual(['grunt']);
      expect(await secondModels).toEqual(['grunt']);
      expect(signals[0]?.aborted).toBe(true);

      await vi.advanceTimersByTimeAsync(0);
      expect(await sources.models()).toEqual(['grunt', 'beatapi']);
      expect(source.available).toHaveBeenCalledTimes(2);
    } finally { await sources.close(); }
  } finally { vi.useRealTimers(); }
});
