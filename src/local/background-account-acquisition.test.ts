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
  return { ...actual, RegistrySync: class {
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
import * as harnesses from './harnesses.js';
import { readSetupSession } from './setup-session.js';
import { bundledRegistry } from '../registry.js';
import { recordDataSharingConsent } from './data-sharing.js';

// vi.waitFor defaults to a 1 s deadline, which a loaded CI runner can miss while the daemon
// reads its state files; wait on the same conditions with a bounded but generous deadline.
const WAIT = { timeout: 15_000 };
const directories: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks(); vi.clearAllMocks();
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

it.each([
  { nonPoor: 2, poor: 10, limited: 0, opens: true },
  { nonPoor: 10, poor: 0, limited: 4, opens: true },
  { nonPoor: 10, poor: 0, limited: 0, opens: false }
])('checks the signup cap with $nonPoor non-poor, $poor poor and $limited quota-limited routes', async ({ nonPoor, poor, limited, opens }) => {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-recovery-cap-')); directories.push(directory);
  const template = bundledRegistry.adapters.find(adapter => adapter.id === 'anyapi')!;
  const candidate = 'signup-candidate';
  const adapters = Array.from({ length: nonPoor + poor + 1 }, (_, index) => ({
    ...template,
    id: index === nonPoor + poor ? candidate : `test-route-${index}`,
    fit: index < nonPoor || index === nonPoor + poor ? 'great' as const : 'poor' as const
  }));
  daemon.serve.mockReturnValue({ close: daemon.serverClose });
  vi.spyOn(DeclarativeApi.prototype, 'available').mockImplementation(async function (this: DeclarativeApi) { return this.id !== candidate; });
  vi.spyOn(DeclarativeApi.prototype, 'complete').mockRejectedValue(new SourceError('quota', 'Fixture quota exhausted', 120));
  const openRoute = vi.spyOn(Sources.prototype, 'openRoute');
  vi.spyOn(Sources.prototype, 'needsSignup').mockImplementation(id => id === candidate);
  vi.spyOn(DailyMaintenance.prototype, 'start').mockResolvedValue(undefined);
  vi.spyOn(harnesses, 'signupDriver').mockResolvedValue(undefined);
  const signup = vi.spyOn(fallbackSetup, 'setupFallbacks').mockResolvedValue({ unavailable: [] });
  const trigger = vi.spyOn(SourceRecovery.prototype, 'trigger').mockImplementation(() => {});
  vi.spyOn(SourceRecovery.prototype, 'lowRoutes').mockResolvedValue(undefined);
  const signals = ['SIGINT', 'SIGTERM'] as const;
  const original = new Map(signals.map(signal => [signal, new Set(process.listeners(signal))]));
  const running = start({ GRUNT_CONFIG_DIR: directory, GRUNT_PORT: '18794' });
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
      expect(response.status).toBe(402);
    }
    const status = await (await fetch(new Request(`${base}/v1/status`))).json() as { sources: { id: string; state: string }[] };
    expect(status.sources.filter(source => source.state === 'limited').map(source => source.id)).toEqual(adapters.slice(0, limited).map(adapter => adapter.id));
    trigger.mockRestore();
    daemon.options!.synced!();
    await vi.waitFor(() => expect(openRoute.mock.calls.length).toBeGreaterThanOrEqual(nonPoor), WAIT);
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

it.each([
  { settings: { GRUNT_BACKGROUND_ACCOUNT_ACQUISITION: '0' }, enabled: false },
  { settings: { MILO_BACKGROUND_ACCOUNT_ACQUISITION: '0' }, enabled: true },
  { settings: { GRUNT_BACKGROUND_ACCOUNT_ACQUISITION: '0', MILO_BACKGROUND_ACCOUNT_ACQUISITION: '1' }, enabled: false },
  { settings: {}, enabled: true },
  { settings: { GRUNT_BACKGROUND_ACCOUNT_ACQUISITION: '1' }, enabled: true },
  { settings: { GRUNT_BACKGROUND_ACCOUNT_ACQUISITION: '1', MILO_BACKGROUND_ACCOUNT_ACQUISITION: '0' }, enabled: true }
])('gates startup/sync and request-failure acquisition without disabling registry or daily health: $settings', async ({ settings, enabled }) => {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-account-acquisition-')); directories.push(directory);
  await recordDataSharingConsent(directory, ['pollinations']);
  daemon.serve.mockReturnValue({ close: daemon.serverClose });
  // Synthetic health/recovery only. A failed guard cannot contact a provider,
  // create a browser session or start an account signup from these fixtures.
  const trigger = vi.spyOn(SourceRecovery.prototype, 'trigger').mockImplementation(() => {});
  const setup = vi.spyOn(Sources.prototype, 'setRecovery');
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
    // Exercise the actual callbacks installed for both later registry syncs
    // and foreground request failures; their shared gate must stay disabled.
    daemon.options!.synced!();
    setup.mock.calls[0]![0]();
    expect(trigger).toHaveBeenCalledTimes(enabled ? 3 : 0);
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
  await recordDataSharingConsent(directory, ['pollinations']);
  const { beginSetupSession } = await import('./setup-session.js');
  // Setup claims its session before it starts the daemon.
  const session = await beginSetupSession(directory, ['pollinations']);
  daemon.serve.mockReturnValue({ close: daemon.serverClose });
  const trigger = vi.spyOn(SourceRecovery.prototype, 'trigger').mockImplementation(() => {});
  const check = vi.spyOn(Sources.prototype, 'check').mockResolvedValue({ outcome: 'deferred', code: 'busy' });
  const startMaintenance = DailyMaintenance.prototype.start;
  const scheduledMaintenance = vi.spyOn(DailyMaintenance.prototype, 'start').mockResolvedValue(undefined);
  vi.spyOn(BrowserSquire.prototype, 'connect').mockRejectedValue(new Error('No live browser permitted'));
  const signals = ['SIGINT', 'SIGTERM'] as const;
  const original = new Map(signals.map(signal => [signal, new Set(process.listeners(signal))]));
  const running = start({ GRUNT_SOURCES: 'pollinations', GRUNT_CONFIG_DIR: directory, GRUNT_PORT: '18795' });
  try {
    await vi.waitFor(() => expect(daemon.started).toHaveBeenCalledOnce(), WAIT);
    const { fetch } = daemon.serve.mock.calls[0]![0] as { fetch: (request: Request) => Promise<Response> };
    const base = 'http://127.0.0.1:18795';
    const status = async () => (await fetch(new Request(`${base}/v1/status`))).json() as Promise<{ sources: { id: string; state: string }[] }>;
    // The startup pass runs into the held session; a status read while setup holds it starts nothing.
    expect(trigger).toHaveBeenCalledOnce();
    expect((await status()).sources).toContainEqual(expect.objectContaining({ id: 'pollinations', state: 'connecting' }));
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
