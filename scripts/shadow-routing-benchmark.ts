// pnpm exec tsx scripts/shadow-routing-benchmark.ts
// Offline matched draws, not a reconstruction of historical availability.
// Rounded tool-call aggregates from client attempt.finish events, 2026-12-26
// 14:15:00–20:09:02 UTC (both builds). Mean first output and attempt duration,
// total output tokens / total generation seconds. Completion is a proxy for
// validated tool delivery. No provider requests, user content or session data.
import { pathToFileURL } from 'node:url';
import { AdaptiveCapacity } from '../src/local/adaptive-capacity.js';
import { drawPosterior, evidence, update } from '../src/local/bandit.js';
import { classifyHttpStatus, type DiagnosticEvent } from '../src/local/diagnostic-types.js';
import { TRANSIENT_RETRY_WINDOW_SECONDS } from '../src/local/quota-timing.js';
import { isLocalLimitReason } from '../src/local/source-contract.js';
import { UsableOutputShadow } from '../src/local/usable-output-shadow.js';

const profiles = [
  { source: 'kilo', samples: 135, ttft: 1568, tps: 55, duration: 9464 },
  { source: 'aperture-ai', samples: 54, ttft: 5121, tps: 146, duration: 5834 },
  { source: 'numes', samples: 24, ttft: 3908, tps: 45, duration: 10691 },
  { source: 'ifm', samples: 168, ttft: 3138, tps: 387, duration: 3625 }
];

export async function shadowBenchmark(draws = 4096) {
  let now = 0, variate = 0;
  const signal = new AbortController().signal;
  const shadow = new UsableOutputShadow(() => variate, () => now);
  const turn = () => shadow.request('interactive-tools', {
    model: 'grunt', messages: [], tools: [], cwd: '.', stream: true
  }, signal);
  // Equalize history lengths to isolate timing. Quota refusals are not
  // provider-fault samples. A sparse candidate suppresses the entire draw.
  const routes = profiles.map(profile => ({ ...profile, local: evidence(undefined, 0) }));
  for (let i = 0; i < 12; i++) {
    for (const route of routes) {
      const attempt = turn();
      await attempt.track(route.source, signal, async () => {
        now += route.duration;
        return { text: '' };
      });
      attempt.delivered({ source: route.source, at: now });
      update(route.local, true, route);
    }
  }

  // Synthetic positive control: two separate short 429 episodes, with
  // successes at wider dispatch spacing. Never assume a 429 was avoided.
  const capacity = new AdaptiveCapacity();
  for (const offset of [-71000, -60000, -41000, -30000, -11000]) {
    const limited = offset === -60000 || offset === -30000;
    capacity.record('kilo', undefined, { startedAt: now + offset, finishedAt: now + offset + (limited ? 100 : 9464),
      outcome: limited ? 'rate_limit' : 'passed', ...(limited ? { retryAfter: 1 } : {}) });
  }
  const weight = capacity.weight('kilo', undefined, now);
  const trial = turn();
  function compare(pool: typeof routes) {
    const counts = () => Object.fromEntries(pool.map(route => [route.source, 0]));
    const baseline = counts(), adaptive = counts(), costShadow = counts(), combined = counts();
    let adaptiveChanges = 0, shadowChanges = 0, combinedChanges = 0;
    for (let i = 0; i < draws; i++) {
      // Common random numbers isolate policy differences. Live shadow
      // sampling is independent, so disagreement rates are not comparable.
      variate = (i + 0.5) / draws;
      const penalty = (route: typeof routes[number]) => ({
        source: route.source, metadataPenalty: capacity.weight(route.source, undefined, now)
      });
      const serving = drawPosterior(pool, route => ({ local: route.local, prior: undefined }), true, () => variate);
      const pressure = drawPosterior(pool, route => ({ ...penalty(route), local: route.local, prior: undefined }), true, () => variate);
      const cost = trial.draw(pool, route => ({ source: route.source }), true);
      const both = trial.draw(pool, penalty, true);
      if (!cost || !both) throw new Error('Insufficient shadow history in warm fixture');
      baseline[serving.source]!++;
      adaptive[pressure.source]!++;
      costShadow[cost.source]!++;
      combined[both.source]!++;
      if (pressure !== serving) adaptiveChanges++;
      if (cost !== serving) shadowChanges++;
      if (both !== serving) combinedChanges++;
    }
    return { baseline, adaptive, costShadow, combined, adaptiveChanges, shadowChanges, combinedChanges };
  }
  const sparse = [...routes.map(route => route.source), 'cold'];
  return {
    method: 'Simulated matched tool draws with equal success counts and synthetic Kilo pressure. No alternate outcomes measured.',
    draws, weight, profiles, sparseAbstention: trial.draw(sparse, source => ({ source }), true) === undefined,
    withIfm: compare(routes), withoutIfm: compare(routes.filter(route => route.source !== 'ifm')),
    soleNumesAbstention: trial.draw(['numes'], source => ({ source }), true) === undefined
  };
}

// Retained selections may be sampled. Match only skips belonging to this
// request since its last selection. Group all profiles and scopes together
// within one build because the journal cannot reconstruct them. Two prior
// deliveries per candidate are necessary but not sufficient for a cost draw.
type Observation = Pick<DiagnosticEvent, 'type' | 'at' | 'requestId' | 'source' | 'attemptId' | 'outcome' | 'reason' |
  'errorCode' | 'httpStatus' | 'providerFailureCause' | 'failureReason' | 'retryAfterSeconds' | 'usableOutputObserved'>;

export function shadowCoverage(events: Observation[]) {
  const capacity = new AdaptiveCapacity();
  const dispatch = new Map<string, number>();
  const peers = new Map<string, Set<string>>();
  const delivered = new Map<string, number>();
  const counts = { matchedDispatches: 0, selections: 0, contested: 0, contestedWithIfm: 0,
    twoDeliveriesPerCandidate: 0, discountedDraws: 0 };
  for (const event of events) {
    const { type, at, source, requestId, attemptId, reason, retryAfterSeconds: retryAfter } = event;
    if (type === 'attempt.dispatch' && attemptId && !dispatch.has(attemptId)) dispatch.set(attemptId, at);
    if (!source) continue;
    if (type === 'attempt.finish' && attemptId) {
      const startedAt = dispatch.get(attemptId);
      dispatch.delete(attemptId);
      if (startedAt === undefined || startedAt > at) continue;
      counts.matchedDispatches++;
      const limited = event.errorCode === 'quota' && event.httpStatus === 429 && !isLocalLimitReason(event.failureReason)
        && (event.providerFailureCause ?? classifyHttpStatus(429, retryAfter === undefined ? {} : { retryAfter }).cause) === 'transient'
        && (retryAfter === undefined || retryAfter >= 0 && retryAfter <= TRANSIENT_RETRY_WINDOW_SECONDS);
      capacity.record(source, undefined, { startedAt, finishedAt: at,
        outcome: event.outcome === 'passed' ? 'passed' : limited ? 'rate_limit' : 'other',
        ...(retryAfter === undefined ? {} : { retryAfter }) });
    }
    if (type === 'request.finish' && event.usableOutputObserved) delivered.set(source, (delivered.get(source) ?? 0) + 1);
    if (type === 'route.skip' && reason === 'weighted_draw') {
      peers.set(requestId, (peers.get(requestId) ?? new Set<string>()).add(source));
    }
    if (type !== 'route.selection') continue;
    counts.selections++;
    const pool = peers.get(requestId);
    peers.delete(requestId);
    if (!pool || reason === 'sticky' || reason === 'explicit' || pool.add(source).size < 2) continue;
    counts.contested++;
    if (pool.has('ifm')) counts.contestedWithIfm++;
    if ([...pool].every(id => (delivered.get(id) ?? 0) >= 2)) counts.twoDeliveriesPerCandidate++;
    if ([...pool].some(id => capacity.weight(id, undefined, at) < 1)) counts.discountedDraws++;
  }
  return counts;
}

// Optional read-only coverage check:
// pnpm exec tsx scripts/shadow-routing-benchmark.ts diagnostics.db 0.10.91 2026-12-26T14:15:00Z 2026-12-26T20:09:02Z
async function journal(path: string, version: string, start: string, end: string) {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const rows = db.prepare(`SELECT data FROM diagnostic_events WHERE at >= ? AND at < ?
      AND type IN ('attempt.dispatch','attempt.finish','route.selection','request.finish','route.skip')
      AND json_extract(data,'$.actor')='client' AND json_extract(data,'$.runtimeVersion')=?
      ORDER BY seq`).all(Date.parse(start), Date.parse(end), version);
    const events: DiagnosticEvent[] = rows.map(row => JSON.parse(String(row.data)));
    if (new Set(events.map(event => event.runtimeBuild)).size !== 1) throw new Error('Expected one retained client build');
    return { version, start, end, caveat: 'Retained events only, pooling scopes and profiles, no shared quota evidence.',
      ...shadowCoverage(events) };
  } finally {
    db.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [path, version, start, end] = process.argv.slice(2);
  if (path && !(version && start && end)) throw new Error('Expected journal path, version, start and end');
  const observed = path && version && start && end ? await journal(path, version, start, end) : undefined;
  console.log(JSON.stringify({ observed, simulation: await shadowBenchmark() }, null, 2));
}
