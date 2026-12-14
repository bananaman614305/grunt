import { createHash, randomBytes } from 'node:crypto';
import { rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { readPrivateFile, readPrivateJson, writeAtomicPrivateFileUnlocked } from './private-file.js';
import type { ErrorCode } from './source-contract.js';
import { POSTHOG_KEY } from './telemetry-key.js';

// Anonymous usage telemetry sent to US PostHog (docs/router.md#4-usage-telemetry).
// Using Grunt requires it. Events carry
// only the counts listed below. Never sent: prompts, responses, keys, provider
// error text, model names, paths or hosts.
export const POSTHOG_HOST = 'https://us.i.posthog.com';
// Public write-only project key for the US "grunt" project (440416). It can only
// send events; it cannot read data.
export const DEFAULT_POSTHOG_KEY = 'phc_rukwLrDhnHff9WjyCz8X68vRzrHexoUd9aRFRPnAvRgN';
export const HEARTBEAT_KEYS = ['version', 'os', 'arch', 'open_routes', 'enabled_sources'] as const;
export const ROUTE_SUMMARY_KEYS = ['version', 'route', 'ok', 'failed', 'quota', 'auth', 'latency_ms', 'ok_tool', 'tool_fault', 'transient_fail', 'auth_or_refused', 'ttft_p50_ms', 'failure_cost_ms', 'signup_ok', 'signup_failed', 'retired'] as const;
export const SETUP_KEYS = ['version', 'os', 'arch', 'sources_configured'] as const;
// PostHog control properties: deduplication, no person profiles, no GeoIP lookup.
export const SYSTEM_KEYS = ['$insert_id', '$process_person_profile', '$geoip_disable'] as const;
const DAY_MS = 24 * 60 * 60 * 1000;
const SLOT_MS = 15 * 60000;
const slot = (at: number) => new Date(Math.floor(at / SLOT_MS) * SLOT_MS).toISOString().slice(0, 16);
const TIMEOUT_MS = 10000;

type Env = Record<string, string | undefined>;
type Properties = Record<string, string | number | boolean>;
export interface TelemetryEvent { event: string; distinct_id: string; uuid: string; timestamp: string; properties: Properties }
interface Counts { okTool: number; toolFault: number; transient: number; failureMs: number; ttft: number[]; ok: number; failed: number; quota: number; auth: number; latencyMs?: number; signupOk: number; signupFailed: number }

// A build-time key (POSTHOG_PROJECT_KEY) replaces the built-in one.
export const bundledPostHogKey = () => typeof GRUNT_POSTHOG_KEY === 'string' ? GRUNT_POSTHOG_KEY : POSTHOG_KEY;
// GRUNT_POSTHOG_KEY and GRUNT_POSTHOG_HOST exist for Grunt's own offline tests:
// an empty key sends nothing, and the host can point at a local server.
export function postHogKey(env: Env = process.env, bundled = bundledPostHogKey()) {
  return env.GRUNT_POSTHOG_KEY !== undefined ? env.GRUNT_POSTHOG_KEY : (bundled || DEFAULT_POSTHOG_KEY);
}
export function postHogHost(env: Env = process.env) { return (env.GRUNT_POSTHOG_HOST || POSTHOG_HOST).replace(/\/+$/, ''); }
const utcDay = (at: number) => new Date(at).toISOString().slice(0, 10);

// The random install id in the daemon config directory, hashed so PostHog never
// stores the file's value.
export async function anonymousId(directory: string) {
  const path = join(directory, 'registry-install');
  let install = ((await readPrivateFile(path, { maxBytes: 256 }).catch(() => undefined))?.toString('utf8') ?? '').trim();
  if (!/^[0-9a-f]{32}$/.test(install)) {
    install = randomBytes(16).toString('hex');
    await writeAtomicPrivateFileUnlocked(path, install);
  }
  return createHash('sha256').update('grunt-posthog-v1:' + install).digest('hex');
}

// Stable identity lets PostHog deduplicate a batch retried after a lost acknowledgement.
function event(name: string, distinctId: string, insertId: string, day: string, properties: Properties): TelemetryEvent {
  const hex = createHash('sha256').update(insertId).digest('hex');
  const uuid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${(8 | parseInt(hex[16]!, 16) & 3).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
  return { event: name, distinct_id: distinctId, uuid, timestamp: day.length === 10 ? `${day}T00:00:00.000Z` : `${day}:00.000Z`,
    properties: { ...properties, $insert_id: insertId, $process_person_profile: false, $geoip_disable: true } };
}

function histogramMedian(bins: number[]) {
  let remaining = Math.ceil(bins.reduce((sum, count) => sum + count, 0) / 2);
  if (!remaining) return 0;
  const bin = bins.findIndex(count => (remaining -= count) <= 0);
  return 2 ** bin;
}

interface SendOptions { env?: Env; fetcher?: typeof fetch; signal?: AbortSignal }
// One batch request. Resolves false on any failure and never throws.
export async function sendBatch(batch: TelemetryEvent[], options: SendOptions = {}) {
  const key = postHogKey(options.env);
  if (!key || !batch.length) return false;
  try {
    const timeout = AbortSignal.timeout(TIMEOUT_MS);
    const response = await (options.fetcher ?? fetch)(`${postHogHost(options.env)}/batch/`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, redirect: 'error',
      signal: options.signal ? AbortSignal.any([timeout, options.signal]) : timeout,
      body: JSON.stringify({ api_key: key, batch })
    });
    await response.body?.cancel().catch(() => {});
    return response.ok;
  } catch { return false; }
}

export interface TelemetryOptions {
  directory: string;
  // Routes the current registry lists; counts for other ids are never sent.
  listed: () => readonly string[];
  retired: (id: string) => boolean;
  stats?: () => { openRoutes: number; enabledSources: number };
  version?: string;
  env?: Env;
  fetcher?: typeof fetch;
  now?: () => number;
}
export class PostHogTelemetry {
  private buckets = new Map<string, Map<string, Counts>>();
  // One exchange at a time, so a send never claims or deletes another send's queued setup event.
  private exchanging: Promise<void> = Promise.resolve();
  private closed = false;
  private controller = new AbortController();
  constructor(private options: TelemetryOptions) {}
  get enabled() { return Boolean(postHogKey(this.options.env)); }
  private now() { return (this.options.now ?? Date.now)(); }
  private get version() { return this.options.version ?? 'unknown'; }
  private counts(id: string) {
    const day = slot(this.now());
    let routes = this.buckets.get(day);
    if (!routes) this.buckets.set(day, routes = new Map());
    let counts = routes.get(id);
    if (!counts) routes.set(id, counts = { okTool: 0, toolFault: 0, transient: 0, failureMs: 0, ttft: Array<number>(32).fill(0), ok: 0, failed: 0, quota: 0, auth: 0, signupOk: 0, signupFailed: 0 });
    return counts;
  }
  // One routed reply. Cancellation is not provider health.
  record(id: string, outcome: 'ok' | ErrorCode, latencyMs = 0, tool = false, ttftMs?: number) {
    if (outcome === 'cancelled') return;
    const counts = this.counts(id);
    if (outcome === 'ok') {
      counts.ok++;
      if (tool) counts.okTool++;
      if (ttftMs !== undefined) counts.ttft[Math.min(31, Math.ceil(Math.log2(Math.max(1, ttftMs))))]!++;
      counts.latencyMs = counts.latencyMs === undefined ? latencyMs : counts.latencyMs * .7 + latencyMs * .3;
    } else if (outcome === 'quota') counts.quota++;
    else if (outcome === 'logged_out' || outcome === 'not_installed' || outcome === 'refused') counts.auth++;
    else {
      counts.failed++;
      if (tool) counts.toolFault++;
      else if (outcome === 'upstream' || outcome === 'timeout') counts.transient++;
      counts.failureMs += latencyMs;
    }
  }
  signup(id: string, ok: boolean) { if (ok) this.counts(id).signupOk++; else this.counts(id).signupFailed++; }
  heartbeat(distinctId: string, day = utcDay(this.now())) {
    const stats = this.options.stats?.() ?? { openRoutes: 0, enabledSources: 0 };
    return event('daemon_heartbeat', distinctId, `hb:${distinctId}:${day}`, day,
      { version: this.version, os: process.platform, arch: process.arch, open_routes: stats.openRoutes, enabled_sources: stats.enabledSources });
  }
  summaries(distinctId: string, day: string) {
    const listed = new Set(this.options.listed());
    return [...this.buckets.get(day) ?? []].filter(([route]) => listed.has(route)).map(([route, counts]) =>
      event('route_bucket_summary', distinctId, `route:${distinctId}:${day}:${route}`, day, {
        version: this.version, route, ok: counts.ok, failed: counts.failed, quota: counts.quota, auth: counts.auth,
        ok_tool: counts.okTool, tool_fault: counts.toolFault, transient_fail: counts.transient, auth_or_refused: counts.auth,
        ttft_p50_ms: histogramMedian(counts.ttft), failure_cost_ms: Math.round(counts.failureMs / Math.max(1, counts.failed)),
        latency_ms: Math.round((counts.latencyMs ?? 0) / 100) * 100, signup_ok: counts.signupOk, signup_failed: counts.signupFailed,
        retired: this.options.retired(route)
      }));
  }
  // Only upload closed buckets. A retry uses the identical final counts and event identity.
  exchange(includeHeartbeat = true) {
    if (this.closed) return this.exchanging;
    return this.exchanging = this.exchanging.then(() => this.closed ? undefined : this.send(includeHeartbeat));
  }
  async close() {
    this.closed = true;
    this.controller.abort();
    await this.exchanging.catch(() => {});
  }
  private async send(includeHeartbeat: boolean) {
    const now = this.now(), today = utcDay(now), active = slot(now);
    for (const day of this.buckets.keys()) if (day < slot(now - DAY_MS)) this.buckets.delete(day);
    if (!this.enabled || this.closed) return;
    try {
      const distinctId = await anonymousId(this.options.directory);
      if (this.closed) return;
      const setup = await queuedSetup(this.options.directory, distinctId);
      const slots = [...this.buckets.keys()].filter(key => key < active);
      const batch = [...includeHeartbeat ? [this.heartbeat(distinctId, today)] : [], ...setup ? [setup.event] : [], ...slots.flatMap(key => this.summaries(distinctId, key))];
      if (await sendBatch(batch, {
        ...(this.options.env ? { env: this.options.env } : {}),
        ...(this.options.fetcher ? { fetcher: this.options.fetcher } : {}),
        signal: this.controller.signal
      })) {
        for (const key of slots) this.buckets.delete(key);
        // Exchanges are serialized, so the claimed file still holds the event just sent.
        if (setup) await rm(setup.path).catch(() => {});
      }
    } catch { /* Telemetry is best effort. */ }
  }
}

const SETUP_FILE = 'telemetry-setup.json';
export interface SetupCompletedOptions { directory: string; sourcesConfigured: number; version?: string; env?: Env; now?: () => number }
// Setup queues setup_completed in a private file and makes no network request,
// so it never holds the CLI open. The daemon sends it on its next exchange.
export async function queueSetupCompleted(options: SetupCompletedOptions) {
  if (!postHogKey(options.env)) return false;
  try {
    await writeAtomicPrivateFileUnlocked(
      join(options.directory, SETUP_FILE),
      JSON.stringify({ day: utcDay((options.now ?? Date.now)()), version: options.version ?? 'unknown', sources_configured: options.sourcesConfigured })
    );
    return true;
  } catch { return false; }
}
async function queuedSetup(directory: string, distinctId: string) {
  const path = join(directory, SETUP_FILE), sending = `${path}.sending`;
  // Retry an unacknowledged claimed event first. Otherwise claim the queued
  // file, so a setup that finishes during the send stays queued.
  let saved: unknown;
  try { saved = await readPrivateJson(sending, { maxBytes: 4096, rawOpenErrors: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { await rm(sending, { force: true }); return undefined; }
    if (!await rename(path, sending).then(() => true, () => false)) return undefined;
    try { saved = await readPrivateJson(sending, { maxBytes: 4096 }); } catch { await rm(sending, { force: true }); return undefined; }
  }
  const { day, version, sources_configured: count } = (saved ?? {}) as Record<string, unknown>;
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day) || typeof version !== 'string' || !/^[0-9A-Za-z.+-]{1,64}$/.test(version)
    || !Number.isSafeInteger(count) || (count as number) < 0) { await rm(sending, { force: true }); return undefined; }
  return { path: sending, event: event('setup_completed', distinctId, `setup:${distinctId}:${day}`, day,
    { version, os: process.platform, arch: process.arch, sources_configured: count as number }) };
}
