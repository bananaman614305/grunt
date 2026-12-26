import { expect, it } from 'vitest';
import { shadowBenchmark, shadowCoverage } from '../../scripts/shadow-routing-benchmark.js';

it('compares matched contested draws and abstains for sparse or sole-route pools', async () => {
  const report = await shadowBenchmark(128);
  expect(report.weight).toBe(0.5);
  expect(report.sparseAbstention).toBe(true);
  expect(report.soleNumesAbstention).toBe(true);
  for (const pool of [report.withIfm, report.withoutIfm]) {
    for (const counts of [pool.baseline, pool.adaptive, pool.costShadow, pool.combined]) {
      expect(Object.values(counts).reduce((a, b) => a + b)).toBe(report.draws);
      expect(Object.hasOwn(counts, 'ifm')).toBe(pool === report.withIfm);
    }
    expect(pool.adaptive.kilo).toBeLessThan(pool.baseline.kilo!);
    expect(pool.shadowChanges).toBeGreaterThan(0);
  }
  expect(report.withIfm.costShadow.ifm).toBeGreaterThan(report.withIfm.baseline.ifm!);
  expect(report.withoutIfm.costShadow['aperture-ai']).toBeGreaterThan(report.withoutIfm.baseline['aperture-ai']!);
});

it('matches only prior dispatches and competing routes from the same draw', () => {
  const events: Parameters<typeof shadowCoverage>[0] = [];
  for (const at of [0, 100, 3000, 3200, 6000]) {
    const attemptId = String(at);
    events.push({ type: 'attempt.dispatch', at, requestId: attemptId, attemptId });
    events.push({ type: 'attempt.finish', at: at + 10, requestId: attemptId, attemptId, source: 'kilo',
      ...(at === 100 || at === 3200 ? { outcome: 'failed', errorCode: 'quota', httpStatus: 429, retryAfterSeconds: 1 }
        : { outcome: 'passed' }) });
  }
  for (const source of ['kilo', 'ifm', 'kilo', 'ifm']) {
    events.push({ type: 'request.finish', at: 6015, requestId: String(events.length), source, usableOutputObserved: true });
  }
  events.push(
    { type: 'route.skip', at: 6016, requestId: 'other', source: 'cold', reason: 'weighted_draw' },
    { type: 'route.skip', at: 6017, requestId: 'one', source: 'ifm', reason: 'weighted_draw' },
    { type: 'route.selection', at: 6018, requestId: 'one', source: 'kilo', reason: 'weighted' },
    { type: 'route.selection', at: 6019, requestId: 'one', source: 'numes', reason: 'fallback' });
  expect(shadowCoverage(events)).toEqual({ matchedDispatches: 5, selections: 2, contested: 1,
    contestedWithIfm: 1, twoDeliveriesPerCandidate: 1, discountedDraws: 1 });
  for (const event of events) if (event.httpStatus === 429) event.providerFailureCause = 'exhausted';
  expect(shadowCoverage(events).discountedDraws).toBe(0);
});
