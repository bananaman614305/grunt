import { expect, it, vi } from 'vitest';
import worker, { FleetSignalsDO } from '../../workers/fleet-signals/worker.js';
import { DEFAULT_TPS, DEFAULT_TTFT_MS, drawPosterior, evidence, update } from './bandit.js';
import { FleetSignals } from './signals.js';

it('caps each installation, requires a quorum, checkpoints and serves a conditional cached snapshot', async () => {
  const rows = new Map();
  let alarm: number | null = null;
  let initialized: Promise<void>;
  const storage = { list: async () => new Map(rows), put: async (key: string, value: unknown) => rows.set(key, structuredClone(value)),
    getAlarm: async () => alarm, setAlarm: async (at: number) => { alarm = at; } };
  const start = () => new FleetSignalsDO({ storage, blockConcurrencyWhile: (fn: () => Promise<void>) => { initialized = fn(); } });
  let collector = start();
  await initialized!;
  const url = 'https://signals.grunt.run/v4/signals.json';
  const cache = new Map<string, Response>();
  vi.stubGlobal('caches', { default: { match: async (key: Request) => cache.get(key.url)?.clone(),
    put: async (key: Request, response: Response) => cache.set(key.url, response) } });
  const env = { FLEET: { get: () => collector, idFromName: () => 'fleet' } };
  const send = (request: Request) => worker.fetch(request, env, { waitUntil: () => {} });
  try {
    for (const id of ['a', 'b', 'c']) {
      const response = await send(new Request(new URL('/v4/ping', url), { method: 'POST', body: JSON.stringify({
        installHash: id.repeat(64), outcomes: Array.from({ length: 100 }, () => ({ route: 'runcrate', ok: false, tools: true })) }) }));
      expect(response.status).toBe(204);
      if (id !== 'c') expect((await (await collector.fetch(new Request(url))).json()).routes).toEqual({});
    }
    // A third active install that reports success cannot supply failure quorum.
    for (const id of ['a', 'b', 'c']) {
      await send(new Request(new URL('/v4/ping', url), { method: 'POST', body: JSON.stringify({ installHash: id.repeat(64),
        outcomes: Array.from({ length: 100 }, () => ({ route: 'zro', ok: id === 'c', tools: true })) }) }));
    }
    expect((await (await collector.fetch(new Request(url))).json()).routes.zro).toMatchObject({
      fleetMultiplier: 1, toolMultiplier: 1, prior: { beta: 1, toolBeta: 1 }
    });
    expect(alarm).toBeGreaterThan(Date.now());
    await collector.alarm();
    collector = start(); await initialized!;
    expect((await send(new Request(new URL('/', url)))).status).toBe(404);
    const head = await send(new Request(url, { method: 'HEAD' }));
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
    cache.get(url)!.headers.set('cache-control', 'public, max-age=14400');
    const snapshot = await send(new Request(url));
    expect(head.headers.get('etag')).toBe(snapshot.headers.get('etag'));
    const prior = (await snapshot.json()).routes.runcrate.prior;
    expect(prior.distinctInstalls).toBe(3);
    expect(prior.beta).toBeGreaterThan(24);
    expect(prior.beta).toBeLessThanOrEqual(25);
    expect(prior.toolBeta).toBe(prior.beta);
    expect(snapshot.headers.get('cache-control')).toContain('max-age=30');
    expect((await send(new Request(url, { headers: { 'if-none-match': snapshot.headers.get('etag')! } }))).status).toBe(304);
  } finally { vi.unstubAllGlobals(); }
});

it('rotates the daily hash, drains failed batches, and leaves opt-out silent', async () => {
  const batches: { installHash: string; outcomes: unknown[] }[] = [];
  const fetcher = async (_url: RequestInfo | URL, init?: RequestInit) => {
    batches.push(JSON.parse(String(init?.body)));
    throw new Error('offline');
  };
  let now = Date.UTC(2026, 11, 1);
  const sender = new FleetSignals(undefined, fetcher, () => now, async () => 'private install seed');
  for (let day = 0; day < 2; day++) {
    sender.enqueue('kilo', 'quota', true);
    sender.enqueue('kilo', 'ok', true, 100, 20);
    await sender.flush(); await sender.flush();
    now += 86400_000;
  }
  const silent = new FleetSignals(undefined, fetcher);
  silent.enqueue('kilo', 'upstream', false); await silent.flush();
  expect(batches).toHaveLength(2);
  expect(batches[0]!.installHash).toMatch(/^[a-f0-9]{64}$/);
  expect(batches[0]!.installHash).not.toBe(batches[1]!.installHash);
  expect(batches[0]!.outcomes).toEqual([{ route: 'kilo', ok: true, tools: true, ttft: 100, tps: 20 }]);
});

it('replaces failure-only worker fallback speeds with conservative defaults while preserving reliability evidence', async () => {
  const rows = new Map();
  let alarm: number | null = null;
  let initialized: Promise<void>;
  const storage = { list: async () => new Map(rows), put: async (key: string, value: unknown) => rows.set(key, structuredClone(value)),
    getAlarm: async () => alarm, setAlarm: async (at: number) => { alarm = at; } };
  const collector = new FleetSignalsDO({ storage, blockConcurrencyWhile: (fn: () => Promise<void>) => { initialized = fn(); } });
  await initialized!;
  const url = 'https://signals.grunt.run/v4/signals.json';
  const cache = new Map<string, Response>();
  vi.stubGlobal('caches', { default: { match: async (key: Request) => cache.get(key.url)?.clone(),
    put: async (key: Request, response: Response) => cache.set(key.url, response) } });
  const env = { FLEET: { get: () => collector, idFromName: () => 'fleet' } };
  const send = (request: Request) => worker.fetch(request, env, { waitUntil: () => {} });
  try {
    for (const id of ['a', 'b', 'c']) {
      // Failure-only pings for runcrate (zero wins -> worker emits fallback 1000ms / 20 tok/s).
      await send(new Request(new URL('/v4/ping', url), { method: 'POST', body: JSON.stringify({
        installHash: id.repeat(64), outcomes: [{ route: 'runcrate', ok: false, tools: true }, { route: 'runcrate', ok: false, tools: true }]
      }) }));
      // Measured winning pings for tokenharbor.
      await send(new Request(new URL('/v4/ping', url), { method: 'POST', body: JSON.stringify({
        installHash: id.repeat(64), outcomes: [{ route: 'tokenharbor', ok: true, tools: true, ttft: 900, tps: 50 }]
      }) }));
    }
    const rawSnapshot = await (await send(new Request(url))).json();
    expect(rawSnapshot.routes.runcrate.prior).toMatchObject({ alpha: 1, toolAlpha: 1, ttftP50Ms: 1000, tpsP50: 20 });
    expect(rawSnapshot.routes.runcrate.prior.beta).toBeGreaterThan(6);

    const signals = new FleetSignals(url, async () => send(new Request(url)));
    await signals.refresh();
    const failingPrior = signals.prior('runcrate')!;
    expect(failingPrior.alpha).toBe(1);
    expect(failingPrior.toolAlpha).toBe(1);
    expect(failingPrior.beta).toBe(rawSnapshot.routes.runcrate.prior.beta);
    expect(failingPrior.toolBeta).toBe(rawSnapshot.routes.runcrate.prior.toolBeta);
    expect(failingPrior.ttftP50Ms).toBe(DEFAULT_TTFT_MS);
    expect(failingPrior.tpsP50).toBe(DEFAULT_TPS);

    // A route with measured wins keeps its measured fleet speed.
    const healthyPrior = signals.prior('tokenharbor')!;
    expect(healthyPrior.alpha).toBeGreaterThan(1);
    expect(healthyPrior.ttftP50Ms).toBe(900);
    expect(healthyPrior.tpsP50).toBe(50);

    // After a 2-hour idle gap, a locally proven route without fleet data still beats the failure-only route.
    const provenLocal = evidence(undefined, 0);
    for (let i = 0; i < 4; i++) update(provenLocal, true, { ttft: 2500, tps: 25 });
    const decayedProven = evidence(provenLocal, 2 * 60 * 60_000);
    const emptyLocal = evidence(undefined, 0);
    const provenWins = Array.from({ length: 20 }, (_, i) => drawPosterior(['zro', 'runcrate'] as const, route => ({
      local: route === 'zro' ? decayedProven : emptyLocal,
      prior: route === 'runcrate' ? failingPrior : undefined
    }), true, () => (i + 0.5) / 20)).filter(id => id === 'zro').length;
    expect(provenWins).toBeGreaterThanOrEqual(16);
  } finally { vi.unstubAllGlobals(); }
});

it('accepts Fleet Signals outcomes for routes published in v5-apps.json', async () => {
  const rows = new Map();
  let initialized: Promise<void>;
  const storage = { list: async () => new Map(rows), put: async (key: string, value: unknown) => rows.set(key, structuredClone(value)),
    getAlarm: async () => null, setAlarm: async () => {} };
  const collector = new FleetSignalsDO({ storage, blockConcurrencyWhile: (fn: () => Promise<void>) => { initialized = fn(); } });
  await initialized!;
  const env = { FLEET: { get: () => collector, idFromName: () => 'fleet' } };
  for (const id of ['a', 'b', 'c']) {
    const response = await worker.fetch(new Request('https://signals.grunt.run/v4/ping', { method: 'POST', body: JSON.stringify({
      installHash: id.repeat(64), outcomes: [{ route: 'hermes', ok: true, tools: true }]
    }) }), env, { waitUntil: () => {} });
    expect(response.status).toBe(204);
  }
  await collector.alarm();
  expect((await (await collector.fetch(new Request('https://signals.grunt.run/v4/signals.json'))).json()).routes.hermes).toBeDefined();
});
