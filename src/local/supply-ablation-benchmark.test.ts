import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { type compareRelease, releaseFailures, replaySupply, summarizeSupply } from '../../scripts/supply-ablation-benchmark.js';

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

// Run both revisions through the same TS loader. The fixture serializes a
// function, so Vitest's code transform can change the simulated request size.
async function releaseReport(...args: string[]) {
  const result = await new Promise<{ stdout: string; status: number }>((resolve, reject) => {
    execFile(process.execPath, ['--import', 'tsx', 'scripts/supply-ablation-benchmark.ts', ...args],
      { encoding: 'utf8', maxBuffer: 8 << 20 }, (error, stdout) => {
        if (error && (error.code !== 1 || !stdout)) reject(error);
        else resolve({ stdout, status: error ? 1 : 0 });
      });
  });
  const report: Awaited<ReturnType<typeof compareRelease>> = JSON.parse(result.stdout);
  expect(result.status).toBe(report.passed ? 0 : 1);
  expect(report.passed).toBe(!report.blockers.length);
  return report;
}

const releaseTest = it.skipIf(!process.env.CI && !existsSync(new URL('../../.git', import.meta.url)));
releaseTest('compares the candidate with the pinned router on matched sticky coding tasks', async () => {
  const report = await releaseReport('--release', '17', '4127');
  expect(report.coordinated).toBe(false);
  expect(report.summary.filter(row => row.failures.length)).toEqual([]);
  expect(report.passed).toBe(true);
  expect(report.confirmation).toBe(false);
  expect(report.pairs).toHaveLength(24);
  expect(report.pairs.some(p => p.arm.aliasCollisions > 0)).toBe(true);
  expect(report.pairs.some(p => p.arm.sharedEarlyRetries > 0)).toBe(true);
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
}, 120_000);

releaseTest('preserves dispatches for identical route names with distinct credentials and budgets', async () => {
  const report = await releaseReport('--coordinated', '--distinct', '17');
  expect(report.distinct && report.coordinated).toBe(true);
  expect(report.blockers).toEqual([]);
  expect(report.pairs.some(p => p.arm.http429 > 0)).toBe(true);
  for (const { providers, arm, candidate } of report.pairs) {
    expect(new Set(providers.map(p => p.bucket)).size).toBe(providers.length);
    expect(arm.aliasCollisions + arm.sharedEarlyRetries).toBe(0);
    expect(candidate).toEqual(arm);
  }
}, 120_000);

releaseTest('honors alias deadlines and reports every failed promotion gate', async () => {
  const report = await releaseReport('--coordinated', '17', '4127');
  expect(report.coordinated).toBe(true);
  expect(report.pairs.some(p => p.arm.sharedEarlyRetries > 0)).toBe(true);
  expect(report.pairs.every(p => p.candidate.sharedEarlyRetries === 0)).toBe(true);
  const pressure = report.summary.filter(row => row.scenario === 'pressure');
  expect(pressure.some(row => row.candidate.http429 < row.previous.http429)).toBe(true);
  const totals = report.summary[0]!.previous;
  expect(releaseFailures(totals, { ...totals, sharedEarlyRetries: 1 }, 'healthy', true)).toContain('early shared retry');
  for (const { previous, candidate, scenario, variant } of report.summary) {
    for (const reason of releaseFailures(previous, candidate, scenario, true)) {
      expect(report.blockers).toContain(scenario + ' ' + variant + ': ' + reason);
    }
  }
}, 120_000);

releaseTest('charges quota waits, rejected attempts and caller backoff to the paced coding arm', async () => {
  const report = await releaseReport('--paced', '17');
  expect(report.paced && report.coordinated).toBe(true);
  expect(report.pairs.some(pair => pair.candidate.waits > 0)).toBe(true);
  for (const { arm, candidate, providers, scenario } of report.pairs) {
    expect(arm.waits).toBe(0);
    expect(candidate.policy).toBe('quota-wait-v1');
    expect(candidate.earlyRetries + candidate.sharedEarlyRetries + candidate.incorrect + candidate.billingFailures).toBe(0);
    expect(candidate.maxWaitMs).toBeLessThanOrEqual(2000);
    expect(candidate.waitMs).toBeLessThanOrEqual(candidate.waits * candidate.maxWaitMs);
    expect(candidate.requestsWith429).toBeLessThanOrEqual(candidate.http429);
    if (scenario === 'healthy') expect(candidate).toEqual({ ...arm, policy: candidate.policy });
    for (const result of [arm, candidate]) {
      const servedMs = providers.reduce((ms, p) => ms + p.latencyMs * result.usableBySource[p.id]!, 0);
      expect(result.elapsedMs).toBe(servedMs + result.rejectedMs + result.waitMs + result.backoffMs);
      expect(result.backoffMs).toBe(result.failed * 1000);
    }
  }
  for (const { previous, candidate, scenario, failures } of report.summary) {
    expect(candidate.verifiedPerHour).toBe(candidate.verified * 3_600_000 / candidate.elapsedMs);
    expect(failures).toEqual(releaseFailures(previous, candidate, scenario, true));
  }
}, 120_000);
