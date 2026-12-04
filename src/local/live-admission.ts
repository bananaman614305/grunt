import { routeGrade, type Registry } from '../registry.js';
import type { RouteHealth } from './source-status.js';

// Live half of the model gate (docs/router.md, "Model gate"). Real request
// outcomes move a route between full weight and the trial share.
//
// Peers are the routes whose registry grade is admitted (benchmark-qualified,
// DeepSeek V4.1 Flash class) with at least LIVE_MIN_SAMPLES real requests. A
// trial route is promoted when its success rate is within PROMOTE_GAP of the
// peers' median and its tool-fault rate is no more than PROMOTE_GAP above
// theirs. Any route, including a benchmark-admitted one, drops to the trial
// share when it is more than DEMOTE_GAP worse on either rate.
export const LIVE_MIN_SAMPLES = 20;
export const PROMOTE_GAP = 0.05;
export const DEMOTE_GAP = 0.2;
// Fresh draws that go to a trial route whenever one and a full-weight route are
// both ready: small enough to bound the cost of a bad model, and a floor so a
// trial route cannot starve behind the bandit.
export const TRIAL_SHARE = 0.05;

export interface RouteAdmission {
  grade: 'admitted' | 'trial';
  basis: 'benchmark' | 'live' | 'unscored';
  reason: string;
}

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b), middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
};
const percent = (value: number) => `${Math.round(value * 100)}%`;

export function routeAdmissions(ids: readonly string[], registry: Registry, health: (id: string) => RouteHealth): Map<string, RouteAdmission> {
  const grades = new Map(ids.map(id => [id, routeGrade(id, registry)]));
  const samples = new Map(ids.map(id => [id, health(id)]));
  const measured = (id: string) => samples.get(id)!.samples >= LIVE_MIN_SAMPLES;
  const result = new Map<string, RouteAdmission>();
  for (const id of ids) {
    const verdict = grades.get(id)!;
    if (verdict.grade === 'rejected') continue;
    const peers = ids.filter(peer => peer !== id && grades.get(peer)!.grade === 'admitted' && measured(peer)).map(peer => samples.get(peer)!);
    const own = samples.get(id)!;
    const base = peers.length && measured(id)
      ? { reliability: median(peers.map(peer => peer.reliability)), toolFaultRate: median(peers.map(peer => peer.toolFaultRate)) } : undefined;
    const compared = base && `success ${percent(own.reliability)} vs ${percent(base.reliability)}, tool faults ${percent(own.toolFaultRate)} vs ${percent(base.toolFaultRate)} over ${own.samples} requests`;
    if (verdict.grade === 'admitted') {
      const below = base && (own.reliability < base.reliability - DEMOTE_GAP || own.toolFaultRate > base.toolFaultRate + DEMOTE_GAP);
      result.set(id, below ? { grade: 'trial', basis: 'live', reason: `demoted: ${compared}` } : { grade: 'admitted', basis: 'benchmark', reason: verdict.reason });
      continue;
    }
    const matches = base && own.reliability >= base.reliability - PROMOTE_GAP && own.toolFaultRate <= base.toolFaultRate + PROMOTE_GAP;
    result.set(id, matches ? { grade: 'admitted', basis: 'live', reason: `promoted: ${compared}` }
      : { grade: 'trial', basis: compared ? 'live' : 'unscored', reason: compared ? `below admitted routes: ${compared}` : verdict.reason });
  }
  return result;
}

// Split one uniform variate between the trial routes and the full-weight draw
// so a routing decision stays replayable from a single logged number.
export function splitTrialDraw<T>(ready: readonly T[], trial: (route: T) => boolean, draw: number):
  { route: T; rest?: undefined; draw?: undefined } | { route?: undefined; rest: T[]; draw: number } {
  const trials = ready.filter(trial), full = ready.filter(route => !trial(route));
  if (!trials.length || !full.length) return { rest: [...ready], draw };
  // The top slice of the variate goes to the trial routes.
  const cut = 1 - TRIAL_SHARE;
  if (draw >= cut) return { route: trials[Math.min(trials.length - 1, Math.floor((draw - cut) / TRIAL_SHARE * trials.length))]! };
  return { rest: full, draw: draw / cut };
}
