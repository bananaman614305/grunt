import { historicalAdapter } from './fixtures/declarative-transport.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type * as LocalRegistry from './registry.js';
import type { Registry } from '../registry.js';

const daemon = vi.hoisted(() => ({
  serve: vi.fn(), serverClose: vi.fn(), started: vi.fn(), syncClose: vi.fn(),
  options: undefined as undefined | { changed?: (registry: Registry) => void; synced?: () => void }
}));
vi.mock('@hono/node-server', () => ({ serve: daemon.serve }));
vi.mock('./registry.js', async importOriginal => {
  const actual = await importOriginal<typeof LocalRegistry>();
  const { bundledRuntimeRegistry } = await import('../registry.js');
  return { ...actual, RegistrySync: class {
    current = bundledRuntimeRegistry;
    constructor(options: { changed?: (registry: Registry) => void; synced?: () => void }) { daemon.options = options; }
    async load() {}
    async start() { daemon.started(); daemon.options?.synced?.(); }
    async close() { daemon.syncClose(); }
  } };
});

import { start } from './main.js';
import { SourceRecovery } from './recovery.js';
import { SourceError, Sources } from './source.js';
import { BrowserSquire } from './setup.js';
import { DailyMaintenance } from './maintenance.js';
import { DeclarativeApi } from './declarative-api.js';
import * as fallbackSetup from './fallback-setup.js';
import { beginSetupSession, readSetupSession } from './setup-session.js';
import { bundledRegistry } from '../registry.js';
import { recordDataSharingConsent } from './data-sharing.js';
import { recordDeadKey } from './dead-key.js';
import { KILO_FIXTURE_MODEL, legacyKiloRegistry } from './fixtures/kilo-registry.js';
import { KILO_ORIGIN } from './kilo.js';
import { writeVaultEntry } from './vault.js';

async function opened(options: Parameters<typeof fallbackSetup.setupFallbacks>[0]) {
  const id = options.adapters![0]!;
  await options.onAttemptResult?.({ id, status: 'opened', reused: false, stage: 'commit' });
  return { unavailable: [] };
}

// vi.waitFor defaults to a 1 s deadline, which a loaded CI runner can miss while the daemon
// reads its state files; wait on the same conditions with a bounded but generous deadline.
const WAIT = { timeout: 15_000 };
const directories: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks(); vi.clearAllMocks();
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

it.each([
  { ready: 2, limited: 0, lowQuota: 0, opens: true },
  { ready: 4, limited: 1, lowQuota: 0, opens: true },
  { ready: 4, limited: 0, lowQuota: 1, opens: true },
  { ready: 4, limited: 0, lowQuota: 0, opens: false },
  { ready: 4, limited: 0, lowQuota: 0, maxOpenRoutes: '5', opens: true }
])('checks the reserve cap with $ready ready, $limited limited and $lowQuota low-quota routes', async ({ ready, limited, lowQuota, maxOpenRoutes, opens }) => {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-recovery-cap-')); directories.push(directory);
  const template = { ...historicalAdapter('anyapi'), model: 'deepseek-v4.1-flash-free' };
  const candidate = 'signup-candidate';
  const totalExisting = ready;
  const adapters = Array.from({ length: totalExisting + 1 }, (_, index) => ({
    ...template,
    id: index === totalExisting ? candidate : `test-route-${index}`
  }));
  const lowQuotaIds = new Set(adapters.slice(limited, limited + lowQuota).map(adapter => adapter.id));
  daemon.serve.mockReturnValue({ close: daemon.serverClose });
  vi.spyOn(DeclarativeApi.prototype, 'available').mockImplementation(async function (this: DeclarativeApi) { return this.id !== candidate; });
  vi.spyOn(DeclarativeApi.prototype, 'quotaObserved').mockImplementation(function (this: DeclarativeApi) {
    if (!lowQuotaIds.has(this.id)) return undefined;
    return { unit: 'tokens', limit: 1000, remaining: 100, used: 900, observedAt: Date.now(), source: 'provider_api' };
  });
  vi.spyOn(DeclarativeApi.prototype, 'complete').mockRejectedValue(new SourceError('quota', 'Fixture quota exhausted', 120));
  const openRoute = vi.spyOn(Sources.prototype, 'openRoute');
  vi.spyOn(Sources.prototype, 'needsSignup').mockImplementation(id => id === candidate);
  vi.spyOn(DailyMaintenance.prototype, 'start').mockResolvedValue(undefined);
  const signup = vi.spyOn(fallbackSetup, 'setupFallbacks').mockImplementation(opened);
  const trigger = vi.spyOn(SourceRecovery.prototype, 'trigger').mockImplementation(() => {});
  const lowRoutes = vi.spyOn(SourceRecovery.prototype, 'lowRoutes').mockResolvedValue(undefined);
  const demandCheck = vi.spyOn(SourceRecovery.prototype, 'demandCheck').mockResolvedValue(undefined);
  const signals = ['SIGINT', 'SIGTERM'] as const;
  const original = new Map(signals.map(signal => [signal, new Set(process.listeners(signal))]));
  const running = start({ GRUNT_CONFIG_DIR: directory, GRUNT_PORT: '18794', ...(maxOpenRoutes ? { GRUNT_MAX_OPEN_ROUTES: maxOpenRoutes } : {}) });
  try {
    daemon.options!.changed!({ ...bundledRegistry, adapters });
    await vi.waitFor(() => expect(daemon.started).toHaveBeenCalledOnce(), WAIT);
    const { fetch } = daemon.serve.mock.calls[0]![0] as { fetch: (request: Request) => Promise<Response> };
    const base = 'http://127.0.0.1:18794';
    for (const adapter of adapters.slice(0, limited)) {
      const response = await fetch(new Request(`${base}/v1/chat/completions`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: adapter.id, cwd: directory, messages: [{ role: 'user', content: 'Say hello' }] })
      }));
      expect(response.status).toBe(429);
    }
    const status = await (await fetch(new Request(`${base}/v1/status`))).json() as { sources: { id: string; state: string }[] };
    expect(status.sources.filter(source => source.state === 'limited').map(source => source.id)).toEqual(adapters.slice(0, limited).map(adapter => adapter.id));
    trigger.mockRestore();
    lowRoutes.mockRestore();
    demandCheck.mockRestore();
    daemon.options!.synced!();
    await vi.waitFor(() => expect(openRoute.mock.calls.length).toBeGreaterThanOrEqual(ready - lowQuota), WAIT);
    await vi.waitFor(async () => expect(await readSetupSession(directory)).toBeUndefined(), WAIT);
    if (opens) expect(signup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ adapters: [candidate], background: true }));
    else expect(signup).not.toHaveBeenCalled();
  } finally {
    await running.close();
    for (const signal of signals) for (const listener of process.listeners(signal)) {
      if (!original.get(signal)!.has(listener)) process.removeListener(signal, listener as () => void);
    }
  }
}, WAIT.timeout * 2);

it('bypasses the reserve cap and attempt cap on confirmed pool exhaustion until a usable candidate opens', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-exhausted-bypass-')); directories.push(directory);
  const template = { ...historicalAdapter('anyapi'), model: 'deepseek-v4.1-flash-free' };
  const existing = Array.from({ length: 4 }, (_, index) => ({ ...template, id: `open-great-${index}`, fit: 'great' as const }));
  const candidates = Array.from({ length: 6 }, (_, index) => ({ ...template, id: `cand-${index}`, fit: 'great' as const }));
  const adapters = [...existing, ...candidates];
  const candidateIds = new Set(candidates.map(adapter => adapter.id));
  daemon.serve.mockReturnValue({ close: daemon.serverClose });
  vi.spyOn(DeclarativeApi.prototype, 'available').mockImplementation(async function (this: DeclarativeApi) { return !candidateIds.has(this.id); });
  vi.spyOn(DeclarativeApi.prototype, 'complete').mockRejectedValue(new SourceError('quota', 'Fixture quota exhausted', 120));
  vi.spyOn(Sources.prototype, 'needsSignup').mockImplementation(id => candidateIds.has(id));
  vi.spyOn(DailyMaintenance.prototype, 'start').mockResolvedValue(undefined);
  const signup = vi.spyOn(fallbackSetup, 'setupFallbacks').mockImplementation(async options => {
    const id = options.adapters![0]!;
    if (id === 'cand-5') return opened(options);
    await options.onAttemptResult?.({ id, status: 'failed', reused: false, stage: 'acquire' });
    return { unavailable: [id] };
  });
  const lowRoutes = vi.spyOn(SourceRecovery.prototype, 'lowRoutes').mockResolvedValue(undefined);
  const demandCheck = vi.spyOn(SourceRecovery.prototype, 'demandCheck').mockResolvedValue(undefined);
  const signals = ['SIGINT', 'SIGTERM'] as const;
  const original = new Map(signals.map(signal => [signal, new Set(process.listeners(signal))]));
  const running = start({ GRUNT_CONFIG_DIR: directory, GRUNT_PORT: '18796' });
  try {
    daemon.options!.changed!({ ...bundledRegistry, adapters });
    await vi.waitFor(() => expect(daemon.started).toHaveBeenCalledOnce(), WAIT);
    // Initial sync sees 4 healthy great routes, so it does not open any candidate.
    await vi.waitFor(async () => expect(await readSetupSession(directory)).toBeUndefined(), WAIT);
    expect(signup).not.toHaveBeenCalled();

    const { fetch } = daemon.serve.mock.calls[0]![0] as { fetch: (request: Request) => Promise<Response> };
    const response = await fetch(new Request('http://127.0.0.1:18796/v1/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'grunt', cwd: directory, messages: [{ role: 'user', content: 'Say hello' }] })
    }));
    expect(response.status).toBe(429);
    // Confirmed pool exhaustion bypasses the 4-attempt cap and continues through 5 failures to open cand-5.
    await vi.waitFor(() => expect(signup.mock.calls.map(([options]) => options.adapters![0])).toEqual(['cand-0', 'cand-1', 'cand-2', 'cand-3', 'cand-4', 'cand-5']), WAIT);
    await vi.waitFor(async () => expect(await readSetupSession(directory)).toBeUndefined(), WAIT);
    lowRoutes.mockRestore();
    demandCheck.mockRestore();
  } finally {
    await running.close();
    for (const signal of signals) for (const listener of process.listeners(signal)) {
      if (!original.get(signal)!.has(listener)) process.removeListener(signal, listener as () => void);
    }
  }
}, WAIT.timeout * 2);

it('triggers background signups dynamically on reserve dip (4->3), concurrency saturation, and < 20% observed quota', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-dynamic-triggers-')); directories.push(directory);
  const template = { ...historicalAdapter('anyapi'), model: 'deepseek-v4.1-flash-free' };
  const existing = Array.from({ length: 4 }, (_, index) => ({ ...template, id: `great-${index}`, fit: 'great' as const }));
  const candidate = { ...template, id: 'signup-candidate', fit: 'great' as const };
  const adapters = [...existing, candidate];
  let openIds = new Set(existing.map(adapter => adapter.id));
  const quotas = new Map<string, { unit: 'tokens'; limit: number; remaining: number; used: number; observedAt: number; source: 'provider_header' }>();
  let holdRequests = false;
  const releases: (() => void)[] = [];
  daemon.serve.mockReturnValue({ close: daemon.serverClose });
  vi.spyOn(DeclarativeApi.prototype, 'available').mockImplementation(async function (this: DeclarativeApi) { return openIds.has(this.id); });
  vi.spyOn(DeclarativeApi.prototype, 'quotaObserved').mockImplementation(function (this: DeclarativeApi) { return quotas.get(this.id); });
  vi.spyOn(DeclarativeApi.prototype, 'complete').mockImplementation(async function (this: DeclarativeApi) {
    if (holdRequests) await new Promise<void>(resolve => { releases.push(resolve); });
    return { text: `ok from ${this.id}` };
  });
  vi.spyOn(Sources.prototype, 'needsSignup').mockImplementation(id => id === candidate.id);
  vi.spyOn(DailyMaintenance.prototype, 'start').mockResolvedValue(undefined);
  const signup = vi.spyOn(fallbackSetup, 'setupFallbacks').mockImplementation(opened);
  const signals = ['SIGINT', 'SIGTERM'] as const;
  const original = new Map(signals.map(signal => [signal, new Set(process.listeners(signal))]));
  const running = start({ GRUNT_CONFIG_DIR: directory, GRUNT_PORT: '18797' });
  try {
    daemon.options!.changed!({ ...bundledRegistry, adapters });
    await vi.waitFor(() => expect(daemon.started).toHaveBeenCalledOnce(), WAIT);
    await vi.waitFor(async () => expect(await readSetupSession(directory)).toBeUndefined(), WAIT);
    expect(signup).not.toHaveBeenCalled();
    const { fetch } = daemon.serve.mock.calls[0]![0] as { fetch: (request: Request) => Promise<Response> };
    const base = 'http://127.0.0.1:18797';
    // 1. Pre-exhaustion < 20% quota warning on a great route proactively starts signup before hitting 429.
    quotas.set('great-0', { unit: 'tokens', limit: 1000, remaining: 150, used: 850, observedAt: Date.now(), source: 'provider_header' });
    const quotaResp = await fetch(new Request(`${base}/v1/chat/completions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'great-0', cwd: directory, messages: [{ role: 'user', content: 'Check quota' }] })
    }));
    expect(quotaResp.status).toBe(200);
    await vi.waitFor(() => expect(signup).toHaveBeenCalledTimes(1), WAIT);
    await vi.waitFor(async () => expect(await readSetupSession(directory)).toBeUndefined(), WAIT);
    quotas.clear();

    // 2. Reserve dip on route drop (4 -> 3) triggers recovery immediately without waiting for < 2.
    openIds = new Set(['great-0', 'great-1', 'great-2']);
    vi.spyOn(DeclarativeApi.prototype, 'complete').mockRejectedValueOnce(new SourceError('quota', 'great-3 exhausted', 120));
    const dropResp = await fetch(new Request(`${base}/v1/chat/completions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'great-3', cwd: directory, messages: [{ role: 'user', content: 'Trigger drop' }] })
    }));
    expect(dropResp.status).toBe(429);
    await vi.waitFor(() => expect(signup).toHaveBeenCalledTimes(2), WAIT);
    await vi.waitFor(async () => expect(await readSetupSession(directory)).toBeUndefined(), WAIT);

    // 3. Concurrency saturation: with 2 ready great routes (< 4), 1 in-flight request does not trigger signup,
    // while 2 concurrent requests (activeRequests >= readyGreat) trigger signup immediately and non-blockingly.
    openIds = new Set(['great-0', 'great-1']);
    // Probe models so observation knows only great-0 and great-1 are available (great-2 drops to unavailable).
    const lowSpy = vi.spyOn(SourceRecovery.prototype, 'lowRoutes').mockResolvedValue(undefined);
    await fetch(new Request(`${base}/v1/models`));
    lowSpy.mockRestore();
    holdRequests = true;
    const req1 = fetch(new Request(`${base}/v1/chat/completions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Grunt-Session-Id': 'sat-1' },
      body: JSON.stringify({ model: 'grunt', cwd: directory, messages: [{ role: 'user', content: 'First concurrent' }] })
    }));
    await vi.waitFor(() => expect(releases).toHaveLength(1), WAIT);
    expect(signup).toHaveBeenCalledTimes(2);

    const req2 = fetch(new Request(`${base}/v1/chat/completions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Grunt-Session-Id': 'sat-2' },
      body: JSON.stringify({ model: 'grunt', cwd: directory, messages: [{ role: 'user', content: 'Second concurrent' }] })
    }));
    await vi.waitFor(() => expect(releases).toHaveLength(2), WAIT);
    await vi.waitFor(() => expect(signup).toHaveBeenCalledTimes(3), WAIT);
    for (const release of releases.splice(0)) release();
    expect((await req1).status).toBe(200);
    expect((await req2).status).toBe(200);
    await vi.waitFor(async () => expect(await readSetupSession(directory)).toBeUndefined(), WAIT);
  } finally {
    for (const release of releases.splice(0)) release();
    await running.close();
    for (const signal of signals) for (const listener of process.listeners(signal)) {
      if (!original.get(signal)!.has(listener)) process.removeListener(signal, listener as () => void);
    }
  }
}, WAIT.timeout * 2);

it.each([
  { settings: { GRUNT_BACKGROUND_ACCOUNT_ACQUISITION: '0' }, enabled: false },
  { settings: {}, enabled: true },
  { settings: { GRUNT_BACKGROUND_ACCOUNT_ACQUISITION: '1' }, enabled: true }
])('gates startup/sync and request-failure acquisition without disabling registry or daily health: $settings', async ({ settings, enabled }) => {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-account-acquisition-')); directories.push(directory);
  await recordDataSharingConsent(directory, ['pollinations']);
  daemon.serve.mockReturnValue({ close: daemon.serverClose });
  // Synthetic health/recovery only. A failed guard cannot contact a provider,
  // create a browser session or start an account signup from these fixtures.
  const trigger = vi.spyOn(SourceRecovery.prototype, 'trigger').mockImplementation(() => {});
  const lowRoutes = vi.spyOn(SourceRecovery.prototype, 'lowRoutes').mockResolvedValue(undefined);
  const demandCheck = vi.spyOn(SourceRecovery.prototype, 'demandCheck').mockResolvedValue(undefined);
  const setup = vi.spyOn(Sources.prototype, 'setRecovery');
  const routeDropped = vi.spyOn(Sources.prototype, 'setRouteDropped');
  const demandPressure = vi.spyOn(Sources.prototype, 'setDemandPressure');
  const check = vi.spyOn(Sources.prototype, 'check').mockResolvedValue({ outcome: 'deferred', code: 'busy' });
  const unretire = vi.spyOn(Sources.prototype, 'unretire');
  const connect = vi.spyOn(BrowserSquire.prototype, 'connect').mockRejectedValue(new Error('No live browser permitted'));
  const signup = vi.spyOn(BrowserSquire.prototype, 'signup').mockRejectedValue(new Error('No live signup permitted'));
  const signals = ['SIGINT', 'SIGTERM'] as const;
  const original = new Map(signals.map(signal => [signal, new Set(process.listeners(signal))]));
  const running = start({ GRUNT_SOURCES: 'pollinations', GRUNT_CONFIG_DIR: directory, GRUNT_PORT: '18794', ...settings });
  try {
    await vi.waitFor(() => expect(daemon.started).toHaveBeenCalledOnce(), WAIT);
    await vi.waitFor(() => expect(check).toHaveBeenCalledOnce(), WAIT);
    expect(check).toHaveBeenCalledWith('pollinations', expect.any(AbortSignal));
    expect(trigger).toHaveBeenCalledTimes(enabled ? 1 : 0);
    // Exercise the actual callbacks installed for registry syncs, foreground request
    // failures, route drops, and dynamic demand pressure; their shared gate must hold.
    daemon.options!.synced!();
    setup.mock.calls[0]![0]({ exhausted: true });
    expect(trigger).toHaveBeenCalledTimes(enabled ? 3 : 0);
    routeDropped.mock.calls[0]![0]('pollinations');
    expect(lowRoutes).toHaveBeenCalledTimes(enabled ? 1 : 0);
    demandPressure.mock.calls[0]![0]({ reason: 'dispatch', source: { id: 'pollinations', available: async () => true, complete: async () => ({ text: '' }) }, activeRequests: 1 });
    expect(demandCheck).toHaveBeenCalledTimes(enabled ? 1 : 0);
    daemon.options!.changed!(bundledRegistry);
    daemon.options!.changed!({ ...bundledRegistry, published: new Date(Date.parse(bundledRegistry.published) + 1000).toISOString(),
      adapters: bundledRegistry.adapters.map(adapter => ({ ...adapter, fit: adapter.fit === 'great' ? 'possible' as const : 'great' as const })) });
    expect(unretire).toHaveBeenCalledExactlyOnceWith(bundledRegistry.adapters.map(adapter => adapter.id));
    expect(connect).not.toHaveBeenCalled(); expect(signup).not.toHaveBeenCalled();
  } finally {
    await running.close();
    for (const signal of signals) for (const listener of process.listeners(signal)) {
      if (!original.get(signal)!.has(listener)) process.removeListener(signal, listener as () => void);
    }
  }
  expect(daemon.serverClose).toHaveBeenCalledOnce(); expect(daemon.syncClose).toHaveBeenCalledOnce();
});

it('keeps status and maintenance passive until setup hands off its released session', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-account-release-')); directories.push(directory);
  await recordDataSharingConsent(directory, ['beatapi']);
  const { beginSetupSession } = await import('./setup-session.js');
  // Setup claims its session before it starts the daemon.
  const session = await beginSetupSession(directory, ['beatapi']);
  daemon.serve.mockReturnValue({ close: daemon.serverClose });
  const trigger = vi.spyOn(SourceRecovery.prototype, 'trigger').mockImplementation(() => {});
  const check = vi.spyOn(Sources.prototype, 'check').mockResolvedValue({ outcome: 'deferred', code: 'busy' });
  const startMaintenance = DailyMaintenance.prototype.start;
  const scheduledMaintenance = vi.spyOn(DailyMaintenance.prototype, 'start').mockResolvedValue(undefined);
  vi.spyOn(BrowserSquire.prototype, 'connect').mockRejectedValue(new Error('No live browser permitted'));
  const signals = ['SIGINT', 'SIGTERM'] as const;
  const original = new Map(signals.map(signal => [signal, new Set(process.listeners(signal))]));
  const running = start({ GRUNT_SOURCES: 'beatapi', GRUNT_CONFIG_DIR: directory, GRUNT_PORT: '18795' });
  try {
    await vi.waitFor(() => expect(daemon.started).toHaveBeenCalledOnce(), WAIT);
    const { fetch } = daemon.serve.mock.calls[0]![0] as { fetch: (request: Request) => Promise<Response> };
    const base = 'http://127.0.0.1:18795';
    const status = async () => (await fetch(new Request(`${base}/v1/status`))).json() as Promise<{ sources: { id: string; state: string }[] }>;
    // The startup pass runs into the held session; a status read while setup holds it starts nothing.
    expect(trigger).toHaveBeenCalledOnce();
    expect((await status()).sources).toContainEqual(expect.objectContaining({ id: 'beatapi', state: 'connecting' }));
    expect(trigger).toHaveBeenCalledOnce();
    await session.close();
    await (await fetch(new Request(`${base}/v1/observe?limit=0`))).json();
    await (await fetch(new Request(`${base}/v1/diagnostics/metrics?since=0`))).json();
    expect(trigger).toHaveBeenCalledOnce();
    // Make the real maintenance queue the first to refresh the released session.
    await vi.waitFor(() => expect(scheduledMaintenance).toHaveBeenCalledOnce(), WAIT);
    await startMaintenance.call(scheduledMaintenance.mock.contexts[0] as DailyMaintenance);
    await vi.waitFor(() => expect(check).toHaveBeenCalledOnce(), WAIT);
    expect(trigger).toHaveBeenCalledOnce();
    await status();
    expect(trigger).toHaveBeenCalledOnce();
    const { resumeBackground } = await import('./wizard.js');
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => fetch(new Request(input, init)));
    await resumeBackground(18795);
    expect(trigger).toHaveBeenCalledTimes(2);
    // Later reads find no session either way and start nothing more.
    await status();
    await resumeBackground(18795);
    expect(trigger).toHaveBeenCalledTimes(2);
  } finally {
    await session.close();
    await running.close();
    for (const signal of signals) for (const listener of process.listeners(signal)) {
      if (!original.get(signal)!.has(listener)) process.removeListener(signal, listener as () => void);
    }
  }
});

it('shows all concurrently opening background providers as connecting in /v1/status', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-concurrent-status-')); directories.push(directory);
  const template = { ...historicalAdapter('anyapi'), model: 'deepseek-v4.1-flash-free' };
  const adapters = [
    { ...template, id: 'cand-a', fit: 'great' as const },
    { ...template, id: 'cand-b', fit: 'great' as const }
  ];
  const opened = new Set<string>();
  const gates = new Map<string, () => void>();
  daemon.serve.mockReturnValue({ close: daemon.serverClose });
  vi.spyOn(DeclarativeApi.prototype, 'available').mockImplementation(async function (this: DeclarativeApi) { return opened.has(this.id); });
  vi.spyOn(Sources.prototype, 'needsSignup').mockImplementation(id => !opened.has(id));
  vi.spyOn(DailyMaintenance.prototype, 'start').mockResolvedValue(undefined);
  vi.spyOn(fallbackSetup, 'setupFallbacks').mockImplementation(async options => {
    const id = options.adapters![0]!;
    await new Promise<void>(resolve => { gates.set(id, resolve); });
    opened.add(id);
    return opened(options);
  });
  const signals = ['SIGINT', 'SIGTERM'] as const;
  const original = new Map(signals.map(signal => [signal, new Set(process.listeners(signal))]));
  const running = start({ GRUNT_CONFIG_DIR: directory, GRUNT_PORT: '18798', GRUNT_BACKGROUND_SIGNUP_CONCURRENCY: '2' });
  try {
    daemon.options!.changed!({ ...bundledRegistry, adapters });
    await vi.waitFor(() => expect(gates.size).toBe(2), WAIT);
    const { fetch } = daemon.serve.mock.calls[0]![0] as { fetch: (request: Request) => Promise<Response> };
    const status = async () => (await fetch(new Request('http://127.0.0.1:18798/v1/status'))).json() as Promise<{ sources: { id: string; state: string }[] }>;
    const bothConnecting = (await status()).sources.filter(source => source.state === 'connecting').map(source => source.id).sort();
    expect(bothConnecting).toEqual(['cand-a', 'cand-b']);
    gates.get('cand-a')!();
    await vi.waitFor(async () => {
      const connecting = (await status()).sources.filter(source => source.state === 'connecting').map(source => source.id);
      expect(connecting).toEqual(['cand-b']);
    }, WAIT);
    gates.get('cand-b')!();
    await vi.waitFor(async () => expect(await readSetupSession(directory)).toBeUndefined(), WAIT);
    const finalConnecting = (await status()).sources.filter(source => source.state === 'connecting');
    expect(finalConnecting).toEqual([]);
  } finally {
    for (const release of gates.values()) release();
    await running.close();
    for (const signal of signals) for (const listener of process.listeners(signal)) {
      if (!original.get(signal)!.has(listener)) process.removeListener(signal, listener as () => void);
    }
  }
}, WAIT.timeout * 2);

it('keeps a parked owner_action provider parked when an unrelated foreground session is cancelled and resumes only the provider released by the owner', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-owner-action-scope-')); directories.push(directory);
  const template = { ...historicalAdapter('anyapi'), model: 'deepseek-v4.1-flash-free' };
  const adapters = [
    { ...template, id: 'cand-parked', fit: 'great' as const },
    { ...template, id: 'cand-other', fit: 'great' as const }
  ];
  const attempts = new Map<string, number>();
  daemon.serve.mockReturnValue({ close: daemon.serverClose });
  vi.spyOn(DeclarativeApi.prototype, 'available').mockResolvedValue(false);
  vi.spyOn(Sources.prototype, 'needsSignup').mockReturnValue(true);
  vi.spyOn(DailyMaintenance.prototype, 'start').mockResolvedValue(undefined);
  vi.spyOn(fallbackSetup, 'setupFallbacks').mockImplementation(async options => {
    const id = options.adapters![0]!;
    attempts.set(id, (attempts.get(id) ?? 0) + 1);
    if (id === 'cand-parked') {
      options.onAttemptResult?.({ id, status: 'owner_action', reused: false, reason: 'approval required', stage: 'acquire' });
    } else {
      options.onAttemptResult?.({ id, status: 'failed', reused: false, reason: 'setup failed', stage: 'acquire' });
    }
    return { unavailable: [id] };
  });
  const signals = ['SIGINT', 'SIGTERM'] as const;
  const original = new Map(signals.map(signal => [signal, new Set(process.listeners(signal))]));
  const running = start({ GRUNT_CONFIG_DIR: directory, GRUNT_PORT: '18799' });
  try {
    daemon.options!.changed!({ ...bundledRegistry, adapters });
    await vi.waitFor(() => expect(attempts.get('cand-parked')).toBe(1), WAIT);
    await vi.waitFor(async () => expect(await readSetupSession(directory)).toBeUndefined(), WAIT);
    const { fetch } = daemon.serve.mock.calls[0]![0] as { fetch: (request: Request) => Promise<Response> };
    const base = 'http://127.0.0.1:18799';

    // An unrelated foreground session (for cand-other) opens and is cancelled without completing.
    const unrelated = await beginSetupSession(directory, ['cand-other']);
    await fetch(new Request(`${base}/v1/status`));
    await unrelated.close();
    await fetch(new Request(`${base}/v1/status`, { headers: { 'X-Grunt-Setup-Complete': '1' } }));
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(attempts.get('cand-parked')).toBe(1);

    // A foreground session that verifies and releases cand-parked clears only cand-parked's owner_action park.
    const ownerResume = await beginSetupSession(directory, ['cand-parked']);
    await fetch(new Request(`${base}/v1/status`));
    await ownerResume.release('cand-parked');
    await fetch(new Request(`${base}/v1/status`));
    await ownerResume.close();
    await fetch(new Request(`${base}/v1/status`, { headers: { 'X-Grunt-Setup-Complete': '1' } }));
    await vi.waitFor(() => expect(attempts.get('cand-parked')).toBe(2), WAIT);
  } finally {
    await running.close();
    for (const signal of signals) for (const listener of process.listeners(signal)) {
      if (!original.get(signal)!.has(listener)) process.removeListener(signal, listener as () => void);
    }
  }
}, WAIT.timeout * 2);

it('keeps Kilo account approval parked after a normal Kilo request succeeds via anonymous fallback', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-kilo-anon-park-')); directories.push(directory);
  await recordDataSharingConsent(directory, ['kilo']);
  const deadGrant = { base_url: 'https://api.kilo.ai', token: 'dead-kilo-account-key' };
  await writeVaultEntry('kilo', { api_key: deadGrant.token, origin: deadGrant.base_url, source: 'squire' }, directory);
  await recordDeadKey(directory, 'kilo', { grant: deadGrant, httpStatus: 401 });

  let kiloAttempts = 0;
  let anonymousReplies = 0;
  daemon.serve.mockReturnValue({ close: daemon.serverClose });
  vi.spyOn(DailyMaintenance.prototype, 'start').mockResolvedValue(undefined);
  vi.spyOn(Sources.prototype, 'needsSignup').mockImplementation(id => id === 'kilo');
  vi.spyOn(fallbackSetup, 'setupFallbacks').mockImplementation(async options => {
    const id = options.adapters![0]!;
    if (id === 'kilo') kiloAttempts++;
    options.onAttemptResult?.({ id, status: 'owner_action', reused: false, reason: 'approval required', stage: 'acquire' });
    return { unavailable: [id] };
  });
  vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
    const target = String(url);
    if (target === `${KILO_ORIGIN}/models`) {
      return Response.json({
        data: [{
          id: KILO_FIXTURE_MODEL,
          isFree: true,
          context_length: 131072,
          pricing: { prompt: '0', completion: '0' },
          supported_parameters: ['tools', 'max_tokens']
        }]
      });
    }
    if (target === `${KILO_ORIGIN}/chat/completions`) {
      anonymousReplies++;
      return Response.json({
        model: KILO_FIXTURE_MODEL,
        choices: [{ message: { role: 'assistant', content: 'anonymous ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 4, completion_tokens: 2, cost: 0, cost_details: { upstream_inference_cost: 0, upstream_inference_prompt_cost: 0, upstream_inference_completions_cost: 0 } }
      });
    }
    if (target === 'https://api.kilo.ai/api/gateway/chat/completions') {
      return new Response(JSON.stringify({ error: 'Invalid token' }), { status: 401 });
    }
    return new Response(JSON.stringify({ error: 'unexpected' }), { status: 404 });
  });
  const signals = ['SIGINT', 'SIGTERM'] as const;
  const original = new Map(signals.map(signal => [signal, new Set(process.listeners(signal))]));
  const kiloOnlyRegistry: Registry = {
    ...legacyKiloRegistry,
    adapters: legacyKiloRegistry.adapters.filter(adapter => adapter.id === 'kilo')
  };
  const running = start({ GRUNT_CONFIG_DIR: directory, GRUNT_PORT: '18801' });
  try {
    daemon.options!.changed!(kiloOnlyRegistry);
    await vi.waitFor(() => expect(kiloAttempts).toBe(1), WAIT);
    await vi.waitFor(async () => expect(await readSetupSession(directory)).toBeUndefined(), WAIT);
    const { fetch: daemonFetch } = daemon.serve.mock.calls[0]![0] as { fetch: (request: Request) => Promise<Response> };
    const base = 'http://127.0.0.1:18801';

    // A normal Kilo request falls back to anonymous access and succeeds while the account key stays rejected.
    const reply = await daemonFetch(new Request(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'kilo', cwd: directory, messages: [{ role: 'user', content: 'Say ok' }] })
    }));
    expect(reply.status).toBe(200);
    expect(anonymousReplies).toBeGreaterThanOrEqual(1);

    // Subsequent registry sync / recovery tick must NOT retry Kilo while its account approval remains parked.
    daemon.options!.synced!();
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(kiloAttempts).toBe(1);
  } finally {
    await running.close();
    for (const signal of signals) for (const listener of process.listeners(signal)) {
      if (!original.get(signal)!.has(listener)) process.removeListener(signal, listener as () => void);
    }
  }
}, WAIT.timeout * 2);

it('wires needsKeyReplacement into SourceRecovery so sync-time recovery passes reauth: true for logged_out routes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-recovery-reauth-')); directories.push(directory);
  const adapter = { ...historicalAdapter('anyapi'), id: 'reauth-sync-route', model: 'deepseek-v4.1-flash-free' };
  daemon.serve.mockReturnValue({ close: daemon.serverClose });
  vi.spyOn(DeclarativeApi.prototype, 'available').mockResolvedValue(false);
  vi.spyOn(Sources.prototype, 'needsKeyReplacement').mockImplementation(id => id === adapter.id);
  vi.spyOn(DailyMaintenance.prototype, 'start').mockResolvedValue(undefined);
  const signup = vi.spyOn(fallbackSetup, 'setupFallbacks').mockImplementation(opened);
  const signals = ['SIGINT', 'SIGTERM'] as const;
  const original = new Map(signals.map(signal => [signal, new Set(process.listeners(signal))]));
  const running = start({ GRUNT_CONFIG_DIR: directory, GRUNT_PORT: '18802' });
  try {
    daemon.options!.changed!({ ...bundledRegistry, adapters: [adapter] });
    await vi.waitFor(() => expect(daemon.started).toHaveBeenCalledOnce(), WAIT);
    await vi.waitFor(() => expect(signup).toHaveBeenCalledOnce(), WAIT);
    await vi.waitFor(async () => expect(await readSetupSession(directory)).toBeUndefined(), WAIT);
    expect(signup).toHaveBeenCalledWith(expect.objectContaining({ adapters: [adapter.id], background: true, acquire: true, reauth: true }));
  } finally {
    await running.close();
    for (const signal of signals) for (const listener of process.listeners(signal)) {
      if (!original.get(signal)!.has(listener)) process.removeListener(signal, listener as () => void);
    }
  }
}, WAIT.timeout * 2);
