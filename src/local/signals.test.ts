import { expect, it } from 'vitest';
import { FleetSignals, drawRoute } from './signals.js';
import { nextRoutingPerformance } from './routing-history.js';
import { buildSignals } from '../../scripts/build-signals.mjs';
import { classify } from '../../scripts/registry-drift-check.mjs';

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
});
it('revalidates by ETag and drops missing, expired, malformed or unreachable signals', async () => {
  let clock = +now, status = 200, body = JSON.stringify(overlay({ installs: 3, transientInstalls: 3, transientFail: 50 }));
  const tags: (string | null)[] = [];
  const signals = new FleetSignals('https://example.invalid', async (_, init) => {
    tags.push(new Headers(init?.headers).get('if-none-match'));
    return new Response(status === 304 ? null : body, { status, headers: { etag: '"one"' } });
  }, () => clock);
  expect(signals.weight('kilo', false)).toBe(1);
  await signals.refresh();
  expect(signals.weight('unknown', false)).toBe(1);
  expect(signals.weight('kilo', false)).toBeLessThan(.1);
  status = 304;
  await signals.refresh();
  expect(tags).toEqual([null, '"one"']);
  clock += 2 * 60 * 60000 + 1;
  expect(signals.weight('kilo', false)).toBe(1);
  clock = +now;
  status = 503;
  await signals.refresh();
  expect(signals.weight('kilo', false)).toBe(1);
  status = 200; body = '{';
  await signals.refresh();
  expect(signals.weight('kilo', false)).toBe(1);
});
it('concentrates healthy traffic, preserves canaries during an outage and recovers after three successful probes', async () => {
  const signals = new FleetSignals('https://example.invalid', async () => Response.json(overlay({ installs: 4, transientInstalls: 4, transientFail: 100 })), () => +now);
  let sample = nextRoutingPerformance(undefined, true, 10000, +now);
  const share = () => {
    const routes = [{ weight: 2.3 * signals.weight('kilo', false) * sample.reliability / (1 + sample.failureCostMs / sample.latencyMs) }, { weight: 1 }];
    let hits = 0;
    for (let i = 0; i < 1000; i++) if (drawRoute(routes, (i + .5) / 1000) === routes[0]) hits++;
    return hits / 1000;
  };
  const zeroWeights = [{ weight: 0 }, { weight: 0 }];
  expect(drawRoute(zeroWeights, .25)).toBe(zeroWeights[0]);
  expect(drawRoute(zeroWeights, .75)).toBe(zeroWeights[1]);
  expect(share()).toBeGreaterThan(.8);
  expect(share()).toBeLessThan(.9);
  await signals.refresh();
  for (let i = 0; i < 5; i++) sample = nextRoutingPerformance(sample, false, 10000, +now);
  expect(share()).toBeLessThan(.15);
  expect(share()).toBeGreaterThanOrEqual(.05);
  for (let i = 0; i < 3; i++) {
    signals.observe('kilo', true, false);
    sample = nextRoutingPerformance(sample, true, 10000, +now);
  }
  expect(share()).toBeGreaterThan(.8);
});
it('distinguishes a catalog outage from confirmed disappearance, sustained failure and expiry', () => {
  const adapter = { model: 'known', id: 'route' };
  let state;
  for (let day = 1; day <= 7; day++) {
    const next = classify(adapter, { status: 'failed', http: 503 }, state, { transientInstalls: 3, ok: 0 }, '2026-12-0' + day);
    expect(Boolean(next.report.retirement)).toBe(day === 7);
    if (day < 7) expect(Boolean(next.report.probation)).toBe(day >= 2);
    state = next.state;
  }
  const catalog = { status: 'ok', models: ['free'], free: ['free'] };
  expect(classify(adapter, catalog, { models: ['known'] }, {}, '2026-12-03').report).toMatchObject({ missing: ['known'], promotions: ['free'], retirement: 'previously listed models disappeared' });
  expect(classify({ ...adapter, expires: '2026-12-02' }, { status: 'unavailable' }, {}, {}, '2026-12-03').report.retirement).toBe('expired offer');
});
