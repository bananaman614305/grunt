import { setImmediate } from 'node:timers/promises';
import { writeFile } from 'node:fs/promises';
import { expect, it, vi } from 'vitest';
import { benchmarkEpoch, excluded, primary, replayProductionRouting, secondary } from '../../scripts/production-routing-benchmark.js';

const clock = {
  flush: setImmediate,
  async step() {
    if (vi.getTimerCount()) await vi.advanceTimersToNextTimerAsync();
  },
  advance: (ms: number) => vi.advanceTimersByTimeAsync(ms).then(() => {})
};

it('replays the production router against an automatic single-source control with paired fixtures', async () => {
  vi.useFakeTimers({ now: benchmarkEpoch, toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const artifact = process.env.GRUNT_ROUTING_BENCHMARK_ARTIFACT;
    const replay = await replayProductionRouting(clock, artifact ? undefined : [17]);
    const routes = (arm: typeof replay.trials[number]['full'], task: string) => arm.dispatch.filter(entry => entry.task === task).map(entry => entry.source);
    expect(replay.efficiencyComparable).toBe(false);
    expect(replay.full).toMatchObject({
      knownZeroInputAttempts: replay.trials.length, missingInputUsage: 3 * replay.trials.length,
      verifiedPerMillionInput: null, inputTokens: null, outputTokens: null, cachedInputTokens: null,
      observedCachedInputTokens: 2048 * replay.trials.length, passFraction: 11 / 14
    });
    expect(replay.full.estimatedVerifiedPerMillionInput).toBe(1_000_000 * replay.full.verified / replay.full.estimatedInputTokens!);
    for (const { fixed, full } of replay.trials) {
      expect(fixed.results.map(row => row.trialId).sort()).toEqual(full.results.map(row => row.trialId).sort());
      const result = (task: string) => full.results.find(entry => entry.task === task);
      expect(fixed.dispatch.every(entry => entry.source === primary)).toBe(true);
      expect(full.dispatch.every(entry => !excluded.some(id => id === entry.source))).toBe(true);
      expect(full.probes).toContain(excluded[2]);
      expect(routes(full, 'warm-pinned-32k')).toEqual(routes(full, 'cold-4k'));
      expect(result('warm-pinned-32k')?.draws).toBe(0);
      expect(result('interleaved-a')?.posteriorCandidates).toEqual(expect.arrayContaining([primary, secondary]));
      expect(routes(full, 'interleaved-a')).not.toEqual(routes(full, 'interleaved-b'));
      expect(routes(fixed, 'wide-96k')).toEqual([]);
      expect(routes(full, 'wide-96k')).toEqual([secondary]);
      expect(routes(full, 'single-eligible')).toEqual([primary]);
      expect(routes(full, 'quota-fallback')).toEqual([primary, secondary]);
      expect(routes(full, 'during-cooldown')).toEqual([secondary]);
      expect(routes(full, 'reopened-cooldown')).toEqual([secondary]);
      expect(routes(full, 'after-quota-reset')).toEqual([primary]);
      expect(routes(full, 'partial-tool')).toEqual([primary, secondary]);
      expect(result('quota-fallback')?.usage).toMatchObject({ knownZeroInputAttempts: 1, missingInputUsage: 0 });
      expect(result('warm-pinned-32k')?.usage.cachedInputTokens).toBe(2048);
      expect(result('cancel-before-output')?.usage).toMatchObject({ missingInputUsage: 1, knownZeroInputAttempts: 0 });
      expect(result('wrong-answer')?.usage.verifiedPerMillionInput).toBe(0);
      expect(result('partial-tool')?.usage.estimatedInputTokens).toBe(full.dispatch.filter(row => row.task === 'partial-tool')
        .reduce((n, row) => n + row.estimatedInputTokens, 0));
      const tool = result('partial-tool');
      expect(tool).toMatchObject({ verified: true, firstToolMs: expect.any(Number), outputDelivery: 'sse' });
      expect(tool?.serverFirstToolMs).toBe(tool?.firstToolMs);
      expect(tool?.attempts[0]).toMatchObject({ outcome: 'failed', failureReason: 'response_tools' });
      expect(routes(full, 'committed-text-drop')).toHaveLength(1);
      expect(result('committed-text-drop')).toMatchObject({ verified: false, firstTextMs: expect.any(Number) });
      expect(routes(full, 'cancel-before-output')).toHaveLength(1);
      expect(result('cancel-before-output')).toMatchObject({ verified: false, cancelled: true, firstTextMs: null, firstToolMs: null, serverFirstUsableMs: null });
      expect(result('wrong-answer')).toMatchObject({ verified: false, status: 200 });
      expect(result('cold-4k')).toMatchObject({ verified: true, outputDelivery: 'json' });
      expect(result('cold-4k')?.serverFirstTextMs).toBe(result('cold-4k')?.firstTextMs);
      for (const arm of [fixed, full]) {
        expect(arm.history).toMatchObject({ initialRows: 0, persisted: true, performanceRows: expect.any(Number) });
        expect(arm.history.performanceRows).toBeGreaterThan(0);
        expect(arm.history.before?.reason).toBe('quota');
        expect(arm.history.after).toEqual(arm.history.before);
        expect(arm.results.flatMap(entry => entry.attempts).filter(entry => entry.outcome !== undefined).map(entry => entry.source).sort())
          .toEqual(arm.dispatch.map(entry => entry.source).sort());
      }
    }
    if (artifact) await writeFile(artifact, JSON.stringify(replay, null, 2) + '\n');
    else {
      expect(await replayProductionRouting(clock, [17])).toEqual(replay);
      const repaired = await replayProductionRouting(clock, [17], { repairedPartial: true });
      expect(routes(repaired.trials[0]!.full, 'partial-tool')).toEqual([primary]);
      expect(repaired.trials[0]!.full.results.find(entry => entry.task === 'partial-tool')?.verified).toBe(true);
    }
  } finally { log.mockRestore(); vi.useRealTimers(); }
}, 20_000);
