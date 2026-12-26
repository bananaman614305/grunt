import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createLocalApp } from './api.js';
import { drawPosterior } from './bandit.js';
import { DiagnosticsStore } from './diagnostics.js';
import { admitListed } from './fixtures/admitted-models.js';
import { legacyKiloRegistry } from './fixtures/kilo-registry.js';
import { ROUTING_HISTORY_TTL_MS } from './routing-history.js';
import type { RoutingWorkload } from './routing-history.js';
import { SourceError, Sources } from './source.js';
import type { ModelRequest, Source } from './source.js';
import { configure } from './source-factory.js';
import { UsableOutputShadow } from './usable-output-shadow.js';

const request: ModelRequest = {
  model: 'grunt', cwd: tmpdir(), stream: false, tools: [],
  messages: [{ role: 'user', content: 'Synthetic turn.' }]
};
const ids = ['kilo', 'numes'];
const describe = (source: string) => ({ source });
const reply = { text: 'Complete.' };

function scoredFixture() {
  let now = 0;
  const random = vi.fn(() => 0.5);
  const shadow = new UsableOutputShadow(random, () => now);
  const begin = (workload: RoutingWorkload = 'interactive-text', input = request) =>
    shadow.request(workload, input, new AbortController().signal);
  const advance = (ms: number) => { now += ms; };
  const success = async (source: string, ms: number, deliveredBeforeFinish = false) => {
    const turn = begin(), signal = new AbortController().signal;
    await turn.track(source, signal, async () => {
      advance(ms);
      if (deliveredBeforeFinish) turn.delivered({ source, at: now });
      return reply;
    });
    if (!deliveredBeforeFinish) turn.delivered({ source, at: now });
  };
  const fail = async (source: string, ms: number, error: SourceError) => {
    const turn = begin();
    await expect(turn.track(source, new AbortController().signal, async () => {
      advance(ms);
      throw error;
    })).rejects.toBe(error);
  };
  return { begin, random, advance, success, fail };
}

it('uses delivered output and failed-attempt time in a separate posterior', async () => {
  const fault = new SourceError('upstream', 'Synthetic provider fault');
  const rows = [];
  for (const [kiloUsableMs, kiloFailureMs] of [[2_000, 500], [2_000, 45_000], [12_000, 500]] as const) {
    const { begin, random, success, fail } = scoredFixture();
    for (let index = 0; index < 18; index++) {
      await success('kilo', kiloUsableMs, true);
      await success('numes', 6_000, false);
    }
    for (let index = 0; index < 12; index++) {
      await fail('kilo', kiloFailureMs, fault);
      await fail('numes', 500, fault);
    }
    rows.push({ kiloUsableMs, kiloFailureMs, selected: begin().draw(ids, describe, false) });
    expect(random).toHaveBeenCalledTimes(1);
  }
  // The baseline sees the same reliability and progress measurements in every row.
  const baseline = drawPosterior(ids, source => ({ prior: undefined, local: { wins: 18, losses: 12, speedCount: 18,
    logTtft: 18 * Math.log(source === 'kilo' ? 100 : 1500), logTps: 18 * Math.log(30) } }), false, () => 0.5);
  expect(baseline).toBe('kilo');
  expect(rows).toEqual([
    { kiloUsableMs: 2_000, kiloFailureMs: 500, selected: 'kilo' },
    { kiloUsableMs: 2_000, kiloFailureMs: 45_000, selected: 'numes' },
    { kiloUsableMs: 12_000, kiloFailureMs: 500, selected: 'numes' }
  ]);
});

it('defers to the serving draw for missing delivery, sparse groups, quota, cancellation, and expired evidence', async () => {
  const { begin, random, advance, success, fail } = scoredFixture();
  for (let index = 0; index < 3; index++) {
    const turn = begin();
    await turn.track('kilo', new AbortController().signal, async () => reply);
    await success('numes', 500);
    await fail('kilo', 60_000, new SourceError('quota', 'Synthetic quota'));
    await fail('kilo', 1, new SourceError('cancelled', 'Synthetic cancellation'));
  }
  expect(begin().draw(ids, describe, false)).toBeUndefined();
  for (let index = 0; index < 3; index++) await success('kilo', 500);
  expect(begin('background-text').draw(ids, describe, false)).toBeUndefined();
  expect(begin('interactive-tools').draw(ids, describe, true)).toBeUndefined();
  expect(begin('interactive-text', { ...request, stream: true }).draw(ids, describe, false)).toBeUndefined();
  expect(begin('interactive-text', { ...request, maxTokens: 128 }).draw(ids, describe, false)).toBeUndefined();
  expect(begin('interactive-text', { ...request, messages: [{ role: 'user', content: 'x'.repeat(96_000) }] }).draw(ids, describe, false)).toBeUndefined();
  expect(begin().draw(['kilo'], describe, false)).toBeUndefined();
  expect(begin().draw(ids, describe, false)).toBeDefined();
  advance(ROUTING_HISTORY_TTL_MS + 1);
  expect(begin().draw(ids, describe, false)).toBeUndefined();
  expect(random).toHaveBeenCalledTimes(1);
});

it('activates the experiment only on an explicit shadow flag', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-shadow-config-'));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const env = { GRUNT_SOURCES: 'kilo', GRUNT_CONFIG_DIR: directory };
  const baseline = configure(env);
  const shadow = configure({ ...env, GRUNT_ROUTING_SHADOW: '1' });
  try {
    expect(baseline.routingPolicy()).toBe('baseline');
    expect(shadow.routingPolicy()).toBe('cost-shadow-v1');
  } finally {
    await Promise.all([baseline.close(), shadow.close()]);
  }
});

it('logs an eligible alternate without changing the serving draw, dispatch count or sticky route', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-shadow-test-'));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const shadowRandom = vi.fn(() => 0.5);
  const servingRandom = vi.fn(() => 0);
  const shadow = new UsableOutputShadow(shadowRandom);
  const source = (id: string): Source => ({ id, available: async () => true, complete: vi.fn(async () => reply) });
  const routes = [...ids, 'zro'].map(source);
  const registry = admitListed({ ...legacyKiloRegistry,
    adapters: routes.map(route => legacyKiloRegistry.adapters.find(adapter => adapter.id === route.id)!) });
  const pool = new Sources(routes, { usableOutputShadow: shadow, random: servingRandom, registry: () => registry }, new Set(['zro']));
  const store = await DiagnosticsStore.open({ directory });
  try {
    pool.setDiagnostics(store);
    for (const [id, latency] of [['kilo', 100_000], ['numes', 200], ['zro', 1]] as const) {
      for (let index = 0; index < 6; index++) {
        const signal = new AbortController().signal;
        const turn = shadow.request('interactive-text', request, signal);
        const startedAt = performance.now();
        await turn.track(id, signal, async () => reply);
        turn.delivered({ source: id, at: startedAt + latency });
      }
    }
    expect(pool.routingPolicy()).toBe('cost-shadow-v1');
    const app = createLocalApp(pool, { cwd: directory });
    const post = () => app.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Grunt-Session-Id': 'shadow-test' },
      body: JSON.stringify({ model: request.model, messages: request.messages })
    });
    for (let index = 0; index < 2; index++) {
      const response = await post();
      expect(response.status).toBe(200);
      expect(response.headers.get('X-Grunt-Source')).toBe('kilo');
      await response.text();
    }
    const response = await app.request('http://127.0.0.1:8788/v1/diagnostics/events?details=1&limit=100');
    const report = await response.json() as { events: { type: string; source?: string; shadowSource?: string }[] };
    expect(report.events.filter(event => event.type === 'route.shadow')).toEqual([
      expect.objectContaining({ source: 'kilo', shadowSource: 'numes' })
    ]);
    expect(report.events.filter(event => event.type === 'request.first_text')).toHaveLength(2);
    expect(servingRandom).toHaveBeenCalledTimes(1);
    expect(shadowRandom).toHaveBeenCalledTimes(1);
    expect(routes[0]!.complete).toHaveBeenCalledTimes(2);
    for (const route of routes.slice(1)) expect(route.complete).not.toHaveBeenCalled();
  } finally {
    await pool.close();
    await store.close();
  }
});
