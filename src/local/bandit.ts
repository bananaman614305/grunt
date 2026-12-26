// Local evidence is stored separately from priors so a refreshed fleet prior
// never counts as another observation.
export const HALF_LIFE = 4 * 60 * 60_000;
export const DEFAULT_TTFT_MS = 4000;
export const DEFAULT_TPS = 15;
export interface Evidence { wins: number; losses: number; speedCount: number; logTtft: number; logTps: number }
export interface Prior { alpha: number; beta: number; toolAlpha: number; toolBeta: number; ttftP50Ms: number; tpsP50: number; distinctInstalls: number }
export interface Speed { ttft: number; tps: number }
export interface UsableOutputCost { usableMs: number; failureMs: number }
const empty: Evidence = { wins: 0, losses: 0, speedCount: 0, logTtft: 0, logTps: 0 };
export function validEvidence(value: unknown): value is Evidence {
  return !!value && typeof value === 'object' && Object.keys(empty).every(k => Number.isFinite((value as Evidence)[k as keyof Evidence]))
    && (value as Evidence).wins >= 0 && (value as Evidence).losses >= 0 && (value as Evidence).speedCount >= 0;
}
export function evidence(previous: Evidence | undefined, elapsed: number): Evidence {
  const old = previous ?? empty, factor = 2 ** (-Math.max(0, elapsed) / HALF_LIFE);
  return { wins: old.wins * factor, losses: old.losses * factor, speedCount: old.speedCount * factor,
    logTtft: old.logTtft * factor, logTps: old.logTps * factor };
}
export function update(old: Evidence, ok: boolean, speed?: Speed) {
  old[ok ? 'wins' : 'losses']++;
  if (ok && speed && Number.isFinite(speed.ttft) && Number.isFinite(speed.tps) && speed.tps > 0) {
    old.speedCount++;
    old.logTtft += Math.log(Math.max(1, speed.ttft));
    old.logTps += Math.log(Math.max(.01, speed.tps));
  }
  return old;
}
const uniform = (random: () => number) => Math.min(1 - Number.EPSILON, Math.max(Number.EPSILON, random()));
const normal = (random: () => number) => Math.sqrt(-2 * Math.log(uniform(random))) * Math.cos(2 * Math.PI * uniform(random));
function gamma(shape: number, random: () => number): number {
  if (shape < 1) return gamma(shape + 1, random) * uniform(random) ** (1 / shape);
  const d = shape - 1 / 3, c = 1 / Math.sqrt(9 * d);
  // A constant injected RNG can otherwise keep proposing a rejected value.
  for (let i = 0; i < 64; i++) {
    const x = normal(random), v = (1 + c * x) ** 3;
    if (v > 0 && Math.log(uniform(random)) < x * x / 2 + d * (1 - v + Math.log(v))) return d * v;
  }
  return shape;
}
export function posterior(local: Evidence, prior?: Prior, tools = false) {
  const a = prior && (tools ? prior.toolAlpha : prior.alpha), b = prior && (tools ? prior.toolBeta : prior.beta);
  const strength = a && b ? Math.min(3, a + b) : 0;
  return { alpha: local.wins + (strength ? .5 + strength * a! / (a! + b!) : 1),
    beta: local.losses + (strength ? .5 + strength * b! / (a! + b!) : 1),
    ttft: (Math.log(prior?.ttftP50Ms ?? DEFAULT_TTFT_MS) + local.logTtft) / (1 + local.speedCount),
    tps: (Math.log(prior?.tpsP50 ?? DEFAULT_TPS) + local.logTps) / (1 + local.speedCount) };
}
// Integrate the remaining Gaussian speed uncertainty against the sampled best
// peer. This conditional Monte Carlo estimate also represents rare winners
// that might never place first in a short run of plain joint draws.
function normalTail(z: number) {
  const x = Math.abs(z), t = 1 / (1 + .2316419 * x);
  const tail = .3989422804 * Math.exp(-x * x / 2) * t *
    (.319381530 + t * (-.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return z >= 0 ? tail : 1 - tail;
}

export function drawPosterior<T>(routes: T[], describe: (route: T) => {
  local: Evidence; prior: Prior | undefined; metadataPenalty?: number; usableOutputCost?: UsableOutputCost
}, tools: boolean, random: () => number): T {
  const draw = random();
  if (routes.length === 1) return routes[0]!;
  const arms = routes.map(describe);
  const cold = arms.every(arm => !arm.prior && arm.local.wins + arm.local.losses === 0);
  const votes: number[] = arms.map(() => cold ? 1 : 0);
  if (!cold) {
    // Keep a route decision replayable from a single logged random variate.
    let state = Math.floor(draw * 2 ** 32) >>> 0;
    const next = () => {
      state = (Math.imul(1664525, state) + 1013904223) >>> 0;
      return (state + .5) / 2 ** 32;
    };
    const params = arms.map(({ local, prior, usableOutputCost }) => ({
      ...posterior(local, prior, tools), sigma: 1 / Math.sqrt(1 + local.speedCount), usableOutputCost
    }));
    for (let trial = 0; trial < 32; trial++) {
      const means = params.map(p => {
        const a = gamma(p.alpha, next), b = gamma(p.beta, next);
        const reliability = a / (a + b);
        if (p.usableOutputCost) {
          const { usableMs, failureMs } = p.usableOutputCost;
          return Math.log(1000 * reliability / (reliability * usableMs + (1 - reliability) * failureMs));
        }
        const ttft = Math.exp(p.ttft + normal(next) * p.sigma), tps = Math.exp(p.tps + normal(next) * p.sigma);
        return Math.log(reliability / (ttft / 1000 + 20 / tps));
      });
      const samples = means.map((m, i) => m + params[i]!.sigma * normal(next));
      let best = -Infinity, second = -Infinity, winner = -1;
      for (const [i, sample] of samples.entries()) {
        if (sample > best) { second = best; best = sample; winner = i; }
        else second = Math.max(second, sample);
      }
      for (const [i, mean] of means.entries()) {
        votes[i] = votes[i]! + normalTail(((i === winner ? second : best) - mean) / params[i]!.sigma);
      }
    }
  }
  const scores = arms.map((arm, i) => (arm.metadataPenalty ?? 1) * votes[i]!);
  let left = draw * scores.reduce((a, b) => a + b, 0);
  for (const [i, score] of scores.entries()) {
    left -= score;
    if (left < 0) return routes[i]!;
  }
  return routes.at(-1)!;
}
