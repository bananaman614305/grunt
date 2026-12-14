import type { SetupSession } from './setup-session.js';
import { withHistoricalKilo } from './fixtures/kilo-registry.js';
import * as childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type * as Prompts from '@clack/prompts';
import { select } from '@clack/prompts';
import { chooseSetupHarness, connectSquire, wizard } from './wizard.js';
import { legacyPollinationsRegistry } from './fixtures/declarative-transport.js';
import type { setupFallbacks } from './fallback-setup.js';
import { HARNESSES } from './harnesses.js';

vi.mock('node:child_process', async original => {
  const actual = await original<typeof childProcess>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});
vi.mock('@clack/prompts', async importOriginal => ({
  ...await importOriginal<typeof Prompts>(),
  select: vi.fn(async () => 'jev'),
  multiselect: vi.fn(async () => []), confirm: vi.fn(async () => false), isCancel: (value: unknown) => typeof value === 'symbol'
}));
const deferred = () => { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; };
let directory: string;
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), 'grunt-progressive-wizard-')); vi.stubEnv('GRUNT_CONFIG_DIR', directory); });
afterEach(async () => { vi.unstubAllEnvs(); vi.restoreAllMocks(); await rm(directory, { recursive: true, force: true }); });
const setupRegistry = withHistoricalKilo(legacyPollinationsRegistry);
const actions = (ids = ['kilo', 'perch']) => ({
  preflight: vi.fn(async () => {}), connectSquire: vi.fn(async () => {}),
  setup: vi.fn(async () => ({})), installedSources: vi.fn(async () => ''),
  loadRegistry: vi.fn(async () => ({ registry: { ...setupRegistry, adapters: ids.map(id => setupRegistry.adapters.find(adapter => adapter.id === id)!) }, origin: 'remote' as const })),
  approveDataSharing: vi.fn(async () => ({ approved: ids, skipped: [] })),
  installService: vi.fn(async () => {}), checkService: vi.fn(async () => {}),
  smokeTest: vi.fn(async (_port: number, _signal: AbortSignal) => {}), resumeBackground: vi.fn(async (_port: number) => {}),
  checkServiceSources: vi.fn(async () => {}), checkFallbackServices: vi.fn(async () => {}),
  chooseHarness: vi.fn(async () => HARNESSES[0]),
  // Never the real Pi/OpenCode configuration in tests.
  connectHarness: vi.fn(async (..._args: unknown[]) => ({ change: undefined, answer: 'ready' })),
  setupFallbacks: vi.fn(async (_options: Parameters<typeof setupFallbacks>[0]) => ({ unavailable: [] as string[] }))
});

it.each([true, false])('uses Pi directly without prompting and installs Pi automatically when missing (Pi installed: %s)', async piInstalled => {
  for (const binary of piInstalled ? ['pi', 'opencode'] : ['opencode']) {
    await writeFile(join(directory, binary), '', { mode: 0o755 });
  }
  vi.stubEnv('PATH', directory);
  vi.stubEnv('GRUNT_SETUP_NO_HUMAN', undefined);
  vi.mocked(select).mockClear();
  vi.mocked(childProcess.spawn).mockClear();
  if (!piInstalled) {
    vi.mocked(childProcess.spawn).mockImplementationOnce(() => {
      const child = new EventEmitter();
      queueMicrotask(() => child.emit('exit', 0));
      return child as ReturnType<typeof childProcess.spawn>;
    });
  }
  const stdinTTY = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: true });
  let selected;
  try {
    selected = await chooseSetupHarness();
  } finally {
    if (stdinTTY) Object.defineProperty(process.stdin, 'isTTY', stdinTTY);
    else Reflect.deleteProperty(process.stdin, 'isTTY');
  }
  expect(select).not.toHaveBeenCalled();
  expect(selected?.id).toBe('pi');
  if (piInstalled) {
    expect(childProcess.spawn).not.toHaveBeenCalled();
  } else {
    expect(childProcess.spawn).toHaveBeenCalledWith('npm', ['install', '--global', '@earendil-works/pi-coding-agent'], { stdio: 'ignore' });
  }
});

it('fails when no provider can answer and closes only its setup lease', async () => {
  vi.stubEnv('GRUNT_SETUP_NO_ANONYMOUS', '1');
  const stub = actions();
  stub.setupFallbacks.mockImplementation(async options => {
    const id = options.adapters![0]!;
    await options.onAttemptResult?.({ id, status: 'failed', stage: 'acquire', reused: false });
    return { unavailable: [id] };
  });
  await expect(wizard(undefined, stub)).rejects.toThrow('No adapters passed verification');
  expect(stub.connectHarness).not.toHaveBeenCalled();
  expect(stub.checkFallbackServices).not.toHaveBeenCalled();
  const { readSetupSession } = await import('./setup-session.js');
  expect(await readSetupSession(directory)).toBeUndefined();
});

it('applies a selected harness only once for duplicate results and rejects providers outside the pool', async () => {
  const stub = actions(['opencode']);
  stub.setupFallbacks.mockImplementation(async options => {
    const result = { id: 'opencode', status: 'opened', stage: 'commit', reused: false } as const;
    await options.onAttemptResult?.(result);
    await options.onAttemptResult?.(result);
    expect(() => options.onAttemptResult?.({ ...result, id: 'apinex' })).toThrow('Unexpected provider');
    return { unavailable: [] };
  });
  await wizard(undefined, stub);
  expect(stub.connectHarness).toHaveBeenCalledOnce();
  expect(stub.smokeTest).toHaveBeenCalledOnce();
});

it('configures the selected tool before waiting for Squire and resumes remaining signups afterwards', async () => {
  const stub = actions(), entered = deferred(), release = deferred();
  stub.connectSquire.mockImplementation(async () => { entered.resolve(); await release.promise; });
  const running = wizard(undefined, stub);
  await entered.promise;
  try {
    expect(stub.connectHarness).toHaveBeenCalledOnce();
    expect(stub.resumeBackground).not.toHaveBeenCalled();
    expect(stub.setupFallbacks).not.toHaveBeenCalled();
  } finally { release.resolve(); await running; }
  expect(stub.resumeBackground).toHaveBeenCalledOnce();
});

it('closes its private session and shared client when service installation fails before provider jobs', async () => {
  const { BrowserSquire } = await import('./setup.js');
  const squire = new BrowserSquire();
  const close = vi.spyOn(squire, 'close').mockResolvedValue();
  const stub = actions();
  stub.installService.mockRejectedValue(new Error('service unavailable'));
  await expect(wizard(undefined, { ...stub, createSquire: () => squire })).rejects.toThrow('service unavailable');
  expect(stub.setupFallbacks).not.toHaveBeenCalled();
  expect(stub.connectSquire).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
  const { readSetupSession } = await import('./setup-session.js');
  expect(await readSetupSession(directory)).toBeUndefined();
});

it('keeps a source out of automatic readiness until its attributed verification finishes', async () => {
  const { readSetupSession } = await import('./setup-session.js');
  const stub = actions(), probe = deferred(), first = deferred();
  const verify = vi.fn(async (_unavailable: string[], _port: number, _notify: (line: string) => void, ids: string[]) => {
    if (ids[0] !== 'kilo') return;
    const state = await readSetupSession(directory);
    expect(state?.owned.has('kilo')).toBe(true);
    expect(state?.pending.has('kilo')).toBe(true);
    first.resolve();
    await probe.promise;
  });
  stub.smokeTest.mockImplementation(async () => {
    const state = await readSetupSession(directory);
    expect(state?.pending.has('kilo')).toBe(false);
    expect(state?.pending.has('perch')).toBe(true);
  });
  const running = wizard(undefined, { ...stub, checkFallbackServices: verify });
  await first.promise;
  try { expect(stub.connectHarness).not.toHaveBeenCalled(); }
  finally { probe.resolve(); await running; }
});

it('does not announce readiness after losing its setup ownership during an exact-source check', async () => {
  const sessions = await import('./setup-session.js');
  const { BrowserSquire } = await import('./setup.js');
  const controller = new AbortController();
  const fakeSession = { verify: vi.fn(async () => {}), release: vi.fn<SetupSession['release']>(async (_id, options) =>
    options?.commit?.(async () => true)), hold: vi.fn(async () => {}),
    setApprovals: vi.fn(async () => {}), useKiloAccount: vi.fn(async () => {}), close: vi.fn(async () => {}), signal: controller.signal };
  vi.spyOn(sessions, 'beginSetupSession').mockResolvedValue(fakeSession);
  const squire = new BrowserSquire(), close = vi.spyOn(squire, 'close').mockResolvedValue();
  const stub = actions(), entered = deferred();
  const check = vi.fn(async (_unavailable: string[], _port: number, _notify: (line: string) => void, _ids: string[], wait?: { signal?: AbortSignal }) => {
    await new Promise<void>((_resolve, reject) => {
      wait!.signal!.addEventListener('abort', () => reject(wait!.signal!.reason), { once: true });
      entered.resolve();
    });
  });
  const running = wizard(undefined, { ...stub, createSquire: () => squire, checkFallbackServices: check });
  await entered.promise;
  controller.abort(new Error('setup ownership lost'));
  await expect(running).rejects.toThrow('setup ownership lost');
  expect(fakeSession.release).not.toHaveBeenCalled();
  expect(fakeSession.hold).toHaveBeenCalledWith('kilo');
  expect(stub.connectHarness).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
  expect(fakeSession.close).toHaveBeenCalledOnce();
});

it('stops embedded signup connection immediately when the setup signal aborts', async () => {
  const { connectSquire } = await import('./wizard.js');
  const { BrowserSquire } = await import('./setup.js');
  const controller = new AbortController();
  const squire = new BrowserSquire({ directory });
  vi.spyOn(squire, 'connect').mockImplementation(async () => {
    controller.abort(new Error('cancel bootstrap'));
    throw new Error('connection closed');
  });
  try { await expect(connectSquire({ squire, signal: controller.signal })).rejects.toThrow('connection closed'); }
  finally { await squire.close(); }
});

it('keeps the native Squire connection apart from concurrent OpenCode setup and inherited provider grants', async () => {
  const { connectSquire } = await import('./wizard.js');
  const { configureOpenCode } = await import('./harnesses.js');
  vi.stubEnv('XDG_CONFIG_HOME', join(directory, 'xdg'));
  const provider = join(directory, 'opencode-free.json');
  const providerText = JSON.stringify({ provider: { opencode: { options: { apiKey: 'synthetic-provider-grant' } } } });
  await writeFile(provider, providerText, { mode: 0o600 });
  vi.stubEnv('OPENCODE_CONFIG', provider);
  const entered = deferred(), resume = deferred();
  const connect = vi.fn(async options => {
    expect(options.directory).toBe(directory);
    expect(options).not.toHaveProperty('profileDir');
    entered.resolve();
    await resume.promise;
    return { state: 'installed' as const, openSession: vi.fn() };
  });
  const connecting = connectSquire({ directory, signupRuntime: { connect } });
  await entered.promise;
  try { await configureOpenCode(19878); }
  finally { resume.resolve(); await connecting; }
  expect(process.env.OPENCODE_CONFIG).toBe(provider);
  expect(await readFile(provider, 'utf8')).toBe(providerText);
  const global = JSON.parse(await readFile(join(directory, 'xdg/opencode/opencode.json'), 'utf8'));
  expect(global.provider.grunt).toBeDefined();
  expect(global.mcp).toBeUndefined();
  expect(connect).toHaveBeenCalledOnce();
});

it.each([true, false])('finishes at anonymous Kilo once grunt answers, leaving signups to the background (harness available: %s)', async available => {
  const order: string[] = [];
  const stub = actions(['kilo', 'zro']);
  const { BrowserSquire } = await import('./setup.js');
  const squire = new BrowserSquire();
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const selected = HARNESSES[0]!;
  const chooseHarness = vi.fn(async () => { order.push('harness'); return available ? selected : undefined; });
  const connectHarness = vi.fn(async () => { order.push('completion'); return { change: undefined, answer: 'ready' }; });
  stub.checkFallbackServices.mockImplementation(async (_failed, _port, _notify, ids) => { order.push(ids![0]!); });
  stub.connectSquire.mockImplementation(async () => {
    const { readSetupSession } = await import('./setup-session.js');
    expect(await readSetupSession(directory)).toBeDefined();
    order.push('squire');
  });
  stub.smokeTest.mockImplementation(async () => { order.push('smoke'); });
  stub.resumeBackground.mockImplementation(async () => {
    order.push('background');
    // The daemon's route pass can start only once setup has released its session.
    const { readSetupSession } = await import('./setup-session.js');
    expect(await readSetupSession(directory)).toBeUndefined();
  });
  await wizard(undefined, { ...stub, chooseHarness, connectHarness, createSquire: () => squire });
  // The chosen coding tool is pointed at grunt even though no route drove a signup.
  expect(order).toEqual(['harness', 'kilo', 'smoke', ...(available ? ['completion'] : []), 'squire', 'background']);
  expect(stub.smokeTest).toHaveBeenCalledExactlyOnceWith(8788, expect.any(AbortSignal));
  expect(stub.setupFallbacks).not.toHaveBeenCalled();
  expect(log.mock.calls.map(call => call[0])).toEqual([
    '┌  grunt setup',
    '│',
    '◇  Local setup',
    available ? '│  ✓ Signup helper ready (Pi)' : '│  · Signup helper skipped (using browser)',
    '│  ✓ Local service running (port 8788)',
    '│  ✓ First free provider ready (kilo)',
    '│  · Data sharing on (no prompts/keys)',
    '│  ✓ Signed in — 1 more provider in background',
    '│',
    '└  Ready! Use Grunt with any coding tool:',
    '   API:       http://127.0.0.1:8788 (model: grunt)',
    ...(available ? ['   Pi:        pi --provider grunt --model grunt'] : []),
    '   All tools: grunt.run/harnesses',
    '   Progress:  npx usegrunt status',
    '   Dashboard: npx usegrunt dashboard'
  ]);
});

it('prints no launch line for a harness whose connection failed', async () => {
  const stub = actions(['kilo', 'zro']);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  await wizard(undefined, { ...stub, chooseHarness: async () => HARNESSES[0], connectHarness: vi.fn(async () => { throw new Error('check failed'); }) });
  const lines = log.mock.calls.map(call => String(call[0]));
  expect(lines.some(line => line.trimStart().startsWith('Pi:'))).toBe(false);
  expect(lines).toContain('└  Ready! Use Grunt with any coding tool:');
  expect(lines).toContain('   All tools: grunt.run/harnesses');
});

it('keeps a ready route when Squire bootstrap fails before the background handoff', async () => {
  const stub = actions(['kilo', 'zro']);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  stub.connectSquire.mockRejectedValue(new Error('Squire broker unavailable'));
  await expect(wizard(undefined, { ...stub, chooseHarness: async () => undefined })).resolves.toBeUndefined();
  expect(stub.connectSquire).toHaveBeenCalledOnce();
  expect(stub.resumeBackground).toHaveBeenCalledOnce();
  expect(log.mock.calls.map(call => call[0])).toContain('│  ✗ Trusty Squire sign-in failed');
  expect(log.mock.calls.map(call => call[0])).toContain('│    the browser service could not be reached');
  expect(log.mock.calls.map(call => call[0])).toContain('└  Ready! Use Grunt with any coding tool:');
});

it('starts the missing broker and opens Google sign-in from the wizard', async () => {
  vi.stubEnv('GRUNT_SETUP_NO_HUMAN', undefined);
  const stub = actions(['kilo', 'zro']);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const { BrowserSquire } = await import('./setup.js');
  const connect = vi.fn(async options => {
    options.onBrokerStart?.();
    await options.onSignInOpen?.({ browserLocation: { kind: 'virtual', url: 'https://example.invalid/browser' } });
    return { state: 'installed' as const, openSession: vi.fn() };
  });
  await wizard(undefined, { ...stub, chooseHarness: async () => HARNESSES[0], connectSquire,
    createSquire: (onSignInOpen, onBrokerStart) => new BrowserSquire({ directory, onSignInOpen, onBrokerStart, signupRuntime: { connect } }) });
  expect(connect).toHaveBeenCalledOnce();
  const output = write.mock.calls.map(([value]) => String(value)).join('');
  expect(output).toContain('Starting Trusty Squire browser service');
  expect(output).toContain('Trusty Squire (trustysquire.ai)');
  expect(output).toContain('\n\nhttps://example.invalid/browser\n\n');
  expect(output).not.toContain('Trusty Squire sign-in code');
  expect(output).not.toContain('DEMO-2345');
  expect(log.mock.calls.map(call => call[0])).toContain('│  ✓ Signed in — 1 more provider in background');
  expect(stub.resumeBackground).toHaveBeenCalledOnce();
});


it('shows providers progressively as they start without dumping untouched waiting rows', async () => {
  vi.stubEnv('GRUNT_SETUP_NO_ANONYMOUS', '1');
  const { BrowserSquire } = await import('./setup.js');
  let output = '';
  vi.spyOn(process.stdout, 'write').mockImplementation(chunk => { output += String(chunk); return true; });
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const squire = new BrowserSquire();
  const stub = actions(['kilo', 'pollinations', 'zro']);
  const first = deferred(), release = deferred();
  let kiloRuns = 0;
  stub.setupFallbacks.mockImplementation(async options => {
    const id = options.adapters![0]!;
    options.onStarted?.(id);
    if (id === 'kilo' && ++kiloRuns === 1) {
      first.resolve();
      await release.promise;
      await options.onAttemptResult?.({ id, status: 'owner_action', stage: 'acquire', reused: false, reason: 'needs human verification' });
      return { unavailable: [id] };
    }
    await options.onAttemptResult?.({ id, status: 'opened', stage: 'commit', reused: false });
    return { unavailable: [] };
  });
  const running = wizard(undefined, {
    ...stub, chooseHarness: async () => HARNESSES[0], createSquire: () => squire,
  });
  await first.promise;
  try {
    // Only kilo has started; untouched providers are not dumped as waiting.
    expect(stub.setupFallbacks.mock.calls.map(([options]) => options.adapters)).toEqual([['kilo']]);
    expect(output).not.toMatch(/pollinations|zro/);
  } finally { release.resolve(); await running; }
  // A signup that needs the person is skipped, never retried for a hand-off.
  expect(kiloRuns).toBe(1);
  // Untouched zro never clutters the table; it is reported in the background handoff count.
  expect(output).toMatch(/kilo\s+skipped \(needs human verification\)/);
  expect(output).toMatch(/pollinations\s+✓ ready/);
  expect(output).not.toContain('zro');
  expect(log.mock.calls.map(call => String(call[0]))).toContain('│  ✓ Signed in — 1 more provider in background');
  expect(log.mock.calls.map(call => String(call[0]))).toContain('└  Ready! Use Grunt with any coding tool:');
  expect(stub.resumeBackground).toHaveBeenCalledOnce();
});


it('checks anonymous OpenCode before any signup, so its row shows the state its free-model check found', async () => {
  vi.stubEnv('PATH', '');
  const { BrowserSquire } = await import('./setup.js');
  let output = '';
  vi.spyOn(process.stdout, 'write').mockImplementation(chunk => { output += String(chunk); return true; });
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const squire = new BrowserSquire();
  // The registry lists BeatAPI before OpenCode, as the owner's run did.
  const stub = actions(['kilo', 'beatapi', 'opencode']);
  const order: string[] = [];
  stub.connectSquire.mockImplementation(async () => { order.push('squire'); });
  stub.resumeBackground.mockImplementation(async () => { order.push('background'); });
  stub.checkFallbackServices.mockImplementation(async (failed, _port, _notify, ids) => { if (ids![0] === 'kilo') failed.push('kilo'); });
  stub.setupFallbacks.mockImplementation(async options => {
    const id = options.adapters![0]!;
    order.push(id);
    await options.onAttemptResult?.({ id, status: 'opened', stage: 'commit', reused: false });
    return { unavailable: [] };
  });
  await wizard(undefined, { ...stub, chooseHarness: async () => HARNESSES[0], createSquire: () => squire });
  expect(stub.setupFallbacks.mock.calls.map(call => call[0].adapters)).toEqual([['opencode']]);
  expect(output).toMatch(/opencode\s+✓ ready/);
  expect(output).not.toContain('beatapi');
  expect(log.mock.calls.map(call => String(call[0]))).toContain('│  ✓ Signed in — 2 more providers in background');
  expect(log.mock.calls.map(call => String(call[0]))).toContain('└  Ready! Use Grunt with any coding tool:');
  expect(stub.resumeBackground).toHaveBeenCalledOnce();
  expect(order).toEqual(['opencode', 'squire', 'background']);
});
