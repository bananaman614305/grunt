import { afterEach, expect, it, vi } from 'vitest';
import { bundledRegistry } from '../registry.js';
import { MAX_BENCH_SECONDS, RETIRE_AFTER_FAILURES, StickyRouter } from './routing.js';
import { SourceStatus } from './source-status.js';
import { SourceError } from './source.js';
import type { ModelRequest, Source } from './source.js';
import { DeclarativeApi } from './declarative-api.js';
import { migratedAdapter } from './fixtures/declarative-transport.js';

const millionseekAdapter = migratedAdapter('millionseek');
const MILLIONSEEK_SLOW_UPSTREAM = millionseekAdapter.declarative.streamTiming!.slowUpstream;
// A source's slow-upstream policy can ask for longer benches; the router caps every one at fifteen minutes.
const BASE = Math.min(MILLIONSEEK_SLOW_UPSTREAM.baseSeconds, MAX_BENCH_SECONDS);

const minute = 60000, request: ModelRequest = { model: 'grunt', messages: [{ role: 'user', content: 'hi' }], tools: [], cwd: '/tmp', stream: false };
const routers: StickyRouter[] = [];
afterEach(async () => { await Promise.all(routers.splice(0).map(r => r.close())); vi.restoreAllMocks(); });
const slow = (status: number, extra: { retryAfter?: number } = {}) => new SourceError('upstream', 'gateway', extra.retryAfter, undefined, { httpStatus: status, transport: 'http', endpointLabel: 'chat.completions' });
const timeout = () => new SourceError('timeout', 'produced no output');
const reset = () => new SourceError('upstream', 'reset', undefined, undefined, { networkCode: 'ECONNRESET' });
// 'millionseek' opts into the policy; 'kilo' (a registered adapter) does not.
function setup(policy: boolean) {
  let now = 1_000_000;
  const sources: Source[] = ['millionseek', 'kilo'].map(id => ({ id, available: async () => true, complete: vi.fn(async () => ({ text: 'ok' })),
    ...(policy && id === 'millionseek' ? { slowUpstream: MILLIONSEEK_SLOW_UPSTREAM } : {}) }));
  const status = new SourceStatus(sources.map(s => s.id), () => now);
  const router = new StickyRouter(sources, { registry: () => ({ ...bundledRegistry, adapters: sources.map(s => ({ ...bundledRegistry.adapters.find(a => a.id === s.id)!, weight: 1 })) }), observation: status, now: () => now, random: () => 0 });
  routers.push(router);
  return { router, status, sources, advance: (ms: number) => { now += ms; }, now: () => now,
    // Seconds the source is benched for right after a failure.
    benched: async (id: string, failure: SourceError) => { const at = now; await router.recordFailure(id, failure); return ((router.cooldown(id)?.until ?? at) - at) / 1000; } };
}

it('benches default slow failures for one minute, doubles the next, and resets after success', async () => {
  const t = setup(false);
  expect(await t.benched('millionseek', slow(502))).toBe(60);
  t.advance(60_001);
  expect(await t.benched('millionseek', timeout())).toBe(120);
  t.advance(120_001);
  await t.status.complete(t.sources[0]!, request, new AbortController().signal);
  t.advance(1);
  expect(await t.benched('millionseek', slow(503))).toBe(60);
});
it('benches slow upstream failures for at most fifteen minutes even when the policy asks for longer', async () => {
  const t = setup(true), { baseSeconds, maxSeconds } = MILLIONSEEK_SLOW_UPSTREAM;
  // Any mix of slow failures escalates together: 502, 524, reset, first-output timeout, 503, 529.
  const mix = [slow(502), slow(524), reset(), timeout(), slow(503), slow(529)];
  const seen: number[] = [];
  for (const failure of mix) { seen.push(await t.benched('millionseek', failure)); t.advance(maxSeconds * 1000 + 1); }
  expect(baseSeconds).toBeGreaterThan(MAX_BENCH_SECONDS);
  expect(seen).toEqual(mix.map(() => MAX_BENCH_SECONDS));
  expect(t.router.retired('millionseek')).toBe(false);
});
it('a success resets the escalation', async () => {
  const t = setup(true);
  const t2 = setup(false);
  expect(await t2.benched('millionseek', slow(502))).toBe(60);
  t2.advance(60_001);
  expect(await t2.benched('millionseek', slow(502))).toBe(120);
  t2.advance(120_001);
  await t2.status.complete(t2.sources[0]!, request, new AbortController().signal);
  t2.advance(1);
  expect(await t2.benched('millionseek', timeout())).toBe(60);
  expect(await t.benched('millionseek', slow(502))).toBe(BASE);
});
it('a straggler inside the cooldown is the same episode and does not escalate', async () => {
  const t = setup(true);
  expect(await t.benched('millionseek', slow(502))).toBe(BASE);
  t.advance(2 * minute);
  expect(await t.benched('millionseek', slow(502))).toBe(BASE - 120);
  t.advance(BASE * 1000);
  expect(await t.benched('millionseek', timeout())).toBe(Math.min(BASE * 2, MAX_BENCH_SECONDS));
});
it('a provider Retry-After wins over the policy and over a lower 529 escalation floor', async () => {
  const t = setup(true);
  expect(await t.benched('millionseek', slow(503, { retryAfter: 90 }))).toBe(90);
  t.advance(2 * minute);
  // And it does not count as a slow failure for escalation.
  expect(await t.benched('millionseek', slow(502))).toBe(BASE);
  t.advance(BASE * 1000 + 1);
  // A longer server Retry-After on consecutive HTTP 529 still beats the 60s escalation floor.
  expect(await t.benched('kilo', slow(529, { retryAfter: 11 }))).toBe(11);
  t.advance(12_000);
  expect(await t.benched('kilo', slow(529, { retryAfter: 180 }))).toBe(180);
});
it('failures that are not slow keep the default cooldown', async () => {
  const t = setup(true);
  expect(await t.benched('millionseek', new SourceError('upstream', 'bad body'))).toBe(15 * 60);
  t.advance(16 * minute);
  expect(await t.benched('millionseek', new SourceError('upstream', 'server error', undefined, undefined, { httpStatus: 500 }))).toBe(15 * 60);
  t.advance(16 * minute);
  expect(await t.benched('millionseek', new SourceError('refused', 'no'))).toBe(15 * 60);
});
it('five identical slow failures keep a fifteen-minute bench and never retire the route', async () => {
  const t = setup(true);
  for (let i = 1; i <= RETIRE_AFTER_FAILURES; i++) {
    await t.router.recordFailure('millionseek', slow(502));
    expect(t.router.retired('millionseek')).toBe(false);
    t.advance(MILLIONSEEK_SLOW_UPSTREAM.maxSeconds * 1000 + 1);
  }
  const hold = t.status.routingBackoff('millionseek')!;
  expect(hold.streak).toBe(RETIRE_AFTER_FAILURES);
  expect(hold.until - hold.at).toBe(MAX_BENCH_SECONDS * 1000);
});
it('flapping-outage-streak-reset counts alternating failures without retiring', async () => {
  const t = setup(false);
  for (let i = 1; i <= RETIRE_AFTER_FAILURES; i++) {
    await t.router.recordFailure('millionseek', i % 2 ? timeout() : slow(502));
    const hold = t.status.routingBackoff('millionseek')!;
    expect(hold).toMatchObject({ signature: 'outage:::', streak: i });
    expect(t.router.retired('millionseek')).toBe(false);
    t.advance(hold.until - t.now() + 1);
  }
});
it('millionseek opts in with a longer first cooldown than the default and a bounded cap', () => {
  const source = new DeclarativeApi('millionseek', { adapter: () => millionseekAdapter });
  expect(source.slowUpstream).toEqual(MILLIONSEEK_SLOW_UPSTREAM);
  expect(source.reportsProgress).toBe(true);
  expect(source.firstOutputMs).toBeGreaterThan(48000);
  expect(source.firstOutputMs).toBeLessThan(125000);
});
const rateLimit = (status = 429, retryAfter?: number) => new SourceError('quota', 'rate limited', retryAfter, undefined, { httpStatus: status, transport: 'http', endpointLabel: 'chat.completions' });
it('benches a bare 429 for one minute, doubles each repeat up to fifteen minutes, resets after success, and caps other quota benches', async () => {
  const t = setup(false);
  const seen: number[] = [];
  for (let i = 0; i < 8; i++) {
    const seconds = await t.benched('kilo', rateLimit());
    seen.push(seconds);
    t.advance(seconds * 1000 + 1);
  }
  expect(seen).toEqual([60, 120, 240, 480, 900, 900, 900, 900]);
  await t.status.complete(t.sources[1]!, request, new AbortController().signal);
  t.advance(1);
  expect(await t.benched('kilo', rateLimit())).toBe(60);
  // Retry-After wins; 402 or a quota error without HTTP 429 benches for fifteen minutes.
  t.advance(60_001);
  expect(await t.benched('kilo', rateLimit(429, 90))).toBe(90);
  t.advance(91_000);
  expect(await t.benched('kilo', rateLimit(402))).toBe(MAX_BENCH_SECONDS);
  expect(await t.benched('millionseek', new SourceError('quota', 'daily quota exhausted'))).toBe(MAX_BENCH_SECONDS);
});
