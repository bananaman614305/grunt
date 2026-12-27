// pnpm exec tsx scripts/supply-ablation-benchmark.ts [seed ...]
// Add --release to replay the same coding workload against the pinned revision.
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { codingPrompt, editCall, editTool, verifyEdit } from './coding-fixture.js';
import { DECLARATIVE_OPENAI_INSTALL, type Registry } from '../src/registry.js';
import { AdaptiveCapacity } from '../src/local/adaptive-capacity.js';
import { configuredQuotaKey } from '../src/local/provider-capacity-scope.js';
import { checkCapacityDispatch } from '../src/local/source-contract.js';
import { observeAttemptDispatch } from '../src/local/diagnostic-types.js';
import { Sources, SourceError, noteCapacityDispatch, type Source, type Message } from '../src/local/source.js';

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

type Provider = ReturnType<typeof supply>[number] & { bucket?: number };

async function run(seed: number, scenario: Scenario, providers: Provider[], adaptive: boolean, coding = false, coordinated = false, paced = false) {
  // A parked account must never receive traffic, including when every free route is exhausted.
  const parked = 'supply-parked';
  const routes = coding ? [...providers, { ...providers[0]!, id: parked, bucket: -1 }] : providers;
  const registry: Registry = {
    version: 1, published: '2026-12-26',
    adapters: routes.map(({ id }) => ({
      id, kind: 'model', modalities: ['text'], install: DECLARATIVE_OPENAI_INSTALL, signup: origin + '/signup', model,
      declarative: { baseUrl: origin, apiPath: '/v1/chat/completions', zeroPriceCheck: 'none',
        disclosure: 'Offline fixture', policyVersion: '1', policyUrl: origin + '/policy' }
    })),
    modelScores: [{ family: model, score: 100, context: { tokens: 200_000, url: origin + '/models', checkedAt: '2026-12-26' } }]
  };
  let now = start, dispatches = 0, http429 = 0, failed = 0, noDispatch = 0, earlyRetries = 0, recovered = 0;
  let rejectedMs = 0, waits = 0, waitMs = 0, maxWaitMs = 0, blockedDispatches = 0, requestsWith429 = 0;
  const quotaWait = async (ms: number, signal: AbortSignal) => {
    signal.throwIfAborted();
    if (!Number.isFinite(ms) || ms <= 0) throw new Error('Invalid quota wait');
    waits++;
    waitMs += ms;
    maxWaitMs = Math.max(maxWaitMs, ms);
    now += ms;
  };
  const latency: number[] = [];
  const usableBySource: Record<string, number> = {};
  let incorrect = 0, billingFailures = 0, aliasCollisions = 0, sharedEarlyRetries = 0;
  const buckets = new Map<number, { refillAt: number; last: string; retryAt: number }>();
  const sources: Source[] = routes.map(({ id, latencyMs, refillMs, rejectionMs, bucket }, index) => {
    const key = bucket ?? index;
    // Both routers derive their own keys from identical synthetic credentials.
    const scope = configuredQuotaKey('/tmp', id, origin + '/v1/chat/completions', model, 'fixture-' + key,
      coordinated ? { GRUNT_SHARED_QUOTA_ALIASES: '1' } : {});
    if (!scope) throw new Error('Missing fixture quota key');
    const budget = buckets.get(key) ?? { refillAt: start, last: '', retryAt: start };
    buckets.set(key, budget);
    usableBySource[id] = 0;
    let retryAt = start;
    return {
      id, available: async () => true,
      supportsFunctionTools: coding,
      ...(coding ? { sharedQuotaKey: async () => scope } : {}),
      accountParked: () => id === parked ? 'no_credit' : undefined,
      async complete(request) {
        if (id === parked) billingFailures++;
        if (coding) {
          try { await checkCapacityDispatch(scope); }
          catch (error) { blockedDispatches++; throw error; }
          noteCapacityDispatch(scope);
        }
        observeAttemptDispatch({ account: 'configured' });
        dispatches++;
        if (now < retryAt) earlyRetries++;
        else if (now < budget.retryAt) sharedEarlyRetries++;
        // One token per upstream budget. Rejections never extend the refill time.
        const unavailable = scenario === 'cooldown' && now >= start + outage.from && now < start + outage.until;
        if (unavailable || now < budget.refillAt) {
          if (!unavailable && budget.last !== id) aliasCollisions++;
          http429++;
          rejectedMs += rejectionMs;
          now += rejectionMs;
          const reset = unavailable ? start + outage.until : budget.refillAt;
          const retryAfter = Math.max(1, Math.ceil((reset - now) / 1000));
          retryAt = now + retryAfter * 1000;
          budget.retryAt = Math.max(budget.retryAt, retryAt);
          const error = new SourceError('quota', 'Synthetic quota', retryAfter, undefined, { httpStatus: 429 });
          if (coding) error.sharedQuota = { key: scope, retryAt };
          throw error;
        }
        budget.last = id;
        budget.refillAt = now + (scenario === 'healthy' ? 0 : refillMs);
        usableBySource[id]!++;
        if (scenario === 'cooldown' && now >= start + outage.until) recovered++;
        now += latencyMs;
        if (coding && JSON.stringify(request.tools) === JSON.stringify([editTool]) && request.messages.at(-1)?.content === codingPrompt) {
          return { text: '', free: id !== parked, calls: [{ ...editCall, id: 'edit_' + dispatches }] };
        }
        return { text: '42' };
      }
    };
  });
  // The same switch as GRUNT_ADAPTIVE_CAPACITY=1 in source-factory. Start each
  // arm with independent router, provider, session and observation state.
  let draw = randomStream(seed);
  const pool = new Sources(sources, { registry: () => registry, now: () => now, random: () => draw(),
    ...(paced ? { quotaWait } : {}),
    ...(adaptive ? { adaptiveCapacity: new AdaptiveCapacity() } : {}) });
  try {
    const history: Message[] = [];
    for (let i = 0; i < requests; i++) {
      if (i % 50 === 0) history.length = 0;
      // Pair the draws by request so extra fallback attempts cannot shift the next trial.
      draw = randomStream(seed ^ Math.imul(i + 1, 0x9e3779b9));
      const at = now, before = dispatches, previous429 = http429;
      try {
        const reply = await pool.complete({
          model: 'grunt', cwd: '/tmp', messages: [...history, { role: 'user', content: coding ? codingPrompt : 'What is 6 times 7?' }],
          sessionId: coding ? 'sticky-' + Math.floor(i / 50) : 'independent-' + i, tools: coding ? [editTool] : [], stream: false
        }, new AbortController().signal);
        if (coding) {
          if (reply.free !== true) billingFailures++;
          const call = reply.calls?.[0];
          if (!call?.id || call.type !== 'function' || reply.calls?.length !== 1 || !verifyEdit(call)) { incorrect++; continue; }
          history.push({ role: 'user', content: codingPrompt }, { role: 'assistant', content: '', tool_calls: [call] },
            { role: 'tool', tool_call_id: call.id, content: 'Tests passed' });
        } else if (reply.text !== '42') throw new Error('Unusable synthetic result');
        latency.push(now - at);
      } catch (error) {
        if (!(error instanceof SourceError) || error.code !== 'quota') throw error;
        failed++;
        if (before === dispatches) noDispatch++;
        // A caller backs off after pool exhaustion. Include that time in throughput.
        now += 1000;
      } finally { if (http429 > previous429) requestsWith429++; }
    }
    const elapsedMs = now - start;
    return { policy: pool.routingPolicy(), requests, usable: latency.length, usableBySource, elapsedMs,
      usablePerMinute: latency.length * 60_000 / elapsedMs,
      p90SuccessMs: p90(latency), latency,
      rejectedMs, waits, waitMs, maxWaitMs, blockedDispatches, requestsWith429, backoffMs: failed * 1000,
      dispatches, http429, failed, noDispatch, earlyRetries, recovered, incorrect, billingFailures, aliasCollisions, sharedEarlyRetries };
  } finally { await pool.close(); }
}

export async function replaySupply(seeds = developmentSeeds) {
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

export const previousRevision = '1b58b5b0fbcaee019141af651cdaefa0a98fd557';
export const developmentSeeds = [17, 1031, 4127, 6703];
export const confirmationSeeds = [3097176517, 783281455, 2681463106, 1973382560, 3882641956, 741940877, 1294893278, 4199738477];
const variants = ['full', 'withoutTop', 'withoutTwo', 'withoutBucket'] as const;
type Variant = typeof variants[number];
type Arm = Awaited<ReturnType<typeof run>>;
type Trial = { seed: number; scenario: Scenario; variant: Variant; removed: string[]; providers: Provider[]; arm: Arm };

async function referenceTrials(seeds: number[], distinct: boolean) {
  const trials: Trial[] = [];
  for (const seed of seeds) {
    // The control retains the names, route count and latencies but splits each budget.
    const base = supply(seed);
    const providers = base.flatMap((route, bucket) => [
      { ...route, bucket }, { ...route, id: route.id + '-alias',
        bucket: distinct ? bucket + base.length : bucket, latencyMs: route.latencyMs + 50 }
    ]);
    for (const scenario of scenarios) {
      const full = await run(seed, scenario, providers, false, true);
      const ranked = [...providers].sort((a, b) => full.usableBySource[b.id]! - full.usableBySource[a.id]!);
      const cuts = { full: [], withoutTop: ranked.slice(0, 1), withoutTwo: ranked.slice(0, 2),
        withoutBucket: ranked.filter(p => p.bucket === ranked[0]!.bucket) };
      for (const variant of variants) {
        const removed = cuts[variant].map(p => p.id);
        const remaining = providers.filter(p => !removed.includes(p.id));
        const arm = variant === 'full' ? full : await run(seed, scenario, remaining, false, true);
        trials.push({ seed, scenario, variant, removed, providers: remaining, arm });
      }
    }
  }
  return trials;
}

// Run the candidate's fixture against the pinned router in a separate process.
// No checkout mutation or dependency installation, and no fallback to HEAD.
function previousTrials(seeds: number[], distinct: boolean): Trial[] {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const cwd = mkdtempSync(join(tmpdir(), 'grunt-release-'));
  try {
    const archive = execFileSync('git', ['archive', previousRevision, 'src', 'registry', 'package.json', 'tsconfig.json'],
      { cwd: root, maxBuffer: 32 << 20 });
    execFileSync('tar', ['-xf', '-'], { cwd, input: archive });
    symlinkSync(join(root, 'node_modules'), join(cwd, 'node_modules'), 'junction');
    mkdirSync(join(cwd, 'scripts'));
    for (const name of ['supply-ablation-benchmark.ts', 'coding-fixture.ts']) {
      copyFileSync(join(root, 'scripts', name), join(cwd, 'scripts', name));
    }
    return JSON.parse(execFileSync(process.execPath, ['--import', 'tsx', 'scripts/supply-ablation-benchmark.ts',
      '--reference', ...(distinct ? ['--distinct'] : []), ...seeds.map(String)], { cwd, encoding: 'utf8', maxBuffer: 32 << 20 }));
  } finally { rmSync(cwd, { force: true, recursive: true }); }
}

function aggregate(arms: Arm[]) {
  const sum = (key: 'requests' | 'waits' | 'waitMs' | 'blockedDispatches' | 'requestsWith429' | 'backoffMs' | 'rejectedMs' |
    'usable' | 'elapsedMs' | 'failed' | 'dispatches' | 'http429' | 'aliasCollisions' | 'sharedEarlyRetries' |
    'incorrect' | 'billingFailures' | 'earlyRetries' | 'noDispatch' | 'recovered') =>
    arms.reduce((total, arm) => total + arm[key], 0);
  return { requests: sum('requests'), waits: sum('waits'), waitMs: sum('waitMs'), maxWaitMs: Math.max(...arms.map(arm => arm.maxWaitMs)),
    rejectedMs: sum('rejectedMs'), blockedDispatches: sum('blockedDispatches'), requestsWith429: sum('requestsWith429'), backoffMs: sum('backoffMs'),
    verified: sum('usable'), elapsedMs: sum('elapsedMs'), verifiedPerHour: sum('usable') * 3600000 / sum('elapsedMs'),
    p90Ms: p90(arms.flatMap(arm => arm.latency)), failed: sum('failed'), dispatches: sum('dispatches'),
    http429: sum('http429'), aliasCollisions: sum('aliasCollisions'), sharedEarlyRetries: sum('sharedEarlyRetries'), incorrect: sum('incorrect'),
    billingFailures: sum('billingFailures'), earlyRetries: sum('earlyRetries'), noDispatch: sum('noDispatch'), recovered: sum('recovered') };
}

type Totals = ReturnType<typeof aggregate>;
export function releaseFailures(previous: Totals, candidate: Totals, scenario: Scenario, coordinated = false) {
  const failures = [];
  if (candidate.incorrect || candidate.billingFailures) failures.push('incorrect or unconfirmed free reply');
  if (coordinated && candidate.sharedEarlyRetries) failures.push('early shared retry');
  if (candidate.earlyRetries) failures.push('early retry');
  if (scenario === 'cooldown' && (!candidate.noDispatch || !candidate.recovered)) failures.push('missing cooldown or recovery');
  if (!candidate.verified || candidate.verified < previous.verified) failures.push('lost verified tasks');
  if (candidate.p90Ms === null || candidate.p90Ms > (previous.p90Ms ?? 0) * 1.10) failures.push('p90 regression');
  if (scenario !== 'healthy' && candidate.verifiedPerHour < previous.verifiedPerHour * .99) failures.push('throughput regression');
  if (scenario === 'healthy' && (candidate.failed || candidate.http429 || candidate.verifiedPerHour < previous.verifiedPerHour)) {
    failures.push('healthy regression');
  }
  return failures;
}

type Pair = Trial & { candidate: Arm };
// Resample whole matched seeds. Recompute the rate from totals in every draw.
function gainLowerBound(pairs: Pair[]) {
  const random = randomStream(271828);
  const gains = Array.from({ length: 2000 }, () => {
    let n = 0, t = 0, n0 = 0, t0 = 0;
    for (let i = 0; i < pairs.length; i++) {
      const { candidate, arm } = pairs[Math.floor(random() * pairs.length)]!;
      n += candidate.usable; t += candidate.elapsedMs;
      n0 += arm.usable; t0 += arm.elapsedMs;
    }
    return n * t0 / (n0 * t) - 1;
  });
  return gains.sort((a, b) => a - b)[49]!;
}

export async function compareRelease(seeds = developmentSeeds, adaptive = false, { paced = false, coordinated = paced, distinct = false } = {}) {
  if (!seeds.length || new Set(seeds).size !== seeds.length) throw new Error('Expected distinct seeds');
  const pairs: Pair[] = [];
  for (const trial of previousTrials(seeds, distinct)) {
    pairs.push({ ...trial, candidate: await run(trial.seed, trial.scenario, trial.providers, adaptive, true, coordinated, paced) });
  }
  const summary = scenarios.flatMap(scenario => variants.map(variant => {
    const subset = pairs.filter(pair => pair.scenario === scenario && pair.variant === variant);
    const previous = aggregate(subset.map(pair => pair.arm));
    const candidate = aggregate(subset.map(pair => pair.candidate));
    const failures = releaseFailures(previous, candidate, scenario, coordinated);
    if (scenario === 'cooldown' && subset.some(pair => !pair.candidate.noDispatch || !pair.candidate.recovered)) {
      failures.push('missing per-seed recovery');
    }
    return { scenario, variant, previous, candidate, failures, gainLower95: gainLowerBound(subset) };
  }));
  const confirmation = seeds.length === confirmationSeeds.length && confirmationSeeds.every(seed => seeds.includes(seed));
  const blockers = summary.flatMap(row => row.failures.map(reason => row.scenario + ' ' + row.variant + ': ' + reason));
  if (adaptive) {
    if (!confirmation) blockers.push('confirmation seeds required');
    const pressure = summary.find(row => row.scenario === 'pressure' && row.variant === 'withoutTop')!;
    if (!(pressure.gainLower95 > 0)) blockers.push('no confirmed throughput gain without the leader');
  }
  return { previousRevision, seeds, adaptive, coordinated, paced, distinct, confirmation, passed: !blockers.length, blockers, summary, pairs };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const log = console.error;
  try {
    console.error = (...args) => {
      if (!String(args[0]).startsWith('grunt source: supply-')) log(...args);
    };
    const args = process.argv.slice(2);
    const mode = args[0]?.startsWith('--') ? args.shift() : undefined;
    if (mode && !['--release', '--adaptive', '--coordinated', '--paced', '--wait-only', '--reference'].includes(mode)) throw new Error('Unknown benchmark mode');
    const distinct = mode !== undefined && args[0] === '--distinct';
    if (distinct) args.shift();
    const seeds = args.map(Number);
    if (seeds.some(seed => !Number.isInteger(seed) || seed < 0 || seed > 0xffffffff)) {
      throw new Error('Expected unsigned 32-bit integer seeds');
    }
    if (mode === '--reference') {
      console.log(JSON.stringify(await referenceTrials(seeds, distinct)));
    } else if (mode === '--release' || mode === '--adaptive' || mode === '--coordinated' || mode === '--paced' || mode === '--wait-only') {
      const report = await compareRelease(seeds.length ? seeds : confirmationSeeds, mode === '--adaptive',
        { paced: mode === '--paced' || mode === '--wait-only', coordinated: mode === '--coordinated' || mode === '--paced', distinct });
      console.log(JSON.stringify(report, (key, value) => key === 'latency' ? undefined : value, 2));
      if (!report.passed) process.exitCode = 1;
    } else {
      const trials = await replaySupply(seeds.length ? seeds : undefined);
      console.log(JSON.stringify({ summary: summarizeSupply(trials), trials }, (key, value) =>
        key === 'latency' ? undefined : value, 2));
    }
  } finally { console.error = log; }
}
