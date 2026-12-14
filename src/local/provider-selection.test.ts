import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { bundledRegistry, publishedRegistry } from '../registry.js';
import type { Registry } from '../registry.js';
import { createLocalApp } from './api.js';
import { recordDataSharingConsent } from './data-sharing.js';
import { setupFallbacks } from './fallback-setup.js';
import { withHistoricalKilo } from './fixtures/kilo-registry.js';
import { historicalAdapter, legacyPollinationsRegistry } from './fixtures/declarative-transport.js';
import {
  eligibleProviderIds,
  filterActiveSavedProviderIds,
  isAnonymousProvider,
  isEligibleRegistryProvider,
  orderProviderCandidates,
  supportedAddProviderIds
} from './provider-selection.js';
import { SourceRecovery } from './recovery.js';
import { recommendedAdapters } from './routing.js';
import { beginSetupSession, readKiloRoute, readSetupSession } from './setup-session.js';
import { Sources } from './source.js';
import type { Source } from './source.js';
import { checkFallbackServices, installedSources, smokeTest, wizard } from './wizard.js';

const readyCall = { id: 'setup-call', type: 'function' as const, function: { name: 'setup_ready', arguments: '{}' } };
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
};

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'grunt-provider-selection-'));
  vi.stubEnv('GRUNT_CONFIG_DIR', directory);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(directory, { recursive: true, force: true });
});

async function startLocalService(sources: Sources) {
  let port = 0;
  const app = createLocalApp(sources, { get port() { return port; } });
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
  await new Promise(resolve => server.once('listening', resolve));
  port = (server.address() as AddressInfo).port;
  return {
    port,
    close: () => new Promise<void>(resolve => {
      server.closeAllConnections();
      server.close(() => resolve());
    })
  };
}

function registryWith(base: Registry, ids: string[]): Registry {
  return {
    ...base,
    adapters: ids.map(id => {
      const found = base.adapters.find(adapter => adapter.id === id);
      if (!found) throw new Error(`Missing fixture adapter ${id}`);
      return structuredClone(found);
    })
  };
}

function wizardStub(registry: Registry) {
  return {
    preflight: vi.fn(async () => {}),
    connectSquire: vi.fn(async () => {}),
    setup: vi.fn(async () => ({})),
    installedSources,
    loadRegistry: vi.fn(async () => ({ registry, origin: 'remote' as const })),
    approveDataSharing: vi.fn(async ({ providers }: { providers: readonly string[] }) => ({
      approved: [...providers],
      skipped: [] as string[]
    })),
    installService: vi.fn(async () => {}),
    checkService: vi.fn(async () => {}),
    smokeTest: vi.fn(async (_port: number, _signal: AbortSignal) => {}),
    resumeBackground: vi.fn(async (_port: number) => {}),
    checkServiceSources: vi.fn(async () => {}),
    checkFallbackServices: vi.fn(async () => {}),
    chooseHarness: vi.fn(async () => undefined),
    connectHarnesses: vi.fn(async () => []),
    setupFallbacks: vi.fn(async (_options: Parameters<typeof setupFallbacks>[0]) => ({ unavailable: [] as string[] }))
  };
}

it('shares eligibility and anonymous-first ordering rules across active, retired, disabled, and declarative routes', () => {
  const base = withHistoricalKilo(legacyPollinationsRegistry);
  const customAnonApp = {
    ...historicalAdapter('omi'),
    id: 'anon-app',
    declarativeApp: {
      ...historicalAdapter('omi').declarativeApp!,
      auth: { type: 'none' as const }
    }
  };
  const retired = { ...base.adapters.find(a => a.id === 'beatapi')!, status: 'inactive' as const };
  const expiring = { ...base.adapters.find(a => a.id === 'zro')!, status: 'expiring' as const };
  const active = base.adapters.find(a => a.id === 'tokenharbor')!;
  const opencode = base.adapters.find(a => a.id === 'opencode')!;
  const kilo = base.adapters.find(a => a.id === 'kilo')!;
  const registry: Registry = {
    ...base,
    adapters: [retired, expiring, active, customAnonApp, opencode, kilo],
    retired: ['beatapi']
  };

  expect(eligibleProviderIds(registry)).toEqual(['tokenharbor', 'anon-app', 'opencode', 'kilo']);
  expect(isEligibleRegistryProvider(registry, 'tokenharbor')).toBe(true);
  expect(isEligibleRegistryProvider(registry, 'beatapi')).toBe(false);
  expect(isEligibleRegistryProvider(registry, 'zro')).toBe(false);
  expect(isEligibleRegistryProvider(registry, 'apinex')).toBe(false);

  expect(supportedAddProviderIds(registry)).toContain('anon-app');
  expect(supportedAddProviderIds(registry)).not.toContain('apinex');
  expect(supportedAddProviderIds(registry)).not.toContain('clixad');

  expect(filterActiveSavedProviderIds(['apinex', 'beatapi', 'tokenharbor', 'tokenharbor', ''], registry))
    .toEqual(['tokenharbor']);

  expect(isAnonymousProvider('opencode', registry)).toBe(true);
  expect(isAnonymousProvider('anon-app', registry)).toBe(true);
  expect(isAnonymousProvider('kilo', registry)).toBe(true);
  expect(isAnonymousProvider('kilo', registry, { allowAnonymousKilo: false })).toBe(false);
  expect(isAnonymousProvider('tokenharbor', registry)).toBe(false);

  // Anonymous routes move ahead of account signups without dropping requested IDs or reordering within groups.
  expect(orderProviderCandidates(['tokenharbor', 'unknown-id', 'anon-app', 'opencode', 'kilo'], registry))
    .toEqual(['anon-app', 'opencode', 'kilo', 'tokenharbor', 'unknown-id']);
  expect(orderProviderCandidates(['tokenharbor', 'kilo', 'opencode'], registry, { allowAnonymousKilo: false }))
    .toEqual(['opencode', 'tokenharbor', 'kilo']);
  // Caller-specific fallback precedence applies only within non-anonymous candidates.
  expect(orderProviderCandidates(['zro', 'tokenharbor', 'beatapi', 'opencode'], registry, {
    allowAnonymousKilo: false,
    preferredOrder: ['beatapi', 'zro']
  })).toEqual(['opencode', 'beatapi', 'zro', 'tokenharbor']);
});

it('derives missing installed-sources.json from the effective registry without forcing unselected providers on explicit add', async () => {
  const customRegistry = registryWith(bundledRegistry, ['zro', 'tokenharbor', 'nous']);
  // `nous` is inactive in bundledRegistry and must be excluded from missing-file fallback.
  expect(await installedSources(directory, customRegistry)).toBe('zro,tokenharbor');

  // Explicit add with missing installed-sources.json installs only the requested provider.
  const stub = wizardStub(customRegistry);
  await wizard('tokenharbor', stub);
  expect(stub.installService).toHaveBeenCalledExactlyOnceWith(['tokenharbor'], { registry: customRegistry });

  // Explicit add with an existing installed-sources.json preserves saved selections without adding unselected providers.
  await writeFile(join(directory, 'installed-sources.json'), JSON.stringify(['zro']), { mode: 0o600 });
  const stubWithSaved = wizardStub(customRegistry);
  await wizard('tokenharbor', stubWithSaved);
  expect(stubWithSaved.installService).toHaveBeenCalledExactlyOnceWith(['zro', 'tokenharbor'], { registry: customRegistry });
});

it('runs fresh profile setup anonymous-first even when account providers appear first in the registry', async () => {
  const registry = registryWith(bundledRegistry, ['beatapi', 'zro', 'opencode', 'nous']);
  const started: string[] = [];
  const stub = wizardStub(registry);
  stub.setupFallbacks.mockImplementation(async options => {
    started.push(...(options.adapters ?? []));
    for (const id of options.adapters ?? []) await options.onSettled?.(id, true);
    return { unavailable: [] };
  });

  await wizard(undefined, stub);

  // Inactive `nous` is excluded from the pool.
  expect(stub.installService).toHaveBeenCalledExactlyOnceWith(['beatapi', 'zro', 'opencode'], expect.objectContaining({ registry }));
  // Anonymous `opencode` runs first and finishes foreground setup without touching `beatapi` or `zro`.
  expect(started).toEqual(['opencode']);
  expect(await readSetupSession(directory)).toBeUndefined();
});

it('preserves saved anonymous Kilo route and fails over cleanly from anonymous Kilo to account signup', async () => {
  const kiloRegistry = registryWith(withHistoricalKilo(bundledRegistry), ['kilo', 'zro']);

  // 1. Anonymous Kilo succeeds -> persists `route: "anonymous"` without account signup.
  const anonStub = wizardStub(kiloRegistry);
  await wizard(undefined, anonStub);
  expect(anonStub.setupFallbacks).not.toHaveBeenCalled();
  expect(await readKiloRoute(directory)).toBe('anonymous');

  // 2. Anonymous Kilo fails verification -> fails over to Kilo account signup and saves `account` route.
  const failoverStub = wizardStub(kiloRegistry);
  let kiloChecks = 0;
  failoverStub.checkFallbackServices.mockImplementation(async (failed, _port, _notify, ids) => {
    if (ids?.[0] === 'kilo' && ++kiloChecks === 1) failed.push('kilo');
  });
  failoverStub.setupFallbacks.mockImplementation(async options => {
    for (const id of options.adapters ?? []) await options.onSettled?.(id, true);
    return { unavailable: [] };
  });
  await wizard(undefined, failoverStub);
  expect(failoverStub.setupFallbacks).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    adapters: ['kilo'],
    kiloAccount: true
  }));
  expect(await readKiloRoute(directory)).toBe('account');
});

it('handles remote retirement and re-entry consistently across setup, add, fallback, and recovery', async () => {
  const activeRegistry = registryWith(bundledRegistry, ['zro', 'opencode']);
  const retiredRegistry = publishedRegistry({
    ...activeRegistry,
    adapters: activeRegistry.adapters.map(adapter => adapter.id === 'zro' ? { ...adapter, status: 'inactive' as const } : adapter)
  });

  // 1. Retired `zro`: excluded from eligible IDs, recommendedAdapters, fresh setup, explicit add, fallback, and recovery.
  expect(eligibleProviderIds(retiredRegistry)).toEqual(['opencode']);
  expect(recommendedAdapters(retiredRegistry).map(adapter => adapter.id)).toEqual(['opencode']);
  expect(isEligibleRegistryProvider(retiredRegistry, 'zro')).toBe(false);

  const retiredSetup = wizardStub(retiredRegistry);
  await wizard(undefined, retiredSetup);
  expect(retiredSetup.installService).toHaveBeenCalledExactlyOnceWith(['opencode'], expect.objectContaining({ registry: retiredRegistry }));

  await expect(wizard('zro', wizardStub(retiredRegistry))).rejects.toThrow('zro: free offer is retired');

  const fallbackSpy = vi.fn(async () => ({}));
  await expect(setupFallbacks({
    directory,
    adapters: ['zro'],
    registry: () => retiredRegistry,
    run: async () => {},
    notify: () => {},
    squire: { signup: vi.fn(), credentials: { list: vi.fn(), grant: vi.fn() } },
    setupProvider: fallbackSpy
  })).resolves.toEqual({ unavailable: ['zro'] });
  expect(fallbackSpy).not.toHaveBeenCalled();

  await recordDataSharingConsent(directory, ['zro']);
  let currentRegistry = retiredRegistry;
  const recoverySignups: string[] = [];
  const candidates = vi.fn(async () => recommendedAdapters(currentRegistry).map(adapter => adapter.id).filter(id => id === 'zro'));
  const recovery = new SourceRecovery({
    directory,
    registry: () => currentRegistry,
    eligible: id => isEligibleRegistryProvider(currentRegistry, id),
    candidates,
    open: async () => 0,
    setup: vi.fn(async options => {
      recoverySignups.push(...(options.adapters ?? []));
      return { unavailable: [] };
    }) as never,
    notify: () => {}
  });
  try {
    recovery.trigger();
    await vi.waitFor(() => expect(candidates).toHaveBeenCalledTimes(1));
    await vi.waitFor(async () => expect(await readSetupSession(directory)).toBeUndefined());
    expect(recoverySignups).toEqual([]);

    // 2. Newer registry publication re-enters `zro`: eligible again across setup, add, and recovery.
    currentRegistry = {
      ...activeRegistry,
      published: new Date(Date.parse(retiredRegistry.published) + 60_000).toISOString(),
      retired: (retiredRegistry.retired ?? []).filter(id => id !== 'zro')
    };
    expect(eligibleProviderIds(currentRegistry)).toEqual(['zro', 'opencode']);
    expect(recommendedAdapters(currentRegistry).map(adapter => adapter.id)).toEqual(['zro', 'opencode']);
    expect(isEligibleRegistryProvider(currentRegistry, 'zro')).toBe(true);

    const reenteredSetup = wizardStub(currentRegistry);
    await wizard(undefined, reenteredSetup);
    expect(reenteredSetup.installService).toHaveBeenCalledExactlyOnceWith(['zro', 'opencode'], expect.objectContaining({ registry: currentRegistry }));

    const reenteredAdd = wizardStub(currentRegistry);
    await wizard('zro', reenteredAdd);
    expect(reenteredAdd.setup).toHaveBeenCalledOnce();
    expect(reenteredAdd.installService).toHaveBeenCalledExactlyOnceWith(['zro'], { registry: currentRegistry });

    recovery.synced();
    await vi.waitFor(() => expect(recoverySignups).toEqual(['zro']));
    await vi.waitFor(async () => expect(await readSetupSession(directory)).toBeUndefined());
  } finally {
    await recovery.close();
  }
});

it('prevents duplicate signups under concurrent setup or recovery and cleans up ownership on cancellation', async () => {
  const registry = registryWith(bundledRegistry, ['opencode', 'zro']);
  const entered = deferred(), release = deferred();
  const signups: string[] = [];

  const firstStub = wizardStub(registry);
  firstStub.setupFallbacks.mockImplementation(async options => {
    signups.push(...(options.adapters ?? []));
    entered.resolve();
    await release.promise;
    for (const id of options.adapters ?? []) await options.onSettled?.(id, true);
    return { unavailable: [] };
  });

  const firstRun = wizard(undefined, firstStub);
  await entered.promise;

  // Concurrent second wizard invocation is rejected before installing or starting any signup.
  const secondStub = wizardStub(registry);
  await expect(wizard(undefined, secondStub)).rejects.toThrow('Cannot coordinate provider setup safely');
  expect(secondStub.installService).not.toHaveBeenCalled();
  expect(secondStub.setupFallbacks).not.toHaveBeenCalled();

  // Concurrent background recovery cannot duplicate signup while setup owns the session.
  const recoverySetup = vi.fn(async () => ({ unavailable: [] }));
  const recovery = new SourceRecovery({
    directory,
    registry: () => registry,
    candidates: async () => ['zro'],
    open: async () => 0,
    setup: recoverySetup as never,
    notify: () => {}
  });
  try {
    recovery.trigger();
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(recoverySetup).not.toHaveBeenCalled();
  } finally {
    release.resolve();
    await firstRun;
    await recovery.close();
  }
  expect(signups).toEqual(['opencode']);
  expect(await readSetupSession(directory)).toBeUndefined();

  // Cancellation aborts active setup cleanly without leaking a session claim or duplicating signups.
  const cancelHold = deferred(), cancelStarted = deferred();
  const controller = new AbortController();
  const startedDuringCancel: string[] = [];
  const settledDuringCancel: [string, boolean][] = [];
  const session = await beginSetupSession(directory, ['opencode', 'zro']);
  const cancelledFallback = setupFallbacks({
    directory,
    adapters: ['zro', 'tokenharbor', 'runcrate', 'opencode'],
    registry: () => bundledRegistry,
    signal: controller.signal,
    run: async () => {},
    notify: () => {},
    squire: { signup: vi.fn(), credentials: { list: vi.fn(), grant: vi.fn() } },
    verify: async () => {
      startedDuringCancel.push('opencode');
      cancelStarted.resolve();
      await cancelHold.promise;
    },
    setupProvider: async (_notify, providers) => {
      startedDuringCancel.push(providers![0]!);
      await cancelHold.promise;
      return {};
    },
    onSettled: (id, ok) => { settledDuringCancel.push([id, ok]); }
  }).then(() => 'resolved', () => 'rejected');

  await cancelStarted.promise;
  controller.abort(new Error('cancelled'));
  cancelHold.resolve();
  expect(await cancelledFallback).toBe('rejected');
  expect(settledDuringCancel.every(([, ok]) => ok === false)).toBe(true);
  expect(new Set(startedDuringCancel).size).toBe(startedDuringCancel.length);
  await session.close();
  expect(await readSetupSession(directory)).toBeUndefined();
});

it('reaches the first usable tool result without extra requests or latency regression under simulated delays', async () => {
  // Registry intentionally places slow account-based providers ahead of anonymous OpenCode.
  const registry = registryWith(bundledRegistry, ['beatapi', 'zro', 'tokenharbor', 'opencode']);
  const slowSignupMs = 300;
  const fastAnonMs = 15;
  const completeCalls: string[] = [];
  let opencodeReady = false;

  const sources = new Sources([
    {
      id: 'opencode',
      supportsFunctionTools: true,
      available: async () => opencodeReady,
      complete: async request => {
        completeCalls.push(`opencode:${request.tools.length ? 'tool' : 'text'}`);
        await new Promise(resolve => setTimeout(resolve, fastAnonMs));
        return request.tools.length ? { text: '', calls: [readyCall] } : { text: 'opencode ready' };
      }
    } satisfies Source,
    ...(['beatapi', 'zro', 'tokenharbor'] as const).map(id => ({
      id,
      supportsFunctionTools: true,
      available: async () => false,
      complete: async () => {
        completeCalls.push(`${id}:unexpected`);
        return { text: '', calls: [readyCall] };
      }
    } satisfies Source))
  ]);

  const live = await startLocalService(sources);
  vi.stubEnv('GRUNT_PORT', String(live.port));
  try {
    const stub = wizardStub(registry);
    const setupAttempts: string[] = [];
    stub.connectSquire.mockImplementation(async () => {
      // Background handoff happens AFTER first usable tool result is already verified.
    });
    stub.setupFallbacks.mockImplementation(async options => {
      const id = options.adapters![0]!;
      setupAttempts.push(id);
      if (id === 'opencode') {
        await new Promise(resolve => setTimeout(resolve, fastAnonMs));
        opencodeReady = true;
      } else {
        await new Promise(resolve => setTimeout(resolve, slowSignupMs));
      }
      await options.onSettled?.(id, true);
      return { unavailable: [] };
    });

    let firstToolResultMs = Infinity;
    const startedAt = performance.now();
    const timedSmokeTest: typeof smokeTest = async (port, signal) => {
      await smokeTest(port, signal);
      firstToolResultMs = performance.now() - startedAt;
    };

    await wizard(undefined, {
      ...stub,
      checkFallbackServices,
      smokeTest: timedSmokeTest
    });

    // Anonymous-first reaches a working tool result well before a single slow account signup would finish.
    expect(firstToolResultMs).toBeLessThan(slowSignupMs);
    // Zero extra provider signups or verification/smoke requests:
    // 1 setupFallbacks call (opencode), 1 verification text call + 1 routed tool smoke call.
    expect(setupAttempts).toEqual(['opencode']);
    expect(completeCalls).toEqual(['opencode:text', 'opencode:tool']);
  } finally {
    await live.close();
  }
});

it('preserves foreground fallback precedence when OpenCode is unavailable so BeatAPI runs before a slow failing Zro signup', async () => {
  // Bundled registry order lists zro, tokenharbor, runcrate ahead of beatapi.
  const registry = registryWith(bundledRegistry, ['opencode', 'zro', 'tokenharbor', 'runcrate', 'beatapi']);
  const slowFailedSignupMs = 300;
  const fastBeatApiMs = 20;
  const completeCalls: string[] = [];
  let beatApiReady = false;

  const sources = new Sources([
    {
      id: 'beatapi',
      supportsFunctionTools: true,
      available: async () => beatApiReady,
      complete: async request => {
        completeCalls.push(`beatapi:${request.tools.length ? 'tool' : 'text'}`);
        await new Promise(resolve => setTimeout(resolve, fastBeatApiMs));
        return request.tools.length ? { text: '', calls: [readyCall] } : { text: 'beatapi ready' };
      }
    } satisfies Source,
    ...(['opencode', 'zro', 'tokenharbor', 'runcrate'] as const).map(id => ({
      id,
      supportsFunctionTools: true,
      available: async () => false,
      complete: async () => {
        completeCalls.push(`${id}:unexpected`);
        return { text: '', calls: [readyCall] };
      }
    } satisfies Source))
  ]);

  const live = await startLocalService(sources);
  vi.stubEnv('GRUNT_PORT', String(live.port));
  try {
    const stub = wizardStub(registry);
    const setupAttempts: string[] = [];
    stub.setupFallbacks.mockImplementation(async options => {
      const id = options.adapters![0]!;
      setupAttempts.push(id);
      if (id === 'opencode') {
        await new Promise(resolve => setTimeout(resolve, 10));
        await options.onSettled?.(id, false, 'opencode unavailable');
        return { unavailable: [id] };
      }
      if (id === 'beatapi') {
        await new Promise(resolve => setTimeout(resolve, fastBeatApiMs));
        beatApiReady = true;
        await options.onSettled?.(id, true);
        return { unavailable: [] };
      }
      await new Promise(resolve => setTimeout(resolve, slowFailedSignupMs));
      await options.onSettled?.(id, false, 'signup failed');
      return { unavailable: [id] };
    });

    let firstToolResultMs = Infinity;
    const startedAt = performance.now();
    const timedSmokeTest: typeof smokeTest = async (port, signal) => {
      await smokeTest(port, signal);
      firstToolResultMs = performance.now() - startedAt;
    };

    await wizard(undefined, {
      ...stub,
      checkFallbackServices,
      smokeTest: timedSmokeTest
    });

    // BeatAPI runs directly after failed OpenCode without inserting a slow failed Zro signup.
    expect(setupAttempts).toEqual(['opencode', 'beatapi']);
    expect(completeCalls).toEqual(['beatapi:text', 'beatapi:tool']);
    expect(firstToolResultMs).toBeLessThan(slowFailedSignupMs);
  } finally {
    await live.close();
  }
});
