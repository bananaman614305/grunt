import { expect, it } from 'vitest';
import { replayOutage } from '../../scripts/preferred-outage-benchmark.js';
import { replaySharedOutage } from '../../scripts/shared-outage-benchmark.js';

it.each(['productive', 'scarce'] as const)('compares identical %s fallback supply with and without a preferred route', async supply => {
  const available = await replayOutage(supply, 'available');
  const absent = await replayOutage(supply, 'absent');
  const interrupted = await replayOutage(supply, 'interrupted');
  for (const window of available) {
    expect(window).toMatchObject({ requests: 60, usable: 60, ifm: 60, dispatches: 60, http429: 0, p90SuccessMs: 4000 });
  }
  for (const window of absent) {
    expect(window).toMatchObject({ requests: 60, ifm: 0, usable: supply === 'productive' ? 60 : 1 });
  }
  expect(interrupted[0]).toEqual(available[0]);
  expect(interrupted[1]).toMatchObject(supply === 'productive'
    ? { usable: 60, fallback: 60, failed: 0, noDispatch: 0, http429: 2, dispatches: 62, p90SuccessMs: 10000 }
    : { usable: 1, fallback: 1, failed: 59, noDispatch: 58, http429: 3, dispatches: 4, p90SuccessMs: 7000 });
  expect(interrupted[2]).toEqual(available[2]);
});

it('skips duplicate account-scoped 429s until reset and keeps independent credentials usable', async () => {
  const shared = await replaySharedOutage(true);
  expect(shared).toMatchObject({ dispatches: 2, http429: 1 });
  expect(shared.requests).toEqual([30, 60, 90, 119, 120].map(seconds => ({
    seconds, dispatches: Number(seconds === 120), usable: seconds === 120
  })));
  const independent = await replaySharedOutage(false);
  expect(independent).toMatchObject({ dispatches: 6, http429: 1 });
  expect(independent.requests.filter(request => request.usable)).toHaveLength(5);
});
