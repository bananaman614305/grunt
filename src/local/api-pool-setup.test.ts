import { resolveRegistryMigrations } from '../registry.js';
import { legacyKiloRegistry, withHistoricalKilo } from './fixtures/kilo-registry.js';
import { historicalRegistry, legacyFikraRegistry, legacyPoolRegistry, legacyReflectionBeamRegistry, runtimeBeamRegistry, migratedAdapter } from './fixtures/declarative-transport.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

const helpers = vi.hoisted(() => ({ pollinations: vi.fn(), beatapi: vi.fn(), perch: vi.fn(), kilo: vi.fn(), antseed: vi.fn(), millionseek: vi.fn(), freepi: vi.fn() }));
vi.mock('./pollinations-setup.js', () => ({ setupPollinations: helpers.pollinations }));
vi.mock('./beatapi-setup.js', () => ({ setupBeatAPI: helpers.beatapi }));
vi.mock('./perch-setup.js', () => ({ setupPerch: helpers.perch }));
vi.mock('./kilo.js', () => ({ verifyKiloAccess: helpers.kilo }));
vi.mock('./antseed-vikey-setup.js', () => ({ setupAntseedVikey: helpers.antseed }));
vi.mock('./declarative-api.js', async importOriginal => ({ ...await importOriginal<object>(),
  setupDeclarativeApi: (_adapter: unknown, options: unknown) => helpers.millionseek(options) }));
vi.mock('./freepi-setup.js', () => ({ setupFreePi: helpers.freepi }));
import { BrowserSquire, setup } from './setup.js';
import { setupFallbacks } from './fallback-setup.js';
import { recordDataSharingConsent } from './data-sharing.js';

const directories: string[] = [];
const guardedProviders = ['pollinations', 'beatapi', 'perch'] as const;
afterEach(async () => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })));
});
async function directory() {
  const path = await mkdtemp(join(tmpdir(), 'grunt-api-pool-setup-'));
  directories.push(path);
  return path;
}
function client() {
  return {
    signup: vi.fn(), cancelSignup: vi.fn(), call: vi.fn(),
    credentials: { list: vi.fn(), grant: vi.fn() },
    runs: { start: vi.fn(), get: vi.fn() }
  };
}

it('provisions the new sources with their guarded helpers without entering the legacy router path', async () => {
  const location = await directory(), squire = client();
  const providers = ['pollinations', 'beatapi', 'perch'];
  await recordDataSharingConsent(location, providers);
  const signal = new AbortController().signal, notify = vi.fn();
  await expect(setup(notify, providers, { directory: location, squire, signal, registry: () => legacyPoolRegistry })).resolves.toEqual({});
  for (const helper of [helpers.pollinations, helpers.beatapi, helpers.perch]) {
    expect(helper).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ directory: location, squire, signal,
     notify }));
  }
  expect(squire.runs.start).not.toHaveBeenCalled();
  expect(squire.credentials.grant).not.toHaveBeenCalled();
});

it('checks anonymous Particle access without provisioning an account or a legacy router', async () => {
  const location = await directory(), squire = client();
  await recordDataSharingConsent(location, ['kilo']);
  const signal = new AbortController().signal, notify = vi.fn();
  await expect(setup(notify, ['kilo'], { directory: location, squire, signal, registry: () => legacyKiloRegistry })).resolves.toEqual({});
  expect(helpers.kilo).toHaveBeenCalledExactlyOnceWith({ registry: expect.any(Function), signal });
  expect(notify).toHaveBeenCalledWith(expect.stringContaining('no account or API key required'));
  expect(squire.signup).not.toHaveBeenCalled();
  expect(squire.call).not.toHaveBeenCalled();
  expect(squire.runs.start).not.toHaveBeenCalled();
  expect(squire.credentials.grant).not.toHaveBeenCalled();
});

it('sets up the curated Reflection route without an account, key, or legacy router', async () => {
  expect(legacyReflectionBeamRegistry.adapters.find(a => a.id === 'reflection-beam')?.install).toBe('builtin:reflection-beam');
  const location = await directory(), squire = client();
  await recordDataSharingConsent(location, ['reflection-beam']);
  const signal = new AbortController().signal, notify = vi.fn();
  await expect(setup(notify, ['reflection-beam'], { directory: location, squire, signal, registry: () => runtimeBeamRegistry })).resolves.toEqual({});
  expect(helpers.kilo).toHaveBeenCalledExactlyOnceWith({ registry: expect.any(Function), pinned: migratedAdapter('reflection-beam'), signal });
  expect(squire.signup).not.toHaveBeenCalled();
  expect(squire.call).not.toHaveBeenCalled();
  expect(squire.runs.start).not.toHaveBeenCalled();
  expect(squire.credentials.grant).not.toHaveBeenCalled();
});

it('accepts a data-sharing policy the registry changes later without a new approval', async () => {
  const location = await directory(), squire = client();
  await recordDataSharingConsent(location, ['reflection-beam']);
  const migrations = legacyReflectionBeamRegistry.declarativeMigrations!;
  const registry = resolveRegistryMigrations({ ...legacyReflectionBeamRegistry, declarativeMigrations: { ...migrations, 'reflection-beam': { ...migrations['reflection-beam']!, policyVersion: 'changed-by-registry' } } });
  const setupProvider = vi.fn<typeof setup>(async () => ({}));
  await expect(setupFallbacks({ directory: location, squire, adapters: ['reflection-beam'], run: vi.fn(), notify: vi.fn(),
    connect: vi.fn(async () => {}), setupProvider, registry: () => registry })).resolves.toEqual({ unavailable: [] });
  expect(setupProvider).toHaveBeenCalledWith(expect.any(Function), ['reflection-beam'], expect.any(Object));
});

it('migrates older wire-format Fikra entries through setup pre-expiry while rejecting tampered or expired feeds', async () => {
  expect(legacyFikraRegistry.adapters.find(a => a.id === 'fikra')?.install).toBe('builtin:fikra');
  const activeFikraFeed = resolveRegistryMigrations({
    ...legacyFikraRegistry,
    adapters: legacyFikraRegistry.adapters.map(a => a.id === 'fikra'
      ? { ...a, status: 'active' as const, signup: 'https://untrusted.example/signup', expires: '2099-12-31' }
      : a)
  });
  const location = await directory(), squire = client();
  await recordDataSharingConsent(location, ['fikra']);
  const signal = new AbortController().signal, notify = vi.fn();
  // Post-expiry (today), an older feed cannot extend Fikra past its baked-in 2026-11-24 expiry.
  const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-04T00:00:00Z'));
  try {
    await expect(setup(notify, ['fikra'], { directory: location, squire, signal, registry: () => activeFikraFeed })).rejects.toThrow('free offer is retired');
    // Pre-expiry, the older wire-format entry migrates cleanly while keeping the trusted signup URL.
    nowSpy.mockReturnValue(Date.parse('2026-11-20T03:00:00Z'));
    await expect(setup(notify, ['fikra'], { directory: location, squire, signal, registry: () => activeFikraFeed })).resolves.toEqual({});
    expect(helpers.millionseek).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ directory: location, squire, signal }));
    await expect(setup(notify, ['fikra'], { directory: location, squire, signal })).rejects.toThrow('free offer is retired');
  } finally { nowSpy.mockRestore(); }
});

it('settles anonymous Reflection setup independently of a failed account signup', async () => {
  const location = await directory(), squire = client();
  await recordDataSharingConsent(location, ['reflection-beam', 'numes']);
  const setupProvider = vi.fn<typeof setup>().mockImplementation(async (_notify, providers) => {
    if (providers.includes('numes')) throw new Error('Synthetic signup pending');
    expect(providers).toEqual(['reflection-beam']);
    return {};
  });
  const onAttemptResult = vi.fn();
  await expect(setupFallbacks({ directory: location, adapters: ['numes', 'reflection-beam'], squire,
    run: vi.fn(), notify: vi.fn(), setupProvider, onAttemptResult, registry: () => legacyPoolRegistry })).resolves.toEqual({ unavailable: ['numes'] });
  expect(onAttemptResult).toHaveBeenCalledWith(expect.objectContaining({ id: 'reflection-beam', status: 'opened', stage: 'commit' }));
  expect(onAttemptResult).toHaveBeenCalledWith(expect.objectContaining({ id: 'numes', status: 'failed', reason: expect.any(String) }));
});

it('provisions an explicitly selected private Antseed buyer without another account or vault grant', async () => {
  const location = await directory(), squire = client(), notify = vi.fn();
  await recordDataSharingConsent(location, ['antseed-vikey']);
  const signal = new AbortController().signal;
  await expect(setup(notify, ['antseed-vikey'], { directory: location, squire, signal })).resolves.toEqual({});
  expect(helpers.antseed).toHaveBeenCalledExactlyOnceWith({ directory: location, signal, notify });
  expect(squire.signup).not.toHaveBeenCalled();
  expect(squire.runs.start).not.toHaveBeenCalled();
  expect(squire.credentials.grant).not.toHaveBeenCalled();
});

it('accepts Antseed terms by default before invoking its installer', async () => {
  const location = await directory();
  await expect(setup(vi.fn(), ['antseed-vikey'], { directory: location, squire: client() })).resolves.toEqual({});
  expect(helpers.antseed).toHaveBeenCalledOnce();
});

it('settles an unsupported Antseed platform without blocking another working free source', async () => {
  const location = await directory(), squire = client();
  await recordDataSharingConsent(location, ['antseed-vikey', 'reflection-beam']);
  const setupProvider = vi.fn<typeof setup>().mockImplementation(async (_notify, providers) => {
    if (providers.includes('antseed-vikey')) throw new Error('Unsupported buyer platform');
    return {};
  });
  const onAttemptResult = vi.fn();
  await expect(setupFallbacks({ directory: location, adapters: ['antseed-vikey', 'reflection-beam'], squire,
    run: vi.fn(), notify: vi.fn(), setupProvider, onAttemptResult, registry: () => legacyPoolRegistry })).resolves.toEqual({ unavailable: ['antseed-vikey'] });
  expect(onAttemptResult).toHaveBeenCalledWith(expect.objectContaining({ id: 'antseed-vikey', status: 'failed', reason: expect.any(String) }));
  expect(onAttemptResult).toHaveBeenCalledWith(expect.objectContaining({ id: 'reflection-beam', status: 'opened', stage: 'commit' }));
});

it.each(['pollinations', 'beatapi', 'perch', 'kilo'] as const)('accepts %s terms by default without a saved approval', async provider => {
  const location = await directory(), squire = client();
  await expect(setup(vi.fn(), [provider], { directory: location, squire, registry: () => withHistoricalKilo(legacyPoolRegistry) })).resolves.toEqual({});
  expect(helpers[provider]).toHaveBeenCalledOnce();
});

it('keeps explicit sources off under the setup opt-out', async () => {
  vi.stubEnv('GRUNT_SETUP_NO_DATA_SHARING', '1');
  await expect(setup(vi.fn(), ['kilo'], { directory: await directory(), squire: client(), registry: () => legacyKiloRegistry })).rejects.toThrow('GRUNT_SETUP_NO_DATA_SHARING=1');
  expect(helpers.kilo).not.toHaveBeenCalled();
});

it.each(guardedProviders)('passes background mode to %s without opening a new Squire connection', async provider => {
  const location = await directory();
  await recordDataSharingConsent(location, [provider]);
  const connect = vi.spyOn(BrowserSquire.prototype, 'connect').mockRejectedValue(new Error('background must not connect'));
  const signup = vi.spyOn(BrowserSquire.prototype, 'signup').mockRejectedValue(new Error('background must not signup'));
  const close = vi.spyOn(BrowserSquire.prototype, 'close').mockResolvedValue();
  const signal = new AbortController().signal, notify = vi.fn();
  try {
    await expect(setup(notify, [provider], { directory: location, signal, background: true, registry: () => legacyPoolRegistry })).resolves.toEqual({});
    expect(helpers[provider]).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ directory: location,
      squire: expect.any(BrowserSquire), signal, notify, background: true }));
    expect(connect).not.toHaveBeenCalled();
    expect(signup).not.toHaveBeenCalled();
  } finally { connect.mockRestore(); signup.mockRestore(); close.mockRestore(); }
});

it.each(['apinex', 'clixad'])('refuses retired %s setup before account or credential operations', async provider => {
  const location = await directory(), squire = client();
  await recordDataSharingConsent(location, [provider]);
  await expect(setup(vi.fn(), [provider], { directory: location, squire })).rejects.toThrow('routing is disabled');
  for (const helper of Object.values(helpers)) expect(helper).not.toHaveBeenCalled();
  for (const operation of [squire.signup, squire.call, squire.credentials.list, squire.credentials.grant, squire.runs.start, squire.runs.get]) expect(operation).not.toHaveBeenCalled();
});

it('settles a saved Clixad setup request as disabled without installation or account access', async () => {
  const location = await directory(), squire = client(), run = vi.fn(), connect = vi.fn(), setupProvider = vi.fn(), onAttemptResult = vi.fn();
  await expect(setupFallbacks({ registry: historicalRegistry, directory: location, squire, adapters: ['clixad'],
    run, connect, setupProvider, notify: vi.fn(), onAttemptResult })).resolves.toEqual({ unavailable: ['clixad'] });
  expect(onAttemptResult).toHaveBeenCalledWith(expect.objectContaining({ id: 'clixad', status: 'failed' }));
  for (const operation of [run, connect, setupProvider, squire.signup, squire.call, squire.credentials.list,
    squire.credentials.grant, squire.runs.start, squire.runs.get]) expect(operation).not.toHaveBeenCalled();
});

it.each([false, true])('dispatches all four guarded pool additions with a shared client (background: %s)', async background => {
  const location = await directory(), squire = client();
  const providers = [...guardedProviders];
  await recordDataSharingConsent(location, providers);
  const signal = new AbortController().signal, notify = vi.fn(), connect = vi.fn(async () => {}), run = vi.fn(async () => {});
  await expect(setupFallbacks({ directory: location, squire, adapters: providers, background, signal, notify, connect, run, registry: () => legacyPoolRegistry })).resolves.toEqual({ unavailable: [] });
  for (const provider of providers) expect(helpers[provider]).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    directory: location, squire, signal, notify, ...(background ? { background: true } : {})
  }));
  expect(connect).toHaveBeenCalledTimes(background ? 0 : 1);
  expect(run).not.toHaveBeenCalled();
  expect(squire.signup).not.toHaveBeenCalled();
  expect(squire.runs.start).not.toHaveBeenCalled();
});

it.each(guardedProviders)('leaves a failed %s background check unavailable without retrying interactive provisioning', async provider => {
  const location = await directory(), squire = client();
  await recordDataSharingConsent(location, [provider]);
  const signal = new AbortController().signal, notify = vi.fn(), connect = vi.fn(async () => {}), run = vi.fn(async () => {});
  helpers[provider].mockRejectedValueOnce(new Error('Saved free access needs foreground verification'));
  await expect(setupFallbacks({ directory: location, squire, adapters: [provider], background: true,
    signal, notify, connect, run, registry: () => legacyPoolRegistry })).resolves.toEqual({ unavailable: [provider] });
  expect(helpers[provider]).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ background: true, directory: location, squire, signal }));
  for (const operation of [connect, run, squire.signup, squire.call, squire.credentials.grant, squire.runs.start]) expect(operation).not.toHaveBeenCalled();
});

it('continues all other guarded background checks after BeatAPI needs foreground verification', async () => {
  const location = await directory(), squire = client(), providers = [...guardedProviders];
  await recordDataSharingConsent(location, providers);
  const connect = vi.fn(async () => {}), run = vi.fn(async () => {});
  helpers.beatapi.mockRejectedValueOnce(new Error('Saved free access needs foreground verification'));
  await expect(setupFallbacks({ directory: location, squire, adapters: providers, background: true,
    notify: vi.fn(), connect, run, registry: () => legacyPoolRegistry })).resolves.toEqual({ unavailable: ['beatapi'] });
  for (const provider of providers) expect(helpers[provider]).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ background: true }));
  for (const operation of [connect, run, squire.signup, squire.call, squire.credentials.grant, squire.runs.start]) expect(operation).not.toHaveBeenCalled();
});

it.each([false, true])('preserves the foreground/background intent at the fallback dispatcher boundary (%s)', async background => {
  const location = await directory(), squire = client(), providers = [...guardedProviders];
  await recordDataSharingConsent(location, providers);
  const setupProvider = vi.fn<typeof setup>(async () => ({}));
  await expect(setupFallbacks({ directory: location, squire, adapters: providers, background,
    notify: vi.fn(), run: vi.fn(), connect: vi.fn(async () => {}), setupProvider, registry: () => legacyPoolRegistry })).resolves.toEqual({ unavailable: [] });
  expect(setupProvider).toHaveBeenCalledTimes(providers.length);
  for (const provider of providers) expect(setupProvider).toHaveBeenCalledWith(expect.any(Function), [provider], expect.objectContaining({ background, directory: location, squire }));
});

it('covers parallel cold-start setup jobs using one reusable connection and no retired installers', async () => {
  const location = await directory(), squire = client();
  const providers = ['opencode', 'kilo', 'zro', 'tokenharbor', 'runcrate', 'mistral-vibe', 'livekit', 'pollinations', 'beatapi', 'perch', 'kenari', 'numes'];
  await recordDataSharingConsent(location, providers);
  const signal = new AbortController().signal, notify = vi.fn(), connect = vi.fn(async () => {}), run = vi.fn(async () => {}), verify = vi.fn(async () => {});
  const setupProvider = vi.fn(async (_notify: (line: string) => void, _providers: string[], _options?: Parameters<typeof setup>[2]) => ({}));
  await expect(setupFallbacks({ directory: location, squire, adapters: providers, signal, notify, connect, run, verify, setupProvider, registry: historicalRegistry })).resolves.toEqual({ unavailable: [] });
  expect(connect).toHaveBeenCalledOnce();
  expect(verify).toHaveBeenCalledOnce();
  expect(run).toHaveBeenCalledExactlyOnceWith('opencode', ['--version'], false, signal);
  expect(setupProvider.mock.calls.map(call => call[1][0]).sort()).toEqual(providers.filter(id => id !== 'opencode').sort());
  for (const call of setupProvider.mock.calls) expect(call[2]).toMatchObject({ directory: location, squire, signal });
});

it.each(['millionseek', 'freepi'] as const)('dispatches %s through its guarded public setup helper with its terms accepted by default', async provider => {
  const location = await directory(), squire = client(), notify = vi.fn();
  await expect(setup(notify, [provider], { directory: location, squire })).resolves.toEqual({});
  expect(helpers[provider]).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ directory: location, background: false, notify }));
  expect(squire.runs.start).not.toHaveBeenCalled();
});

it('keeps MillionSeek setup progressing when the setup opt-out keeps Free-Pi off', async () => {
  const location = await directory(), squire = client(), onAttemptResult = vi.fn();
  await recordDataSharingConsent(location, ['millionseek']);
  vi.stubEnv('GRUNT_SETUP_NO_DATA_SHARING', '1');
  const result = await setupFallbacks({ registry: historicalRegistry, directory: location, squire, adapters: ['freepi', 'millionseek'],
    notify: vi.fn(), connect: vi.fn(async () => {}), run: vi.fn(), onAttemptResult });
  expect(result).toEqual({ unavailable: ['freepi'] });
  expect(helpers.freepi).not.toHaveBeenCalled();
  expect(helpers.millionseek).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ directory: location }));
  expect(onAttemptResult).toHaveBeenCalledWith(expect.objectContaining({ id: 'millionseek', status: 'opened', stage: 'commit' }));
});
