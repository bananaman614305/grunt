import { legacyKiloRegistry } from './fixtures/kilo-registry.js';
import { expect, it } from 'vitest';
import { FleetSignals } from './signals.js';
import { drawPosterior, evidence, update, HALF_LIFE } from './bandit.js';
import { buildSignals } from '../../scripts/build-signals.mjs';
import { historicalRegistry } from './fixtures/declarative-transport.js';
import { classify, endpoint, frontierOffer } from '../../scripts/registry-drift-check.mjs';

const now = new Date('2026-12-03T12:00:00Z');
function overlay(values: Record<string, number>) {
  return buildSignals([{ route: 'kilo', weekOk: 200, weekInstalls: 10, ...values }], new Set(['kilo']), now);
}
it('requires quorum within the fault class and never charges quota to a fleet route', () => {
  for (const installs of [1, 2]) expect(overlay({ installs: 10, transientInstalls: installs, transientFail: 200 }).routes.kilo.fleetMultiplier).toBe(1);
  expect(overlay({ installs: 10, quota: 200 }).routes.kilo.fleetMultiplier).toBe(1);
  const { kilo } = overlay({ installs: 4, toolInstalls: 3, toolFault: 20, signupInstalls: 3, signupFailed: 8 }).routes;
  expect(kilo.fleetMultiplier).toBe(1);
  expect(kilo.toolMultiplier).toBeLessThan(.1);
  expect(kilo.signupWeight).toBe(0);
  const nonFinite = overlay({ installs: 4, ok: Number.POSITIVE_INFINITY, transientFail: Number.NEGATIVE_INFINITY, fastLatency: Number.NaN }).routes.kilo;
  expect(nonFinite.fast.ok).toBe(0);
  expect(nonFinite.fast.transientFail).toBe(0);
  expect(nonFinite.fast.ttftP50Ms).toBe(0);
});
it('revalidates by ETag, retains valid cached signals across transient errors, and expires after MAX_AGE', async () => {
  let clock = +now, status = 200, body = JSON.stringify(overlay({ installs: 3, transientInstalls: 3, transientFail: 50 }));
  const tags: (string | null)[] = [];
  const signals = new FleetSignals('https://example.invalid', async (_, init) => {
    tags.push(new Headers(init?.headers).get('if-none-match'));
    return new Response(status === 304 ? null : body, { status, headers: { etag: '"one"' } });
  }, () => clock);
  expect(signals.prior('kilo')).toBeUndefined();
  await signals.refresh();
  expect(signals.prior('unknown')).toBeUndefined();
  const degraded = signals.prior('kilo');
  expect(degraded).toBeDefined();
  expect(degraded!.alpha / (degraded!.alpha + degraded!.beta)).toBeLessThan(.5);
  status = 304;
  await signals.refresh();
  expect(tags).toEqual([null, '"one"']);
  status = 200;
  const populated = body;
  body = JSON.stringify({ generatedAt: now.toISOString(), routes: {} });
  await signals.refresh();
  expect(signals.prior('kilo')).toBeUndefined();
  expect(signals.signup('kilo')).toBe(1);
  body = populated;
  await signals.refresh();
  status = 503;
  await signals.refresh();
  expect(signals.prior('kilo')).toEqual(degraded);
  status = 200; body = '{';
  await signals.refresh();
  expect(signals.prior('kilo')).toEqual(degraded);
  clock += 2 * 60 * 60000 + 1;
  expect(signals.prior('kilo')).toBeUndefined();
});
it('uses a bounded fleet prior at cold start and gives fresh local evidence immediate weight', () => {
  const local = evidence(undefined, 0), neutral = evidence(undefined, 0);
  const prior = { alpha: 1, beta: 100, toolAlpha: 1, toolBeta: 100, ttftP50Ms: 1000, tpsP50: 20, distinctInstalls: 5 };
  const share = () => Array.from({ length: 100 }, (_, i) => drawPosterior([true, false], route =>
    ({ local: route ? local : neutral, prior: route ? prior : undefined }), false, () => (i + .5) / 100)).filter(Boolean).length;
  expect(share()).toBeLessThan(40);
  for (let i = 0; i < 3; i++) update(local, true, { ttft: 100, tps: 80 });
  expect(share()).toBeGreaterThan(60);
  expect(share()).toBe(share());
  expect(evidence(local, HALF_LIFE).wins).toBe(1.5);
});
it('keeps a proven working route strongly preferred over a failing or unproven route after a 2-hour idle gap', () => {
  expect(HALF_LIFE).toBe(4 * 60 * 60_000);
  const proven = evidence(undefined, 0);
  const failing = evidence(undefined, 0);
  const unproven = evidence(undefined, 0);
  for (let i = 0; i < 6; i++) update(proven, true, { ttft: 2500, tps: 30 });
  for (let i = 0; i < 4; i++) update(failing, false);
  const twoHours = 2 * 60 * 60_000;
  const decayedProven = evidence(proven, twoHours);
  const decayedFailing = evidence(failing, twoHours);
  const decayedUnproven = evidence(unproven, twoHours);
  const vsFailing = Array.from({ length: 100 }, (_, i) => drawPosterior(['proven', 'failing'] as const, route => ({
    local: route === 'proven' ? decayedProven : decayedFailing, prior: undefined
  }), false, () => (i + .5) / 100)).filter(r => r === 'proven').length;
  const vsUnproven = Array.from({ length: 100 }, (_, i) => drawPosterior(['proven', 'unproven'] as const, route => ({
    local: route === 'proven' ? decayedProven : decayedUnproven, prior: undefined
  }), false, () => (i + .5) / 100)).filter(r => r === 'proven').length;
  expect(vsFailing).toBeGreaterThanOrEqual(85);
  expect(vsUnproven).toBeGreaterThanOrEqual(65);
  expect(vsUnproven).toBeLessThan(100);
});
it('distinguishes a catalog outage from confirmed disappearance, sustained failure and expiry', () => {
  const adapter = { model: 'known', id: 'route' };
  let state;
  for (let day = 1; day <= 7; day++) {
    const next = classify(adapter, { status: 'failed', http: 503 }, state, { transientInstalls: 3, ok: 0 }, '2026-12-0' + day);
    expect(Boolean(next.report.retirement)).toBe(day === 7);
    if (day < 7) expect(Boolean(next.report.probation)).toBe(day >= 2);
    expect(next.report.evidence).toHaveLength(day);
    expect(next.report.evidence[0]).toMatchObject({ date: '2026-12-01', status: 'failed', http: 503, fleet: { transientInstalls: 3, ok: 0 } });
    state = next.state;
  }
  const catalog = { status: 'ok', models: ['free'], free: ['free'] };
  expect(classify(adapter, catalog, { models: ['known'], catalogDate: '2026-12-02' }, {}, '2026-12-03').report).toMatchObject({ missing: ['known'], promotions: ['free'], retirement: 'previously listed models disappeared' });
  expect(classify({ ...adapter, expires: '2026-12-02' }, { status: 'unavailable' }, {}, {}, '2026-12-03').report.retirement).toBe('expired offer');
});

it('resolves live, poor and candidate catalogs from API metadata and leaves unsupported adapters unprobed', () => {
  const rows = [...historicalRegistry().adapters, ...(legacyKiloRegistry.candidates ?? [])];
  for (const [id, url] of Object.entries({
    kilo: 'https://ai-gateway.kilo.ai/api/v1/models', orcarouter: 'https://api.orcarouter.ai/v1/models',
    gemini: 'https://generativelanguage.googleapis.com/v1beta/openai/models',
    kyrune: 'https://kyrune.com/api/v1/models', axforge: 'https://api.axforge.ai/v1/models', copilot: undefined
  })) {
    const adapter = rows.find(row => row.id === id);
    expect(adapter).toBeDefined();
    expect(endpoint(historicalRegistry(), adapter)).toBe(url);
  }
});
it('requires explicit zero price and generation capability for a frontier promotion', () => {
  const offer = { id: 'deepseek-v4.1-flash-free', endpoint_capabilities: ['chat_completions'], pricing: { prompt: '0', completion: '0' } };
  expect(frontierOffer(offer)).toBe(true);
  expect(frontierOffer({ ...offer, endpoint_capabilities: [] })).toBe(false);
  for (const id of ['Qwen3Guard-Gen-8B', 'Qwen3Guard-Stream-8B', 'gpt-5-moderation', 'deepseek-v4-classifier', 'qwen3-0.6b']) {
    expect(frontierOffer({ ...offer, id })).toBe(false);
  }
});
it('revalidates the public R2 object and expires its original timestamp after publication stops', async () => {
  const object = 'https://signals.grunt.run/v4/signals.json';
  let clock = +now, reads = 0;
  const signals = new FleetSignals(undefined, async (url, init) => {
    if (url === 'https://grunt.run/v4/signals.json') return Response.redirect(object, 302);
    expect(url).toBe(object);
    if (reads++ > 0) {
      expect(new Headers(init?.headers).get('if-none-match')).toBe('"last-good"');
      return new Response(null, { status: 304 });
    }
    return Response.json(overlay({ installs: 3, transientInstalls: 3, transientFail: 30 }), { headers: { ETag: '"last-good"' } });
  }, () => clock);
  await signals.refresh();
  expect(signals.prior('kilo')).toBeDefined();
  clock += 900000;
  await signals.refresh();
  expect(signals.prior('kilo')).toBeDefined();
  clock += 7200000;
  await signals.refresh();
  expect(signals.prior('kilo')).toBeUndefined();
  expect(reads).toBe(3);
});

it('rejects future publications on cold start and preserves cached priors across timeouts until MAX_AGE expires', async () => {
  let mode = 'future', clock = +now;
  const signals = new FleetSignals(undefined, async () => {
    if (mode === 'timeout') throw new DOMException('deadline', 'TimeoutError');
    return Response.json({ ...overlay({ installs: 3, transientInstalls: 3, transientFail: 20 }),
      generatedAt: new Date(+now + (mode === 'future' ? 60000 : 100)).toISOString() });
  }, () => clock);
  await signals.refresh();
  expect(signals.prior('kilo')).toBeUndefined();
  mode = 'valid';
  await signals.refresh();
  const cached = signals.prior('kilo');
  expect(cached).toBeDefined();
  for (const failure of ['timeout', 'future']) {
    mode = failure;
    await signals.refresh();
    expect(signals.prior('kilo')).toEqual(cached);
  }
  clock += 2 * 60 * 60000 + 101;
  expect(signals.prior('kilo')).toBeUndefined();
});
