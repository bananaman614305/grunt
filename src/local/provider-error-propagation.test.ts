import { isProviderDeadlineFailure, markProviderDeadlineFailure } from './source-contract.js';
import { resolveRegistryMigrations } from '../registry.js';
import { legacyKiloRegistry } from './fixtures/kilo-registry.js';
import { afterEach, expect, it, vi } from 'vitest';
import { createLocalApp } from './api.js';
import { BEATAPI_MODEL, BEATAPI_MODELS, BEATAPI_ORIGIN, BeatAPI, writeBeatAPIGrant } from './beatapi.js';
import { recordDataSharingConsent } from './data-sharing.js';
import { renderDashboard } from './dashboard.js';
import { parseStatus } from './daemon-client.js';
import { configureCodex } from './harnesses.js';
import { observeDaemon } from './observe.js';
import { classifyHttpFailure, classifySourceError } from './provider-error.js';
import { dispatchGate } from '../model-gate.js';
import { DeclarativeApi } from './declarative-api.js';
import { SourceStatus } from './source-status.js';
import { admitListed } from './fixtures/admitted-models.js';
import { withLegacyAdapters } from './fixtures/declarative-transport.js';
import { Sources, SourceError, noModelRefusal, requestRefusal } from './source.js';
import type { Completion, ModelRequest, Source } from './source.js';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const request: ModelRequest = {
  model: 'grunt',
  messages: [{ role: 'user', content: 'hello' }],
  cwd: '/tmp',
  tools: [],
  stream: false
};
const make = (id: string, supportsFunctionTools = true): Source => ({
  id,
  supportsFunctionTools,
  available: vi.fn(async () => true),
  complete: vi.fn(async () => ({ text: `${id} ok` }))
});
const twoRouteRegistry = admitListed({
  ...legacyKiloRegistry,
  adapters: ['opencode', 'kilo'].map(id => ({
    ...legacyKiloRegistry.adapters.find(adapter => adapter.id === id)!,
    weight: 0.5
  }))
});

const dirs: string[] = [];
const pools: Sources[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(pools.splice(0).map(pool => pool.close()));
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

it('keeps retry and deadline evidence when the chain reports skipped routes', async () => {
  const source = make('limited');
  const failure = new SourceError('quota', 'try later', 5);
  failure.rateLimited = true;
  failure.retryReason = 'recovery_timeout';
  markProviderDeadlineFailure(failure);
  vi.mocked(source.complete).mockRejectedValue(failure);
  const pool = new Sources([source]);
  pools.push(pool);
  const reported = await pool.complete(request, AbortSignal.timeout(1000)).catch(error => error);
  expect(reported).toMatchObject({ rateLimited: true, retryReason: 'recovery_timeout', retryAfter: 5 });
  expect(reported.message).toContain('Routes skipped: limited');
  expect(isProviderDeadlineFailure(reported)).toBe(true);
});

it('answers HTTP 429 with the earliest reset when all routes are long-exhausted across all APIs', async () => {
  const now = 10_000;
  const a = make('opencode'), b = make('kilo');
  // Provider 429 replies: their own reset hints may bench longer than fifteen minutes.
  vi.mocked(a.complete).mockRejectedValue(new SourceError('quota', 'daily limit', 2 * 3600, undefined, { httpStatus: 429 }));
  vi.mocked(b.complete).mockRejectedValue(new SourceError('quota', 'daily limit', 6 * 3600, undefined, { httpStatus: 429 }));
  const sources = new Sources([a, b], { registry: () => twoRouteRegistry, random: () => 0, now: () => now });
  pools.push(sources);
  const app = createLocalApp(sources);

  for (const [path, body] of [
    ['chat/completions', { model: 'grunt', stream: false, messages: request.messages }],
    ['chat/completions', { model: 'grunt', stream: true, messages: request.messages }],
    ['messages', { model: 'grunt', stream: false, messages: request.messages }],
    ['responses', { model: 'grunt', stream: false, input: 'hello' }]
  ] as const) {
    const response = await app.request(`http://127.0.0.1:8788/v1/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    expect(response.status).toBe(429);
    expect(response.headers.get('x-should-retry')).toBeNull();
    expect(response.headers.get('retry-after')).toBe(String(2 * 3600));
    expect(response.headers.get('x-grunt-pool-state')).toBe('globally_exhausted');
    const json = await response.json();
    expect(json.error).toMatchObject({ type: 'pool_exhausted', code: 'globally_exhausted' });
    expect(json.error.message).toContain('Grunt pool globally exhausted');
    expect(json.error.message).toContain('2h');
    expect(json.error.message).toContain('usegrunt status');
  }
});

it('answers HTTP 429 with a default retry time, never 402, when all routes are unconfigured', async () => {
  const a = make('opencode'), b = make('kilo');
  vi.mocked(a.available).mockResolvedValue(false);
  vi.mocked(b.available).mockResolvedValue(false);
  const sources = new Sources([a, b], { registry: () => twoRouteRegistry, random: () => 0 });
  pools.push(sources);
  const app = createLocalApp(sources);
  const response = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'grunt', messages: request.messages })
  });
  expect(response.status).toBe(429);
  expect(response.headers.get('x-should-retry')).toBeNull();
  expect(response.headers.get('retry-after')).toBe('60');
  expect(response.headers.get('x-grunt-pool-state')).toBe('globally_exhausted');
  const json = await response.json();
  expect(json.error.message).toContain('2 unconfigured');
  expect(sources.status().poolState).toBe('globally_exhausted');
});

it('keeps HTTP 429 with Retry-After and transient_error state for short rate-limit waits (<= 60s)', async () => {
  const now = 10_000;
  const a = make('opencode'), b = make('kilo');
  vi.mocked(a.complete).mockRejectedValue(new SourceError('quota', 'burst limit', 30));
  vi.mocked(b.complete).mockRejectedValue(new SourceError('quota', 'burst limit', 45));
  const sources = new Sources([a, b], { registry: () => twoRouteRegistry, random: () => 0, now: () => now });
  pools.push(sources);
  const app = createLocalApp(sources);
  const response = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'grunt', messages: request.messages })
  });
  expect(response.status).toBe(429);
  expect(response.headers.get('x-should-retry')).toBeNull();
  expect(response.headers.get('retry-after')).toBe('30');
  expect(response.headers.get('x-grunt-pool-state')).toBe('transient_error');
  expect(sources.status().poolState).toBe('transient_error');
});

it('bounds cold-pool admission probing and then tries a route whose check hangs', async () => {
  const ids = ['opencode', 'kilo', 'zro', 'livekit', 'darus', 'runcrate'];
  const adapters = ids.map(id => ({ ...legacyKiloRegistry.adapters.find(a => a.id === id)!, weight: 1 }));
  const hanging = ids.map(id => ({
    ...make(id),
    available: vi.fn((signal?: AbortSignal) => new Promise<boolean>((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    }))
  }));
  const sources = new Sources(hanging, {
    registry: () => ({ ...legacyKiloRegistry, adapters }),
    coldProbeBudgetMs: 40
  });
  pools.push(sources);
  const app = createLocalApp(sources);
  const started = Date.now();
  const response = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'grunt', messages: request.messages })
  });
  // Hanging admission checks are metadata: once the probe budget ends a route is tried and answers.
  expect(response.status).toBe(200);
  expect(Date.now() - started).toBeLessThan(1000);
});

it('classifies HTTP provider failures consistently and preserves BeatAPI 403 ban without triggering re-signup', async () => {
  expect(classifyHttpFailure({ source: 'test', status: 401 })).toMatchObject({ code: 'logged_out', failureCause: 'auth_invalid' });
  expect(classifyHttpFailure({ source: 'test', status: 402 })).toMatchObject({ code: 'quota', failureCause: 'exhausted' });
  expect(classifyHttpFailure({ source: 'test', status: 402, paymentAsRefusal: true })).toMatchObject({ code: 'refused', failureCause: 'banned' });
  expect(classifyHttpFailure({ source: 'test', status: 403 })).toMatchObject({ code: 'refused', failureCause: 'banned' });
  expect(classifyHttpFailure({ source: 'test', status: 429, retryAfter: 20 })).toMatchObject({ code: 'quota', failureCause: 'transient' });
  expect(classifyHttpFailure({ source: 'test', status: 429, retryAfter: 3600 })).toMatchObject({ code: 'quota', failureCause: 'exhausted' });
  expect(classifyHttpFailure({ source: 'test', status: 503 })).toMatchObject({ code: 'upstream', failureCause: 'transient' });

  const dir = await mkdtemp(join(tmpdir(), 'grunt-ban-cause-'));
  dirs.push(dir);
  await recordDataSharingConsent(dir, ['beatapi']);
  await writeBeatAPIGrant({
    version: 2,
    base_url: BEATAPI_ORIGIN,
    upstream_origin: BEATAPI_ORIGIN,
    token: 'synthetic-token',
    model: BEATAPI_MODEL,
    models: BEATAPI_MODELS,
    free_account_verified: true,
    credit_provenance: 'zero',
    baseline_balance: 0,
    lifetime_paid: 0,
    payment_method_present: false,
    auto_recharge: false,
    verified_at: new Date().toISOString()
  }, dir);
  const beatapi = new BeatAPI({
    directory: dir,
    fetcher: async () => new Response('banned', { status: 403 })
  });
  const expiredRegistry = resolveRegistryMigrations(withLegacyAdapters(['fikra']));
  const expired = new DeclarativeApi('fikra', { directory: dir, registry: () => expiredRegistry, now: () => Date.parse('2026-12-01T00:00:00Z') });
  const sources = new Sources([beatapi, expired], { registry: () => expiredRegistry });
  pools.push(sources);

  expect(await sources.available(beatapi)).toBe(false);
  expect(await sources.available(expired)).toBe(false);

  const beatRow = sources.status().sources.find(s => s.id === 'beatapi')!;
  expect(beatRow).toMatchObject({ state: 'unavailable', errorCode: 'refused', failureCause: 'banned', httpStatus: 403 });
  expect(beatRow.detail).toContain('HTTP 403');
  expect(beatRow.detail).not.toContain('setup incomplete');
  expect(sources.needsSignup('beatapi')).toBe(false);

  const fikraRow = sources.status().sources.find(s => s.id === 'fikra')!;
  expect(fikraRow).toMatchObject({ failureCause: 'offer_ended' });
  expect(sources.needsSignup('fikra')).toBe(false);

  const catalogEmpty = noModelRefusal('darus has no admitted live model');
  expect(catalogEmpty).toMatchObject({ code: 'refused', failureCause: 'offer_ended' });
  expect(classifySourceError(catalogEmpty)).toBe('offer_ended');
  expect(classifySourceError(new SourceError('refused', 'Numes has no admitted free model'))).toBe('offer_ended');
  expect(classifySourceError(new SourceError('refused', 'OpenCode currently offers no allowlisted free models'))).toBe('offer_ended');
  expect(classifySourceError(new SourceError('refused', 'account suspended'))).toBe('banned');
  const gated = dispatchGate.run({ automatic: true }, () => noModelRefusal('darus has no admitted live model'));
  expect(gated).toMatchObject({ code: 'refused', diagnostics: { failureReason: 'request_model' } });
  expect(gated.failureCause).toBeUndefined();
});

it('tracks pool state transitions (idle, working, switching, transient_error, globally_exhausted) and stays idle when ready routes remain', async () => {
  let now = 5_000_000;
  const a = make('opencode'), b = make('kilo');
  const sources = new Sources([a, b], { registry: () => twoRouteRegistry, random: () => 0, now: () => now });
  pools.push(sources);

  // 1. idle
  expect(sources.status().poolState).toBe('idle');

  // 2. working
  let finishA!: (value: Completion) => void;
  vi.mocked(a.complete).mockImplementationOnce(() => new Promise<Completion>(resolve => { finishA = resolve; }));
  const turn1 = sources.complete(request, AbortSignal.timeout(2000));
  await vi.waitFor(() => expect(a.complete).toHaveBeenCalledTimes(1));
  expect(sources.status().poolState).toBe('working');
  finishA({ text: 'ok' });
  await turn1;
  expect(sources.status().poolState).toBe('idle');
  // Ready route stays routable after 31s while probeFresh flips false.
  now += 31_000;
  expect(sources.status().sources.find(s => s.id === 'opencode')).toMatchObject({
    state: 'ready', routable: true, probeFresh: false, checkedAgoSeconds: 31
  });

  // 3. switching (failover from opencode -> kilo) + 4. idle while kilo remains ready
  let finishB!: (value: Completion) => void;
  vi.mocked(a.complete).mockRejectedValueOnce(new SourceError('quota', 'daily spent', 3600));
  vi.mocked(b.complete).mockImplementationOnce(() => new Promise<Completion>(resolve => { finishB = resolve; }));
  const turn2 = sources.complete({ ...request, userMessages: ['second'] }, AbortSignal.timeout(2000));
  await vi.waitFor(() => expect(b.complete).toHaveBeenCalledTimes(1));
  expect(sources.status().poolState).toBe('switching');
  expect(sources.status().pool).toMatchObject({ switchingFrom: 'opencode', switchingTo: 'kilo' });
  finishB({ text: 'kilo ok' });
  await turn2;
  const partial = sources.status();
  expect(partial.poolState).toBe('idle');
  expect(partial.pool).toMatchObject({
    state: 'idle',
    exhaustedCount: 1,
    readyCount: 1,
    unconfiguredCount: 0,
    errorCount: 0
  });
  expect(partial.pool?.earliestResetAt).toBeGreaterThan(now);
  expect(partial.pool?.detail).toContain('1 route ready');
  expect(partial.pool?.detail).toContain('1 route exhausted');
  expect(sources.needsSignup('opencode')).toBe(false);

  // 4b. working while kilo serves a request and opencode remains quota-limited
  let finishWorkingB!: (value: Completion) => void;
  vi.mocked(b.complete).mockImplementationOnce(() => new Promise<Completion>(resolve => { finishWorkingB = resolve; }));
  const turn2b = sources.complete({ ...request, userMessages: ['second-b'] }, AbortSignal.timeout(2000));
  await vi.waitFor(() => expect(b.complete).toHaveBeenCalledTimes(2));
  const workingPartial = sources.status();
  expect(workingPartial.poolState).toBe('working');
  expect(workingPartial.pool).toMatchObject({
    state: 'working',
    exhaustedCount: 1,
    readyCount: 1,
    unconfiguredCount: 0,
    errorCount: 0
  });
  expect(workingPartial.pool?.earliestResetAt).toBeGreaterThan(now);
  expect(workingPartial.pool?.detail).toContain('Routing 1 active request');
  expect(workingPartial.pool?.detail).toContain('1 route ready');
  expect(workingPartial.pool?.detail).toContain('1 route exhausted');
  finishWorkingB({ text: 'kilo ok again' });
  await turn2b;

  // 5. transient_error (second provider hits short 30s limit while first is limited for 1h -> earliest is 30s)
  vi.mocked(b.complete).mockRejectedValueOnce(new SourceError('quota', 'burst', 30));
  await expect(sources.complete({ ...request, userMessages: ['third'] }, AbortSignal.timeout(2000))).rejects.toThrow();
  expect(sources.status().poolState).toBe('transient_error');

  // 6. globally_exhausted (second provider hits long 2h limit too)
  now += 31_000;
  vi.mocked(b.complete).mockRejectedValueOnce(new SourceError('quota', 'daily', 7200));
  await expect(sources.complete({ ...request, userMessages: ['fourth'] }, AbortSignal.timeout(2000))).rejects.toThrow();
  expect(sources.status().poolState).toBe('globally_exhausted');
});

it('stays idle when only unknown or connecting routes remain alongside an exhausted route and still parses legacy provider_exhausted', () => {
  const now = 6_000_000;
  const status = new SourceStatus([], () => now);
  status.failed('opencode', 'quota', 300, 'exhausted');
  const snapshot = status.snapshot({
    ids: ['opencode', 'kilo', 'zro'],
    disabled: new Set(),
    pending: new Set(['kilo']),
    verifying: new Set(),
    preparing: new Set(),
    cooldown: id => id === 'opencode' ? { until: now + 300_000, code: 'quota' } : undefined
  });
  expect(snapshot.poolState).toBe('idle');
  expect(snapshot.pool).toMatchObject({
    state: 'idle',
    exhaustedCount: 1,
    readyCount: 0,
    earliestResetAt: now + 300_000
  });
  expect(snapshot.pool?.detail).toContain('2 routes available');
  expect(snapshot.pool?.detail).toContain('1 route exhausted');

  const legacy = parseStatus({
    version: 1,
    updatedAt: now,
    activeRequests: 0,
    poolState: 'provider_exhausted',
    pool: {
      state: 'provider_exhausted',
      detail: '1 route exhausted; 1 other route available.',
      earliestResetAt: now + 300_000,
      exhaustedCount: 1,
      readyCount: 1,
      unconfiguredCount: 0,
      errorCount: 0
    },
    sources: [
      { id: 'opencode', state: 'limited', active: 0, retryAt: now + 300_000 },
      { id: 'kilo', state: 'ready', active: 0 }
    ]
  });
  expect(legacy.poolState).toBe('provider_exhausted');
  expect(legacy.pool?.state).toBe('provider_exhausted');
});

it('renders global exhaustion banner, parses poolState/failureCause safely, and disables Codex client retries', async () => {
  const now = Date.now();
  const raw = {
    version: 1 as const,
    updatedAt: now,
    activeRequests: 0,
    poolState: 'globally_exhausted' as const,
    pool: {
      state: 'globally_exhausted' as const,
      detail: 'All routes unavailable (1 quota-limited, 1 errored or barred).',
      earliestResetAt: now + 3600_000,
      exhaustedCount: 1,
      readyCount: 0,
      unconfiguredCount: 0,
      errorCount: 1
    },
    sources: [
      { id: 'zro', state: 'limited' as const, active: 0, retryAt: now + 3600_000, errorCode: 'quota' as const, failureCause: 'exhausted' as const, httpStatus: 402, routable: false, probeFresh: false },
      { id: 'beatapi', state: 'unavailable' as const, active: 0, errorCode: 'refused' as const, failureCause: 'banned' as const, httpStatus: 403, detail: 'provider refused or banned access (HTTP 403); check account status', routable: false, probeFresh: false }
    ]
  };
  const parsed = parseStatus(raw);
  expect(parsed.poolState).toBe('globally_exhausted');
  expect(parsed.sources[1]).toMatchObject({ failureCause: 'banned', httpStatus: 403, routable: false, probeFresh: false });
  const view = renderDashboard(parsed, { width: 80, now, selected: 1, details: true });
  expect(view).toContain('GLOBALLY EXHAUSTED');
  expect(view).toContain('next reset in 1h');
  expect(view).toContain('Cause: banned (HTTP 403)');

  const codexDir = await mkdtemp(join(tmpdir(), 'grunt-codex-retries-'));
  dirs.push(codexDir);
  vi.stubEnv('CODEX_HOME', codexDir);
  await configureCodex(19878);
  const profile = await readFile(join(codexDir, 'grunt.config.toml'), 'utf8');
  expect(profile).toContain('request_max_retries = 0');
});

it('enforces the 60s cutoff on image requests and bounds pending setup', async () => {
  let now = 50_000;
  const imageBody = {
    model: 'grunt',
    stream: false,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'describe' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }] }]
  };
  const kiloOnly = admitListed({
    ...legacyKiloRegistry,
    adapters: [legacyKiloRegistry.adapters.find(adapter => adapter.id === 'kilo')!]
  });
  const img = make('kilo');
  vi.mocked(img.complete).mockRejectedValue(new SourceError('quota', 'image quota', 120));
  const imgPool = new Sources([img], { registry: () => kiloOnly, now: () => now });
  pools.push(imgPool);
  const imgResponse = await createLocalApp(imgPool).request('http://127.0.0.1:8788/v1/chat/completions', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(imageBody)
  });
  expect(imgResponse.status).toBe(429);
  expect(imgResponse.headers.get('x-should-retry')).toBeNull();
  expect(Number(imgResponse.headers.get('retry-after'))).toBeGreaterThan(0);
  expect(imgResponse.headers.get('x-grunt-pool-state')).toBe('globally_exhausted');

  // Pending setup keeps retries bounded to <= 60s even alongside a 2h exhausted route, then reports global exhaustion (still HTTP 429).
  const a = make('opencode'), b = make('kilo');
  vi.mocked(a.complete).mockRejectedValue(new SourceError('quota', 'daily limit', 7200));
  const pendingPool = new Sources([a, b], { registry: () => twoRouteRegistry, random: () => 0, now: () => now });
  pools.push(pendingPool);
  pendingPool.pending.add('kilo');
  const pendingApp = createLocalApp(pendingPool);
  const firstPending = await pendingApp.request('http://127.0.0.1:8788/v1/chat/completions', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'grunt', messages: request.messages })
  });
  expect(firstPending.status).toBe(429);
  expect(Number(firstPending.headers.get('retry-after'))).toBeLessThanOrEqual(60);
  now += 61_000;
  const expiredPending = await pendingApp.request('http://127.0.0.1:8788/v1/chat/completions', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'grunt', messages: request.messages })
  });
  expect(expiredPending.status).toBe(429);
  expect(expiredPending.headers.get('x-should-retry')).toBeNull();
  expect(Number(expiredPending.headers.get('retry-after'))).toBeGreaterThan(0);
  expect(expiredPending.headers.get('x-grunt-pool-state')).toBe('globally_exhausted');

  // Pending-only pool (no other route cooldown) still sends Retry-After bounded to <= 60s, then reports global exhaustion (still HTTP 429).
  const onlyPendingSource = make('kilo');
  const onlyPendingPool = new Sources([onlyPendingSource], { registry: () => kiloOnly, now: () => now });
  pools.push(onlyPendingPool);
  onlyPendingPool.pending.add('kilo');
  const onlyPendingApp = createLocalApp(onlyPendingPool);
  const onlyPendingFirst = await onlyPendingApp.request('http://127.0.0.1:8788/v1/chat/completions', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'grunt', messages: request.messages })
  });
  expect(onlyPendingFirst.status).toBe(429);
  expect(Number(onlyPendingFirst.headers.get('retry-after'))).toBe(60);
  now += 25_000;
  const onlyPendingMid = await onlyPendingApp.request('http://127.0.0.1:8788/v1/chat/completions', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'grunt', messages: request.messages })
  });
  expect(onlyPendingMid.status).toBe(429);
  expect(Number(onlyPendingMid.headers.get('retry-after'))).toBe(35);
  now += 36_000;
  const onlyPendingExpired = await onlyPendingApp.request('http://127.0.0.1:8788/v1/chat/completions', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'grunt', messages: request.messages })
  });
  expect(onlyPendingExpired.status).toBe(429);
  expect(onlyPendingExpired.headers.get('x-should-retry')).toBeNull();
  expect(Number(onlyPendingExpired.headers.get('retry-after'))).toBeGreaterThan(0);
});

it('reports globally_exhausted for empty and fully disabled pools across status and observe', async () => {
  const runtime = { version: 'test', startedAt: 1000, port: 8788, readiness: 'ready' as const };
  const emptySnapshot = new SourceStatus([]).snapshot({ ids: [], disabled: new Set(), pending: new Set(), verifying: new Set(), preparing: new Set() });
  expect(emptySnapshot.poolState).toBe('globally_exhausted');
  expect(emptySnapshot.pool?.detail).toContain('No routes configured');

  const emptySources = new Sources([], { registry: () => twoRouteRegistry }, new Set(['opencode']));
  pools.push(emptySources);
  expect(emptySources.status().poolState).toBe('globally_exhausted');
  expect((await observeDaemon(emptySources, 5, runtime)).poolState).toBe('globally_exhausted');

  const disabled = new Sources([make('opencode'), make('kilo')], { registry: () => twoRouteRegistry }, new Set(['opencode', 'kilo']));
  pools.push(disabled);
  expect(disabled.status().poolState).toBe('globally_exhausted');
  expect(disabled.status().pool?.detail).toContain('disabled');
  expect((await observeDaemon(disabled, 5, runtime)).poolState).toBe('globally_exhausted');
});

it('preserves HTTP 400 when the only configured route refuses the request shape locally and the fallback is unconfigured', async () => {
  const configured = make('kilo'), unconfigured = make('runcrate');
  vi.mocked(configured.complete).mockRejectedValue(requestRefusal('bad tool schema'));
  vi.mocked(unconfigured.available).mockResolvedValue(false);
  const registry = admitListed({
    ...legacyKiloRegistry,
    adapters: ['kilo', 'runcrate'].map(id => ({ ...legacyKiloRegistry.adapters.find(a => a.id === id)!, weight: 0.5 }))
  });
  const sources = new Sources([configured, unconfigured], { registry: () => registry, random: () => 0 });
  pools.push(sources);
  const response = await createLocalApp(sources).request('http://127.0.0.1:8788/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'grunt',
      messages: [{ role: 'user', content: 'go' }],
      tools: [{ type: 'function', function: { name: 'read', parameters: { type: 'object' } } }]
    })
  });
  expect(response.status).toBe(400);
  expect(response.headers.get('x-should-retry')).toBeNull();
  const json = await response.json();
  expect(json.error.message).toMatch(/1 adapter refused this conversation's tool definitions or tool history locally/);
});

it.each([
  [{ maxRequestBytes: 1 }, 400, 'invalid_request_error', 'size limit'],
  [{ acceptsRequest: () => false }, 424, 'server_error', 'approved request context']
] as const)('reports a fixed-chain request skip through HTTP (%j)', async (limits, status, type, reason) => {
  const source = { ...make('opencode'), ...limits };
  const pool = new Sources([source]);
  pools.push(pool);
  const response = await createLocalApp(pool).request('http://localhost:8788/v1/chat/completions', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request)
  });
  expect(response.status).toBe(status);
  expect(await response.json()).toMatchObject({ error: { type, code: 'refused', message: expect.stringContaining(reason) } });
  expect(response.headers.has('Retry-After')).toBe(false);
  expect(source.complete).not.toHaveBeenCalled();
});

it.each([
  ['size', { maxRequestBytes: 1 }, false],
  ['approval', { acceptsRequest: () => false }, true],
  ['system image', {}, false]
] as const)('preserves a compatible route’s cooldown through HTTP for %s', async (scenario, limits, reverse) => {
  const now = vi.spyOn(Date, 'now');
  const start = Date.now();
  now.mockReturnValue(start);
  const incompatible = { ...make('opencode'), ...limits };
  const kilo = make('kilo');
  vi.mocked(kilo.complete).mockRejectedValueOnce(new SourceError('upstream', 'temporarily unavailable', 30, undefined, { httpStatus: 503 }));
  const pool = new Sources(reverse ? [kilo, incompatible] : [incompatible, kilo]);
  pools.push(pool);
  const image = scenario === 'system image';
  if (image) pool.pending.add('opencode');
  pool.setChainRegistry(() => ({
    ...twoRouteRegistry,
    adapters: twoRouteRegistry.adapters.map(adapter => ({
      ...adapter, modalities: adapter.id === 'kilo' ? ['text', 'image'] : ['text']
    }))
  }));
  const messages = image ? [
    { role: 'system', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }] },
    ...request.messages
  ] : request.messages;
  const app = createLocalApp(pool);
  const send = (model: string) => app.request('http://localhost:8788/v1/chat/completions', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...request, messages, model })
  });
  expect((await send('kilo')).status).toBe(503);
  const waiting = await send('grunt');
  expect(await waiting.json()).toMatchObject({ error: { type: 'server_error', code: 'upstream' } });
  expect(waiting.status).toBe(503);
  expect(kilo.complete).toHaveBeenCalledTimes(1);
  now.mockReturnValue(start + 30000);
  expect((await send('grunt')).status).toBe(200);
  expect(kilo.complete).toHaveBeenCalledTimes(2);
  expect(incompatible.complete).not.toHaveBeenCalled();
});
