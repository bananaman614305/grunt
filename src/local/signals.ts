import { createHash } from 'node:crypto';
import type { ErrorCode } from './source-contract.js';
import { DEFAULT_TPS, DEFAULT_TTFT_MS, type Prior } from './bandit.js';
import { readBoundedJson } from './http-transport.js';

const PUBLIC_URL = 'https://grunt.run/v4/signals.json';
const OBJECT_URL = 'https://signals.grunt.run/v4/signals.json';
const MAX_CLOCK_SKEW_MS = 5000;
const MAX_AGE = 2 * 60 * 60000;
export const SIGNAL_INTERVAL = 60000;

interface FastEvidence { distinctInstalls: number; transientFail?: number; transientBucket?: number; toolFault?: number; toolBucket?: number }
interface RouteSignal { prior?: Prior; fast: FastEvidence; fleetMultiplier: number; toolMultiplier: number; signupWeight: number }
const multiplier = (n: unknown): n is number => typeof n === 'number' && n >= 0 && n <= 1;

export class FleetSignals {
  private routes = new Map<string, RouteSignal>();
  private generated = -Infinity;
  private etag: string | undefined;
  constructor(private url = OBJECT_URL, private fetcher = fetch, private now = Date.now,
    private install?: () => Promise<string>) {}
  private pending: { route: string; ok: boolean; tools: boolean; ttft?: number; tps?: number }[] = [];
  enqueue(route: string, outcome: 'ok' | ErrorCode, tools: boolean, ttft?: number, tps?: number, anomaly = false) {
    if (outcome !== 'ok' && outcome !== 'upstream' && outcome !== 'timeout') return;
    const ok = outcome === 'ok' && !anomaly;
    if (!this.install || this.pending.length >= 128) return;
    this.pending.push({ route, ok, tools, ...(ttft !== undefined && tps !== undefined ? { ttft, tps } : {}) });
  }
  async flush() {
    if (!this.install || !this.pending.length) return;
    const outcomes = this.pending.splice(0);
    try {
      const day = new Date(this.now()).toISOString().slice(0, 10);
      const installHash = createHash('sha256').update('grunt-fleet:' + day + ':' + await this.install()).digest('hex');
      const response = await this.fetcher(new URL('/v4/ping', this.url), { method: 'POST', redirect: 'error',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ installHash, outcomes }), signal: AbortSignal.timeout(5000) });
      await response.body?.cancel();
    } catch { /* Drop missed windows without delaying local requests. */ }
  }
  prior(id: string): Prior | undefined {
    const route = this.route(id);
    if (!route) return;
    const p = route.prior;
    if (p && Number.isInteger(p.distinctInstalls) && p.distinctInstalls >= 3 &&
      [p.alpha, p.beta, p.toolAlpha, p.toolBeta, p.ttftP50Ms, p.tpsP50].every(n => Number.isFinite(n) && n > 0 && n < 1e9)) {
      if (p.alpha <= 1 && p.toolAlpha <= 1) {
        return { ...p, ttftP50Ms: DEFAULT_TTFT_MS, tpsP50: DEFAULT_TPS };
      }
      return p;
    }
    if (p) return;
    return { alpha: 1 + route.fleetMultiplier, beta: 2 - route.fleetMultiplier,
      toolAlpha: 1 + route.toolMultiplier * route.fleetMultiplier, toolBeta: 2 - route.toolMultiplier * route.fleetMultiplier,
      distinctInstalls: route.fast.distinctInstalls, ttftP50Ms: DEFAULT_TTFT_MS, tpsP50: DEFAULT_TPS };
  }
  private route(id: string) {
    if (this.now() - this.generated <= MAX_AGE) return this.routes.get(id);
  }
  signup(id: string) { return this.route(id)?.signupWeight ?? 1; }
  async refresh() {
    try {
      const signal = AbortSignal.timeout(8000);
      const options = { headers: this.etag ? { 'If-None-Match': this.etag } : {}, redirect: 'manual' as const, signal };
      let response = await this.fetcher(this.url, options);
      if (this.url === PUBLIC_URL && response.status === 302 && response.headers.get('location') === OBJECT_URL) {
        await response.body?.cancel();
        response = await this.fetcher(OBJECT_URL, options);
      }
      if (response.status === 304) return;
      if (!response.ok) throw new Error('signals unavailable');
      const data = await readBoundedJson(response, signal, 1024 * 1024);
      const generated = typeof data.generatedAt === 'string' ? Date.parse(data.generatedAt) : NaN;
      if (!Number.isFinite(generated) || generated > this.now() + MAX_CLOCK_SKEW_MS || !data.routes || typeof data.routes !== 'object' || Array.isArray(data.routes)) throw new Error('invalid overlay');
      const routes = new Map<string, RouteSignal>();
      for (const [id, row] of Object.entries(data.routes) as [string, RouteSignal][]) {
        if (!Number.isInteger(row.fast?.distinctInstalls) || row.fast!.distinctInstalls < 3) continue;
        const toolMultiplier = row.toolMultiplier ?? 1;
        if (multiplier(row.fleetMultiplier) && multiplier(row.signupWeight) && multiplier(toolMultiplier)) routes.set(id, { ...row, toolMultiplier });
      }
      if (generated < this.generated) return;
      this.routes = routes;
      this.generated = generated;
      this.etag = response.headers.get('etag') ?? undefined;
    } catch { /* Keep the last good snapshot until MAX_AGE expires. */ }
  }
}
