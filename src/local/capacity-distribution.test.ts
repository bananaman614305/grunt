import { tmpdir } from 'node:os';
import { expect, it, onTestFinished, vi } from 'vitest';
import { AdaptiveCapacity } from './adaptive-capacity.js';
import { diagnosticFetch } from './diagnostic-types.js';
import { admitListed } from './fixtures/admitted-models.js';
import { legacyKiloRegistry } from './fixtures/kilo-registry.js';
import { StickyRouter } from './routing.js';
import { SourceError, type ModelRequest, type Source } from './source-contract.js';
import { SourceStatus } from './source-status.js';
import { Sources } from './source.js';

const start = Date.UTC(2026, 11, 26);
const ids = ['kilo', 'numes'];
const registry = admitListed({ ...legacyKiloRegistry,
  adapters: ids.map(id => legacyKiloRegistry.adapters.find(adapter => adapter.id === id)!) });
const request: ModelRequest = {
  model: 'grunt', cwd: tmpdir(), messages: [{ role: 'user', content: 'Synthetic turn.' }], tools: [], stream: false
};

function fixture(draw = 0.4) {
  const capacity = new AdaptiveCapacity(), observe = vi.fn();
  const sources: Source[] = ids.map(id => ({ id, inferenceOnly: true, available: async () => true,
    complete: async () => ({ text: id }) }));
  let at = start + 6050;
  const now = () => at;
  const observation = new SourceStatus(ids, now);
  const router = new StickyRouter(sources, { registry: () => registry, random: () => draw, observation, now,
    adaptiveCapacity: capacity, observe, attempt: (source, input, signal) => source.complete(input, signal) });
  onTestFinished(() => router.close());
  function record(id: string, offset: number, limited = false) {
    capacity.record(id, undefined, { startedAt: start + offset, finishedAt: start + offset + 10,
      outcome: limited ? 'rate_limit' : 'passed' });
  }
  function pressure(id: string) {
    for (const offset of [0, 100, 3000, 3200, 6000]) record(id, offset, offset === 100 || offset === 3200);
  }
  return { observation, observe, record, pressure, advance: (ms: number) => { at += ms; },
    run: (sessionId: string) => router.complete({ ...request, sessionId }, AbortSignal.timeout(1000)) };
}

it('spreads new sessions only after a recent throttle and restores the original odds on expiry', async () => {
  const pool = fixture();
  for (const offset of [0, 100, 200, 300]) pool.record('kilo', offset);
  expect(await pool.run('healthy')).toEqual({ text: 'kilo' });
  pool.record('kilo', 400, true);
  expect(await pool.run('contested')).toEqual({ text: 'numes' });
  expect(await pool.run('healthy')).toEqual({ text: 'kilo' });
  pool.advance(60_000);
  expect(await pool.run('expired')).toEqual({ text: 'kilo' });
});

it('defers a predicted throttle only when a healthy peer can serve', async () => {
  const pool = fixture(0);
  pool.pressure('kilo');
  expect(await pool.run('pressured')).toEqual({ text: 'numes' });
  expect(pool.observe).toHaveBeenCalledWith('kilo', 'capacity_deferred', true);
  pool.observe.mockClear();
  pool.pressure('numes');
  expect(await pool.run('saturated')).toEqual({ text: 'kilo' });
  expect(pool.observe).not.toHaveBeenCalledWith(expect.anything(), 'capacity_deferred', true);
});

it('never forces a peer with a losing workload record', async () => {
  const pool = fixture(0);
  pool.pressure('kilo');
  vi.spyOn(pool.observation, 'localEvidence').mockImplementation(id =>
    ({ wins: 0, losses: id === 'numes' ? 8 : 0, speedCount: 0, logTtft: 0, logTps: 0 }));
  expect(await pool.run('weak')).toEqual({ text: 'kilo' });
  expect(pool.observe).not.toHaveBeenCalledWith('kilo', 'capacity_deferred', true);
});

it.each(['exhausted', 'banned', undefined] as const)('excludes nontransient 429s with cause %s from capacity signals', async cause => {
  const capacity = new AdaptiveCapacity();
  const record = vi.spyOn(capacity, 'record');
  const fetchInference = diagnosticFetch(async () => new Response(null, { status: 429 }), 'kilo', 'chat.completions');
  const source: Source = { id: 'kilo', inferenceOnly: true, available: async () => true,
    complete: async (_input, signal) => {
      const response = await fetchInference('https://inference.invalid/v1/chat/completions', { method: 'POST', signal });
      const error = new SourceError('quota', 'Synthetic limit', cause ? 1 : undefined, undefined, { httpStatus: response.status });
      if (cause) error.failureCause = cause;
      throw error;
    } };
  const pool = new Sources([source], { registry: () => registry, adaptiveCapacity: capacity });
  onTestFinished(() => pool.close());
  await expect(pool.complete({ ...request, model: 'kilo' }, AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'quota' });
  expect(record).toHaveBeenCalledWith('kilo', undefined, expect.objectContaining({ outcome: 'other' }));
});
