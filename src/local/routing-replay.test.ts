import { expect, it } from 'vitest';
import { replayRoutingCohorts, runRoutingReplay } from '../../scripts/routing-replay-benchmark.js';

it('replays mixed workloads without borrowing aggregate evidence and keeps failed-call cost', async () => {
  const result = await replayRoutingCohorts();
  const [cold, sparse, matched] = result.scenarios;
  expect(cold?.weights).toEqual({ 'synthetic-a': 1, 'synthetic-b': 1 });
  expect(cold?.selections).toEqual({ 'synthetic-a': 500, 'synthetic-b': 500 });
  expect(sparse!.weights['synthetic-a']).toBeLessThan(sparse!.weights['synthetic-b']!);
  expect(matched!.selections['synthetic-b']).toBeGreaterThan(sparse!.selections['synthetic-b']!);
  expect(result.matchingFailureCost.afterFailure).toBeLessThan(result.matchingFailureCost.beforeFailure);
  expect(result.matchingFailureCost.afterUnrelatedSuccesses).toBeCloseTo(result.matchingFailureCost.afterFailure, 3);
  expect(await replayRoutingCohorts()).toEqual(result);
});

it('rejects unbounded or remote baseline options before importing a runtime', async () => {
  await expect(runRoutingReplay(['--url', 'https://example.invalid'])).rejects.toThrow('Usage:');
  await expect(runRoutingReplay(['--baseline'])).rejects.toThrow('Usage:');
});
