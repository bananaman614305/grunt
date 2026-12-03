import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readDataSharingConsent, recordDataSharingConsent } from './data-sharing.js';
import { setupFallbacks } from './fallback-setup.js';
import { beginSetupSession, readSetupSession } from './setup-session.js';
import { LOW_OPEN_ROUTES, MAX_OPEN_ROUTES, RESERVE_GREAT_ROUTES, SourceRecovery, countsTowardRecovery, isQuotaLow } from './recovery.js';
import { OpenCode } from './opencode.js';
import { FreePi } from './freepi.js';
import { DeclarativeApi } from './declarative-api.js';
import { migratedAdapter } from './fixtures/declarative-transport.js';
import { Kilo } from './kilo.js';
import { SourceError, Sources } from './source.js';
import { bundledRegistry } from '../registry.js';
import type { Source } from './source.js';

const adapter = migratedAdapter('goedel');

const dirs: string[] = [];
afterEach(async () => { vi.unstubAllEnvs(); await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });
const directory = async () => { const dir = await mkdtemp(join(tmpdir(), 'grunt-recovery-')); dirs.push(dir); return dir; };
// Once setup has been observed, lease release marks the end of the pass.
const finished = (dir: string) => vi.waitFor(async () => {
  expect(await readSetupSession(dir)).toBeUndefined();
});

describe('source recovery', () => {
  it('adds providers with default or recorded data-sharing approval, one run at a time', async () => {
    const dir = await directory();
    await recordDataSharingConsent(dir, ['kilo']);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const setup = vi.fn(async () => { await gate; return { unavailable: [] }; });
    const recovery = new SourceRecovery({ directory: dir, candidates: async () => ['kilo', 'perch', 'kenari', 'zro'], open: async () => 0, notify: () => {}, setup });
    recovery.trigger(); recovery.trigger();
    await vi.waitFor(() => expect(setup).toHaveBeenCalledTimes(1));
    expect(setup.mock.calls[0]![0]).toMatchObject({ adapters: ['kilo'], background: true });
    release();
    await vi.waitFor(() => expect(setup.mock.calls.map(call => (call as unknown as [{ adapters: string[] }])[0].adapters)).toEqual([['kilo'], ['perch'], ['kenari'], ['zro']]));
    expect(await readDataSharingConsent(dir, ['perch', 'kenari'])).toEqual(['perch', 'kenari']);
    await recovery.close();
    recovery.trigger();
    expect(setup).toHaveBeenCalledTimes(4);
  });

  it('reports the route it is signing up, so status can show it connecting', async () => {
    const dir = await directory();
    const seen: (string | undefined)[] = [];
    const opening = vi.fn((id: string | undefined) => { seen.push(id); });
    const setup = vi.fn(async (options: { adapters?: string[] }) => {
      expect(seen.at(-1)).toBe(options.adapters![0]);
      if (options.adapters![0] === 'perch') throw new Error('squire unavailable');
      return { unavailable: [] };
    });
    const recovery = new SourceRecovery({ directory: dir, candidates: async () => ['perch', 'zro'], open: async () => 0, notify: () => {}, opening, setup });
    recovery.trigger();
    await vi.waitFor(() => expect(seen).toEqual(['perch', undefined, 'zro', undefined]));
    await recovery.close();
  });

  it('skips explicit policies and revokes their receipts under the opt-out', async () => {
    vi.stubEnv('GRUNT_SETUP_NO_DATA_SHARING', '1');
    const dir = await directory();
    await recordDataSharingConsent(dir, ['kilo']);
    const setup = vi.fn();
    const recovery = new SourceRecovery({ directory: dir, candidates: async () => ['kenari', 'kilo'], open: async () => 0, notify: () => {}, setup });
    recovery.trigger();
    await vi.waitFor(async () => expect(await readDataSharingConsent(dir, ['kenari', 'kilo'])).toEqual([]));
    await recovery.close();
    expect(setup).not.toHaveBeenCalled();
  });

  it('keeps running after a failed run so the next exhaustion can try again', async () => {
    const dir = await directory();
    await recordDataSharingConsent(dir, ['kilo']);
    const setup = vi.fn().mockRejectedValueOnce(new Error('squire unavailable')).mockResolvedValue({ unavailable: [] });
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    const recovery = new SourceRecovery({ directory: dir, candidates: async () => ['kilo'], open: async () => 0, notify: () => {}, setup });
    recovery.trigger();
    await vi.waitFor(() => expect(setup).toHaveBeenCalledTimes(1));
    await finished(dir);
    recovery.trigger();
    await vi.waitFor(() => expect(setup).toHaveBeenCalledTimes(2));
    await recovery.close();
    quiet.mockRestore();
  });
});

describe('low open routes', () => {
  const adapters = (setup: ReturnType<typeof vi.fn>) => setup.mock.calls.map(call => (call as unknown as [{ adapters: string[] }])[0].adapters[0]);

  it('starts a pass whenever a drop leaves healthy great reserve below the reserve target', async () => {
    const dir = await directory();
    let open = RESERVE_GREAT_ROUTES;
    const setup = vi.fn(async () => { open++; return { unavailable: [] }; });
    const recovery = new SourceRecovery({ directory: dir, candidates: async () => ['zro'], open: async () => open, notify: () => {}, setup });
    await recovery.lowRoutes();
    expect(setup).not.toHaveBeenCalled();
    open = RESERVE_GREAT_ROUTES - 1;
    await recovery.lowRoutes();
    await vi.waitFor(() => expect(adapters(setup)).toEqual(['zro']));
    await recovery.close();
  });

  it('respects an explicit maxOpenRoutes override in lowRoutes', async () => {
    const dir = await directory();
    let open = 6;
    const setup = vi.fn(async () => { open++; return { unavailable: [] }; });
    const recovery = new SourceRecovery({ directory: dir, candidates: async () => ['zro'], open: async () => open, maxOpenRoutes: 6, notify: () => {}, setup });
    await recovery.lowRoutes();
    expect(setup).not.toHaveBeenCalled();
    open = 5;
    await recovery.lowRoutes();
    await vi.waitFor(() => expect(adapters(setup)).toEqual(['zro']));
    await recovery.close();
  });

  it('joins a running pass instead of starting a second one', async () => {
    const dir = await directory();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const setup = vi.fn(async () => { await gate; return { unavailable: [] }; });
    const recovery = new SourceRecovery({ directory: dir, candidates: async () => ['zro', 'livekit'], open: async () => 0, notify: () => {}, setup });
    recovery.synced();
    await vi.waitFor(() => expect(setup).toHaveBeenCalledTimes(1));
    await recovery.lowRoutes(); await recovery.lowRoutes();
    release();
    await vi.waitFor(() => expect(adapters(setup)).toEqual(['zro', 'livekit']));
    await recovery.close();
  });

  it.each(['unavailable', 'throw'])('skips a failed signup (%s) until the next registry sync', async failure => {
    const dir = await directory();
    const setup = vi.fn(async () => {
      if (failure === 'throw') throw new Error('signup failed');
      return { unavailable: ['zro'] };
    });
    const recovery = new SourceRecovery({ directory: dir, candidates: async () => ['zro'], open: async () => 0, notify: () => {}, setup });
    await recovery.lowRoutes();
    await vi.waitFor(() => expect(setup).toHaveBeenCalledTimes(1));
    await finished(dir);
    for (let flap = 0; flap < 3; flap++) { await recovery.lowRoutes(); }
    expect(setup).toHaveBeenCalledTimes(1);
    // The 6 h registry pass is unchanged: it retries the failed signup.
    recovery.synced();
    await vi.waitFor(() => expect(setup).toHaveBeenCalledTimes(2));
    await finished(dir);
    // Request-failure triggers keep their behavior too.
    recovery.trigger();
    await vi.waitFor(() => expect(setup).toHaveBeenCalledTimes(3));
    await recovery.close();
  });

  it('reacquires a successful signup after it becomes a candidate again', async () => {
    const dir = await directory();
    let open = 1;
    const setup = vi.fn(async () => { open++; return { unavailable: [] }; });
    const recovery = new SourceRecovery({ directory: dir, candidates: async () => open < 2 ? ['zro'] : [], open: async () => open, notify: () => {}, setup });
    await recovery.lowRoutes();
    await vi.waitFor(() => expect(open).toBe(2));
    await finished(dir);
    expect(adapters(setup)).toEqual(['zro']);
    open = 1;
    await recovery.lowRoutes();
    await vi.waitFor(() => expect(open).toBe(2));
    expect(adapters(setup)).toEqual(['zro', 'zro']);
    await recovery.close();
  });

  it.each(['primary', 'fixed', 'maintenance'])('reports one quota hold before backoff in %s routing', async mode => {
    const ids = mode === 'primary' ? ['opencode', 'kilo'] : ['zro', 'livekit'];
    const registry = { ...bundledRegistry, adapters: ids.map(id => ({ ...bundledRegistry.adapters.find(adapter => adapter.id === id)!, weight: 0.5 })) };
    const limited: Source = { id: ids[0]!, available: async () => true, complete: async () => { throw new SourceError('quota', 'Quota exhausted', 120); } };
    const healthy: Source = { id: ids[1]!, available: async () => true, complete: async () => ({ text: 'ok' }) };
    const fixed = mode === 'fixed';
    const sources = new Sources([limited, healthy], fixed ? undefined : { registry: () => registry, random: () => 0 });
    if (fixed) sources.setChainRegistry(() => registry);
    const dropped = vi.fn();
    sources.setRouteDropped(dropped);
    const request = { model: 'grunt', cwd: await directory(), messages: [{ role: 'user' as const, content: 'hi' }], tools: [], stream: false };
    try {
      if (mode === 'maintenance') {
        expect(await sources.check(limited.id, AbortSignal.timeout(1000))).toMatchObject({ outcome: 'failed', code: 'quota' });
        expect(await sources.check(limited.id, AbortSignal.timeout(1000))).toMatchObject({ outcome: 'deferred', code: 'quota' });
      }
      expect(await sources.complete(request, AbortSignal.timeout(1000))).toEqual({ text: 'ok' });
      expect(await sources.complete(request, AbortSignal.timeout(1000))).toEqual({ text: 'ok' });
      expect(sources.dispatchEligible(limited.id)).toBe(false);
      expect(sources.dispatchEligible(healthy.id)).toBe(true);
      expect(dropped.mock.calls).toEqual([[limited.id]]);
    } finally { await sources.close(); }
  });

  it('reports a route once when a failure benches it', async () => {
    const registry = { ...bundledRegistry, adapters: ['opencode', 'kilo'].map(id => ({ ...bundledRegistry.adapters.find(adapter => adapter.id === id)!, weight: 0.5 })) };
    const quota = (id: string): Source => ({ id, available: async () => true, complete: async () => { throw new SourceError('quota', `${id} is out of quota`); } });
    const sources = new Sources([quota('opencode'), quota('kilo')], { registry: () => registry, random: () => 0 });
    const dropped = vi.fn();
    sources.setRouteDropped(dropped);
    const request = { model: 'grunt', cwd: '/tmp', messages: [{ role: 'user' as const, content: 'hi' }], tools: [], stream: false };
    await expect(sources.complete(request, AbortSignal.timeout(1000))).rejects.toThrow();
    await expect(sources.complete(request, AbortSignal.timeout(1000))).rejects.toThrow();
    expect(dropped.mock.calls.map(([id]) => id).sort()).toEqual(['kilo', 'opencode']);
    await sources.close();
  });

  it.each(['false', 'throw', 'quota', 'quota-with-retry'])('reports an availability loss once per transition (%s)', async mode => {
    let available = true;
    let now = 1000;
    const lost: Source = { id: 'zro', available: async () => {
      if (available) return true;
      if (mode === 'throw') throw new SourceError('logged_out', 'Credentials revoked');
      if (mode.startsWith('quota')) throw new SourceError('quota', 'Quota exhausted', mode === 'quota-with-retry' ? 120 : undefined);
      return false;
    }, complete: async () => ({ text: 'zro' }) };
    const healthy: Source = { id: 'opencode', available: async () => true, complete: async () => ({ text: 'ok' }) };
    const sources = new Sources([lost, healthy], { registry: () => bundledRegistry, random: () => 0, now: () => now });
    const dropped = vi.fn();
    sources.setRouteDropped(dropped);
    const probe = async () => {
      if (!available && mode === 'throw') await expect(sources.models()).rejects.toThrow('Credentials revoked');
      else await sources.models();
    };
    try {
      await probe();
      expect(dropped).not.toHaveBeenCalled();
      expect(sources.openRoute('zro')).toBe(true);
      available = false;
      await probe();
      await probe();
      expect(dropped.mock.calls).toEqual([['zro']]);
      expect(sources.openRoute('zro')).toBe(false);
      expect(sources.openRoute('opencode')).toBe(true);
      expect(await sources.complete({ model: 'grunt', cwd: process.cwd(), messages: [{ role: 'user', content: 'hi' }], tools: [], stream: false }, AbortSignal.timeout(1000))).toEqual({ text: 'ok' });
      expect(dropped).toHaveBeenCalledTimes(1);
      available = true;
      now += 121000;
      await probe();
      expect(sources.openRoute('zro')).toBe(true);
      available = false;
      await probe();
      await probe();
      expect(dropped.mock.calls).toEqual([['zro'], ['zro']]);
    } finally { await sources.close(); }
  });

  it.each(['logged_out', 'not_installed', 'upstream', 'timeout'] as const)('reports non-quota maintenance loss once (%s)', async code => {
    const lost: Source = { id: 'zro', available: async () => true, complete: async () => { throw new SourceError(code, 'Maintenance failed'); } };
    const sources = new Sources([lost], { registry: () => bundledRegistry });
    const dropped = vi.fn();
    sources.setRouteDropped(dropped);
    try {
      await sources.models();
      await sources.check('zro', AbortSignal.timeout(1000));
      await sources.check('zro', AbortSignal.timeout(1000));
      expect(dropped.mock.calls).toEqual([['zro']]);
      expect(sources.openRoute('zro')).toBe(false);
      await sources.models();
      expect(sources.openRoute('zro')).toBe(true);
      await sources.check('zro', AbortSignal.timeout(1000));
      expect(dropped.mock.calls).toEqual([['zro'], ['zro']]);
    } finally { await sources.close(); }
  });

  it('starts acquisition after a maintenance loss leaves one open route', async () => {
    const dir = await directory();
    let available = true;
    const lost: Source = { id: 'zro', available: async () => available, complete: async () => { available = false; throw new SourceError('logged_out', 'Credentials rejected'); } };
    const healthy: Source = { id: 'opencode', available: async () => true, complete: async () => ({ text: 'ok' }) };
    const sources = new Sources([lost, healthy], { registry: () => bundledRegistry });
    const setup = vi.fn(async () => ({ unavailable: ['livekit'] }));
    const recovery = new SourceRecovery({ directory: dir, candidates: async () => ['livekit'],
      open: async () => (await Promise.all(sources.sources.map(async source => await sources.available(source) && sources.openRoute(source.id)))).filter(Boolean).length,
      notify: () => {}, setup });
    sources.setRouteDropped(() => { void recovery.lowRoutes(); });
    try {
      await sources.models();
      await sources.check('zro', AbortSignal.timeout(1000));
      await vi.waitFor(() => expect(adapters(setup)).toEqual(['livekit']));
    } finally { await recovery.close(); await sources.close(); }
  });

  it.each([[0, 5, 1], [120001, 6, 0]])('counts fresh access after a quota hold advances %i ms', async (elapsed, expectedOpen, expectedSignups) => {
    const dir = await directory();
    let now = 1000;
    const providers: Source[] = ['zro', 'kilo', 'opencode', 'runcrate', 'tokenharbor', 'pollinations'].map(id => ({
      id, supportsFunctionTools: true, available: async () => true,
      complete: async () => { if (id === 'zro') throw new SourceError('quota', 'Quota exhausted', 120); return { text: 'ok' }; },
    }));
    const sources = new Sources(providers, { registry: () => bundledRegistry, now: () => now });
    const setup = vi.fn(async () => ({ unavailable: ['livekit'] }));
    const live = async (source: Source) => await sources.available(source) && sources.openRoute(source.id);
    const open = async () => (await Promise.all(providers.map(live))).filter(Boolean).length;
    const recoveryOpen = vi.fn(open);
    const recovery = new SourceRecovery({ directory: dir, candidates: async () => ['livekit'], open: recoveryOpen, maxOpenRoutes: 6, notify: () => {}, setup });
    const dropped = vi.fn();
    sources.setRouteDropped(dropped);
    try {
      expect(await open()).toBe(6);
      expect(await sources.check('zro', AbortSignal.timeout(1000))).toMatchObject({ outcome: 'failed', code: 'quota' });
      expect(sources.openRoute('zro')).toBe(false);
      now += elapsed;
      expect(await open()).toBe(expectedOpen);
      expect(await live(providers[0]!)).toBe(elapsed > 120000);
      recovery.synced();
      if (expectedSignups) await vi.waitFor(() => expect(setup).toHaveBeenCalledTimes(expectedSignups));
      else await vi.waitFor(() => expect(recoveryOpen).toHaveBeenCalledTimes(1));
      await finished(dir);
      await recovery.close();
      expect(setup).toHaveBeenCalledTimes(expectedSignups);
      expect(dropped.mock.calls).toEqual([['zro']]);
    } finally { await recovery.close(); await sources.close(); }
  });

  it.each(['upstream', 'quota'] as const)('preserves a newer maintenance failure during an access check (%s)', async code => {
    let release!: (available: boolean) => void;
    const source: Source = { id: 'zro', available: vi.fn(async () => true), complete: async () => { throw new SourceError(code, 'Maintenance failed', code === 'quota' ? 120 : undefined); } };
    const sources = new Sources([source], { registry: () => bundledRegistry });
    const dropped = vi.fn();
    sources.setRouteDropped(dropped);
    try {
      await sources.models();
      vi.mocked(source.available).mockImplementationOnce(() => new Promise<boolean>(resolve => { release = resolve; }));
      const checking = sources.available(source);
      expect(await sources.check('zro', AbortSignal.timeout(1000))).toMatchObject({ outcome: 'failed', code });
      release(true);
      expect(await checking).toBe(true);
      expect(sources.openRoute('zro')).toBe(false);
      expect(dropped.mock.calls).toEqual([['zro']]);
    } finally { await sources.close(); }
  });
});

describe('Sources recovery trigger', () => {
  const failing = (id: string, code: SourceError['code']): Source => ({
    id, available: async () => false, complete: async () => { throw new SourceError(code, `${id} cannot answer`); }
  });
  const request = { model: 'grunt', cwd: '/tmp', messages: [{ role: 'user' as const, content: 'hi' }], tools: [], stream: false };

  it('starts confirmed-exhaustion recovery for automatic pool exhaustion and normal recovery for explicit single-route failure', async () => {
    const recover = vi.fn();
    const sources = new Sources([failing('opencode', 'quota')]);
    sources.setRecovery(recover);
    await expect(sources.complete(request, AbortSignal.timeout(1000))).rejects.toThrow('cannot answer');
    expect(recover).toHaveBeenCalledTimes(1);
    expect(recover).toHaveBeenLastCalledWith({ exhausted: true });
    await expect(sources.complete({ ...request, model: 'opencode' }, AbortSignal.timeout(1000))).rejects.toThrow('cannot answer');
    expect(recover).toHaveBeenCalledTimes(2);
    expect(recover).toHaveBeenLastCalledWith({ exhausted: false });
  });

  it('reports live dispatch concurrency and low-quota observations through setDemandPressure', async () => {
    let observed: ReturnType<NonNullable<Source['quotaObserved']>> = { unit: 'tokens', limit: 1000, remaining: 500, observedAt: Date.now(), source: 'provider_header' };
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
    const routeA: Source = {
      id: 'zro', supportsFunctionTools: true, available: async () => true, quotaObserved: () => observed,
      complete: async () => { await firstGate; observed = { unit: 'tokens', limit: 1000, remaining: 100, observedAt: Date.now(), source: 'provider_header' }; return { text: 'a' }; }
    };
    const routeB: Source = {
      id: 'runcrate', supportsFunctionTools: true, available: async () => true,
      complete: async () => ({ text: 'b' })
    };
    const registry = { ...bundledRegistry, adapters: ['zro', 'runcrate'].map(id => ({ ...bundledRegistry.adapters.find(entry => entry.id === id)!, weight: 0.5 })) };
    const sources = new Sources([routeA, routeB], { registry: () => registry, random: () => 0 });
    const events: { reason: string; id: string; activeRequests: number }[] = [];
    sources.setDemandPressure(({ reason, source, activeRequests }) => events.push({ reason, id: source.id, activeRequests }));
    try {
      await sources.models();
      const first = sources.complete({ ...request, sessionId: 's1' }, AbortSignal.timeout(2000));
      await vi.waitFor(() => expect(events).toContainEqual({ reason: 'dispatch', id: 'zro', activeRequests: 1 }));
      const second = sources.complete({ ...request, sessionId: 's2' }, AbortSignal.timeout(2000));
      await expect(second).resolves.toEqual({ text: 'b' });
      expect(events).toContainEqual({ reason: 'dispatch', id: 'runcrate', activeRequests: 2 });
      releaseFirst();
      await expect(first).resolves.toEqual({ text: 'a' });
      expect(events).toContainEqual({ reason: 'low_quota', id: 'zro', activeRequests: 0 });
    } finally {
      releaseFirst?.();
      await sources.close();
    }
  });

  it('counts a hedged request as one in-flight request so two ready routes do not trigger saturation signup', async () => {
    const dir = await directory();
    let releasePrimary!: () => void;
    let releaseBackup!: () => void;
    let backupStarted!: () => void;
    const primaryGate = new Promise<void>(resolve => { releasePrimary = resolve; });
    const backupGate = new Promise<void>(resolve => { releaseBackup = resolve; });
    const backupRunning = new Promise<void>(resolve => { backupStarted = resolve; });
    const routeA: Source = {
      id: 'zro', supportsFunctionTools: true, inferenceOnly: true, available: async () => true,
      complete: async (_req, signal) => {
        await new Promise<void>(resolve => {
          signal.addEventListener('abort', () => resolve(), { once: true });
          void primaryGate.then(resolve);
        });
        signal.throwIfAborted();
        return { text: 'a' };
      }
    };
    const routeB: Source = {
      id: 'runcrate', supportsFunctionTools: true, inferenceOnly: true, available: async () => true,
      complete: async () => { backupStarted(); await backupGate; return { text: 'b' }; }
    };
    const registry = { ...bundledRegistry, adapters: ['zro', 'runcrate'].map(id => ({ ...bundledRegistry.adapters.find(entry => entry.id === id)!, weight: 0.5 })) };
    const sources = new Sources([routeA, routeB], { registry: () => registry, random: () => 0, hedgeAfterMs: 10 });
    const setup = vi.fn(async () => ({ unavailable: [] }));
    const recovery = new SourceRecovery({ directory: dir, candidates: async () => ['livekit'], open: async () => 2, notify: () => {}, setup });
    const dispatches: { id: string; activeRequests: number }[] = [];
    sources.setDemandPressure(({ reason, source, activeRequests }) => {
      if (reason !== 'dispatch') return;
      dispatches.push({ id: source.id, activeRequests });
      if (activeRequests >= 2) void recovery.demandCheck();
    });
    try {
      await sources.models();
      const pending = sources.complete({ ...request, sessionId: 'hedged-1' }, AbortSignal.timeout(2000));
      await backupRunning;
      // Both primary and hedged backup are simultaneously active for the same client request.
      expect(dispatches).toEqual([
        { id: 'zro', activeRequests: 1 },
        { id: 'runcrate', activeRequests: 1 }
      ]);
      releaseBackup();
      await expect(pending).resolves.toEqual({ text: 'b' });
      expect(setup).not.toHaveBeenCalled();
    } finally {
      releasePrimary?.();
      releaseBackup?.();
      await recovery.close();
      await sources.close();
    }
  });

  it('does not start recovery for a refusal or a timeout', async () => {
    const recover = vi.fn();
    for (const code of ['refused', 'timeout'] as const) {
      const sources = new Sources([failing('opencode', code)]);
      sources.setRecovery(recover);
      await expect(sources.complete(request, AbortSignal.timeout(1000))).rejects.toThrow();
    }
    expect(recover).not.toHaveBeenCalled();
  });

  it('does not start recovery when a source answers', async () => {
    const recover = vi.fn();
    const sources = new Sources([{ id: 'opencode', available: async () => true, complete: async () => ({ text: 'ok' }) }]);
    sources.setRecovery(recover);
    expect(await sources.complete(request, AbortSignal.timeout(1000))).toEqual({ text: 'ok' });
    expect(recover).not.toHaveBeenCalled();
  });
});

it('owns the setup lease during discovery and every signup, then releases it', async () => {
  const dir = await directory();
  let releaseDiscovery!: () => void;
  let discovered!: () => void;
  const discovering = new Promise<void>(resolve => { discovered = resolve; });
  const discoveryGate = new Promise<void>(resolve => { releaseDiscovery = resolve; });
  let done!: () => void;
  const completed = new Promise<void>(resolve => { done = resolve; });
  const setup = vi.fn(async () => {
    await expect(beginSetupSession(dir, ['zro'])).rejects.toThrow('Cannot coordinate');
    done();
    return { unavailable: [] };
  });
  const recovery = new SourceRecovery({ directory: dir, candidates: async () => {
    discovered(); await discoveryGate; return ['zro'];
  }, open: async () => 0, setup, notify: () => {} });
  try {
    recovery.trigger();
    await discovering;
    await expect(beginSetupSession(dir, ['zro'])).rejects.toThrow('Cannot coordinate');
    releaseDiscovery();
    await completed;
    await recovery.close();
    expect(setup).toHaveBeenCalledOnce();
    const foreground = await beginSetupSession(dir, ['zro']);
    await foreground.close();
  } finally { releaseDiscovery(); await recovery.close(); }
});


it.each(['reused', 'unavailable', 'pre-signup error'])('does not count a %s setup result as a signup or an opening', async outcome => {
  const dir = await directory(), signedUp = vi.fn(), notify = vi.fn();
  const setup = vi.fn(async ({ onAccessReused }: { onAccessReused?: (id: string) => void }) => {
    if (outcome === 'pre-signup error') throw new Error('vault unavailable');
    if (outcome === 'reused') onAccessReused?.('zro');
    return { unavailable: outcome === 'unavailable' ? ['zro'] : [] };
  });
  const recovery = new SourceRecovery({ directory: dir, candidates: async () => ['zro'], open: async () => 0, notify, setup, signedUp });
  try {
    recovery.exhausted();
    await vi.waitFor(() => expect(notify).toHaveBeenCalledWith('grunt routes: no unopened providers left'));
    await finished(dir);
    expect(setup).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls.filter(([line]) => line === 'grunt routes: no unopened providers left')).toHaveLength(1);
    expect(notify).not.toHaveBeenCalledWith('grunt routes: zro opened');
    expect(signedUp).not.toHaveBeenCalled();
  } finally { await recovery.close(); }
});

describe('confirmed exhaustion and demand checks', () => {
  const adapters = (setup: ReturnType<typeof vi.fn>) => setup.mock.calls.map(call => (call as unknown as [{ adapters: string[] }])[0].adapters[0]);

  it('bypasses stale open count on exhaustion, reuses the native OpenCode login, and continues to a new route', async () => {
    const dir = await directory();
    await recordDataSharingConsent(dir, ['opencode']);
    vi.stubEnv('OPENCODE_CONFIG', undefined);
    const verify = vi.fn(async () => {}), run = vi.fn(async () => {}), connect = vi.fn(async (_id: string | undefined) => {});
    const setup = vi.fn((options: Parameters<typeof setupFallbacks>[0]) => setupFallbacks({
      ...options, verify, run, connect: () => connect(options.adapters?.[0]), setupProvider: async () => ({})
    }));
    const notify = vi.fn();
    const recovery = new SourceRecovery({
      directory: dir,
      candidates: async () => ['opencode', 'runcrate', 'livekit'],
      open: async () => RESERVE_GREAT_ROUTES + 2,
      notify,
      setup
    });
    try {
      recovery.trigger();
      await finished(dir);
      expect(setup).not.toHaveBeenCalled();

      recovery.exhausted();
      await vi.waitFor(() => expect(adapters(setup)).toEqual(['opencode', 'runcrate']));
      await finished(dir);
      expect(adapters(setup)).toEqual(['opencode', 'runcrate']);
      expect(run).toHaveBeenCalledExactlyOnceWith('opencode', ['--version']);
      expect(verify).toHaveBeenCalledOnce();
      expect(connect).not.toHaveBeenCalledWith('opencode');
      expect(notify).toHaveBeenCalledWith('grunt routes: opencode existing access reused');
      expect(notify).not.toHaveBeenCalledWith('grunt routes: opencode opened');
      expect(notify).toHaveBeenCalledWith('grunt routes: runcrate opened');
      expect(notify).not.toHaveBeenCalledWith('grunt routes: no unopened providers left');
    } finally { await recovery.close(); }
  });

  it('decouples failed signup attempts from the reserve target during confirmed exhaustion and prevents loops via failedSinceSync', async () => {
    const dir = await directory();
    const candidates = ['zro', 'runcrate', 'tokenharbor', 'livekit', 'beatapi', 'openference', 'darus'];
    const opened = new Set<string>();
    const setup = vi.fn(async (options: { adapters?: string[] }) => {
      const id = options.adapters![0]!;
      if (id === 'openference' || id === 'darus') {
        opened.add(id);
        return { unavailable: [] };
      }
      return { unavailable: [id] };
    });
    const recovery = new SourceRecovery({
      directory: dir,
      candidates: async () => candidates.filter(id => !opened.has(id)),
      open: async () => RESERVE_GREAT_ROUTES,
      notify: () => {},
      setup
    });
    try {
      // 5 failed signups exceed RESERVE_GREAT_ROUTES (4), yet recovery continues to the 6th working candidate and stops before the 7th.
      recovery.exhausted();
      await vi.waitFor(() => expect(adapters(setup)).toEqual(['zro', 'runcrate', 'tokenharbor', 'livekit', 'beatapi', 'openference']));
      await finished(dir);

      // Next exhausted pass skips the 5 candidates already in failedSinceSync and only tries the untried 7th candidate.
      recovery.exhausted();
      await vi.waitFor(() => expect(adapters(setup)).toEqual(['zro', 'runcrate', 'tokenharbor', 'livekit', 'beatapi', 'openference', 'darus']));
      await finished(dir);

      // Once every failing candidate is in failedSinceSync (with only failing ones left), repeated exhausted triggers do not spin.
      setup.mockClear();
      const allFail = new SourceRecovery({
        directory: dir,
        candidates: async () => ['zro', 'runcrate'],
        open: async () => 0,
        notify: () => {},
        setup: vi.fn(async (options: { adapters?: string[] }) => ({ unavailable: options.adapters! }))
      });
      try {
        allFail.exhausted();
        await vi.waitFor(() => expect(allFail['failedSinceSync'].size).toBe(2));
        await finished(dir);
        const before = (allFail['options'].setup as ReturnType<typeof vi.fn>).mock.calls.length;
        expect(before).toBe(2);
        allFail.exhausted();
        await finished(dir);
        expect((allFail['options'].setup as ReturnType<typeof vi.fn>).mock.calls.length).toBe(before);
        // Registry sync clears failedSinceSync so candidates can be retried after a fresh sync.
        allFail.synced();
        await vi.waitFor(() => expect((allFail['options'].setup as ReturnType<typeof vi.fn>).mock.calls.length).toBe(before + 2));
        await finished(dir);
      } finally { await allFail.close(); }
    } finally { await recovery.close(); }
  });

  it('upgrades an in-flight reserve pass when confirmed exhaustion arrives mid-pass', async () => {
    const dir = await directory();
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
    const setup = vi.fn(async (options: { adapters?: string[] }) => {
      const id = options.adapters![0]!;
      if (id === 'zro') await firstGate;
      return id === 'openference' ? { unavailable: [] } : { unavailable: [id] };
    });
    const recovery = new SourceRecovery({
      directory: dir,
      candidates: async () => ['zro', 'runcrate', 'tokenharbor', 'livekit', 'beatapi', 'openference'],
      open: async () => 0,
      notify: () => {},
      setup
    });
    try {
      recovery.trigger();
      await vi.waitFor(() => expect(adapters(setup)).toEqual(['zro']));
      // Exhaustion arrives while the normal reserve pass (which would stop after 4 attempts) is mid-signup.
      recovery.exhausted();
      releaseFirst();
      await vi.waitFor(() => expect(adapters(setup)).toEqual(['zro', 'runcrate', 'tokenharbor', 'livekit', 'beatapi', 'openference']));
      await finished(dir);
    } finally {
      releaseFirst?.();
      await recovery.close();
    }
  });

  it('preserves exhausted() arriving while awaiting a deferred open() that returns the reserve target', async () => {
    const dir = await directory();
    let resolveOpen!: (value: number) => void;
    let openCalled!: () => void;
    const openStarted = new Promise<void>(resolve => { openCalled = resolve; });
    let firstOpen = true;
    const open = vi.fn(async () => {
      if (firstOpen) {
        firstOpen = false;
        openCalled();
        return await new Promise<number>(resolve => { resolveOpen = resolve; });
      }
      return RESERVE_GREAT_ROUTES;
    });
    const setup = vi.fn(async () => ({ unavailable: [] }));
    const recovery = new SourceRecovery({
      directory: dir,
      candidates: async () => ['zro', 'runcrate'],
      open,
      notify: () => {},
      setup
    });
    try {
      recovery.trigger();
      await openStarted;
      // Exhaustion arrives mid-await while open() is still pending, then open() returns the reserve target.
      recovery.exhausted();
      resolveOpen(RESERVE_GREAT_ROUTES);
      await vi.waitFor(() => expect(adapters(setup)).toEqual(['zro']));
      await finished(dir);
      expect(adapters(setup)).toEqual(['zro']);
    } finally {
      resolveOpen?.(RESERVE_GREAT_ROUTES);
      await recovery.close();
    }
  });

  it('preserves exhausted() arriving during pass teardown while session.close() is pending', async () => {
    const dir = await directory();
    let closeEntered!: () => void;
    let releaseClose!: () => void;
    const closing = new Promise<void>(resolve => { closeEntered = resolve; });
    const closeGate = new Promise<void>(resolve => { releaseClose = resolve; });
    let sessions = 0;
    const setup = vi.fn(async () => ({ unavailable: [] }));
    const recovery = new SourceRecovery({
      directory: dir,
      candidates: async () => ['zro', 'runcrate'],
      open: async () => RESERVE_GREAT_ROUTES,
      beginSession: async (sessionDir, ids) => {
        const real = await beginSetupSession(sessionDir, ids);
        if (++sessions > 1) return real;
        return {
          ...real,
          close: async () => {
            closeEntered();
            await closeGate;
            await real.close();
          }
        };
      },
      notify: () => {},
      setup
    });
    try {
      recovery.trigger();
      await closing;
      // Reserve pass already exited its loop on the cap and is blocked inside session.close().
      expect(setup).not.toHaveBeenCalled();
      recovery.exhausted();
      releaseClose();
      await vi.waitFor(() => expect(adapters(setup)).toEqual(['zro']));
      await finished(dir);
      expect(sessions).toBe(2);
      expect(adapters(setup)).toEqual(['zro']);
    } finally {
      releaseClose?.();
      await recovery.close();
    }
  });

  it.each(['candidates', 'driver'] as const)('consumes a failed exhaustion pass epoch when %s rejects persistently while preserving newer signals', async failingDep => {
    const dir = await directory();
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    let shouldFail = true;
    let firstReject!: () => void;
    let firstStarted!: () => void;
    const started = new Promise<void>(resolve => { firstStarted = resolve; });
    const rejectGate = new Promise<void>(resolve => { firstReject = resolve; });
    let depCalls = 0;
    const candidates = vi.fn(async () => {
      if (failingDep === 'candidates') {
        if (++depCalls === 1) { firstStarted(); await rejectGate; }
        if (shouldFail) throw new Error('candidates unavailable');
      }
      return ['zro'];
    });
    const driver = vi.fn(async () => {
      if (failingDep === 'driver') {
        if (++depCalls === 1) { firstStarted(); await rejectGate; }
        if (shouldFail) throw new Error('driver unavailable');
      }
      return undefined;
    });
    const setup = vi.fn(async () => ({ unavailable: [] }));
    const recovery = new SourceRecovery({
      directory: dir,
      candidates,
      open: async () => RESERVE_GREAT_ROUTES,
      driver,
      notify: () => {},
      setup
    });
    const dep = failingDep === 'candidates' ? candidates : driver;
    try {
      // Pass 1 starts for epoch 1; while it is paused, a newer exhausted() (epoch 2) arrives.
      recovery.exhausted();
      await started;
      recovery.exhausted();
      firstReject();
      // Pass 1 consumes epoch 1; epoch 2 still launches once, consumes epoch 2 on rejection, and stops without spinning.
      await vi.waitFor(() => expect(dep).toHaveBeenCalledTimes(2));
      await finished(dir);
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(dep).toHaveBeenCalledTimes(2);
      expect(setup).not.toHaveBeenCalled();

      // A subsequent exhaustion after the dependency recovers runs cleanly.
      shouldFail = false;
      recovery.exhausted();
      await vi.waitFor(() => expect(adapters(setup)).toEqual(['zro']));
      await finished(dir);
    } finally {
      firstReject?.();
      await recovery.close();
      quiet.mockRestore();
    }
  });

  it('debounces repeated demandCheck calls when no eligible candidates remain until registry sync', async () => {
    const dir = await directory();
    let now = 1000;
    const candidates = vi.fn(async () => ['zro']);
    const setup = vi.fn(async () => ({ unavailable: ['zro'] }));
    const recovery = new SourceRecovery({
      directory: dir,
      candidates,
      open: async () => 0,
      now: () => now,
      demandDebounceMs: 30_000,
      notify: () => {},
      setup
    });
    try {
      await recovery.demandCheck();
      await vi.waitFor(() => expect(setup).toHaveBeenCalledTimes(1));
      await finished(dir);

      const callsAfterFirst = candidates.mock.calls.length;
      // First post-failure demandCheck discovers 0 non-failed candidates and arms the debounce.
      await recovery.demandCheck();
      expect(candidates.mock.calls.length).toBe(callsAfterFirst + 1);
      // Repeated hot-path demand checks within the debounce window return in O(1) without querying candidates.
      await recovery.demandCheck();
      await recovery.demandCheck();
      expect(candidates.mock.calls.length).toBe(callsAfterFirst + 1);
      expect(setup).toHaveBeenCalledTimes(1);

      // Registry sync clears both failedSinceSync and the debounce.
      now += 1000;
      recovery.synced();
      await vi.waitFor(() => expect(setup).toHaveBeenCalledTimes(2));
      await finished(dir);
    } finally { await recovery.close(); }
  });
});

it('counts only healthy, unexhausted great-fit coding routes and excludes possible, poor, public-only, and low-quota routes', async () => {
  expect(RESERVE_GREAT_ROUTES).toBe(4);
  expect(MAX_OPEN_ROUTES).toBe(4);
  expect(LOW_OPEN_ROUTES).toBe(4);
  const dir = await directory();
  const listed = (id: string) => bundledRegistry.adapters.find(entry => entry.id === id);
  // Unrated/possible routes (opencode, kilo in bundledRegistry) do not satisfy the great reserve.
  expect(countsTowardRecovery(new OpenCode(), dir, listed('opencode'))).toBe(false);
  expect(countsTowardRecovery(new Kilo({ directory: dir }), dir, listed('kilo'))).toBe(false);
  // Great-fit coding routes count when tool-capable, private-request-eligible, and above 20% quota.
  expect(countsTowardRecovery(new OpenCode(), dir, { ...listed('opencode')!, fit: 'great' })).toBe(true);
  expect(countsTowardRecovery(new Kilo({ directory: dir }), dir, { ...listed('kilo')!, fit: 'great' })).toBe(true);
  // Poor routes never count.
  expect(countsTowardRecovery(new Kilo({ directory: dir }), dir, { ...listed('kilo')!, fit: 'poor' })).toBe(false);
  // Public-only routes (freepi is fit: great, goedel is public-only) do not count.
  expect(countsTowardRecovery(new FreePi({ directory: dir }), dir, listed('freepi'))).toBe(false);
  expect(countsTowardRecovery(new DeclarativeApi('goedel', { adapter: () => adapter, directory: dir }), dir, { ...adapter, fit: 'great' })).toBe(false);
  // Non-tool-capable great route does not count.
  const noTools: Source = { id: 'zro', supportsFunctionTools: false, available: async () => true, complete: async () => ({ text: 'ok' }) };
  expect(countsTowardRecovery(noTools, dir, listed('zro'))).toBe(false);
  // Quota headroom boundary (< 20% remaining excluded; >= 20% included; limit <= 0 ignored).
  const withQuota = (quota: ReturnType<NonNullable<Source['quotaObserved']>>): Source => ({
    id: 'darus', supportsFunctionTools: true, available: async () => true, complete: async () => ({ text: 'ok' }), quotaObserved: () => quota
  });
  expect(countsTowardRecovery(withQuota({ unit: 'tokens', limit: 1000, remaining: 200, observedAt: Date.now(), source: 'provider_api' }), dir, listed('darus'))).toBe(true);
  expect(countsTowardRecovery(withQuota({ unit: 'tokens', limit: 1000, remaining: 199, observedAt: Date.now(), source: 'provider_api' }), dir, listed('darus'))).toBe(false);
  expect(countsTowardRecovery(withQuota({ unit: 'tokens', limit: 1000, remaining: 0, observedAt: Date.now(), source: 'provider_api' }), dir, listed('darus'))).toBe(false);
  expect(countsTowardRecovery(withQuota({ unit: 'tokens', limit: 0, remaining: 0, observedAt: Date.now(), source: 'provider_api' }), dir, listed('darus'))).toBe(true);
  expect(isQuotaLow({ unit: 'credits', remaining: 0, observedAt: Date.now(), source: 'provider_api' })).toBe(true);
  expect(isQuotaLow({ unit: 'credits', remaining: 1, observedAt: Date.now(), source: 'provider_api' })).toBe(false);
  // Banned/refused or auth-invalid great routes drop out of countsTowardRecovery immediately.
  const bannedSource: Source = { id: 'darus', supportsFunctionTools: true, accountRefused: () => true, available: async () => false, complete: async () => ({ text: 'ok' }) };
  expect(countsTowardRecovery(bannedSource, dir, listed('darus'))).toBe(false);
  const healthyGreat: Source = { id: 'millionseek', supportsFunctionTools: true, available: async () => true, complete: async () => ({ text: 'ok' }) };
  expect(countsTowardRecovery(healthyGreat, dir, listed('millionseek'))).toBe(true);
  expect(countsTowardRecovery(healthyGreat, dir, listed('millionseek'), { failureCause: 'auth_invalid', errorCode: 'logged_out' })).toBe(false);
  expect(countsTowardRecovery(healthyGreat, dir, listed('millionseek'), { failureCause: 'banned', errorCode: 'refused' })).toBe(false);
});

it.each(['banned', 'auth_invalid'] as const)('drops a great route and immediately triggers reserve recovery on %s rot', async mode => {
  const dir = await directory();
  let refused = false;
  const rottingId = mode === 'banned' ? 'darus' : 'millionseek';
  const rotting: Source = {
    id: rottingId,
    supportsFunctionTools: true,
    accountRefused: () => refused,
    available: async () => !refused,
    complete: async () => {
      if (mode === 'banned') {
        // Simulates synchronous ban refusal inside complete() before SourceStatus.failed runs.
        refused = true;
        const err = new SourceError('refused', 'account banned', undefined, undefined, { httpStatus: 403 });
        err.failureCause = 'banned';
        throw err;
      }
      const err = new SourceError('logged_out', 'HTTP 401 unauthorized', undefined, undefined, { httpStatus: 401 });
      err.failureCause = 'auth_invalid';
      throw err;
    }
  };
  const backup: Source = { id: 'zro', supportsFunctionTools: true, available: async () => true, complete: async () => ({ text: 'backup ok' }) };
  const adapters = [rottingId, 'zro'].map(id => ({ ...bundledRegistry.adapters.find(a => a.id === id)!, weight: 0.5 }));
  const sources = new Sources([rotting, backup], { registry: () => ({ ...bundledRegistry, adapters }), random: () => 0 });
  const setup = vi.fn(async () => ({ unavailable: [] }));
  const adapterFor = (id: string) => adapters.find(a => a.id === id);
  const recovery = new SourceRecovery({
    directory: dir,
    candidates: async () => ['livekit'],
    open: async () => sources.sources.filter(s =>
      sources.openRoute(s.id)
      && countsTowardRecovery(s, dir, adapterFor(s.id), { failureCause: sources.failureCause(s.id), errorCode: sources.errorCode(s.id) })
    ).length,
    notify: () => {},
    setup
  });
  const dropped = vi.fn(() => { void recovery.lowRoutes(); });
  sources.setRouteDropped(dropped);
  try {
    await sources.models();
    expect(countsTowardRecovery(rotting, dir, adapterFor(rottingId), { failureCause: sources.failureCause(rottingId), errorCode: sources.errorCode(rottingId) })).toBe(true);
    const req = { model: 'grunt', cwd: dir, messages: [{ role: 'user' as const, content: 'hi' }], tools: [], stream: false };
    expect(await sources.complete(req, AbortSignal.timeout(2000))).toEqual({ text: 'backup ok' });
    expect(dropped).toHaveBeenCalledWith(rottingId);
    expect(countsTowardRecovery(rotting, dir, adapterFor(rottingId), { failureCause: sources.failureCause(rottingId), errorCode: sources.errorCode(rottingId) })).toBe(false);
    await vi.waitFor(() => expect(setup).toHaveBeenCalledOnce());
    expect((setup.mock.calls[0] as unknown as [{ adapters: string[] }])[0].adapters).toEqual(['livekit']);
  } finally {
    await recovery.close();
    await sources.close();
  }
});

it('records one fixed-text outcome line per opening', async () => {
  const dir = await directory();
  const lines: string[] = [];
  const setup = vi.fn(async (options: { adapters?: string[]; onSettled?: (id: string, available: boolean, reason?: string) => void }) => {
    const id = options.adapters![0]!;
    if (id === 'perch') { options.onSettled?.(id, false, 'browser account check failed'); return { unavailable: [id] }; }
    return { unavailable: [] };
  });
  const recovery = new SourceRecovery({ directory: dir, candidates: async () => ['perch', 'zro'], open: async () => 0, notify: line => lines.push(line), setup });
  recovery.trigger();
  await vi.waitFor(() => expect(lines).toContain('grunt routes: zro opened'));
  expect(lines).toContain('grunt routes: perch not opened (browser account check failed)');
  await recovery.close();
});
