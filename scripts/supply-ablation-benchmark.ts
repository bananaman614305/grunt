// pnpm exec tsx scripts/supply-ablation-benchmark.ts [seed ...]
// Copy this script unchanged into another revision's scripts/ to compare releases.
import { pathToFileURL } from 'node:url';
import { DECLARATIVE_OPENAI_INSTALL, type Registry } from '../src/registry.js';
import { AdaptiveCapacity } from '../src/local/adaptive-capacity.js';
import { observeAttemptDispatch } from '../src/local/diagnostic-types.js';
import { Sources, SourceError, type Source } from '../src/local/source.js';

const start = Date.UTC(2026, 11, 26, 12);
const origin = 'https://benchmark.invalid';
const model = 'benchmark-model';
const requests = 100;
const outage = { from: 30_000, until: 55_000 };

function randomStream(seed: number) {
  let state = seed;
  return () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 2 ** 32;
}

function supply(seed: number) {
  const random = randomStream(seed);
  const size = 3 + Math.floor(random() * 4);
  const spare = Math.floor(random() * size);
  return Array.from({ length: size }, (_, i) => ({
    id: 'supply-' + String.fromCharCode(97 + i),
    latencyMs: (i === spare ? 1100 : 550) + Math.floor(random() * 350),
    refillMs: i === spare ? 0 : 2000 + Math.floor(random() * 4000),
    rejectionMs: 300 + Math.floor(random() * 250)
  }));
}

const scenarios = ['healthy', 'pressure', 'cooldown'] as const;
type Scenario = typeof scenarios[number];

function p90(values: number[]) {
  return values.sort((a, b) => a - b)[Math.ceil(.9 * values.length) - 1] ?? null;
}

async function run(seed: number, scenario: Scenario, providers: ReturnType<typeof supply>, adaptive: boolean) {
  const registry: Registry = {
    version: 1, published: '2026-12-26',
    adapters: providers.map(({ id }) => ({
      id, kind: 'model', modalities: ['text'], install: DECLARATIVE_OPENAI_INSTALL, signup: origin + '/signup', model,
      declarative: { baseUrl: origin, apiPath: '/v1/chat/completions', zeroPriceCheck: 'none',
        disclosure: 'Offline fixture', policyVersion: '1', policyUrl: origin + '/policy' }
    })),
    modelScores: [{ family: model, score: 100, context: { tokens: 200_000, url: origin + '/models', checkedAt: '2026-12-26' } }]
  };
  let now = start, dispatches = 0, http429 = 0, failed = 0, noDispatch = 0, earlyRetries = 0, recovered = 0;
  const latency: number[] = [];
  const usableBySource: Record<string, number> = {};
  const sources: Source[] = providers.map(({ id, latencyMs, refillMs, rejectionMs }) => {
    usableBySource[id] = 0;
    let refillAt = start, retryAt = start;
    return {
      id, available: async () => true,
      async complete() {
        observeAttemptDispatch({ account: 'configured' });
        dispatches++;
        if (now < retryAt) earlyRetries++;
        // One token per provider. Rejections never extend the refill time.
        const unavailable = scenario === 'cooldown' && now >= start + outage.from && now < start + outage.until;
        if (unavailable || now < refillAt) {
          http429++;
          now += rejectionMs;
          const reset = unavailable ? start + outage.until : refillAt;
          const retryAfter = Math.max(1, Math.ceil((reset - now) / 1000));
          retryAt = now + retryAfter * 1000;
          throw new SourceError('quota', 'Synthetic quota', retryAfter, undefined, { httpStatus: 429 });
        }
        refillAt = now + (scenario === 'healthy' ? 0 : refillMs);
        usableBySource[id]!++;
        if (scenario === 'cooldown' && now >= start + outage.until) recovered++;
        now += latencyMs;
        return { text: '42' };
      }
    };
  });
  // The same switch as GRUNT_ADAPTIVE_CAPACITY=1 in source-factory. Start each
  // arm with independent router, provider, session and observation state.
  let draw = randomStream(seed);
  const pool = new Sources(sources, { registry: () => registry, now: () => now, random: () => draw(),
    ...(adaptive ? { adaptiveCapacity: new AdaptiveCapacity() } : {}) });
  try {
    for (let i = 0; i < requests; i++) {
      // Pair the draws by request so extra fallback attempts cannot shift the next trial.
      draw = randomStream(seed ^ Math.imul(i + 1, 0x9e3779b9));
      const at = now, before = dispatches;
      try {
        const reply = await pool.complete({
          model: 'grunt', cwd: '/tmp', messages: [{ role: 'user', content: 'What is 6 times 7?' }],
          sessionId: 'independent-' + i, tools: [], stream: false
        }, new AbortController().signal);
        if (reply.text !== '42') throw new Error('Unusable synthetic result');
        latency.push(now - at);
      } catch (error) {
        if (!(error instanceof SourceError) || error.code !== 'quota') throw error;
        failed++;
        if (before === dispatches) noDispatch++;
        // A caller backs off after pool exhaustion. Include that time in throughput.
        now += 1000;
      }
    }
    const elapsedMs = now - start;
    return { policy: pool.routingPolicy(), requests, usable: latency.length, usableBySource, elapsedMs,
      usablePerMinute: latency.length * 60_000 / elapsedMs,
      p90SuccessMs: p90(latency), latency,
      dispatches, http429, failed, noDispatch, earlyRetries, recovered };
  } finally { await pool.close(); }
}

export async function replaySupply(seeds = [17, 1031, 4127, 6703]) {
  const trials = [];
  for (const seed of seeds) {
    const providers = supply(seed);
    for (const scenario of scenarios) {
      const baseline = await run(seed, scenario, providers, false);
      // Use the same winner for both policies. Recompute it for each supply and workload.
      const removed = Object.entries(baseline.usableBySource).sort((a, b) => b[1] - a[1])[0]![0];
      const remaining = providers.filter(provider => provider.id !== removed);
      trials.push({ seed, scenario, providers, removed,
        full: { baseline, adaptive: await run(seed, scenario, providers, true) },
        withoutTop: { baseline: await run(seed, scenario, remaining, false),
          adaptive: await run(seed, scenario, remaining, true) } });
    }
  }
  return trials;
}

// Pool counts and successful latencies across seeds. An average of per-seed
// rates or percentiles would give the shortest or least productive runs undue weight.
export function summarizeSupply(trials: Awaited<ReturnType<typeof replaySupply>>) {
  return scenarios.flatMap(scenario => (['full', 'withoutTop'] as const).map(supply => {
    const pairs = trials.filter(trial => trial.scenario === scenario).map(trial => trial[supply]);
    const totals = (policy: 'baseline' | 'adaptive') => {
      const arms = pairs.map(pair => pair[policy]);
      const sum = (key: 'usable' | 'elapsedMs' | 'dispatches' | 'failed' | 'http429' | 'noDispatch') =>
        arms.reduce((total, arm) => total + arm[key], 0);
      return { usable: sum('usable'), failed: sum('failed'), noDispatch: sum('noDispatch'),
        dispatches: sum('dispatches'), http429: sum('http429'), elapsedMs: sum('elapsedMs'),
        usablePerMinute: sum('usable') * 60_000 / sum('elapsedMs'), p90SuccessMs: p90(arms.flatMap(arm => arm.latency)) };
    };
    return { scenario, supply, baseline: totals('baseline'), adaptive: totals('adaptive') };
  }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const log = console.error;
  try {
    console.error = (...args) => {
      if (!String(args[0]).startsWith('grunt source: supply-')) log(...args);
    };
    const seeds = process.argv.slice(2).map(Number);
    if (seeds.some(seed => !Number.isInteger(seed) || seed < 0 || seed > 0xffffffff)) {
      throw new Error('Expected unsigned 32-bit integer seeds');
    }
    const trials = await replaySupply(seeds.length ? seeds : undefined);
    console.log(JSON.stringify({ summary: summarizeSupply(trials), trials }, (key, value) =>
      key === 'latency' ? undefined : value, 2));
  } finally { console.error = log; }
}
