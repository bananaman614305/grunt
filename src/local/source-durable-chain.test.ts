import { legacyKiloRegistry } from './fixtures/kilo-registry.js';
import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Sources, SourceError } from './source.js';
import type { ModelRequest, Source } from './source.js';
import { createLocalApp } from './api.js';
import { RoutingHistory } from './routing-history.js';
import { admitListed } from './fixtures/admitted-models.js';
import { historicalAdapter } from './fixtures/declarative-transport.js';

const roots: string[] = [], stores: RoutingHistory[] = [], pools: Sources[] = [];
const request: ModelRequest = { model: 'grunt', messages: [{ role: 'user', content: 'synthetic' }], tools: [], cwd: '/tmp', stream: false };
const fake = (id: string): Source => ({ id, available: vi.fn(async () => true), complete: vi.fn(async () => ({ text: id })) });
afterEach(async () => {
  await Promise.all(pools.splice(0).map(pool => pool.close()));
  await Promise.all(stores.splice(0).map(store => store.close()));
  await Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true })));
  vi.restoreAllMocks();
});
async function restarted(now: number, until: number) {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-mixed-cooldown-')); roots.push(directory);
  const seed = await RoutingHistory.open(directory);
  await seed.failure('perch', new SourceError('quota', 'Preserved runtime cooldown'), (until - now) / 1000, false, now);
  await seed.close();
  const store = await RoutingHistory.open(directory); stores.push(store);
  const legacy = fake('codex'), held = fake('perch'), fallback = fake('kilo');
  const pool = new Sources([legacy, held, fallback]); pools.push(pool);
  pool.setChainRegistry(() => admitListed({ ...legacyKiloRegistry, adapters: legacyKiloRegistry.adapters.filter(row => ['perch', 'kilo'].includes(row.id)) }));
  await pool.setRoutingHistory(store);
  return { pool, legacy, held, fallback, store };
}

it('exposes exact cold-restored quota deadlines in a mixed fixed-chain status without disabling legacy sources', async () => {
  const now = 1795213386458, until = 1795219200875;
  vi.spyOn(Date, 'now').mockReturnValue(now);
  const { pool, legacy, held, fallback, store } = await restarted(now, until);
  expect(pool.status().sources.find(row => row.id === 'perch')).toMatchObject({ state: 'limited', errorCode: 'quota', retryAt: until });
  expect(pool.status().sources.find(row => row.id === 'codex')?.state).not.toBe('disabled');
  for (const source of [legacy, held, fallback]) {
    expect(source.available).not.toHaveBeenCalled(); expect(source.complete).not.toHaveBeenCalled();
  }
  expect((await store.snapshot(now)).performance).toEqual([]);
});

it('honors restored quota for automatic routing, lets a named request through, and resumes the same fixed order after expiry', async () => {
  let now = 10000; const until = 70003;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const { pool, legacy, held, fallback } = await restarted(now, until);
  const order: string[] = [];
  vi.mocked(legacy.complete).mockImplementation(async () => { order.push('codex'); throw new SourceError('upstream', 'synthetic'); });
  vi.mocked(held.complete).mockImplementation(async () => { order.push('perch'); return { text: 'perch' }; });
  vi.mocked(fallback.complete).mockImplementation(async () => { order.push('kilo'); return { text: 'kilo' }; });
  expect((await pool.complete(request, new AbortController().signal)).text).toBe('kilo');
  expect(order).toEqual(['codex', 'kilo']);
  expect(held.complete).not.toHaveBeenCalled();
  // A request that names the held source still reaches it.
  expect((await pool.complete({ ...request, model: 'perch' }, new AbortController().signal)).text).toBe('perch');
  expect(held.complete).toHaveBeenCalledOnce();
  now = until + 1; order.length = 0;
  expect((await pool.complete(request, new AbortController().signal)).text).toBe('perch');
  expect(order).toEqual(['codex', 'perch']);
});

it('applies the model gate to registered sources in an ordered chain over HTTP while preserving order and exact-name access', async () => {
  const makePool = (scored: boolean) => {
    const kenari = { ...fake('kenari'), supportsFunctionTools: true };
    const local = { ...fake('custom-local'), supportsFunctionTools: true };
    const pool = new Sources([kenari, local]);
    pools.push(pool);
    pool.setChainRegistry(
      () => ({
        ...legacyKiloRegistry,
        retired: [],
        adapters: [{ ...historicalAdapter('kenari'), model: scored ? 'deepseek-v4.1-flash' : 'kenari-fixture-auto' }]
      })
    );
    return { pool, kenari, local, app: createLocalApp(pool) };
  };

  const unscored = makePool(false);
  const autoUnscored = await unscored.app.request('http://127.0.0.1:8788/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'grunt', messages: [{ role: 'user', content: 'hi' }] })
  });
  expect(autoUnscored.status).toBe(200);
  expect(autoUnscored.headers.get('X-Grunt-Source')).toBe('custom-local');
  expect(unscored.kenari.complete).not.toHaveBeenCalled();

  const statusUnscored = await (await unscored.app.request('http://127.0.0.1:8788/v1/status')).json() as {
    pool?: { readyCount: number };
    sources: { id: string; routable?: boolean; admission?: { score: number; reason: string } }[];
  };
  expect(statusUnscored.sources.find(row => row.id === 'kenari')).toMatchObject({
    routable: false,
    admission: { score: 0, reason: expect.stringContaining('skipped in automatic routing') }
  });

  // Explicit named requests still reach kenari even when its model is unscored (0).
  const named = await unscored.app.request('http://127.0.0.1:8788/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'kenari', messages: [{ role: 'user', content: 'hi' }] })
  });
  expect(named.status).toBe(200);
  expect(named.headers.get('X-Grunt-Source')).toBe('kenari');
  expect(unscored.kenari.complete).toHaveBeenCalledOnce();

  // With a positively scored model, ordered-chain source order puts kenari ahead of custom-local.
  const scored = makePool(true);
  const autoScored = await scored.app.request('http://127.0.0.1:8788/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'grunt', messages: [{ role: 'user', content: 'hi' }] })
  });
  expect(autoScored.status).toBe(200);
  expect(autoScored.headers.get('X-Grunt-Source')).toBe('kenari');
  expect(scored.local.complete).not.toHaveBeenCalled();
});

it.each(['ordered-chain', 'weighted'] as const)('applies active gate-miss holds to status and automatic readiness in %s mode while preserving named access', async mode => {
  let now = 100_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  let failGate = true;
  const zro: Source = {
    id: 'zro',
    supportsFunctionTools: true,
    available: vi.fn(async () => true),
    complete: vi.fn(async req => {
      if (req.model === 'grunt' && failGate) {
        throw new SourceError('refused', 'zro has no admitted live model', undefined, undefined, { failureReason: 'request_model' });
      }
      return { text: `zro:${req.model}` };
    })
  };
  const fallback: Source = {
    id: mode === 'ordered-chain' ? 'custom-local' : 'runcrate',
    supportsFunctionTools: true,
    available: vi.fn(async () => true),
    complete: vi.fn(async () => ({ text: 'fallback' }))
  };
  const reg = {
    ...legacyKiloRegistry,
    adapters: legacyKiloRegistry.adapters.filter(row => row.id === 'zro' || row.id === fallback.id)
  };
  const pool = mode === 'ordered-chain'
    ? new Sources([zro, fallback])
    : new Sources([zro, fallback], {
      registry: () => reg,
      now: () => now,
      random: () => 0.5,
      fleetPrior: id => id === 'zro'
        ? { alpha: 50, beta: 1, toolAlpha: 50, toolBeta: 1, distinctInstalls: 10, ttftP50Ms: 100, tpsP50: 100 }
        : { alpha: 1, beta: 50, toolAlpha: 1, toolBeta: 50, distinctInstalls: 10, ttftP50Ms: 5000, tpsP50: 5 }
    });
  pools.push(pool);
  if (mode === 'ordered-chain') pool.setChainRegistry(() => reg);
  const app = createLocalApp(pool);

  // Prime positive availability on zro so it starts ready before the live gate miss.
  expect(await pool.available(zro)).toBe(true);
  expect(pool.readyRoute('zro')).toBe(true);

  let turn = 0;
  const post = (model: string) => app.request('http://127.0.0.1:8788/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-opencode-session-id': `gate-miss-${mode}-${++turn}` },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] })
  });
  const readStatus = async () => await (await app.request('http://127.0.0.1:8788/v1/status')).json() as {
    pool: { readyCount: number; toolReadyCount: number };
    sources: { id: string; routable?: boolean; toolRoutable?: boolean; retryAt?: number }[];
  };

  // First automatic request hits a live gate miss on zro and falls back.
  const first = await post('grunt');
  expect(first.status).toBe(200);
  expect(first.headers.get('X-Grunt-Source')).toBe(fallback.id);
  expect(zro.complete).toHaveBeenCalledTimes(1);

  // During the 60s gate-miss hold: automatic readiness and /v1/status report zro non-routable and exclude it from readyCount.
  expect(pool.readyRoute('zro')).toBe(false);
  expect(pool.dispatchEligible('zro', request)).toBe(false);
  expect(pool.dispatchEligible('zro', { ...request, model: 'zro' })).toBe(true);
  const heldStatus = await readStatus();
  expect(heldStatus.sources.find(row => row.id === 'zro')).toMatchObject({
    routable: false,
    toolRoutable: false,
    retryAt: now + 60_000
  });
  expect(heldStatus.pool.readyCount).toBe(1); // fallback only, not zro
  expect(heldStatus.pool.toolReadyCount).toBe(1);

  // Next automatic request skips zro without calling it; maintenance and named requests still reach zro.
  const second = await post('grunt');
  expect(second.status).toBe(200);
  expect(second.headers.get('X-Grunt-Source')).toBe(fallback.id);
  expect(zro.complete).toHaveBeenCalledTimes(1);

  // Exact-source maintenance check must NOT defer as quota during a model-gate miss.
  const maint = await pool.check('zro', AbortSignal.timeout(2000));
  expect(maint).toMatchObject({ outcome: 'passed', evidence: 'reply' });
  expect(zro.complete).toHaveBeenCalledTimes(2);
  // Gate-miss hold remains scoped to automatic routing until expiry.
  expect(pool.readyRoute('zro')).toBe(false);
  expect((await readStatus()).sources.find(row => row.id === 'zro')).toMatchObject({
    routable: false,
    toolRoutable: false,
    retryAt: now + 60_000
  });

  const named = await post('zro');
  expect(named.status).toBe(200);
  expect(named.headers.get('X-Grunt-Source')).toBe('zro');
  expect(zro.complete).toHaveBeenCalledTimes(3);

  // After the 60s gate-miss hold expires, zro returns to routable/toolRoutable/readyCount and serves automatic traffic once its model qualifies.
  failGate = false;
  now += 60_001;
  expect(pool.readyRoute('zro')).toBe(true);
  expect(pool.dispatchEligible('zro', request)).toBe(true);
  const expiredStatus = await readStatus();
  expect(expiredStatus.sources.find(row => row.id === 'zro')).toMatchObject({
    routable: true,
    toolRoutable: true
  });
  expect(expiredStatus.sources.find(row => row.id === 'zro')).not.toHaveProperty('retryAt');
  expect(expiredStatus.pool.readyCount).toBe(2);
  expect(expiredStatus.pool.toolReadyCount).toBe(2);

  const restored = await post('grunt');
  expect(restored.status).toBe(200);
  expect(restored.headers.get('X-Grunt-Source')).toBe('zro');
  expect(zro.complete).toHaveBeenCalledTimes(4);

  // Genuine quota holds still defer maintenance with code: 'quota'.
  vi.mocked(zro.complete).mockRejectedValueOnce(new SourceError('quota', 'zro quota exhausted', 120));
  const quotaFailed = await post('zro');
  expect(quotaFailed.status).toBe(429);
  const deferred = await pool.check('zro', AbortSignal.timeout(2000));
  expect(deferred).toMatchObject({ outcome: 'deferred', code: 'quota', retryAt: now + 120_000 });
});

function singleRoute(source: Source, mode: 'fixed' | 'weighted') {
  const registry = () => legacyKiloRegistry;
  const pool = new Sources([source], mode === 'weighted' ? { registry } : undefined);
  pools.push(pool);
  if (mode === 'fixed') pool.setChainRegistry(registry);
  const app = createLocalApp(pool);
  return () => app.request('http://127.0.0.1:8788/v1/chat/completions', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-opencode-session-id': crypto.randomUUID() },
    body: JSON.stringify({ model: 'grunt', messages: request.messages })
  });
}

it.each(['fixed', 'weighted'] as const)('resolves a retired route with a size cap in %s routing', async mode => {
  const source = { ...fake('zro'), accountRefused: () => true, maxRequestBytes: 1 };
  const response = await singleRoute(source, mode)();
  expect(response.status).toBe(mode === 'fixed' ? 429 : 400);
  if (mode === 'fixed') expect(response.headers.get('X-Grunt-Pool-State')).toBe('globally_exhausted');
  else expect((await response.json()).error.message).toContain('size limit');
  expect(source.complete).not.toHaveBeenCalled();
});

it.each(['fixed', 'weighted'] as const)('preserves the retry delay for a paced recovery trial in %s routing', async mode => {
  const release = Promise.withResolvers<void>();
  const source: Source = { ...fake('zro'), refusalDeadline: () => Date.now() - 1 };
  vi.mocked(source.complete).mockImplementation(async () => { await release.promise; return { text: 'ok' }; });
  const post = singleRoute(source, mode);
  const trial = post();
  try {
    await vi.waitFor(() => expect(source.complete).toHaveBeenCalledOnce());
    const retryAt = Date.now() + 15_000;
    source.localLimit = () => ({ reason: 'local_pacing', retryAt });
    const response = await post();
    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBe(mode === 'fixed' ? '15' : '60');
    expect(source.complete).toHaveBeenCalledOnce();
  } finally {
    release.resolve();
    await trial;
  }
});
