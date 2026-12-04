import { modelGrades, type Registry } from '../registry.js';
import { MIN_SERVED_CONTEXT, servedContextReading, type DispatchLane, type ModelVerdict } from '../model-gate.js';

// Live half of the model gate (docs/router.md, "Model gate"). Real automatic
// requests move each (route, model) pair between the full lane and the trial lane.
//
// Evidence is kept per route and served model, and only outcomes from the last
// LIVE_WINDOW_MS count. Peers are benchmark-admitted pairs with at least
// LIVE_MIN_SAMPLES fresh outcomes that are not themselves demoted. A pair more
// than DEMOTE_GAP below the peers' median success rate, or above their median
// tool-fault rate, is demoted to the trial lane. A trial pair is promoted when
// it is within PROMOTE_GAP of the peers on both rates, succeeds at least
// PROMOTE_MIN_SUCCESS of the time, and serves a known context of at least 128K.
export const LIVE_MIN_SAMPLES = 20;
export const LIVE_WINDOW_MS = 6 * 60 * 60 * 1000;
export const LIVE_HISTORY = 50;
export const PROMOTE_GAP = 0.05;
export const PROMOTE_MIN_SUCCESS = 0.8;
export const DEMOTE_GAP = 0.2;
// Share of automatic dispatches that go to the trial lane whenever both lanes
// have an eligible route: small enough to bound the cost of a bad model, and a
// floor so a trial or demoted route keeps collecting outcomes.
export const TRIAL_SHARE = 0.05;

interface Outcome { at: number; ok: boolean; toolFault: boolean }
export interface LiveStats { samples: number; success: number; toolFaultRate: number }

export class ModelEvidence {
  private outcomes = new Map<string, Outcome[]>();
  constructor(private now: () => number = Date.now) {}
  record(route: string, model: string, ok: boolean, toolFault = false) {
    const key = `${route}\n${model}`;
    const list = this.outcomes.get(key) ?? [];
    list.push({ at: this.now(), ok, toolFault: !ok && toolFault });
    if (list.length > LIVE_HISTORY) list.splice(0, list.length - LIVE_HISTORY);
    this.outcomes.set(key, list);
  }
  stats(route: string, model: string): LiveStats {
    const since = this.now() - LIVE_WINDOW_MS;
    const fresh = (this.outcomes.get(`${route}\n${model}`) ?? []).filter(outcome => outcome.at >= since);
    const count = (test: (outcome: Outcome) => boolean) => fresh.filter(test).length;
    return fresh.length
      ? { samples: fresh.length, success: count(outcome => outcome.ok) / fresh.length, toolFaultRate: count(outcome => outcome.toolFault) / fresh.length }
      : { samples: 0, success: 0, toolFaultRate: 0 };
  }
}

export interface ModelAdmission { model: string; lane: DispatchLane; basis: 'benchmark' | 'live' | 'unscored'; reason: string }
// `listed` counts the adapter's configured models, including ones the gate rejects.
export interface RouteLanes { full: boolean; trial: boolean; listed: number; models: ModelAdmission[] }

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b), middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
};
const percent = (value: number) => `${Math.round(value * 100)}%`;

interface Pair { route: string; model: string; verdict: ModelVerdict; stats: LiveStats; context: number | undefined }

// A stale below-floor reading leaves the context unknown until the provider is read again.
const contextOf = (route: string, model: string, verdict: ModelVerdict) => {
  const reading = servedContextReading(route, model);
  return reading ? reading.stale ? undefined : reading.tokens : verdict.record?.context?.tokens;
};
export function routeLanes(ids: readonly string[], registry: Registry, evidence: ModelEvidence): Map<string, RouteLanes> {
  const graded = new Map(ids.map(route => [route, modelGrades(route, registry)]));
  const pairs: Pair[] = ids.flatMap(route => graded.get(route)!
    .filter(({ verdict }) => verdict.grade !== 'rejected')
    .map(({ model, verdict }) => ({ route, model, verdict, stats: evidence.stats(route, model),
      context: contextOf(route, model, verdict) })));
  const measured = (pair: Pair) => pair.stats.samples >= LIVE_MIN_SAMPLES;
  const benchmarked = pairs.filter(pair => pair.verdict.grade === 'admitted');
  const baseline = (self: Pair, excluded: ReadonlySet<Pair>) => {
    const peers = benchmarked.filter(peer => peer !== self && measured(peer) && !excluded.has(peer));
    return peers.length ? { success: median(peers.map(peer => peer.stats.success)), toolFaultRate: median(peers.map(peer => peer.stats.toolFaultRate)) } : undefined;
  };
  const compare = (pair: Pair, base: { success: number; toolFaultRate: number }) =>
    `success ${percent(pair.stats.success)} vs ${percent(base.success)}, tool faults ${percent(pair.stats.toolFaultRate)} vs ${percent(base.toolFaultRate)} over ${pair.stats.samples} requests`;
  // Every comparison uses only peers that kept their place. Demoting a peer can
  // only raise the baseline, so repeat until no further model is demoted.
  const demoted = new Map<Pair, string>();
  for (let changed = true; changed;) {
    changed = false;
    const excluded = new Set(demoted.keys());
    for (const pair of benchmarked) {
      if (demoted.has(pair)) continue;
      const base = measured(pair) ? baseline(pair, excluded) : undefined;
      if (base && (pair.stats.success < base.success - DEMOTE_GAP || pair.stats.toolFaultRate > base.toolFaultRate + DEMOTE_GAP)) {
        demoted.set(pair, `demoted: ${compare(pair, base)}`);
        changed = true;
      }
    }
  }
  const excluded = new Set(demoted.keys());
  const result = new Map<string, RouteLanes>(ids.map(id => [id, { full: false, trial: false, listed: graded.get(id)!.length, models: [] }]));
  for (const pair of pairs) {
    let admission: ModelAdmission;
    if (pair.verdict.grade === 'admitted') {
      const demotion = demoted.get(pair);
      admission = demotion ? { model: pair.model, lane: 'trial', basis: 'live', reason: demotion }
        : { model: pair.model, lane: 'full', basis: 'benchmark', reason: pair.verdict.reason };
    } else {
      const base = measured(pair) ? baseline(pair, excluded) : undefined;
      const contextKnown = pair.context !== undefined && pair.context >= MIN_SERVED_CONTEXT;
      const matches = base && contextKnown && pair.stats.success >= PROMOTE_MIN_SUCCESS
        && pair.stats.success >= base.success - PROMOTE_GAP && pair.stats.toolFaultRate <= base.toolFaultRate + PROMOTE_GAP;
      admission = matches ? { model: pair.model, lane: 'full', basis: 'live', reason: `promoted: ${compare(pair, base)}` }
        : base ? { model: pair.model, lane: 'trial', basis: 'live', reason: contextKnown ? `below admitted routes: ${compare(pair, base)}` : `${pair.verdict.reason}; ${compare(pair, base)}` }
          : { model: pair.model, lane: 'trial', basis: 'unscored', reason: pair.verdict.reason };
    }
    const lanes = result.get(pair.route)!;
    lanes.models.push(admission);
    lanes[admission.lane] = true;
  }
  return result;
}

// Status line for one route: its full-lane and trial-lane models with reasons,
// bounded so a large pool cannot overflow the status response.
export const ADMISSION_REASON_MAX = 400;
export function describeLanes(lanes: RouteLanes): { grade: 'admitted' | 'trial'; reason: string } | undefined {
  if (!lanes.models.length) return undefined;
  const single = lanes.models.length === 1;
  const text = (lane: DispatchLane) => lanes.models.filter(entry => entry.lane === lane).map(entry => single ? entry.reason : `${entry.model}: ${entry.reason}`).join('; ');
  let reason = !lanes.full ? text('trial') || 'no live model in its admitted lane'
    : lanes.trial ? `${text('full')}; trial share for ${text('trial')}` : text('full');
  if (reason.length > ADMISSION_REASON_MAX) reason = `${reason.slice(0, ADMISSION_REASON_MAX - 1)}…`;
  return { grade: lanes.full ? 'admitted' : 'trial', reason };
}
