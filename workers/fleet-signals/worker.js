import registry from '../../registry/adapters.json';
import apps from '../../registry/v5-apps.json';

const allowed = new Set([...registry.adapters, ...apps.adapters].map(route => route.id));
const windowMs = 15 * 60_000;
const snapshotCacheControl = 'public, max-age=30';
const maxBody = 32_768;

async function readBatch(request) {
  if (Number(request.headers.get('content-length')) > maxBody || !request.body) return;
  const reader = request.body.getReader(), decoder = new TextDecoder();
  let body = '', size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > maxBody) { await reader.cancel(); return; }
    body += decoder.decode(value, { stream: true });
  }
  try { return JSON.parse(body + decoder.decode()); } catch { return; }
}

function median(samples, fallback) {
  if (!samples.length) return fallback;
  samples.sort((a, b) => a.value - b.value);
  let remaining = samples.reduce((sum, sample) => sum + sample.weight, 0) / 2;
  for (const sample of samples) {
    remaining -= sample.weight;
    if (remaining <= 0) return sample.value;
  }
  return samples.at(-1).value;
}

export class FleetSignalsDO {
  constructor(ctx) {
    this.storage = ctx.storage;
    this.dirty = new Set();
    ctx.blockConcurrencyWhile(async () => { this.routes = await this.storage.list({ limit: 256 }); });
  }
  async fetch(request) {
    if (request.method === 'GET') return this.snapshot();
    const batch = await readBatch(request);
    if (typeof batch?.installHash !== 'string' || !/^[a-f0-9]{64}$/.test(batch.installHash) || !Array.isArray(batch.outcomes) || batch.outcomes.length > 128)
      return new Response('Invalid batch', { status: 400 });
    const now = Date.now();
    for (const event of batch.outcomes) {
      if (!allowed.has(event?.route) || typeof event.ok !== 'boolean' || typeof event.tools !== 'boolean') continue;
      let installs = this.routes.get(event.route);
      if (!installs) {
        if (this.routes.size >= 256) continue;
        this.routes.set(event.route, installs = {});
      }
      for (const [key, stat] of Object.entries(installs)) if (now - stat.at >= windowMs) delete installs[key];
      let stat = installs[batch.installHash];
      if (!stat) {
        if (Object.keys(installs).length >= 128) continue;
        stat = installs[batch.installHash] = { at: now, wins: 0, losses: 0, toolWins: 0, toolLosses: 0, speeds: [] };
      }
      if (stat.wins + stat.losses >= 8) continue;
      stat[event.ok ? 'wins' : 'losses']++;
      if (event.tools) stat[event.ok ? 'toolWins' : 'toolLosses']++;
      if (event.ok && Number.isFinite(event.ttft) && Number.isFinite(event.tps) && event.tps > 0) {
        stat.speeds.push([Math.max(1, Math.min(120000, event.ttft)), Math.max(.01, Math.min(10000, event.tps))]);
      }
      this.dirty.add(event.route);
    }
    if (this.dirty.size) {
      const alarm = await this.storage.getAlarm();
      if (alarm === null || alarm > now + 60_000) await this.storage.setAlarm(now + 60_000);
    }
    return new Response(null, { status: 204 });
  }
  async alarm() {
    const now = Date.now();
    let expiry = Infinity;
    for (const [route, installs] of this.routes) {
      for (const [id, stats] of Object.entries(installs)) {
        const end = stats.at + windowMs;
        if (end > now) expiry = Math.min(expiry, end);
        else { delete installs[id]; this.dirty.add(route); }
      }
      if (!Object.keys(installs).length) this.routes.delete(route);
    }
    const dirty = [...this.dirty];
    this.dirty.clear();
    try {
      for (const route of dirty) {
        const installs = this.routes.get(route);
        if (installs) await this.storage.put(route, installs);
        else await this.storage.delete(route);
      }
      if (Number.isFinite(expiry)) {
        const next = await this.storage.getAlarm();
        if (next === null || next > expiry) await this.storage.setAlarm(expiry);
      }
    } catch (error) { for (const route of dirty) this.dirty.add(route); throw error; }
  }
  async snapshot() {
    const now = Date.now(), routes = {};
    for (const [route, installs] of this.routes) {
      const active = Object.values(installs).filter(stat => now - stat.at < windowMs);
      if (active.length < 3) continue;
      const generalQuorum = active.filter(s => s.losses > 0).length >= 3;
      const toolQuorum = active.filter(s => s.toolLosses > 0).length >= 3;
      let alpha = 1, beta = 1, toolAlpha = 1, toolBeta = 1, transientFail = 0, toolFault = 0;
      const ttft = [], tps = [];
      for (const s of active) {
        const decay = 2 ** (-(now - s.at) / (25 * 60_000));
        alpha += decay * s.wins;
        toolAlpha += decay * s.toolWins;
        if (generalQuorum) { beta += decay * s.losses; transientFail += s.losses; }
        if (toolQuorum) { toolBeta += decay * s.toolLosses; toolFault += s.toolLosses; }
        for (const [latency, throughput] of s.speeds) {
          ttft.push({ value: latency, weight: decay });
          tps.push({ value: throughput, weight: decay });
        }
      }
      const distinctInstalls = active.length;
      routes[route] = { fast: { distinctInstalls, transientFail, toolFault }, fleetMultiplier: Math.min(1, 2 * alpha / (alpha + beta)),
        toolMultiplier: Math.min(1, 2 * toolAlpha / (toolAlpha + toolBeta)), signupWeight: 1,
        prior: { alpha, beta, toolAlpha, toolBeta, distinctInstalls,
          ttftP50Ms: median(ttft, 4000), tpsP50: median(tps, 15) } };
    }
    const body = JSON.stringify({ generatedAt: new Date(now).toISOString(), routes });
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body));
    const etag = '"' + Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('') + '"';
    return new Response(body, { headers: { 'Content-Type': 'application/json', 'Cache-Control': snapshotCacheControl, ETag: etag } });
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const stub = env.FLEET.get(env.FLEET.idFromName('fleet'));
    if (url.pathname === '/v4/ping' && request.method === 'POST') return stub.fetch(request);
    if (url.pathname !== '/v4/signals.json' || !['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 404 });
    const key = new Request(url.origin + url.pathname), cache = caches.default;
    let response = await cache.match(key);
    if (response) {
      // Cache hits can inherit the zone's longer browser cache TTL.
      response = new Response(response.body, response);
      response.headers.set('Cache-Control', snapshotCacheControl);
    } else {
      response = await stub.fetch(key);
      if (response.ok) ctx.waitUntil(cache.put(key, response.clone()));
    }
    if (response.ok && request.headers.get('if-none-match') === response.headers.get('etag'))
      return new Response(null, { status: 304, headers: response.headers });
    return request.method === 'HEAD' ? new Response(null, response) : response;
  }
};
