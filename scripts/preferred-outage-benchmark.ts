// Run with pnpm exec tsx scripts/preferred-outage-benchmark.ts. For a paired
// comparison, copy this file unchanged into both releases' scripts directories.
import { pathToFileURL } from 'node:url';
import { DECLARATIVE_OPENAI_INSTALL, type Registry } from '../src/registry.js';
import { observeAttemptDispatch } from '../src/local/diagnostic-types.js';
import { Sources, SourceError, type Source } from '../src/local/source.js';

const routes = ['ifm', 'fallback-a', 'fallback-b'] as const;
const registry: Registry = {
  version: 1, published: '2026-12-26',
  adapters: routes.map(id => ({
    id, kind: 'model', modalities: ['text'], install: DECLARATIVE_OPENAI_INSTALL, signup: 'https://benchmark.invalid/signup',
    declarative: { baseUrl: 'https://benchmark.invalid', apiPath: '/v1/chat/completions', zeroPriceCheck: 'none',
      disclosure: 'Synthetic benchmark', policyVersion: '1', policyUrl: 'https://benchmark.invalid/policy' },
    model: 'benchmark-model'
  })),
  modelScores: [{ family: 'benchmark-model', score: 100, context: {
    tokens: 200_000, url: 'https://benchmark.invalid/models', checkedAt: '2026-12-26'
  } }]
};

const start = Date.UTC(2026, 11, 26, 12);
const windowMs = 900_000;
const intervalMs = 15_000;
type Supply = 'productive' | 'scarce';
type Preferred = 'available' | 'absent' | 'interrupted';

export async function replayOutage(supply: Supply, preferred: Preferred) {
  let now = start;
  const windows = ['before', 'during', 'after'].map(phase => ({
    phase, requests: 0, dispatches: 0, http429: 0, noDispatch: 0, failed: 0,
    usable: 0, ifm: 0, fallback: 0, successMs: [] as number[]
  }));
  let counters = windows[0]!;
  const sources: Source[] = routes.filter(id => id !== 'ifm' || preferred !== 'absent').map(id => ({
    id, available: async () => true,
    async complete() {
      observeAttemptDispatch({ account: 'configured' });
      counters.dispatches++;
      // Provider supply depends solely on virtual time, never on routing choices.
      const offset = (now - start) % windowMs;
      const reset = now - offset + windowMs;
      let retryAt = 0;
      if (id === 'ifm') {
        if (preferred === 'interrupted' && now >= start + windowMs && now < start + 2 * windowMs) {
          retryAt = start + 2 * windowMs;
        }
      } else if (supply === 'scarce') {
        // Both alternatives admit only the first slot of each 15-minute window.
        if (offset >= intervalMs) retryAt = reset;
      } else if (id === 'fallback-a' && offset < 300_000) {
        retryAt = now - offset + 300_000;
      }
      if (retryAt > now) {
        now += 1_000;
        counters.http429++;
        throw new SourceError('quota', 'Synthetic provider quota', (retryAt - now) / 1000, undefined, { httpStatus: 429 });
      }
      now += id === 'ifm' ? 4_000 : id === 'fallback-a' ? 6_000 : 10_000;
      if (id === 'ifm') counters.ifm++;
      else counters.fallback++;
      return { text: '42' };
    }
  }));
  // A fixed posterior draw keeps the preferred route first when eligible.
  const pool = new Sources(sources, { registry: () => registry, now: () => now, random: () => 0 });
  try {
    for (const [index, window] of windows.entries()) {
      counters = window;
      for (let slot = 0; slot < windowMs / intervalMs; slot++) {
        const at = start + index * windowMs + slot * intervalMs;
        if (now > at) throw new Error('Overlapping requests invalidate the synthetic schedule');
        now = at;
        window.requests++;
        const before = window.dispatches;
        try {
          const result = await pool.complete({
            model: 'grunt', cwd: '/tmp', messages: [{ role: 'user', content: 'What is 6 times 7?' }],
            sessionId: window.phase === 'after' ? 'fresh' : 'active', tools: [], stream: false
          }, new AbortController().signal);
          if (result.text !== '42') throw new Error('Wrong synthetic result');
          window.usable++;
          window.successMs.push(now - at);
        } catch (error) {
          if (!(error instanceof SourceError) || error.code !== 'quota') throw error;
          window.failed++;
          if (before === window.dispatches) window.noDispatch++;
        }
      }
    }
  } finally { await pool.close(); }
  return windows.map(({ successMs, ...counts }) => ({
    ...counts, p90SuccessMs: successMs.sort((a, b) => a - b)[Math.ceil(.9 * successMs.length) - 1] ?? null
  }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = [];
  for (const supply of ['productive', 'scarce'] as const) {
    for (const preferred of ['available', 'absent', 'interrupted'] as const) {
      report.push({ supply, preferred, windows: await replayOutage(supply, preferred) });
    }
  }
  console.log(JSON.stringify(report, null, 2));
}
