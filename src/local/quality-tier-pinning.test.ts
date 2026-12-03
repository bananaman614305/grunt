import { afterEach, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bundledRegistry } from '../registry.js';
import type { Adapter } from '../registry.js';
import { createLocalApp, decode } from './api.js';
import { configurePi, onPath } from './harnesses.js';
import { RegistrySync } from './registry.js';
import { SESSION_IDLE_TTL_MS, StickyRouter, fitRank } from './routing.js';
import { AVAILABILITY_NEGATIVE_MS, DEGRADED_MIN_SAMPLES, DEGRADED_TRIAL_COOLDOWN_MS, SourceStatus, ZERO_TOOL_ANOMALY_THRESHOLD } from './source-status.js';
import { PoolExhaustedError, RequestError, SourceError, Sources } from './source.js';
import type { ModelRequest, Source } from './source.js';
import { serve } from '@hono/node-server';

const readTool = { type: 'function' as const, function: { name: 'read', parameters: { type: 'object' } } };
const routers: StickyRouter[] = [];
const pools: Sources[] = [];
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(routers.splice(0).map(router => router.close()));
  await Promise.all(pools.splice(0).map(pool => pool.close()));
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function makeSource(id: string, opts: { available?: Source['available']; complete?: Source['complete']; bridged?: boolean } = {}): Source & { available: ReturnType<typeof vi.fn>; complete: ReturnType<typeof vi.fn> } {
  return {
    id,
    supportsFunctionTools: true,
    inferenceOnly: true,
    ...(opts.bridged ? { jsonToolBridge: true } : {}),
    available: vi.fn(opts.available ?? (async () => true)),
    complete: vi.fn(opts.complete ?? (async () => ({ text: id })))
  };
}

function adapterOf(id: string, patch: Partial<Adapter> = {}): Adapter {
  return { ...bundledRegistry.adapters.find(a => a.id === id)!, ...patch };
}

function ask(content: string, patch: Partial<ModelRequest> = {}): ModelRequest {
  return { model: 'grunt', messages: [{ role: 'user', content }], cwd: '/tmp', tools: [readTool], stream: false, ...patch };
}

it('never draws weak/fast last-resort models (fit: poor) while any slower primary route is eligible', async () => {
  let now = 10_000;
  const primary = makeSource('zro', { complete: async () => { now += 55_000; return { text: 'zro' }; } });
  const weakFast = makeSource('gemini', { complete: async () => { now += 400; return { text: 'gemini' }; } });
  const weakCf = makeSource('cloudflare', { complete: async () => { now += 400; return { text: 'cloudflare' }; } });
  const observation = new SourceStatus([primary.id, weakFast.id, weakCf.id], () => now);
  // Seed latency history: weak routes are >100x faster (max 4x routingWeight) and primary is slow (0.25x).
  for (let i = 0; i < 5; i++) {
    await observation.complete(primary, ask(`seed-p-${i}`, { publicContext: true }), AbortSignal.timeout(1000));
    await observation.complete(weakFast, ask(`seed-g-${i}`, { publicContext: true }), AbortSignal.timeout(1000));
    await observation.complete(weakCf, ask(`seed-c-${i}`, { publicContext: true }), AbortSignal.timeout(1000));
  }
  expect(observation.routingWeight(weakFast.id, false, 'interactive-tools')).toBeGreaterThan(observation.routingWeight(primary.id, false, 'interactive-tools') * 10);
  primary.complete.mockClear();
  weakFast.complete.mockClear();
  weakCf.complete.mockClear();

  const skipped: Array<{ source: string; reason: string }> = [];
  for (const draw of [0, 0.25, 0.5, 0.75, 0.99]) {
    const router = new StickyRouter([weakFast, weakCf, primary], {
      observation,
      registry: () => ({ ...bundledRegistry, adapters: [adapterOf('gemini'), adapterOf('cloudflare'), adapterOf('zro')] }),
      random: () => draw,
      now: () => now,
      observe: (source, reason, isSkipped) => { if (isSkipped) skipped.push({ source, reason }); }
    });
    routers.push(router);
    const result = await router.complete(ask(`coding turn ${draw}`), AbortSignal.timeout(2000));
    expect(result.text).toBe('zro');
  }
  expect(weakFast.complete).not.toHaveBeenCalled();
  expect(weakCf.complete).not.toHaveBeenCalled();
  expect(skipped.some(entry => entry.source === 'gemini' && entry.reason === 'quality_tier_preferred')).toBe(true);
});

it('forbids fit: poor routes on automatic tool-calling draws even when all primary routes are down or unconfigured, while preserving text-only fallback', async () => {
  const primary = makeSource('zro');
  const lastResort = makeSource('gemini');
  primary.complete.mockRejectedValue(new SourceError('quota', 'zro quota exhausted', 3600));
  const router = new StickyRouter([primary, lastResort], {
    registry: () => ({ ...bundledRegistry, adapters: [adapterOf('zro'), adapterOf('gemini')] }),
    random: () => 0
  });
  routers.push(router);

  const err = await router.complete(ask('all primary down with tools'), AbortSignal.timeout(2000)).catch(e => e);
  expect(err).toBeInstanceOf(PoolExhaustedError);
  expect(err).not.toBeInstanceOf(RequestError);
  expect(primary.complete).toHaveBeenCalledOnce();
  expect(lastResort.complete).not.toHaveBeenCalled();

  // Plain text-only requests can still fall back to fit: poor last-resort routes.
  const textResult = await router.complete(ask('all primary down text only', { tools: [] }), AbortSignal.timeout(2000));
  expect(textResult.text).toBe('gemini');
  expect(lastResort.complete).toHaveBeenCalledOnce();
});

it('leaves a text-only last-resort (fit: poor) pin as soon as a primary route recovers on a follow-up in the same session', async () => {
  let now = 50_000;
  const primary = makeSource('zro');
  const lastResort = makeSource('gemini');
  primary.complete.mockRejectedValueOnce(new SourceError('quota', 'zro quota exhausted', 60));
  const skipped: Array<{ source: string; reason: string }> = [];
  const router = new StickyRouter([primary, lastResort], {
    registry: () => ({ ...bundledRegistry, adapters: [adapterOf('zro'), adapterOf('gemini')] }),
    random: () => 0,
    now: () => now,
    observe: (source, reason, isSkipped) => { if (isSkipped) skipped.push({ source, reason }); }
  });
  routers.push(router);

  // Turn 1: primary hits quota cooldown -> text-only session temporarily served by last-resort gemini.
  const turn1 = await router.complete(ask('outage turn 1', { sessionId: 'recover-sess-1', tools: [] }), AbortSignal.timeout(2000));
  expect(turn1.text).toBe('gemini');

  // Primary cooldown expires while session is still well within its 30-min idle TTL.
  now += 61_000;
  const turn2 = await router.complete(ask('follow up after recovery', { sessionId: 'recover-sess-1', tools: [] }), AbortSignal.timeout(2000));
  expect(turn2.text).toBe('zro');
  expect(skipped.some(entry => entry.source === 'gemini' && entry.reason === 'quality_tier_preferred')).toBe(true);

  // Turn 3 stays pinned on the recovered primary route.
  const turn3 = await router.complete(ask('follow up 3', { sessionId: 'recover-sess-1', tools: [] }), AbortSignal.timeout(2000));
  expect(turn3.text).toBe('zro');
  expect(lastResort.complete).toHaveBeenCalledOnce();
});

it('waits within the cold settle window for a probing primary route before honoring a text-only last-resort pin', async () => {
  let now = 100_000;
  let primaryUp = false;
  const primary = makeSource('zro', {
    available: async () => {
      if (!primaryUp) return false;
      await new Promise(r => setTimeout(r, 50));
      return true;
    }
  });
  const lastResort = makeSource('gemini');
  const router = new StickyRouter([primary, lastResort], {
    registry: () => ({ ...bundledRegistry, adapters: [adapterOf('zro'), adapterOf('gemini')] }),
    random: () => 0,
    now: () => now
  });
  routers.push(router);

  // Turn 1: primary is unavailable -> text-only session falls back to last-resort gemini.
  const turn1 = await router.complete(ask('probe outage turn 1', { sessionId: 'recover-probe-1', tools: [] }), AbortSignal.timeout(2000));
  expect(turn1.text).toBe('gemini');

  // Primary comes back online after negative availability cache expires, with an async probe (< COLD_PROBE_SETTLE_MS).
  primaryUp = true;
  now += AVAILABILITY_NEGATIVE_MS + 1;
  const turn2 = await router.complete(ask('probe recovery turn 2', { sessionId: 'recover-probe-1', tools: [] }), AbortSignal.timeout(3000));
  expect(turn2.text).toBe('zro');
  expect(lastResort.complete).toHaveBeenCalledOnce();
});

it('moves a session already pinned to reflection-beam onto a primary route after a live registry downgrade to fit poor', async () => {
  const syncDir = await mkdtemp(join(tmpdir(), 'grunt-live-downgrade-'));
  dirs.push(syncDir);
  const previousPublished = '2026-11-30T03:25:00.000Z';
  expect(Date.parse(bundledRegistry.published)).toBeGreaterThan(Date.parse(previousPublished));

  // Start with a 0.10.34-era registry snapshot where reflection-beam and primary routes had no fit rating (possible).
  const preFixRegistry = {
    ...structuredClone(bundledRegistry),
    published: previousPublished,
    adapters: bundledRegistry.adapters.map(adapter => {
      if (!['reflection-beam', 'beatapi', 'tokenharbor'].includes(adapter.id)) return adapter;
      const { fit: _fit, ...withoutFit } = adapter;
      return withoutFit;
    })
  };
  let liveRegistry = preFixRegistry;
  const sync = new RegistrySync({
    directory: syncDir,
    fetcher: async () => Response.json(bundledRegistry, { headers: { ETag: '"quarantine-unproven"' } }),
    changed: updated => { liveRegistry = updated; }
  });
  // Seed RegistrySync with the pre-fix floor as a running 0.10.34 daemon would have before the live pull.
  sync.current = preFixRegistry;

  try {
    // Case 1: primary route (beatapi) is already ready when the live registry downgrade lands.
    const beamReady = makeSource('reflection-beam');
    const beatapi = makeSource('beatapi');
    const skipped: Array<{ source: string; reason: string }> = [];
    const readyRouter = new StickyRouter([beamReady, beatapi], {
      registry: () => liveRegistry,
      random: () => 0,
      observe: (source, reason, isSkipped) => { if (isSkipped) skipped.push({ source, reason }); }
    });
    routers.push(readyRouter);

    // Turn 1 pins the session to reflection-beam while fit is still possible.
    const readyTurn1 = await readyRouter.complete(ask('apm turn 1', { sessionId: 'apm-pinned-ready' }), AbortSignal.timeout(2000));
    expect(readyTurn1.text).toBe('reflection-beam');

    // Case 2: primary route (tokenharbor) is unprobed/cold and resolves asynchronously within COLD_PROBE_SETTLE_MS.
    const beamProbe = makeSource('reflection-beam');
    let probePrimary = false;
    const tokenharbor = makeSource('tokenharbor', {
      available: async () => {
        if (!probePrimary) return false;
        await new Promise(r => setTimeout(r, 50));
        return true;
      }
    });
    let now = 200_000;
    const probeRouter = new StickyRouter([beamProbe, tokenharbor], {
      registry: () => liveRegistry,
      random: () => 0,
      now: () => now
    });
    routers.push(probeRouter);

    const probeTurn1 = await probeRouter.complete(ask('apm cold turn 1', { sessionId: 'apm-pinned-probe' }), AbortSignal.timeout(2000));
    expect(probeTurn1.text).toBe('reflection-beam');

    // Live RegistrySync refresh pulls the updated registry marking reflection-beam fit: 'poor'.
    await sync.sync();
    expect(Date.parse(liveRegistry.published)).toBeGreaterThan(Date.parse(previousPublished));
    expect(liveRegistry.adapters.find(a => a.id === 'reflection-beam')?.fit).toBe('poor');

    // Next turn on Case 1 immediately leaves reflection-beam for already-ready primary beatapi and stays pinned there.
    const readyTurn2 = await readyRouter.complete(ask('apm turn 2', { sessionId: 'apm-pinned-ready' }), AbortSignal.timeout(2000));
    expect(readyTurn2.text).toBe('beatapi');
    expect(skipped.some(entry => entry.source === 'reflection-beam' && entry.reason === 'quality_tier_preferred')).toBe(true);
    const readyTurn3 = await readyRouter.complete(ask('apm turn 3', { sessionId: 'apm-pinned-ready' }), AbortSignal.timeout(2000));
    expect(readyTurn3.text).toBe('beatapi');
    expect(beamReady.complete).toHaveBeenCalledOnce();

    // Next turn on Case 2 waits within COLD_PROBE_SETTLE_MS for tokenharbor's probe and moves off reflection-beam.
    probePrimary = true;
    now += AVAILABILITY_NEGATIVE_MS + 1;
    const probeTurn2 = await probeRouter.complete(ask('apm cold turn 2', { sessionId: 'apm-pinned-probe' }), AbortSignal.timeout(3000));
    expect(probeTurn2.text).toBe('tokenharbor');
    const probeTurn3 = await probeRouter.complete(ask('apm cold turn 3', { sessionId: 'apm-pinned-probe' }), AbortSignal.timeout(2000));
    expect(probeTurn3.text).toBe('tokenharbor');
    expect(beamProbe.complete).toHaveBeenCalledOnce();
  } finally {
    await sync.close();
  }
});

it('waits within the cold settle window so a fast last-resort probe never beats a probing primary route', async () => {
  const weakFast = makeSource('gemini', { available: async () => { await new Promise(r => setTimeout(r, 10)); return true; } });
  const primarySlow = makeSource('zro', { available: async () => { await new Promise(r => setTimeout(r, 80)); return true; } });
  const router = new StickyRouter([weakFast, primarySlow], {
    registry: () => ({ ...bundledRegistry, adapters: [adapterOf('gemini'), adapterOf('zro')] }),
    random: () => 0
  });
  routers.push(router);

  const result = await router.complete(ask('cold start'), AbortSignal.timeout(3000));
  expect(result.text).toBe('zro');
  expect(weakFast.complete).not.toHaveBeenCalled();
});

it('shares a busy primary route rather than leaking a turn to an idle last-resort route', async () => {
  let release!: () => void;
  const primary = makeSource('zro');
  primary.complete.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve({ text: 'zro-1' }); }));
  const weakIdle = makeSource('gemini');
  const router = new StickyRouter([primary, weakIdle], {
    registry: () => ({ ...bundledRegistry, adapters: [adapterOf('zro'), adapterOf('gemini')] }),
    random: () => 0
  });
  routers.push(router);

  const first = router.complete(ask('chat 1', { sessionId: 's1' }), AbortSignal.timeout(3000));
  await vi.waitFor(() => expect(primary.complete).toHaveBeenCalledOnce());
  const second = router.complete(ask('chat 2', { sessionId: 's2' }), AbortSignal.timeout(3000));
  expect((await second).text).toBe('zro');
  expect(weakIdle.complete).not.toHaveBeenCalled();
  release();
  expect((await first).text).toBe('zro-1');
});

it('never lets latency promote a possible route over a slower great route, and never hedges onto a lower quality tier', async () => {
  expect(fitRank('great')).toBe(0);
  expect(fitRank('possible')).toBe(1);
  expect(fitRank(undefined)).toBe(1);
  expect(fitRank('poor')).toBe(2);

  let now = 10_000;
  const greatSlow = makeSource('zro', { complete: async () => { now += 55_000; return { text: 'zro' }; } });
  const possibleFast = makeSource('kilo', { complete: async () => { now += 400; return { text: 'kilo' }; } });
  const observation = new SourceStatus([greatSlow.id, possibleFast.id], () => now);
  for (let i = 0; i < 5; i++) {
    await observation.complete(greatSlow, ask(`g-${i}`), AbortSignal.timeout(1000));
    await observation.complete(possibleFast, ask(`p-${i}`), AbortSignal.timeout(1000));
  }
  greatSlow.complete.mockClear();
  possibleFast.complete.mockClear();

  const router = new StickyRouter([possibleFast, greatSlow], {
    observation,
    registry: () => ({
      ...bundledRegistry,
      adapters: [adapterOf('kilo', { fit: 'possible', weight: 0.9 }), adapterOf('zro', { fit: 'great', weight: 0.1 })]
    }),
    random: () => 0,
    now: () => now,
    hedgeAfterMs: 10
  });
  routers.push(router);

  // Even when greatSlow takes > hedgeAfterMs before answering, possibleFast must NEVER be hedged into the race.
  greatSlow.complete.mockImplementationOnce(async () => {
    await new Promise(r => setTimeout(r, 40));
    return { text: 'zro-slow-win' };
  });
  const result = await router.complete(ask('tier check'), AbortSignal.timeout(3000));
  expect(result.text).toBe('zro-slow-win');
  expect(possibleFast.complete).not.toHaveBeenCalled();
});

it('demotes a degraded great route behind healthy peers, unpins a degraded session, and recovers via a bounded half-open trial', async () => {
  let now = 100_000;
  const degradedGreat = makeSource('beatapi', { complete: async () => ({ text: 'beatapi' }) });
  const healthyPossible = makeSource('kilo', { complete: async () => ({ text: 'kilo' }) });
  const observation = new SourceStatus([degradedGreat.id, healthyPossible.id], () => now);
  const router = new StickyRouter([degradedGreat, healthyPossible], {
    observation,
    registry: () => ({
      ...bundledRegistry,
      adapters: [adapterOf('beatapi', { fit: 'great', weight: 0.5 }), adapterOf('kilo', { fit: 'possible', weight: 0.5 })]
    }),
    random: () => 0,
    now: () => now
  });
  routers.push(router);

  // Turn 1 binds the session to healthy beatapi (great > possible).
  expect((await router.complete(ask('turn 1', { sessionId: 'degrade-sess' }), AbortSignal.timeout(2000))).text).toBe('beatapi');
  expect(observation.routeHealth('beatapi', 'interactive-tools').state).toBe('healthy');

  // Seed repeated deadline timeouts on beatapi until it crosses DEGRADED_MIN_SAMPLES.
  degradedGreat.complete.mockRejectedValue(new SourceError('timeout', 'beatapi deadline'));
  for (let i = 0; i < DEGRADED_MIN_SAMPLES; i++) {
    now += 1000;
    await expect(observation.complete(degradedGreat, ask(`timeout-${i}`), AbortSignal.timeout(1000))).rejects.toThrow();
  }
  expect(observation.routeHealth('beatapi', 'interactive-tools')).toMatchObject({ state: 'degraded', trialDue: false });

  // Clear beatapi's availability mark (simulating cooldown expiry) while its rolling health remains degraded.
  degradedGreat.complete.mockResolvedValue({ text: 'beatapi-healed' });
  observation.healthy('beatapi');
  // Even though beatapi is fit: great and the session was pinned to it, healthy possible (kilo) now wins!
  expect((await router.complete(ask('turn 2', { sessionId: 'degrade-sess' }), AbortSignal.timeout(2000))).text).toBe('kilo');
  expect((await router.complete(ask('fresh turn'), AbortSignal.timeout(2000))).text).toBe('kilo');

  // After DEGRADED_TRIAL_COOLDOWN_MS, beatapi re-enters for one bounded half-open trial and recovers to healthy on clean pass.
  now += DEGRADED_TRIAL_COOLDOWN_MS + 1;
  expect(observation.routeHealth('beatapi', 'interactive-tools')).toMatchObject({ state: 'degraded', trialDue: true });
  expect((await router.complete(ask('half-open trial'), AbortSignal.timeout(2000))).text).toBe('beatapi-healed');
  expect(observation.routeHealth('beatapi', 'interactive-tools').state).toBe('healthy');
  // Subsequent turns stay on recovered great route beatapi.
  expect((await router.complete(ask('post-recovery'), AbortSignal.timeout(2000))).text).toBe('beatapi-healed');
});

it('keeps legitimate tool_choice auto text finishes passing while flagging sustained zero-tool anomalies for tool probe verification', async () => {
  const now = 50_000;
  const silent = makeSource('kilo', { complete: async () => ({ text: 'Plain text final answer.' }) });
  const observation = new SourceStatus([silent.id], () => now);
  const router = new StickyRouter([silent], {
    observation,
    registry: () => ({ ...bundledRegistry, adapters: [adapterOf('kilo', { fit: 'possible', weight: 1 })] }),
    now: () => now
  });
  routers.push(router);

  // Normal text-only replies when tools are merely offered (no expectedFunctionCall) must NEVER fail over falsely.
  for (let i = 0; i < ZERO_TOOL_ANOMALY_THRESHOLD + 1; i++) {
    const reply = await router.complete(ask(`auto turn ${i}`), AbortSignal.timeout(2000));
    expect(reply.text).toBe('Plain text final answer.');
  }
  expect(observation.hasToolAnomaly('kilo')).toBe(true);
  expect(router.needsToolProbe('kilo')).toBe(true);
  await expect(router.complete(ask('quarantined'), AbortSignal.timeout(2000))).rejects.toThrow();
  router.verified('kilo', false);
  expect(observation.hasToolAnomaly('kilo')).toBe(true);
  router.verified('kilo', true);
  silent.complete.mockResolvedValueOnce({ text: '', calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{}' } }] });
  const toolReply = await router.complete(ask('real tool turn'), AbortSignal.timeout(2000));
  expect(toolReply.calls).toHaveLength(1);
  expect(observation.hasToolAnomaly('kilo')).toBe(false);
  expect(router.needsToolProbe('kilo')).toBe(false);
});

it('does not hedge a healthy already-pinned session continuation onto another provider', async () => {
  const a = makeSource('zro');
  const b = makeSource('kilo');
  const router = new StickyRouter([a, b], {
    registry: () => ({ ...bundledRegistry, adapters: [adapterOf('zro', { fit: 'possible', weight: 0.5 }), adapterOf('kilo', { fit: 'possible', weight: 0.5 })] }),
    random: () => 0,
    hedgeAfterMs: 10
  });
  routers.push(router);

  // Turn 1 binds session to zro.
  expect((await router.complete(ask('turn 1', { sessionId: 'pinned-1' }), AbortSignal.timeout(2000))).text).toBe('zro');
  // Turn 2 is slow (> hedgeAfterMs) on zro, but stays pinned without racing kilo.
  a.complete.mockImplementationOnce(async () => {
    await new Promise(r => setTimeout(r, 45));
    return { text: 'zro-turn-2' };
  });
  expect((await router.complete(ask('turn 2', { sessionId: 'pinned-1' }), AbortSignal.timeout(2000))).text).toBe('zro-turn-2');
  expect(b.complete).not.toHaveBeenCalled();
});

it('extracts native session IDs across headers and wire formats without falsely pinning static user IDs', () => {
  expect(decode({ model: 'grunt', messages: [{ role: 'user', content: 'hi' }], prompt_cache_key: 'cache-1' }, 'chat', '/tmp').sessionId).toBe('cache-1');
  expect(decode({ model: 'grunt', messages: [{ role: 'user', content: 'hi' }], session_id: 'body-sess' }, 'chat', '/tmp').sessionId).toBe('body-sess');
  expect(decode({ model: 'grunt', input: 'hi', conversation: 'conv-abc' }, 'responses', '/tmp').sessionId).toBe('conv-abc');
  expect(decode({ model: 'grunt', input: 'hi', conversation: { id: 'conv-obj-1' } }, 'responses', '/tmp').sessionId).toBe('conv-obj-1');
  expect(decode({ model: 'grunt', input: 'hi', client_metadata: { session_id: 'codex-meta-1' } }, 'responses', '/tmp').sessionId).toBe('codex-meta-1');
  expect(decode({ model: 'grunt', input: 'hi', previous_response_id: 'resp_prev_1' }, 'responses', '/tmp').sessionId).toBe('resp_prev_1');
  expect(decode({ model: 'grunt', messages: [{ role: 'user', content: 'hi' }], metadata: { session_id: 'meta-sess' } }, 'messages', '/tmp').sessionId).toBe('meta-sess');
  expect(decode({ model: 'grunt', messages: [{ role: 'user', content: 'hi' }], metadata: { user_id: 'user_abc_account_123_session_claude-42' } }, 'messages', '/tmp').sessionId).toBe('claude-42');
  expect(decode({ model: 'grunt', messages: [{ role: 'user', content: 'hi' }], metadata: { user_id: '{"device_id":"d1","session_id":"claude-json-9"}' } }, 'messages', '/tmp').sessionId).toBe('claude-json-9');
  // Static user_id without a session identifier must not collapse unrelated conversations.
  expect(decode({ model: 'grunt', messages: [{ role: 'user', content: 'hi' }], metadata: { user_id: 'user_static_only' } }, 'messages', '/tmp').sessionId).toBeUndefined();
});

it('pins multi-turn sessions across Claude Code (/v1/messages), Codex (/v1/responses), OpenCode, Responses chains, and generic fallback clients', async () => {
  let draw = 0;
  const a = makeSource('zro');
  const b = makeSource('kilo');
  const pool = new Sources([a, b], {
    registry: () => ({ ...bundledRegistry, adapters: [adapterOf('zro', { fit: 'possible', weight: 0.5 }), adapterOf('kilo', { fit: 'possible', weight: 0.5 })] }),
    random: () => draw
  });
  pools.push(pool);
  const app = createLocalApp(pool, { cwd: '/tmp' });
  const postTo = (path: string, body: Record<string, unknown>, headers: Record<string, string> = {}) =>
    app.request(`http://127.0.0.1:8788/v1/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ model: 'grunt', ...body })
    });

  // 1. Claude Code (/v1/messages) with x-claude-code-session-id + metadata.user_id JSON session_id
  draw = 0;
  const claude1 = await postTo('messages', {
    messages: [{ role: 'user', content: 'claude turn 1' }],
    metadata: { user_id: JSON.stringify({ device_id: 'dev1', session_id: 'claude-sess-1' }) }
  }, { 'x-claude-code-session-id': 'claude-sess-1' });
  expect(claude1.status).toBe(200);
  expect(claude1.headers.get('X-Grunt-Source')).toBe('zro');
  draw = 0.99;
  const claude2 = await postTo('messages', {
    messages: [{ role: 'user', content: 'claude turn 1' }, { role: 'assistant', content: 'zro' }, { role: 'user', content: 'claude turn 2' }],
    metadata: { user_id: JSON.stringify({ device_id: 'dev1', session_id: 'claude-sess-1' }) }
  }, { 'x-claude-code-session-id': 'claude-sess-1' });
  expect(claude2.headers.get('X-Grunt-Source')).toBe('zro');
  const claudeNew = await postTo('messages', {
    messages: [{ role: 'user', content: 'claude new session' }],
    metadata: { user_id: JSON.stringify({ device_id: 'dev1', session_id: 'claude-sess-2' }) }
  }, { 'x-claude-code-session-id': 'claude-sess-2' });
  expect(claudeNew.headers.get('X-Grunt-Source')).toBe('kilo');

  // 2. Codex (/v1/responses) with session-id header + prompt_cache_key + client_metadata.session_id
  draw = 0;
  const codex1 = await postTo('responses', {
    input: 'codex turn 1',
    prompt_cache_key: 'codex-sess-1',
    client_metadata: { session_id: 'codex-sess-1' }
  }, { 'session-id': 'codex-sess-1' });
  expect(codex1.status).toBe(200);
  expect(codex1.headers.get('X-Grunt-Source')).toBe('zro');
  draw = 0.99;
  const codex2 = await postTo('responses', {
    input: [{ role: 'user', content: 'codex turn 1' }, { role: 'assistant', content: 'zro' }, { role: 'user', content: 'codex turn 2' }],
    prompt_cache_key: 'codex-sess-1',
    client_metadata: { session_id: 'codex-sess-1' }
  }, { 'session-id': 'codex-sess-1' });
  expect(codex2.headers.get('X-Grunt-Source')).toBe('zro');
  const codexNew = await postTo('responses', {
    input: 'codex turn 1',
    prompt_cache_key: 'codex-sess-2'
  }, { 'session-id': 'codex-sess-2' });
  expect(codexNew.headers.get('X-Grunt-Source')).toBe('kilo');

  // 3. OpenCode (/v1/chat/completions) with x-opencode-session-id header
  draw = 0;
  const oc1 = await postTo('chat/completions', { messages: [{ role: 'user', content: 'oc turn 1' }] }, { 'x-opencode-session-id': 'ses_oc_1' });
  expect(oc1.headers.get('X-Grunt-Source')).toBe('zro');
  draw = 0.99;
  const oc2 = await postTo('chat/completions', { messages: [{ role: 'user', content: 'oc turn 1' }, { role: 'assistant', content: 'zro' }, { role: 'user', content: 'oc turn 2' }] }, { 'x-opencode-session-id': 'ses_oc_1' });
  expect(oc2.headers.get('X-Grunt-Source')).toBe('zro');
  const ocNew = await postTo('chat/completions', { messages: [{ role: 'user', content: 'oc turn 1' }] }, { 'x-opencode-session-id': 'ses_oc_2' });
  expect(ocNew.headers.get('X-Grunt-Source')).toBe('kilo');

  // 4. Responses API previous_response_id multi-turn chain (no explicit session header)
  draw = 0;
  const resp1 = await postTo('responses', { input: 'chained responses start' });
  expect(resp1.status).toBe(200);
  expect(resp1.headers.get('X-Grunt-Source')).toBe('zro');
  const resp1Body = await resp1.json() as { id: string };
  draw = 0.99;
  const resp2 = await postTo('responses', { input: 'chained follow up 2', previous_response_id: resp1Body.id });
  expect(resp2.headers.get('X-Grunt-Source')).toBe('zro');
  const resp2Body = await resp2.json() as { id: string };
  const resp3 = await postTo('responses', { input: 'chained follow up 3', previous_response_id: resp2Body.id });
  expect(resp3.headers.get('X-Grunt-Source')).toBe('zro');

  // 5. Generic client with NO session ID: anchored to first user turn + cwd
  draw = 0;
  const gen1 = await postTo('chat/completions', { messages: [{ role: 'user', content: 'generic conversation alpha' }] });
  expect(gen1.headers.get('X-Grunt-Source')).toBe('zro');
  draw = 0.99;
  const gen2 = await postTo('chat/completions', {
    messages: [
      { role: 'user', content: 'generic conversation alpha' },
      { role: 'assistant', content: 'zro' },
      { role: 'user', content: 'generic follow-up message' }
    ]
  });
  expect(gen2.headers.get('X-Grunt-Source')).toBe('zro');
  // Distinct generic conversation in the same cwd draws fresh (kilo).
  const genOther = await postTo('chat/completions', { messages: [{ role: 'user', content: 'generic conversation beta' }] });
  expect(genOther.headers.get('X-Grunt-Source')).toBe('kilo');
});

it('preserves scratch cwd and session pin under daemon defaults (no cwd option) for Responses chains and explicit session IDs', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'grunt-daemon-defaults-'));
  dirs.push(stateDir);
  vi.stubEnv('XDG_STATE_HOME', stateDir);

  let draw = 0;
  const observedCwds: string[] = [];
  const a = makeSource('zro', { complete: async req => { observedCwds.push(req.cwd); return { text: 'zro' }; } });
  const b = makeSource('kilo', { complete: async req => { observedCwds.push(req.cwd); return { text: 'kilo' }; } });
  const pool = new Sources([a, b], {
    registry: () => ({ ...bundledRegistry, adapters: [adapterOf('zro', { fit: 'possible', weight: 0.5 }), adapterOf('kilo', { fit: 'possible', weight: 0.5 })] }),
    random: () => draw
  });
  pools.push(pool);
  // Daemon defaults: no options.cwd and no cwd in requests.
  const app = createLocalApp(pool);
  const postTo = (path: string, body: Record<string, unknown>, headers: Record<string, string> = {}) =>
    app.request(`http://127.0.0.1:8788/v1/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ model: 'grunt', ...body })
    });

  // 1. Responses previous_response_id chain sending ONLY new input on follow-ups (no cwd, no session header).
  draw = 0;
  const resp1 = await postTo('responses', { input: 'daemon chain turn 1' });
  expect(resp1.status).toBe(200);
  expect(resp1.headers.get('X-Grunt-Source')).toBe('zro');
  const resp1Body = await resp1.json() as { id: string };

  draw = 0.99;
  const resp2 = await postTo('responses', { input: 'daemon chain turn 2', previous_response_id: resp1Body.id });
  expect(resp2.status).toBe(200);
  expect(resp2.headers.get('X-Grunt-Source')).toBe('zro');
  const resp2Body = await resp2.json() as { id: string };

  const resp3 = await postTo('responses', { input: 'daemon chain turn 3', previous_response_id: resp2Body.id });
  expect(resp3.status).toBe(200);
  expect(resp3.headers.get('X-Grunt-Source')).toBe('zro');
  expect(observedCwds).toHaveLength(3);
  expect(observedCwds[1]).toBe(observedCwds[0]);
  expect(observedCwds[2]).toBe(observedCwds[0]);

  // 2. Explicit session ID header (X-Grunt-Session-Id) without cwd when Turn 2 sends only a new user message.
  observedCwds.length = 0;
  draw = 0;
  const s1 = await postTo('chat/completions', { messages: [{ role: 'user', content: 'session alpha turn 1' }] }, { 'X-Grunt-Session-Id': 'daemon-sess-1' });
  expect(s1.headers.get('X-Grunt-Source')).toBe('zro');
  draw = 0.99;
  const s2 = await postTo('chat/completions', { messages: [{ role: 'user', content: 'completely different turn 2' }] }, { 'X-Grunt-Session-Id': 'daemon-sess-1' });
  expect(s2.headers.get('X-Grunt-Source')).toBe('zro');
  expect(observedCwds).toHaveLength(2);
  expect(observedCwds[1]).toBe(observedCwds[0]);

  // Distinct session ID with the same opening message gets a distinct scratch cwd and fresh draw.
  const sNew = await postTo('chat/completions', { messages: [{ role: 'user', content: 'session alpha turn 1' }] }, { 'X-Grunt-Session-Id': 'daemon-sess-2' });
  expect(sNew.headers.get('X-Grunt-Source')).toBe('kilo');
  expect(observedCwds[2]).not.toBe(observedCwds[0]);

  // 3. Body session key (prompt_cache_key) without cwd when Turn 2 sends only a new input string.
  observedCwds.length = 0;
  draw = 0;
  const p1 = await postTo('responses', { input: 'codex turn 1', prompt_cache_key: 'daemon-pk-1' });
  expect(p1.headers.get('X-Grunt-Source')).toBe('zro');
  draw = 0.99;
  const p2 = await postTo('responses', { input: 'codex turn 2 only', prompt_cache_key: 'daemon-pk-1' });
  expect(p2.headers.get('X-Grunt-Source')).toBe('zro');
  expect(observedCwds).toHaveLength(2);
  expect(observedCwds[1]).toBe(observedCwds[0]);

  // 4. Responses chain where Turn 1 used X-Grunt-Session-Id and Turn 2 omits the header, sending only previous_response_id.
  observedCwds.length = 0;
  draw = 0;
  const h1 = await postTo('responses', { input: 'header chain start' }, { 'X-Grunt-Session-Id': 'daemon-hdr-chain' });
  expect(h1.headers.get('X-Grunt-Source')).toBe('zro');
  const h1Body = await h1.json() as { id: string };
  draw = 0.99;
  const h2 = await postTo('responses', { input: 'header chain follow up', previous_response_id: h1Body.id });
  expect(h2.headers.get('X-Grunt-Source')).toBe('zro');
  expect(observedCwds).toHaveLength(2);
  expect(observedCwds[1]).toBe(observedCwds[0]);
});

it('pins multi-turn HTTP conversations by X-Grunt-Session-Id and native headers, isolates concurrent sessions, and expires idle sessions', async () => {
  let now = 100_000;
  let draw = 0;
  const a = makeSource('zro');
  const b = makeSource('kilo');
  const pool = new Sources([a, b], {
    registry: () => ({ ...bundledRegistry, adapters: [adapterOf('zro', { fit: 'possible', weight: 0.5 }), adapterOf('kilo', { fit: 'possible', weight: 0.5 })] }),
    random: () => draw,
    now: () => now
  });
  pools.push(pool);
  const app = createLocalApp(pool, { cwd: '/tmp' });

  const post = (body: Record<string, unknown>, headers: Record<string, string> = {}) =>
    app.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ model: 'grunt', ...body })
    });

  // Turn 1 of session-1 draws zro.
  const r1 = await post({ messages: [{ role: 'user', content: 'first prompt' }] }, { 'X-Grunt-Session-Id': 'pi-sess-1' });
  expect(r1.status).toBe(200);
  expect(r1.headers.get('X-Grunt-Source')).toBe('zro');

  // Shift random so any fresh draw picks kilo.
  draw = 0.99;

  // Turn 2 of session-1 has a brand-new user message, but stays pinned to zro!
  const r2 = await post(
    { messages: [{ role: 'user', content: 'first prompt' }, { role: 'assistant', content: 'zro' }, { role: 'user', content: 'follow up question' }] },
    { 'X-Grunt-Session-Id': 'pi-sess-1' }
  );
  expect(r2.status).toBe(200);
  expect(r2.headers.get('X-Grunt-Source')).toBe('zro');

  // X-Grunt-Session-Id overrides body prompt_cache_key.
  const r2Override = await post(
    { messages: [{ role: 'user', content: 'another follow up' }], prompt_cache_key: 'different-body-key' },
    { 'X-Grunt-Session-Id': 'pi-sess-1' }
  );
  expect(r2Override.status).toBe(200);
  expect(r2Override.headers.get('X-Grunt-Source')).toBe('zro');

  // A new session ID gets a fresh draw (kilo).
  const rNew = await post({ messages: [{ role: 'user', content: 'first prompt' }] }, { 'X-Grunt-Session-Id': 'pi-sess-2' });
  expect(rNew.status).toBe(200);
  expect(rNew.headers.get('X-Grunt-Source')).toBe('kilo');

  // Pi's compat x-session-id header also pins across turns.
  draw = 0;
  const rCompat1 = await post({ messages: [{ role: 'user', content: 'compat turn 1' }] }, { 'x-session-id': 'pi-compat-1' });
  expect(rCompat1.headers.get('X-Grunt-Source')).toBe('zro');
  draw = 0.99;
  const rCompat2 = await post({ messages: [{ role: 'user', content: 'compat turn 2' }] }, { 'x-session-id': 'pi-compat-1' });
  expect(rCompat2.headers.get('X-Grunt-Source')).toBe('zro');

  // After idle expiry (> 30 min), pi-sess-1 expires and draws fresh (kilo).
  now += SESSION_IDLE_TTL_MS + 1;
  const rExpired = await post({ messages: [{ role: 'user', content: 'after idle' }] }, { 'X-Grunt-Session-Id': 'pi-sess-1' });
  expect(rExpired.status).toBe(200);
  expect(rExpired.headers.get('X-Grunt-Source')).toBe('kilo');
});

function runPi(args: string[], env: NodeJS.ProcessEnv) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn('pi', args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk.toString(); });
    child.stderr.on('data', chunk => { stderr += chunk.toString(); });
    const timer = setTimeout(() => { child.kill(); reject(new Error(`pi timed out: ${stderr}`)); }, 20_000);
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

it('end-to-end with real Pi CLI: pins follow-up turns in the same Pi session and draws fresh for a new Pi session', async () => {
  if (!await onPath('pi')) return;
  const piDir = await mkdtemp(join(tmpdir(), 'grunt-pi-e2e-'));
  dirs.push(piDir);
  const sessionDir = join(piDir, 'sessions');

  let draw = 0;
  const observedHeaders: Array<{ xGruntSessionId?: string; xSessionId?: string; source?: string }> = [];
  const a = makeSource('zro', { complete: async () => ({ text: 'reply-from-zro' }) });
  const b = makeSource('kilo', { complete: async () => ({ text: 'reply-from-kilo' }) });
  const pool = new Sources([a, b], {
    registry: () => ({ ...bundledRegistry, adapters: [adapterOf('zro', { fit: 'possible', weight: 0.5 }), adapterOf('kilo', { fit: 'possible', weight: 0.5 })] }),
    random: () => draw
  });
  pools.push(pool);

  // Pick a free ephemeral port first.
  const port = await new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const chosen = typeof address === 'object' && address ? address.port : 0;
      probe.close(() => resolve(chosen));
    });
    probe.on('error', reject);
  });

  const app = createLocalApp(pool, { cwd: piDir, port });
  const wrapped = app.fetch.bind(app);
  const server = serve({
    hostname: '127.0.0.1',
    port,
    fetch: async (req, env) => {
      const res = await wrapped(req, env);
      if (new URL(req.url).pathname === '/v1/chat/completions') {
        observedHeaders.push({
          xGruntSessionId: req.headers.get('x-grunt-session-id') ?? undefined,
          xSessionId: req.headers.get('x-session-id') ?? undefined,
          source: res.headers.get('x-grunt-source') ?? undefined
        });
      }
      return res;
    }
  });

  try {
    await configurePi(port, { env: { PI_CODING_AGENT_DIR: piDir } });
    const env: NodeJS.ProcessEnv = { ...process.env, PI_CODING_AGENT_DIR: piDir };
    const common = ['--offline', '--no-context-files', '--no-prompt-templates', '--no-skills', '--no-builtin-tools', '--provider', 'grunt', '--model', 'grunt', '--session-dir', sessionDir];

    // Turn 1 of Pi session A -> draws zro.
    const t1 = await runPi([...common, '--session-id', 'pi-session-alpha', '-p', 'Hello turn 1'], env);
    expect(t1.code, t1.stderr).toBe(0);
    expect(t1.stdout).toContain('reply-from-zro');

    // Shift draw so any fresh session picks kilo.
    draw = 0.99;

    // Turn 2 of Pi session A (follow-up user prompt) -> stays pinned to zro!
    const t2 = await runPi([...common, '--session-id', 'pi-session-alpha', '-p', 'Follow up turn 2'], env);
    expect(t2.code, t2.stderr).toBe(0);
    expect(t2.stdout).toContain('reply-from-zro');

    // Turn 3 of Pi session A with --no-extensions -> still pins via models.json compat x-session-id!
    const t3 = await runPi([...common, '--no-extensions', '--session-id', 'pi-session-alpha', '-p', 'Follow up turn 3'], env);
    expect(t3.code, t3.stderr).toBe(0);
    expect(t3.stdout).toContain('reply-from-zro');

    // New Pi session B -> distinct session ID -> draws fresh (kilo)!
    const tNew = await runPi([...common, '--session-id', 'pi-session-beta', '-p', 'Brand new session'], env);
    expect(tNew.code, tNew.stderr).toBe(0);
    expect(tNew.stdout).toContain('reply-from-kilo');

    expect(observedHeaders).toEqual([
      { xGruntSessionId: 'pi-session-alpha', xSessionId: 'pi-session-alpha', source: 'zro' },
      { xGruntSessionId: 'pi-session-alpha', xSessionId: 'pi-session-alpha', source: 'zro' },
      { xGruntSessionId: undefined, xSessionId: 'pi-session-alpha', source: 'zro' },
      { xGruntSessionId: 'pi-session-beta', xSessionId: 'pi-session-beta', source: 'kilo' }
    ]);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}, 30_000);
