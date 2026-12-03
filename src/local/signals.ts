import { readBoundedJson } from './http-transport.js';

const PUBLIC_URL = 'https://grunt.run/v4/signals.json';
const OBJECT_URL = 'https://signals.grunt.run/v4/signals.json';
const MAX_AGE = 2 * 60 * 60000;
export const SIGNAL_INTERVAL = 15 * 60000;

interface FastEvidence { distinctInstalls: number; transientFail?: number; transientBucket?: number; toolFault?: number; toolBucket?: number }
interface RouteSignal { fast: FastEvidence; fleetMultiplier: number; toolMultiplier: number; signupWeight: number }
const multiplier = (n: unknown): n is number => typeof n === 'number' && n >= 0 && n <= 1;

export class FleetSignals {
  private routes = new Map<string, RouteSignal>();
  private greens = new Map<string, { general: number; tools: number; evidence: FastEvidence }>();
  observe(id: string, ok: boolean, tool: boolean) {
    const saved = this.greens.get(id), route = this.route(id);
    if (!saved && !route) return;
    const green = saved ?? { general: 0, tools: 0, evidence: route!.fast };
    if (ok || !tool) green.general = ok ? Math.min(3, green.general + 1) : 0;
    if (tool) green.tools = ok ? Math.min(3, green.tools + 1) : 0;
    this.greens.set(id, green);
  }
  private generated = -Infinity;
  private etag: string | undefined;
  constructor(private url = PUBLIC_URL, private fetcher = fetch, private now = Date.now) {}
  private route(id: string) {
    if (this.now() - this.generated <= MAX_AGE) return this.routes.get(id);
  }
  weight(id: string, tools: boolean) {
    const route = this.route(id);
    if (!route) return 1;
    const green = this.greens.get(id);
    const general = green?.general === 3 ? 1 : route.fleetMultiplier;
    return general * (tools && green?.tools !== 3 ? route.toolMultiplier : 1);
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
      if (!Number.isFinite(generated) || generated > this.now() || !data.routes || typeof data.routes !== 'object' || Array.isArray(data.routes)) throw new Error('invalid overlay');
      const routes = new Map<string, RouteSignal>();
      for (const [id, row] of Object.entries(data.routes) as [string, RouteSignal][]) {
        if (!Number.isInteger(row.fast?.distinctInstalls) || row.fast!.distinctInstalls < 3) continue;
        const toolMultiplier = row.toolMultiplier ?? 1;
        if (multiplier(row.fleetMultiplier) && multiplier(row.signupWeight) && multiplier(toolMultiplier)) routes.set(id, { ...row, toolMultiplier });
      }
      if (generated < this.generated) return;
      for (const [id, row] of routes) {
        const green = this.greens.get(id);
        if (!green) continue;
        const previous = green.evidence;
        if ((row.fast.transientBucket ?? 0) > (previous.transientBucket ?? 0)
          || (row.fast.transientFail ?? 0) > (previous.transientFail ?? 0)) green.general = 0;
        if ((row.fast.toolBucket ?? 0) > (previous.toolBucket ?? 0)
          || (row.fast.toolFault ?? 0) > (previous.toolFault ?? 0)) green.tools = 0;
        green.evidence = row.fast;
      }
      this.routes = routes;
      this.generated = generated;
      this.etag = response.headers.get('etag') ?? undefined;
    } catch { this.generated = -Infinity; this.etag = undefined; }
  }
}

export function drawRoute<T extends { weight: number }>(ready: T[], random: number, scale: (route: T) => number = () => 1, canary: (route: T) => number = () => 1 / ready.length): T {
  const weights = ready.map(route => route.weight ** 2.5 * scale(route));
  const total = weights.reduce((a, b) => a + b, 0);
  let remainder = random;
  for (const [i, weight] of weights.entries()) {
    const exploration = canary(ready[i]!);
    remainder -= total > 0 ? .90 * weight / total + .10 * exploration : exploration;
    if (remainder < 0) return ready[i]!;
  }
  return ready.at(-1)!;
}
