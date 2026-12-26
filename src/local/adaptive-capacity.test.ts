import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { AdaptiveCapacity } from './adaptive-capacity.js';
import type { CapacityAttemptTiming } from './adaptive-capacity.js';
import { drawPosterior, evidence } from './bandit.js';
import { diagnosticFetch, sanitizeDiagnosticEvent } from './diagnostic-types.js';
import { admitListed } from './fixtures/admitted-models.js';
import { legacyKiloRegistry } from './fixtures/kilo-registry.js';
import { StickyRouter } from './routing.js';
import { SourceError } from './source-contract.js';
import type { ModelRequest, Source } from './source-contract.js';
import { configure } from './source-factory.js';
import { SourceStatus } from './source-status.js';
import { Sources } from './source.js';

const start = Date.UTC(2026, 11, 26);
const ids = ['kilo', 'numes'];

function record(capacity: AdaptiveCapacity, source: string, offset: number, outcome: CapacityAttemptTiming['outcome'],
  scope?: string, retryAfter?: number, duration = 10) {
  capacity.record(source, scope, { startedAt: start + offset, finishedAt: start + offset + duration, outcome,
    ...(retryAfter === undefined ? {} : { retryAfter }) });
}

function observedPressure(capacity = new AdaptiveCapacity(), scope?: string) {
  record(capacity, 'kilo', 0, 'passed', scope);
  record(capacity, 'kilo', 100, 'rate_limit', scope, 1);
  record(capacity, 'kilo', 3000, 'passed', scope);
  record(capacity, 'kilo', 3200, 'rate_limit', scope, 1);
  record(capacity, 'kilo', 6000, 'passed', scope);
  return capacity;
}

it('learns a narrow soft preference from distinct rate limits and successes at wider spacing', () => {
  const capacity = observedPressure(undefined, 'account:one');
  expect(capacity.weight('kilo', 'account:one', start + 6050)).toBe(0.5);
  expect(capacity.weight('kilo', 'account:one', start + 6050, { passed: 28, rateLimited: 2 })).toBeGreaterThan(0.5);
  expect(capacity.weight('kilo', 'account:one', start + 6250)).toBe(1);
  expect(capacity.weight('kilo', 'account:two', start + 6050)).toBe(1);
  expect(capacity.weight('numes', 'account:one', start + 6050)).toBe(1);
  record(capacity, 'kilo', 6030, 'passed', 'account:two');
  expect(capacity.weight('kilo', 'account:one', start + 6050)).toBe(0.5);
  expect(capacity.weight('kilo', 'account:one', start + 16 * 60_000)).toBe(1);
});

it('stays neutral for repeated responses in one episode and when close requests usually succeed', () => {
  const burst = new AdaptiveCapacity();
  record(burst, 'kilo', 0, 'passed');
  record(burst, 'kilo', 100, 'rate_limit', undefined, 1);
  record(burst, 'kilo', 120, 'rate_limit', undefined, 1);
  record(burst, 'kilo', 140, 'rate_limit', undefined, 1);
  record(burst, 'kilo', 3000, 'passed');
  record(burst, 'kilo', 6000, 'passed');
  expect(burst.weight('kilo', undefined, start + 6050)).toBe(1);

  const healthy = observedPressure();
  for (let index = 1; index <= 16; index++) record(healthy, 'kilo', 6000 + index * 100, 'passed');
  expect(healthy.weight('kilo', undefined, start + 7650)).toBe(1);
});

it('keeps bounded exploration in a paired offline replay of close failures and healthy spacing', () => {
  const capacity = observedPressure();
  const replay = (at: number, congested: boolean, enabled: boolean) => {
    let attempts = 0, passed = 0, rateLimited = 0;
    for (let index = 0; index < 600; index++) {
      const selected = drawPosterior(ids, route => ({ local: evidence(undefined, 0), prior: undefined,
        metadataPenalty: enabled ? capacity.weight(route, undefined, at) : 1 }), false, () => (index + 0.5) / 600);
      attempts++;
      if (congested && selected === 'kilo') rateLimited++;
      else passed++;
    }
    return { attempts, passed, rateLimited };
  };
  expect(replay(start + 6050, true, false)).toEqual({ attempts: 600, passed: 300, rateLimited: 300 });
  expect(replay(start + 6050, true, true)).toEqual({ attempts: 600, passed: 400, rateLimited: 200 });
  expect(replay(start + 6250, false, true)).toEqual(replay(start + 6250, false, false));
});

it.each([
  ['', '', 'baseline'],
  ['', '1', 'cost-shadow-v1'],
  ['1', '', 'adaptive-capacity-v1'],
  ['1', '1', 'adaptive-capacity-v1+cost-shadow-v1']
] as const)('reports adaptive=%j and shadow=%j as %j', async (adaptive, shadow, expected) => {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-adaptive-capacity-'));
  const pool = configure({ GRUNT_SOURCES: 'kilo', GRUNT_CONFIG_DIR: directory,
    GRUNT_ADAPTIVE_CAPACITY: adaptive, GRUNT_ROUTING_SHADOW: shadow });
  try {
    const routingPolicy = pool.routingPolicy();
    expect(routingPolicy).toBe(expected);
    expect(sanitizeDiagnosticEvent({ version: 1, id: randomUUID(), at: start, type: 'request.start',
      requestId: randomUUID(), kind: 'user', routingPolicy })).toMatchObject({ routingPolicy: expected });
  } finally {
    await pool.close();
    await rm(directory, { recursive: true, force: true });
  }
});

const request: ModelRequest = {
  model: 'grunt', cwd: tmpdir(), messages: [{ role: 'user', content: 'Synthetic turn.' }], tools: [], stream: false
};

function routerFixture(options: { adaptiveCapacity?: AdaptiveCapacity; alternateSupportsTools?: boolean;
  respectQuotaCooldown?: boolean; alternateFails?: boolean } = {}) {
  let now = start + 6050;
  const source = (id: string, supportsFunctionTools: boolean): Source => ({ id, supportsFunctionTools, inferenceOnly: true,
    available: async () => true,
    ...(options.respectQuotaCooldown && id === 'kilo' ? { respectQuotaCooldown: true } : {}),
    complete: vi.fn(async () => {
      if (id === 'numes' && options.alternateFails) throw new SourceError('upstream', 'Synthetic failure');
      return { text: id };
    }) });
  const sources = [source('kilo', true), source('numes', options.alternateSupportsTools ?? true)];
  const registry = admitListed({ ...legacyKiloRegistry,
    adapters: sources.map(source => legacyKiloRegistry.adapters.find(adapter => adapter.id === source.id)!) });
  const random = vi.fn(() => 0.4);
  const observation = new SourceStatus(ids, () => now);
  const router = new StickyRouter(sources, { registry: () => registry, random, observation, now: () => now,
    ...(options.adaptiveCapacity ? { adaptiveCapacity: options.adaptiveCapacity } : {}),
    attempt: (source, input, signal) => source.complete(input, signal) });
  onTestFinished(() => router.close());
  return { router, observation, sources, random, setNow: (at: number) => { now = at; },
    complete: (input = request) => router.complete(input, AbortSignal.timeout(1000)) };
}

it('only changes a contested automatic draw and keeps sticky and explicit routes', async () => {
  const baseline = routerFixture();
  const capacity = new AdaptiveCapacity();
  const adaptive = routerFixture({ adaptiveCapacity: capacity });
  const session = { ...request, sessionId: 'original' };
  expect(await baseline.complete(session)).toEqual({ text: 'kilo' });
  expect(await adaptive.complete(session)).toEqual({ text: 'kilo' });
  observedPressure(capacity);
  expect(await adaptive.complete(session)).toEqual({ text: 'kilo' });
  expect(await adaptive.complete({ ...request, sessionId: 'next' })).toEqual({ text: 'numes' });
  expect(await adaptive.complete({ ...request, model: 'kilo' })).toEqual({ text: 'kilo' });
  expect(adaptive.sources[0]!.complete).toHaveBeenCalledTimes(3);
  expect(adaptive.sources[1]!.complete).toHaveBeenCalledTimes(1);
});

it('dispatches the sole tool-capable candidate immediately and still uses a pressured fallback', async () => {
  const toolPool = routerFixture({ adaptiveCapacity: observedPressure(), alternateSupportsTools: false });
  const tools = [{ type: 'function' as const, function: { name: 'read', parameters: { type: 'object' } } }];
  expect(await toolPool.complete({ ...request, tools })).toEqual({ text: 'kilo' });
  expect(toolPool.sources[1]!.complete).not.toHaveBeenCalled();

  const fallback = routerFixture({ adaptiveCapacity: observedPressure(), alternateFails: true });
  expect(await fallback.complete()).toEqual({ text: 'kilo' });
  expect(fallback.sources[0]!.complete).toHaveBeenCalledOnce();
  expect(fallback.sources[1]!.complete).toHaveBeenCalledOnce();
});

it('learns spacing from actual inference dispatches through Sources', async () => {
  let now = start, status = 200, preflight = false;
  const capacity = new AdaptiveCapacity();
  const observed = vi.spyOn(capacity, 'record');
  const fetcher = vi.fn<typeof fetch>(async () => {
    now += 10;
    return new Response(null, { status });
  });
  const fetchInference = diagnosticFetch(fetcher, 'kilo', 'chat.completions');
  const source: Source = { id: 'kilo', inferenceOnly: true, available: async () => true,
    complete: async (_request, signal) => {
      if (preflight) throw new SourceError('quota', 'Local guard', 0, undefined, { httpStatus: 429, failureReason: 'local_pacing' });
      const response = await fetchInference('https://inference.invalid/v1/chat/completions', { method: 'POST', signal });
      if (!response.ok) throw new SourceError('quota', 'Synthetic provider rate limit', 0, undefined, { httpStatus: response.status });
      return { text: 'Complete.' };
    }
  };
  const registry = admitListed({ ...legacyKiloRegistry, adapters: legacyKiloRegistry.adapters.filter(adapter => adapter.id === 'kilo') });
  const pool = new Sources([source], { registry: () => registry, adaptiveCapacity: capacity, now: () => now });
  onTestFinished(() => pool.close());
  const run = () => pool.complete({ ...request, model: 'kilo' }, AbortSignal.timeout(1000));

  preflight = true;
  await expect(run()).rejects.toMatchObject({ code: 'quota' });
  preflight = false;
  for (const [offset, httpStatus] of [[0, 200], [100, 429], [3000, 200], [3200, 429], [6000, 200]] as const) {
    now = start + offset;
    status = httpStatus;
    if (httpStatus === 429) await expect(run()).rejects.toMatchObject({ code: 'quota' });
    else await expect(run()).resolves.toMatchObject({ text: 'Complete.' });
  }
  expect(fetcher).toHaveBeenCalledTimes(5);
  expect(observed.mock.calls.map(([, , sample]) => [sample.startedAt - start, sample.finishedAt - start, sample.outcome])).toEqual([
    [0, 10, 'passed'], [100, 110, 'rate_limit'], [3000, 3010, 'passed'], [3200, 3210, 'rate_limit'], [6000, 6010, 'passed']
  ]);
  expect(capacity.weight('kilo', undefined, start + 6050)).toBe(0.5);
});

it('keeps a confirmed shared quota deadline as a distinct hard hold with the named-route policy', () => {
  const marked = routerFixture({ adaptiveCapacity: observedPressure(), respectQuotaCooldown: true });
  const defaultNamed = routerFixture({ adaptiveCapacity: observedPressure() });
  for (const fixture of [marked, defaultNamed]) {
    let active = true;
    vi.spyOn(fixture.observation, 'sharedQuotaRetryAt').mockImplementation(id => active && id === 'kilo' ? start + 7000 : undefined);
    expect(fixture.router.cooldown('kilo')).toEqual({ until: start + 7000, code: 'quota' });
    expect(fixture.router.evaluateRouteEligibility(fixture.sources[0]!, request)).toBe('cooldown');
    expect(fixture.router.evaluateRouteEligibility(fixture.sources[0]!, { ...request, model: 'kilo' })).toBe(
      fixture === marked ? 'cooldown' : undefined
    );
    active = false;
    fixture.setNow(start + 7000);
    expect(fixture.router.evaluateRouteEligibility(fixture.sources[0]!, request)).toBeUndefined();
  }
});

it('lets the caller cancel while shared capacity refresh is pending', async () => {
  const fixture = routerFixture();
  const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  vi.spyOn(fixture.observation, 'refreshRoutingHistory').mockImplementation(async () => {
    entered.resolve();
    await finish.promise;
  });
  const controller = new AbortController();
  const running = fixture.router.complete(request, controller.signal);
  await entered.promise;
  try {
    const reason = new SourceError('cancelled', 'Cancelled by test');
    controller.abort(reason);
    await expect(running).rejects.toBe(reason);
    for (const source of fixture.sources) expect(source.complete).not.toHaveBeenCalled();
  } finally { finish.resolve(); }
});
