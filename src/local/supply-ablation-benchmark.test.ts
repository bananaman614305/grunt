import { expect, it, vi } from 'vitest';
import { replaySupply, summarizeSupply } from '../../scripts/supply-ablation-benchmark.js';

it('sustains usable throughput under pressure and after losing the most productive provider', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const trials = await replaySupply();
    expect(new Set(trials.map(t => t.providers.length)).size).toBeGreaterThan(1);
    expect(new Set(trials.map(t => t.removed)).size).toBeGreaterThan(1);
    for (const { scenario, full, withoutTop, removed } of trials) {
      const bySource = full.baseline.usableBySource;
      expect(bySource[removed]).toBe(Math.max(...Object.values(bySource)));
      for (const pair of [full, withoutTop]) {
        const { baseline, adaptive } = pair;
        if (scenario === 'healthy') {
          expect(baseline.usable).toBe(baseline.requests);
          expect(adaptive).toEqual({ ...baseline, policy: adaptive.policy });
        }
        for (const arm of [baseline, adaptive]) {
          if (pair === withoutTop) expect(arm.usableBySource).not.toHaveProperty(removed);
          expect(arm.usable + arm.failed).toBe(arm.requests);
          expect(arm.dispatches).toBe(arm.usable + arm.http429);
          expect(arm.earlyRetries).toBe(0);
          if (scenario === 'cooldown') {
            expect(arm.noDispatch).toBeGreaterThan(0);
            expect(arm.recovered).toBeGreaterThan(0);
          }
        }
        // A gain on large pools must not mask starvation on smaller ones.
        expect(adaptive.usablePerMinute).toBeGreaterThanOrEqual(baseline.usablePerMinute * .90);
      }
    }
    for (const { scenario, supply, baseline, adaptive } of summarizeSupply(trials)) {
      if (scenario === 'healthy') continue;
      const label = scenario + ' ' + supply;
      expect(adaptive.usable, label).toBeGreaterThanOrEqual(baseline.usable * .99);
      expect(adaptive.usablePerMinute, label).toBeGreaterThanOrEqual(baseline.usablePerMinute * (scenario === 'pressure' ? 1.01 : 1));
      expect(adaptive.http429, label).toBeLessThanOrEqual(baseline.http429 * .95);
      expect(adaptive.dispatches / adaptive.usable, label).toBeLessThan(baseline.dispatches / baseline.usable);
      expect(adaptive.p90SuccessMs, label).toBeLessThanOrEqual(baseline.p90SuccessMs! * 1.1);
    }
  } finally { log.mockRestore(); }
}, 30_000);
