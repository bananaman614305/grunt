import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Sources, SourceError } from './source.js';
import type { ModelRequest, Source } from './source.js';
import { createLocalApp } from './api.js';
import { RoutingHistory } from './routing-history.js';
import { admitListed } from './fixtures/admitted-models.js';
import { bundledRegistry } from '../registry.js';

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
  pool.setChainRegistry(() => admitListed({ ...bundledRegistry, adapters: bundledRegistry.adapters.filter(row => ['perch', 'kilo'].includes(row.id)) }));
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
  const makePool = (experimentalModels: boolean) => {
    const kenari = { ...fake('kenari'), supportsFunctionTools: true };
    const local = { ...fake('custom-local'), supportsFunctionTools: true };
    const pool = new Sources([kenari, local]);
    pools.push(pool);
    pool.setChainRegistry(
      () => ({ ...bundledRegistry, adapters: bundledRegistry.adapters.filter(row => row.id === 'kenari') }),
      undefined,
      experimentalModels
    );
    return { pool, kenari, local, app: createLocalApp(pool) };
  };

  const vanilla = makePool(false);
  const autoVanilla = await vanilla.app.request('http://127.0.0.1:8788/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'grunt', messages: [{ role: 'user', content: 'hi' }] })
  });
  expect(autoVanilla.status).toBe(200);
  expect(autoVanilla.headers.get('X-Grunt-Source')).toBe('custom-local');
  expect(vanilla.kenari.complete).not.toHaveBeenCalled();

  const statusVanilla = await (await vanilla.app.request('http://127.0.0.1:8788/v1/status')).json() as {
    pool?: { readyCount: number };
    sources: { id: string; routable?: boolean; admission?: { grade: string; reason: string } }[];
  };
  expect(statusVanilla.sources.find(row => row.id === 'kenari')).toMatchObject({
    routable: false,
    admission: { grade: 'experimental', reason: expect.stringContaining('skipped in vanilla') }
  });

  // Explicit named requests still reach kenari even in vanilla.
  const named = await vanilla.app.request('http://127.0.0.1:8788/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'kenari', messages: [{ role: 'user', content: 'hi' }] })
  });
  expect(named.status).toBe(200);
  expect(named.headers.get('X-Grunt-Source')).toBe('kenari');
  expect(vanilla.kenari.complete).toHaveBeenCalledOnce();

  // With experimentalModels enabled, ordered-chain source order puts kenari ahead of custom-local.
  const experimental = makePool(true);
  const autoExperimental = await experimental.app.request('http://127.0.0.1:8788/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'grunt', messages: [{ role: 'user', content: 'hi' }] })
  });
  expect(autoExperimental.status).toBe(200);
  expect(autoExperimental.headers.get('X-Grunt-Source')).toBe('kenari');
  expect(experimental.local.complete).not.toHaveBeenCalled();
});
