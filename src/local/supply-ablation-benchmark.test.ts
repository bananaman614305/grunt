import { existsSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { compareRelease, releaseFailures, replaySupply, summarizeSupply } from '../../scripts/supply-ablation-benchmark.js';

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

it.skipIf(!process.env.CI && !existsSync(new URL('../../.git', import.meta.url)))(
  'compares the candidate with the pinned router on matched sticky coding tasks', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const report = await compareRelease([17, 4127]);
      expect(report.summary.filter(row => row.failures.length)).toEqual([]);
      expect(report.passed).toBe(true);
      expect(report.confirmation).toBe(false);
      expect(report.pairs).toHaveLength(24);
      expect(report.pairs.some(p => p.candidate.aliasCollisions > 0)).toBe(true);
      for (const pair of report.pairs) {
        const full = report.pairs.find(p => p.seed === pair.seed && p.scenario === pair.scenario && p.variant === 'full')!;
        const ranked = [...full.providers].sort((a, b) => full.arm.usableBySource[b.id]! - full.arm.usableBySource[a.id]!);
        const expected = pair.variant === 'withoutBucket' ? ranked.filter(p => p.bucket === ranked[0]!.bucket)
          : ranked.slice(0, { full: 0, withoutTop: 1, withoutTwo: 2 }[pair.variant]);
        expect(pair.removed).toEqual(expected.map(p => p.id));
        for (const arm of [pair.arm, pair.candidate]) {
          for (const id of pair.removed) expect(arm.usableBySource).not.toHaveProperty(id);
          expect(arm.usableBySource['supply-parked']).toBe(0);
          expect(arm.usable + arm.failed).toBe(arm.requests);
          expect(arm.earlyRetries + arm.billingFailures + arm.incorrect).toBe(0);
          if (pair.scenario === 'cooldown') {
            expect(arm.noDispatch).toBeGreaterThan(0);
            expect(arm.recovered).toBeGreaterThan(0);
          }
        }
      }
      const totals = report.summary[0]!.previous;
      expect(releaseFailures(totals, { ...totals, verifiedPerHour: totals.verifiedPerHour * .98 }, 'pressure')).toContain('throughput regression');
      for (const regression of [{ earlyRetries: 1 }, { billingFailures: 1 }, { incorrect: 1 },
        { p90Ms: totals.p90Ms! * 1.11 }, { verified: totals.verified - 1 }, { verifiedPerHour: totals.verifiedPerHour - 1 }]) {
        expect(releaseFailures(totals, { ...totals, ...regression }, 'healthy')).not.toEqual([]);
      }
    } finally { log.mockRestore(); }
  }, 120_000);
