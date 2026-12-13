import { expect, it } from 'vitest';
import { DEFAULT_TPS, DEFAULT_TTFT_MS, HALF_LIFE, posterior } from './bandit.js';
import { SourceStatus } from './source-status.js';
import { SourceError } from './source.js';
import type { ModelRequest, Source } from './source.js';
import { routingWorkloads, withRoutingWorkload } from './routing-history.js';
import type { RoutingWorkload } from './routing-history.js';

const request: ModelRequest = { model: 'grunt', messages: [{ role: 'user', content: 'Synthetic routing observation.' }], tools: [], cwd: '/tmp', stream: false };
function fixture() {
  let now = 1000;
  const status = new SourceStatus(['kilo'], () => now);
  const record = async (workload: RoutingWorkload, duration: number, code?: 'upstream' | 'quota') => {
    const source: Source = { id: 'kilo', available: async () => true, complete: async () => {
      now += duration;
      if (code) throw new SourceError(code, 'Synthetic routing observation.');
      return { text: 'Synthetic response.', outputTokens: 50 };
    } };
    await withRoutingWorkload(workload, () => status.complete(source, request, new AbortController().signal)).catch(() => {});
  };
  return { status, record };
}

const COLD_NORMALIZER = 2 * (DEFAULT_TTFT_MS / 1000 + 20 / DEFAULT_TPS);
const score = (status: SourceStatus, id: string, workload?: RoutingWorkload) => {
  const p = posterior(status.localEvidence(id, workload));
  return COLD_NORMALIZER * p.alpha / (p.alpha + p.beta) / (Math.exp(p.ttft) / 1000 + 20 / Math.exp(p.tps));
};

it.each(routingWorkloads)('does not borrow unrelated completed-call cost for a cold %s cohort', async workload => {
  const f = fixture(), unrelated = routingWorkloads.find(value => value !== workload)!;
  for (let i = 0; i < 5; i++) await f.record(unrelated, 1000);
  expect(score(f.status, 'kilo')).toBeGreaterThan(1);
  expect(score(f.status, 'kilo', workload)).toBe(1);
});

it('applies the first matching observation and discounts unrelated cohorts', async () => {
  const f = fixture();
  for (let i = 0; i < 5; i++) await f.record('interactive-text', 1000);
  await f.record('interactive-tools', 120000);
  const first = score(f.status, 'kilo', 'interactive-tools');
  expect(first).toBeLessThan(1);
  await f.record('interactive-tools', 120000);
  expect(score(f.status, 'kilo', 'interactive-tools')).toBeLessThan(first);
});

it('keeps matching failure cost authoritative while excluding quota waits from performance', async () => {
  const f = fixture();
  for (let i = 0; i < 5; i++) await f.record('interactive-tools', 1000);
  const healthy = score(f.status, 'kilo', 'interactive-tools');
  await f.record('interactive-tools', 180000, 'upstream');
  const failed = score(f.status, 'kilo', 'interactive-tools');
  expect(failed).toBeLessThan(healthy);
  const losses = f.status.localEvidence('kilo', 'interactive-tools').losses;
  await f.record('interactive-tools', 60000, 'quota');
  expect(f.status.localEvidence('kilo', 'interactive-tools').losses).toBeCloseTo(losses * 2 ** (-60000 / HALF_LIFE), 8);
  for (let i = 0; i < 5; i++) await f.record('background-text', 250);
  expect(f.status.localEvidence('kilo', 'interactive-tools').losses).toBeCloseTo(losses * 2 ** (-61250 / HALF_LIFE), 8);
});

it('prefers long high-throughput replies with prompt first output over short slow generation', async () => {
  let clock = 10000;
  const status = new SourceStatus(['fast', 'slow'], () => clock);
  const record = (id: string, duration: number, ttft: number, tps: number) => status.complete({
    id, available: async () => true, complete: async (_request, _signal, progress) => {
      clock += ttft; progress?.(); clock += duration - ttft;
      return { text: 'reply', outputTokens: (duration - ttft) / 1000 * tps };
    }
  }, request, AbortSignal.timeout(1000));
  await record('fast', 12000, 100, 80);
  await record('slow', 4000, 2000, 5);
  expect(score(status, 'fast')).toBeGreaterThan(score(status, 'slow'));
});

it('measures buffered throughput over the full reply for both local and fleet observations', async () => {
  let clock = 1000, reported: number | undefined;
  const status = new SourceStatus(['kilo'], () => clock);
  status.setFeedback((_id, _outcome, _elapsed, _tool, _ttft, tps) => { reported = tps; });
  await status.complete({ id: 'kilo', available: async () => true, complete: async () => {
    clock += 8000;
    return { text: 'reply', outputTokens: 100 };
  } }, request, AbortSignal.timeout(1000));
  expect(reported).toBe(12.5);
  expect(Math.exp(status.localEvidence('kilo').logTps)).toBeCloseTo(12.5);
});
