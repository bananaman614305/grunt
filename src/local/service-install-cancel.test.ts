import { EventEmitter } from 'node:events';
import { chmod, mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type * as ChildProcess from 'node:child_process';
import type * as FileSystem from 'node:fs/promises';
import type * as OperatingSystem from 'node:os';

const fixture = vi.hoisted(() => ({
  spawn: vi.fn(), execFile: vi.fn(), copy: vi.fn(), serve: vi.fn(),
  serviceEnvironment: '',
  abortAt: undefined as string | undefined, controller: undefined as AbortController | undefined
}));
vi.mock('node:child_process', async original => ({ ...await original<typeof ChildProcess>(), spawn: fixture.spawn,
  execFile: Object.assign(fixture.execFile, { [Symbol.for('nodejs.util.promisify.custom')]: fixture.execFile }) }));
vi.mock('node:fs/promises', async original => ({ ...await original<typeof FileSystem>(), copyFile: fixture.copy }));
vi.mock('node:os', async original => {
  const actual = await original<typeof OperatingSystem>();
  return { ...actual, homedir: () => process.env.GRUNT_TEST_INSTALL_HOME || actual.homedir() };
});
vi.mock('./squire-client-path.js', () => ({ saveSquireClientPath: vi.fn(async () => {}) }));
vi.mock('@hono/node-server', () => ({ serve: fixture.serve }));

import { bundledRegistry } from '../registry.js';
import { checkFallbackServices, checkService, serviceSources, installedSources, installService, preflight, resumeBackground, wizard } from './wizard.js';
import { AUTOMATIC_POOL_FILE, automaticPoolSelection, writeAutomaticPool } from './automatic-pool.js';
import { DailyMaintenance } from './maintenance.js';
import { AntseedVikey } from './antseed-vikey.js';
import { recordDataSharingConsent } from './data-sharing.js';
import { installedPort } from './daemon-client.js';
import { start } from './main.js';
import { readKiloRoute } from './setup-session.js';
import { serviceEnvironment } from './service-helpers.js';

let directory: string;
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
beforeEach(async () => {
  vi.clearAllMocks(); fixture.abortAt = undefined;
  vi.stubGlobal('fetch', vi.fn(async () => new Response('ok')));
  fixture.serviceEnvironment = '';
  fixture.copy.mockImplementation(async (source: string, destination: string) => writeFile(destination, basename(source)));
  fixture.execFile.mockImplementation(async (_binary: string, args: string[]) => ({
    stdout: args.includes('EnvironmentFiles') || args.includes('UnsetEnvironment') ? '' : fixture.serviceEnvironment,
    stderr: ''
  }));
  fixture.controller = new AbortController();
  directory = await mkdtemp(join(tmpdir(), 'grunt-install-cancel-'));
  vi.stubEnv('GRUNT_CONFIG_DIR', join(directory, 'grunt'));
  vi.stubEnv('XDG_CONFIG_HOME', join(directory, 'xdg'));
  vi.stubEnv('GRUNT_TEST_INSTALL_HOME', join(directory, 'home'));
  vi.stubEnv('GRUNT_PORT', '18792');
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
  await mkdir(join(directory, 'grunt'), { mode: 0o700 });
  await writeFile(join(directory, 'grunt', 'installed-sources.json'), '["opencode"]', { mode: 0o600 });
  fixture.spawn.mockImplementation((binary: string, args: string[], options: { signal?: AbortSignal }) => {
    const child = new EventEmitter();
    options.signal?.addEventListener('abort', () => child.emit('error', new Error('Owned install cancelled')), { once: true });
    queueMicrotask(() => {
      if (args.includes(fixture.abortAt ?? 'unmatched')) fixture.controller!.abort(new Error('Setup ownership lost'));
      else child.emit('exit', 0);
    });
    return child;
  });
});
afterEach(async () => {
  Object.defineProperty(process, 'platform', platform);
  vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks();
  await rm(directory, { recursive: true, force: true });
});

it('does not start an already-cancelled runtime installation', async () => {
  fixture.controller!.abort();
  await expect(installService(['kilo'], { signal: fixture.controller!.signal })).rejects.toThrow();
  expect(fixture.copy).not.toHaveBeenCalled(); expect(fixture.spawn).not.toHaveBeenCalled();
  expect(await readFile(join(directory, 'grunt', 'installed-sources.json'), 'utf8')).toBe('["opencode"]');
});

it('cancels a held daemon copy before publishing files or changing the service', async () => {
  const config = join(directory, 'grunt');
  const unit = join(directory, 'xdg', 'systemd', 'user', 'grunt.service');
  const original = `[Service]\nExecStart="${process.execPath}" "${join(config, 'runtime/dist/local/main.js')}"\n`;
  await mkdir(join(directory, 'xdg', 'systemd', 'user'), { recursive: true });
  await writeFile(unit, original, { mode: 0o600 });
  fixture.serviceEnvironment = `GRUNT_CONFIG_DIR=${config} GRUNT_PORT=18792`;
  const before = await stat(unit);
  let finishCopy!: () => void;
  fixture.copy.mockImplementationOnce(async (source: string, destination: string) => {
    await new Promise<void>(resolve => { finishCopy = resolve; });
    await writeFile(destination, basename(source));
  });
  const pending = installService(['kilo'], { signal: fixture.controller!.signal });
  const rejected = expect(pending).rejects.toThrow();
  await vi.waitFor(() => expect(finishCopy).toBeDefined());
  fixture.controller!.abort(new Error('Setup ownership lost'));
  finishCopy();
  await rejected;
  expect(fixture.spawn).not.toHaveBeenCalled();
  await expect(readFile(join(directory, 'grunt/runtime/daemon.mjs'))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(unit, 'utf8')).toBe(original);
  expect((await stat(unit)).mtimeMs).toBe(before.mtimeMs);
  expect(await readFile(join(directory, 'grunt', 'installed-sources.json'), 'utf8')).toBe('["opencode"]');
  await expect(readFile(join(directory, 'grunt', 'installed-port.json'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
});

it('propagates ownership cancellation to systemd and does not continue with enable/restart/persistence', async () => {
  fixture.abortAt = 'daemon-reload';
  await expect(installService(['kilo'], { signal: fixture.controller!.signal })).rejects.toThrow();
  expect(fixture.spawn.mock.calls.map(([binary, args]) => [binary, args])).toEqual([['systemctl', ['--user', 'daemon-reload']]]);
  expect(await readFile(join(directory, 'grunt', 'installed-sources.json'), 'utf8')).toBe('["opencode"]');
});

it('does not swallow cancellation of launchctl bootout and bootstrap an obsolete installation', async () => {
  Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
  fixture.abortAt = 'bootout';
  await expect(installService(['kilo'], { signal: fixture.controller!.signal })).rejects.toThrow();
  expect(fixture.spawn.mock.calls.map(([binary]) => binary)).toEqual(['launchctl']);
  expect(fixture.spawn.mock.calls[0]![1][0]).toBe('bootout');
  expect(await readFile(join(directory, 'grunt', 'installed-sources.json'), 'utf8')).toBe('["opencode"]');
});

it('publishes a successful installation with the same owner signal on every child command', async () => {
  await installService(['kilo'], { signal: fixture.controller!.signal });
  expect(fixture.spawn.mock.calls.map(([binary]) => binary)).toEqual(['systemctl', 'systemctl', 'loginctl', 'systemctl']);
  for (const [, , options] of fixture.spawn.mock.calls) expect(options.signal).toBe(fixture.controller!.signal);
  expect(fixture.spawn.mock.calls.at(-1)![1]).toEqual(['--user', 'restart', 'grunt.service']);
  expect(await readFile(join(directory, 'grunt', 'installed-sources.json'), 'utf8')).toBe('["kilo"]');
  expect(JSON.parse(await readFile(join(directory, 'grunt', 'installed-port.json'), 'utf8'))).toBe(18792);
  expect((await stat(join(directory, 'grunt', 'installed-port.json'))).mode & 0o777).toBe(0o600);
});

it('keeps the service installed and explains lingering when the user may not enable it', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  fixture.spawn.mockImplementation((binary: string) => {
    const child = new EventEmitter();
    queueMicrotask(() => child.emit('exit', binary === 'loginctl' ? 1 : 0));
    return child;
  });
  await installService(['kilo']);
  expect(fixture.spawn.mock.calls.at(-1)![1]).toEqual(['--user', 'restart', 'grunt.service']);
  expect(log).toHaveBeenCalledWith(expect.stringContaining('loginctl enable-linger'));
});

it('stops before restarting when setup ownership is lost while enabling lingering', async () => {
  fixture.abortAt = 'enable-linger';
  await expect(installService(['kilo'], { signal: fixture.controller!.signal })).rejects.toThrow();
  expect(fixture.spawn.mock.calls.map(([, args]) => args)).not.toContainEqual(['--user', 'restart', 'grunt.service']);
});

it('atomically replaces a stale port hint without following its symlink or changing the unrelated target', async () => {
  const hint = join(directory, 'grunt', 'installed-port.json'), unrelated = join(directory, 'unrelated-file');
  await writeFile(unrelated, 'preserve this file', { mode: 0o600 });
  await symlink(unrelated, hint);
  await installService(['kilo']);
  expect(await readFile(unrelated, 'utf8')).toBe('preserve this file');
  expect(JSON.parse(await readFile(hint, 'utf8'))).toBe(18792);
  expect((await stat(hint)).mode & 0o777).toBe(0o600);
});

it('keeps the no-options installation API compatible', async () => {
  await installService(['kilo']);
  expect(fixture.spawn.mock.calls.at(-1)![1]).toEqual(['--user', 'restart', 'grunt.service']);
  for (const [, , options] of fixture.spawn.mock.calls) expect(options.signal).toBeUndefined();
});

it('copies just the daemon and registry and points the new systemd unit at the bundle', async () => {
  await installService(['kilo']);
  const unit = await readFile(join(directory, 'xdg/systemd/user/grunt.service'), 'utf8');
  expect(unit).toContain('GRUNT_CONFIG_DIR='); expect(unit).toContain('GRUNT_PORT=18792');
  expect(unit).toContain('GRUNT_SOURCES=kilo');
  expect(unit).toContain(join(directory, 'grunt/runtime/daemon.mjs'));
  expect(await readFile(join(directory, 'grunt/runtime/daemon.mjs'), 'utf8')).toBe('daemon.mjs');
  expect(await readFile(join(directory, 'grunt/runtime/registry/adapters.json'), 'utf8')).toBe('adapters.json');
  await expect(stat(join(directory, 'grunt/runtime/package.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(stat(join(directory, 'grunt/runtime/node_modules'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('checks the buyer catalog at startup for a published fixed-model Antseed offer', async () => {
  vi.spyOn(DailyMaintenance.prototype, 'start').mockResolvedValue(undefined);
  const config = join(directory, 'grunt'), id = 'antseed-vikey';
  const registry = { ...bundledRegistry, published: new Date(Date.parse(bundledRegistry.published) + 60000).toISOString(),
    adapters: [{ id, kind: 'model', modalities: ['text'], install: 'builtin:antseed-vikey', model: 'deepseek/deepseek-v4.1-flash-free' }],
    retired: bundledRegistry.retired?.filter(route => route !== id) };
  await writeFile(join(config, 'registry.json'), JSON.stringify({ registry }), { mode: 0o600 });
  const { readEffectiveRegistry } = await import('./registry.js');
  expect(readEffectiveRegistry(config).adapters.some(adapter => adapter.id === id)).toBe(true);
  fixture.serve.mockReturnValue({ close: vi.fn() });
  const fetcher = vi.fn(async () => Response.json({ data: [] }));
  vi.stubGlobal('fetch', fetcher);
  const signals = ['SIGINT', 'SIGTERM'] as const;
  const listeners = signals.map(signal => process.listenerCount(signal));
  const running = start({ GRUNT_CONFIG_DIR: config, GRUNT_SOURCES: id, GRUNT_BACKGROUND_ACCOUNT_ACQUISITION: '0' });
  try {
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledWith('http://127.0.0.1:8381/v1/models', expect.anything()));
  } finally {
    await running.close();
    for (const [index, signal] of signals.entries()) process.removeListener(signal, process.listeners(signal)[listeners[index]!] as () => void);
  }
});

it('adds a provider to the running daemon with the same unit and runtime', async () => {
  const config = join(directory, 'grunt'), unit = join(directory, 'xdg/systemd/user/grunt.service');
  await installService(['opencode']);
  const original = await readFile(unit, 'utf8');
  const before = await stat(unit);
  const runtime = await stat(join(config, 'runtime/daemon.mjs'));
  fixture.spawn.mockClear(); fixture.copy.mockClear();
  fixture.execFile.mockImplementation(async (_binary: string, args: string[]) => ({
    stdout: args.includes('ActiveState') ? 'active'
      : args.includes('EnvironmentFiles') || args.includes('UnsetEnvironment') ? ''
      : `GRUNT_CONFIG_DIR=${config} GRUNT_PORT=18792 GRUNT_SOURCES=opencode`,
    stderr: ''
  }));
  fixture.serve.mockReturnValue({ close: vi.fn() });
  vi.spyOn(AntseedVikey.prototype, 'available').mockResolvedValue(true);
  const completion = vi.spyOn(AntseedVikey.prototype, 'complete').mockResolvedValue({ text: 'Provider ready' });
  const base = 'http://127.0.0.1:18792';
  vi.stubGlobal('fetch', (input: string | URL, init?: RequestInit) => String(input).startsWith(`${base}/`)
    ? dispatch(new Request(input, init)) : Promise.resolve(new Response(null, { status: 304 })));
  const signals = ['SIGINT', 'SIGTERM'] as const;
  const listeners = signals.map(signal => process.listenerCount(signal));
  const running = start({ GRUNT_CONFIG_DIR: config, GRUNT_PORT: '18792', GRUNT_DAEMON: '1', GRUNT_SOURCES: 'opencode', GRUNT_BACKGROUND_ACCOUNT_ACQUISITION: '0' });
  const dispatch: (request: Request) => Promise<Response> = fixture.serve.mock.calls[0]![0].fetch;
  const sources = async () => (await (await dispatch(new Request(`${base}/v1/status`))).json()).sources as { id: string }[];
  try {
    expect((await sources()).some(source => source.id === 'antseed-vikey')).toBe(false);
    await wizard('antseed-vikey', {
      preflight, installedSources, installService, resumeBackground, checkService, chooseHarness: async () => undefined, checkFallbackServices,
      connectSquire: async () => {}, setupFallbacks: async () => ({ unavailable: [] }),
      setup: async () => { await recordDataSharingConsent(config, ['antseed-vikey']); return {}; },
      approveDataSharing: async () => ({ approved: ['antseed-vikey'], skipped: [] })
    });
    expect((await sources()).some(source => source.id === 'antseed-vikey')).toBe(true);
    expect(completion).toHaveBeenCalledOnce();
    expect(completion.mock.calls[0]![0]).toMatchObject({ model: 'antseed-vikey', tools: [] });
    expect(fixture.spawn.mock.calls.map(([, args]) => args)).toEqual([['--user', 'show-environment']]);
    expect(fixture.copy).not.toHaveBeenCalled();
    expect(await readFile(unit, 'utf8')).toBe(original);
    expect((await stat(unit)).ino).toBe(before.ino);
    expect((await stat(join(config, 'runtime/daemon.mjs'))).ino).toBe(runtime.ino);
  } finally {
    await running.close();
    for (const [index, signal] of signals.entries()) process.removeListener(signal, process.listeners(signal)[listeners[index]!] as () => void);
  }
});

it('moves the installed grunt unit to the bundle and keeps its custom drop-in and port', async () => {
  const units = join(directory, 'xdg/systemd/user'), unit = join(units, 'grunt.service'), dropIn = join(units, 'grunt.service.d/custom.conf');
  const entry = join(directory, 'grunt/runtime/dist/local/main.js');
  const original = `[Service]\nExecStart="${process.execPath}" "${entry}"\nEnvironment="GRUNT_CONFIG_DIR=${join(directory, 'grunt')}"\nEnvironment="GRUNT_PORT=8788"\n`;
  const custom = '[Service]\nEnvironment="GRUNT_PORT=8792"\nEnvironment="GRUNT_OPENCODE_URL=http://127.0.0.1:3301/v1"\n';
  await mkdir(join(units, 'grunt.service.d'), { recursive: true });
  await writeFile(unit, original, { mode: 0o600 }); await writeFile(dropIn, custom, { mode: 0o600 });
  fixture.serviceEnvironment = `GRUNT_CONFIG_DIR=${join(directory, 'grunt')} GRUNT_PORT=8792 GRUNT_SOURCES=opencode,kilo GRUNT_OPENCODE_URL=http://127.0.0.1:3301/v1`;
  await installService(['kilo', 'antseed-vikey']);
  const current = await readFile(join(units, 'grunt.service'), 'utf8');
  expect(await readFile(join(units, 'grunt.service.d/custom.conf'), 'utf8')).toBe(custom);
  expect(current).toBe(original.replace(entry, join(directory, 'grunt/runtime/daemon.mjs')));
  expect(fixture.spawn.mock.calls.map(([, args]) => args)).toContainEqual(['--user', 'restart', 'grunt.service']);
  expect(JSON.parse(await readFile(join(directory, 'grunt/installed-port.json'), 'utf8'))).toBe(8792);
  // The owned service file can keep its old source environment while setup
  // enrolls newly curated sources through a private, matching selection anchor.
  expect(automaticPoolSelection(join(directory, 'grunt'), ['opencode', 'kilo'], ['opencode', 'kilo', 'reflection-beam'], true).sources).toEqual(['opencode', 'kilo', 'antseed-vikey', 'reflection-beam']);
  expect(automaticPoolSelection(join(directory, 'grunt'), ['kilo'], ['opencode', 'kilo', 'reflection-beam'], true).sources).toEqual(['kilo']);
  expect(JSON.parse(await readFile(join(directory, 'grunt/installed-sources.json'), 'utf8'))).toEqual(['kilo', 'antseed-vikey']);
});

it('writes a primary Grunt launch agent for a fresh macOS installation', async () => {
  Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
  await installService(['kilo']);
  const plist = await readFile(join(directory, 'home/Library/LaunchAgents/ai.grunt.service.plist'), 'utf8');
  expect(plist).toContain('<string>ai.grunt.service</string>'); expect(plist).toContain('<key>GRUNT_CONFIG_DIR</key>');
  expect(plist).toContain('<key>GRUNT_PORT</key>');
  expect(fixture.spawn.mock.calls.at(-1)![1]).toEqual(['bootstrap', `gui/${process.getuid!()}`, join(directory, 'home/Library/LaunchAgents/ai.grunt.service.plist')]);
});

it('preflights Windows through Task Scheduler without npm or tar', async () => {
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  const run = vi.fn(async () => {});
  await preflight(run);
  expect(run.mock.calls).toEqual([['schtasks.exe', ['/query']]]);
});

function mockWindowsTask(config: string, callbacks: { onEnd?: () => Promise<void>; onRun?: () => Promise<void> } = {}) {
  let definition = '', state = 0;
  fixture.execFile.mockImplementation(async (binary: string, args: string[]) => {
    if (binary === 'whoami.exe') return { stdout: '"LOCAL\\jellybean","S-1-5-21-123-456-789-1000"\r\n' };
    if (binary === 'powershell.exe') {
      return { stdout: state ? JSON.stringify({ state, node: process.execPath, args: `"${join(config, 'runtime/launch.mjs')}"`, limited: true }) : '' };
    }
    expect(binary).toBe('schtasks.exe');
    if (args[0] === '/create') {
      definition = await readFile(args[args.indexOf('/xml') + 1]!, 'utf16le');
      state = 3;
    }
    if (args[0] === '/end') { state = 3; await callbacks.onEnd?.(); }
    if (args[0] === '/run') { await callbacks.onRun?.(); state = 4; }
    if (args[0] === '/delete') state = 0;
    return { stdout: '' };
  });
  return { definition: () => definition, state: () => state };
}

it('registers a limited Windows logon task and leaves it running with the saved environment on rerun', async () => {
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  const config = join(directory, 'Grunt & local state');
  vi.stubEnv('GRUNT_CONFIG_DIR', config);
  await mkdir(config, { mode: 0o700 });
  await writeFile(join(config, 'opencode-free.json'), '{}', { mode: 0o600 });
  const task = mockWindowsTask(config);
  await installService(['kilo']);
  const path = join(config, 'runtime/launch.mjs');
  const launcher = await readFile(path, 'utf8');
  const definition = task.definition();
  expect(definition).toContain('<LogonTrigger><UserId>S-1-5-21-123-456-789-1000</UserId>');
  expect(definition).toContain('<LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel>');
  expect(definition).toContain('<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>');
  expect(definition).toContain(`<Command>${process.execPath}</Command>`);
  expect(definition).toContain(`<Arguments>&quot;${path.replace('&', '&amp;')}&quot;</Arguments>`);
  expect(launcher).toContain('import("./daemon.mjs")');
  const env = JSON.parse(launcher.split('\n')[0]!.slice('const environment = '.length, -1));
  expect(env).toMatchObject({ GRUNT_DAEMON: '1', GRUNT_SOURCES: 'kilo', GRUNT_PORT: '18792', GRUNT_CONFIG_DIR: config, OPENCODE_CONFIG: join(config, 'opencode-free.json') });
  vi.stubEnv('GRUNT_PORT', '18793');
  await installService(['kilo', 'opencode']);
  expect(await readFile(path, 'utf8')).toBe(launcher);
  const commands = fixture.execFile.mock.calls.filter(([binary]) => binary === 'schtasks.exe').map(([, args]) => args[0]);
  expect(commands).toEqual(['/create', '/run']);
  expect(fixture.spawn).not.toHaveBeenCalled();
  await chmod(join(config, 'installed-port.json'), 0o644);
  expect(await installedPort({ GRUNT_CONFIG_DIR: config })).toBe(18792);
  await expect(stat(join(config, 'runtime/package.json'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it.each(['failed start', 'failed readiness', 'cancellation after stop'])('restores the running Windows daemon after %s', async failure => {
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  const config = join(directory, 'grunt'), runtime = join(config, 'runtime');
  const daemon = join(runtime, 'daemon.mjs'), registry = join(runtime, 'registry/adapters.json');
  const launcher = join(runtime, 'launch.mjs'), pool = join(config, AUTOMATIC_POOL_FILE);
  const signal = fixture.controller!.signal;
  let replacing = false, attempts = 0, stops = 0;
  const task = mockWindowsTask(config, {
    onEnd: async () => {
      if (stops++ !== 0) return;
      expect(await readFile(daemon, 'utf8')).toBe('previous daemon');
      expect(await readFile(registry, 'utf8')).toBe('previous registry');
      if (failure === 'cancellation after stop') fixture.controller!.abort(new Error('Setup cancelled after stopping'));
    },
    onRun: async () => {
      if (!replacing) return;
      if (++attempts === 1 && failure !== 'cancellation after stop') {
        expect(await readFile(daemon, 'utf8')).toBe('daemon.mjs');
        expect(await readFile(registry, 'utf8')).toBe('adapters.json');
        if (failure === 'failed start') throw new Error('Replacement task failed to run');
      } else {
        expect(await readFile(daemon, 'utf8')).toBe('previous daemon');
        expect(await readFile(registry, 'utf8')).toBe('previous registry');
      }
    },
  });
  await installService(['kilo']);
  await writeFile(daemon, 'previous daemon');
  await writeFile(registry, 'previous registry');
  const previousLauncher = await readFile(launcher, 'utf8');
  const previousPool = await readFile(pool, 'utf8');
  const previousSources = await readFile(join(config, 'installed-sources.json'), 'utf8');
  fixture.execFile.mockClear();
  replacing = true;
  const oldVersion = () => Response.json({ version: 1, daemon: { version: '0.1.0' } });
  vi.stubGlobal('fetch', vi.fn(async () => oldVersion()));
  if (failure === 'failed readiness') {
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      if (input.includes('/v1/observe')) return oldVersion();
      now += 90000;
      return new Response('not ready', { status: 503 });
    }));
  }
  const expected = {
    'failed start': 'Replacement task failed to run',
    'failed readiness': 'grunt service did not start',
    'cancellation after stop': 'Setup cancelled after stopping',
  };
  await expect(installService(['kilo', 'opencode'], { signal })).rejects.toThrow(expected[failure]);
  const commands = fixture.execFile.mock.calls.filter(([binary]) => binary === 'schtasks.exe').map(([, args]) => args[0]);
  expect(commands).toEqual(failure === 'failed start' ? ['/end', '/run', '/run']
    : failure === 'failed readiness' ? ['/end', '/run', '/end', '/run'] : ['/end', '/run']);
  expect(task.state()).toBe(4);
  expect(await readFile(launcher, 'utf8')).toBe(previousLauncher);
  expect(await readFile(pool, 'utf8')).toBe(previousPool);
  expect(await readFile(join(config, 'installed-sources.json'), 'utf8')).toBe(previousSources);
  expect((await readdir(config)).some(name => name.startsWith('.install-'))).toBe(false);
});

it('derives service sources from the effective registry when installService runs without args and installed-sources.json is missing', async () => {
  await rm(join(directory, 'grunt', 'installed-sources.json'));
  const customRegistry = {
    ...bundledRegistry,
    adapters: bundledRegistry.adapters.filter(adapter => ['zro', 'tokenharbor', 'nous'].includes(adapter.id))
  };
  await installService(undefined, { registry: customRegistry });
  const unit = await readFile(join(directory, 'xdg/systemd/user/grunt.service'), 'utf8');
  expect(unit).toContain('GRUNT_SOURCES=zro,tokenharbor');
  expect(JSON.parse(await readFile(join(directory, 'grunt', 'installed-sources.json'), 'utf8'))).toEqual(['zro', 'tokenharbor']);
});

it('preserves a saved Kilo selection from automatic-pool.json in daemon status when installed-sources.json is missing on add', async () => {
  const config = join(directory, 'grunt');
  await installService(['opencode']);
  await writeAutomaticPool(config, ['opencode'], ['opencode', 'kilo'], bundledRegistry);
  await writeFile(join(config, 'kilo-route.json'), JSON.stringify({ route: 'anonymous' }), { mode: 0o600 });
  await rm(join(config, 'installed-sources.json'));
  fixture.spawn.mockClear(); fixture.copy.mockClear();
  fixture.execFile.mockImplementation(async (_binary: string, args: string[]) => ({
    stdout: args.includes('LoadState') ? 'loaded'
      : args.includes('ActiveState') ? 'active'
      : args.includes('EnvironmentFiles') || args.includes('UnsetEnvironment') ? ''
      : `GRUNT_DAEMON=1 GRUNT_CONFIG_DIR=${config} GRUNT_PORT=18792 GRUNT_SOURCES=opencode`,
    stderr: ''
  }));
  fixture.serve.mockReturnValue({ close: vi.fn() });
  const base = 'http://127.0.0.1:18792';
  let dispatch!: (request: Request) => Promise<Response>;
  vi.stubGlobal('fetch', (input: string | URL, init?: RequestInit) => String(input).startsWith(`${base}/`)
    ? dispatch(new Request(input, init)) : Promise.resolve(new Response(null, { status: 304 })));
  const signals = ['SIGINT', 'SIGTERM'] as const;
  const listeners = signals.map(signal => process.listenerCount(signal));
  const startDaemon = () => {
    const running = start({ GRUNT_CONFIG_DIR: config, GRUNT_PORT: '18792', GRUNT_DAEMON: '1', GRUNT_SOURCES: 'opencode', GRUNT_BACKGROUND_ACCOUNT_ACQUISITION: '0' });
    dispatch = fixture.serve.mock.calls.at(-1)![0].fetch;
    return running;
  };
  const statusIds = async () => ((await (await dispatch(new Request(`${base}/v1/status`))).json()).sources as { id: string }[]).map(source => source.id);
  const first = startDaemon();
  try {
    expect(await statusIds()).toContain('kilo');
    await wizard('zro', {
      preflight, installedSources, installService, resumeBackground, checkService, chooseHarness: async () => undefined,
      checkFallbackServices: async () => {},
      connectSquire: async () => {}, setupFallbacks: async () => ({ unavailable: [] }),
      setup: async () => ({}),
      approveDataSharing: async ({ providers }) => ({ approved: [...providers], skipped: [] })
    });
    expect(JSON.parse(await readFile(join(config, 'installed-sources.json'), 'utf8'))).toEqual(['opencode', 'kilo', 'zro']);
    expect(await readKiloRoute(config)).toBe('anonymous');
    expect(await statusIds()).toEqual(expect.arrayContaining(['opencode', 'kilo', 'zro']));
  } finally {
    await first.close();
  }
  const restarted = startDaemon();
  try {
    expect(await statusIds()).toEqual(expect.arrayContaining(['opencode', 'kilo', 'zro']));
  } finally {
    await restarted.close();
    for (const [index, signal] of signals.entries()) {
      while (process.listenerCount(signal) > listeners[index]!) {
        process.removeListener(signal, process.listeners(signal).at(-1) as () => void);
      }
    }
  }
});

it.each([
  { label: 'mismatched receipt serviceSources', unsetEnv: '', receiptAnchor: ['kilo'] },
  { label: 'UnsetEnvironment=GRUNT_SOURCES', unsetEnv: 'GRUNT_SOURCES', receiptAnchor: ['opencode'] }
])('does not revive providers from a stale automatic-pool receipt ($label)', async ({ unsetEnv, receiptAnchor }) => {
  const config = join(directory, 'grunt');
  await installService(['opencode']);
  await writeAutomaticPool(config, receiptAnchor, [...receiptAnchor, 'antseed-vikey'], bundledRegistry);
  await rm(join(config, 'installed-sources.json'));
  fixture.spawn.mockClear(); fixture.copy.mockClear();
  fixture.execFile.mockImplementation(async (_binary: string, args: string[]) => ({
    stdout: args.includes('LoadState') ? 'loaded'
      : args.includes('ActiveState') ? 'active'
      : args.includes('EnvironmentFiles') ? ''
      : args.includes('UnsetEnvironment') ? unsetEnv
      : `GRUNT_DAEMON=1 GRUNT_CONFIG_DIR=${config} GRUNT_PORT=18792 GRUNT_SOURCES=opencode`,
    stderr: ''
  }));
  fixture.serve.mockReturnValue({ close: vi.fn() });
  const base = 'http://127.0.0.1:18792';
  let dispatch!: (request: Request) => Promise<Response>;
  vi.stubGlobal('fetch', (input: string | URL, init?: RequestInit) => String(input).startsWith(`${base}/`)
    ? dispatch(new Request(input, init)) : Promise.resolve(new Response(null, { status: 304 })));
  const signals = ['SIGINT', 'SIGTERM'] as const;
  const listeners = signals.map(signal => process.listenerCount(signal));
  const startDaemon = () => {
    const env: NodeJS.ProcessEnv = { GRUNT_CONFIG_DIR: config, GRUNT_PORT: '18792', GRUNT_DAEMON: '1', GRUNT_BACKGROUND_ACCOUNT_ACQUISITION: '0' };
    if (!unsetEnv) env.GRUNT_SOURCES = 'opencode';
    const running = start(env);
    dispatch = fixture.serve.mock.calls.at(-1)![0].fetch;
    return running;
  };
  const statusIds = async () => ((await (await dispatch(new Request(`${base}/v1/status`))).json()).sources as { id: string }[]).map(source => source.id);
  const first = startDaemon();
  try {
    await wizard('zro', {
      preflight, installedSources, installService, resumeBackground, checkService, chooseHarness: async () => undefined,
      checkFallbackServices: async () => {},
      connectSquire: async () => {}, setupFallbacks: async () => ({ unavailable: [] }),
      setup: async () => ({}),
      approveDataSharing: async ({ providers }) => ({ approved: [...providers], skipped: [] })
    });
    expect(JSON.parse(await readFile(join(config, 'installed-sources.json'), 'utf8'))).toEqual(['zro']);
    expect(await statusIds()).not.toContain('antseed-vikey');
  } finally {
    await first.close();
  }
  const restarted = startDaemon();
  try {
    const afterRestart = await statusIds();
    expect(afterRestart).toContain('zro');
    expect(afterRestart).not.toContain('antseed-vikey');
  } finally {
    await restarted.close();
    for (const [index, signal] of signals.entries()) {
      while (process.listenerCount(signal) > listeners[index]!) {
        process.removeListener(signal, process.listeners(signal).at(-1) as () => void);
      }
    }
  }
});

it('refuses EnvironmentFiles override without reviving automatic-pool receipts or saving installation state', async () => {
  const config = join(directory, 'grunt');
  await installService(['opencode']);
  await writeAutomaticPool(config, ['opencode'], ['opencode', 'antseed-vikey'], bundledRegistry);
  await rm(join(config, 'installed-sources.json'));
  await rm(join(config, 'installed-port.json'));
  const poolBefore = await readFile(join(config, AUTOMATIC_POOL_FILE), 'utf8');
  fixture.spawn.mockClear(); fixture.copy.mockClear();
  fixture.execFile.mockImplementation(async (_binary: string, args: string[]) => ({
    stdout: args.includes('LoadState') ? 'loaded'
      : args.includes('ActiveState') ? 'active'
      : args.includes('EnvironmentFiles') ? '/etc/grunt.env (ignore_errors=no)'
      : args.includes('UnsetEnvironment') ? ''
      : `GRUNT_DAEMON=1 GRUNT_CONFIG_DIR=${config} GRUNT_PORT=18792 GRUNT_SOURCES=opencode`,
    stderr: ''
  }));
  const fetcher = vi.fn(async () => new Response('ok', { status: 200 }));
  vi.stubGlobal('fetch', fetcher);

  expect(await installedSources()).not.toContain('antseed-vikey');
  await expect(installService(['zro'])).rejects.toThrow('unsupported environment override');
  expect(fetcher).not.toHaveBeenCalled();
  await expect(readFile(join(config, 'installed-sources.json'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(readFile(join(config, 'installed-port.json'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(join(config, AUTOMATIC_POOL_FILE), 'utf8')).toBe(poolBefore);
});

it.each(['explicit', 'saved'] as const)('preserves an %s empty selection without creating an automatic-pool receipt', async mode => {
  const config = join(directory, 'grunt');
  if (mode === 'explicit') {
    await rm(join(config, 'installed-sources.json'));
    await installService([]);
  } else {
    await writeFile(join(config, 'installed-sources.json'), '[]', { mode: 0o600 });
    await installService();
  }
  const unit = await readFile(join(directory, 'xdg/systemd/user/grunt.service'), 'utf8');
  expect(unit).toContain('Environment="GRUNT_SOURCES="');
  await expect(stat(join(config, AUTOMATIC_POOL_FILE))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(JSON.parse(await readFile(join(config, 'installed-sources.json'), 'utf8'))).toEqual([]);

  const unitEnvLines = [...unit.matchAll(/^Environment="(.+)"$/gm)].map(match => match[1]!).join(' ');
  const parsedEnv = serviceEnvironment(unitEnvLines);
  fixture.serve.mockReturnValue({ close: vi.fn() });
  const signals = ['SIGINT', 'SIGTERM'] as const;
  const listeners = signals.map(signal => process.listenerCount(signal));
  const running = start({
    ...parsedEnv,
    GRUNT_REGISTRY_URL: 'http://127.0.0.1:0/registry',
    GRUNT_BACKGROUND_ACCOUNT_ACQUISITION: '0'
  });
  const dispatch: (request: Request) => Promise<Response> = fixture.serve.mock.calls.at(-1)![0].fetch;
  try {
    const response = await dispatch(new Request('http://127.0.0.1:18792/v1/status'));
    const activeIds = ((await response.json()).sources as { id: string; state: string }[])
      .filter(source => source.state !== 'disabled')
      .map(source => source.id);
    expect(activeIds).toEqual([]);
  } finally {
    await running.close();
    for (const [index, signal] of signals.entries()) {
      while (process.listenerCount(signal) > listeners[index]!) {
        process.removeListener(signal, process.listeners(signal).at(-1) as () => void);
      }
    }
  }
});

it('keeps automatic discovery and later local opt-in adds working when no-arg installService starts with an empty registry', async () => {
  const config = join(directory, 'grunt');
  await rm(join(config, 'installed-sources.json'));
  const beatapi = structuredClone(bundledRegistry.adapters.find(adapter => adapter.id === 'beatapi')!);
  const initialRegistry = {
    ...bundledRegistry,
    published: new Date(Date.parse(bundledRegistry.published) + 60_000).toISOString(),
    adapters: [],
    retired: [...new Set([...(bundledRegistry.retired ?? []), 'beatapi'])]
  };
  const restoredRegistry = {
    ...bundledRegistry,
    published: new Date(Date.parse(bundledRegistry.published) + 120_000).toISOString(),
    adapters: [{ ...beatapi, status: 'active' as const }],
    retired: (bundledRegistry.retired ?? []).filter(id => id !== 'beatapi')
  };
  await writeFile(join(config, 'registry.json'), JSON.stringify({ registry: initialRegistry, etag: '"inactive-1"' }), { mode: 0o600 });
  await installService(undefined, { registry: initialRegistry });
  const unit = await readFile(join(directory, 'xdg/systemd/user/grunt.service'), 'utf8');
  expect(unit).toContain('Environment="GRUNT_SOURCES="');
  expect(JSON.parse(await readFile(join(config, AUTOMATIC_POOL_FILE), 'utf8'))).toEqual({
    version: 1, mode: 'automatic', serviceSources: [], selectedSources: []
  });

  const unitEnvLines = [...unit.matchAll(/^Environment="(.+)"$/gm)].map(match => match[1]!).join(' ');
  const parsedEnv = serviceEnvironment(unitEnvLines);
  expect(parsedEnv.GRUNT_SOURCES).toBe('');

  fixture.spawn.mockClear(); fixture.copy.mockClear();
  fixture.execFile.mockImplementation(async (_binary: string, args: string[]) => ({
    stdout: args.includes('LoadState') ? 'loaded'
      : args.includes('ActiveState') ? 'active'
      : args.includes('EnvironmentFiles') || args.includes('UnsetEnvironment') ? ''
      : unitEnvLines,
    stderr: ''
  }));
  fixture.serve.mockReturnValue({ close: vi.fn() });
  const base = 'http://127.0.0.1:18792';
  const registryUrl = 'https://registry.test/v10/registry.json';
  let serveRestored = false;
  let dispatch!: (request: Request) => Promise<Response>;
  vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
    if (String(input).startsWith(`${base}/`)) return dispatch(new Request(input, init));
    if (String(input) === registryUrl) {
      const etag = serveRestored ? '"restored-2"' : '"inactive-1"';
      // A startup refresh of the cached publication must not rewrite it while the fixture publishes the next one.
      if (new Headers(init?.headers).get('If-None-Match') === etag) return new Response(null, { status: 304 });
      return Response.json(serveRestored ? restoredRegistry : initialRegistry, { headers: { etag } });
    }
    return new Response(null, { status: 304 });
  });
  const signals = ['SIGINT', 'SIGTERM'] as const;
  const listeners = signals.map(signal => process.listenerCount(signal));
  const startDaemon = () => {
    const running = start({
      ...parsedEnv,
      GRUNT_REGISTRY_URL: registryUrl,
      GRUNT_BACKGROUND_ACCOUNT_ACQUISITION: '0'
    });
    dispatch = fixture.serve.mock.calls.at(-1)![0].fetch;
    return running;
  };
  const statusIds = async (setupComplete = false) => {
    const response = await dispatch(new Request(`${base}/v1/status`, setupComplete ? { headers: { 'X-Grunt-Setup-Complete': '1' } } : undefined));
    return ((await response.json()).sources as { id: string }[]).map(source => source.id);
  };
  const first = startDaemon();
  try {
    expect(await statusIds()).not.toContain('beatapi');
    serveRestored = true;
    await writeFile(join(config, 'registry.json'), JSON.stringify({ registry: restoredRegistry, etag: '"restored-2"' }), { mode: 0o600 });
    await vi.waitFor(async () => {
      expect(await statusIds(true)).toContain('beatapi');
    }, { timeout: 10_000 });

    // Adding a local-only opt-in provider updates the persisted automatic-pool receipt
    // and appears immediately in daemon status before restart.
    await wizard('antseed-vikey', {
      preflight, installedSources, installService, resumeBackground, checkService, chooseHarness: async () => undefined,
      checkFallbackServices: async () => {},
      loadRegistry: async () => ({ registry: restoredRegistry, origin: 'remote' as const }),
      connectSquire: async () => {}, setupFallbacks: async () => ({ unavailable: [] }),
      setup: async () => { await recordDataSharingConsent(config, ['antseed-vikey']); return {}; },
      approveDataSharing: async ({ providers }) => ({ approved: [...providers], skipped: [] })
    });
    expect(await statusIds()).toEqual(expect.arrayContaining(['beatapi', 'antseed-vikey']));
  } finally {
    await first.close();
  }
  const restarted = startDaemon();
  try {
    expect(await statusIds()).toEqual(expect.arrayContaining(['beatapi', 'antseed-vikey']));
  } finally {
    await restarted.close();
    for (const [index, signal] of signals.entries()) {
      while (process.listenerCount(signal) > listeners[index]!) {
        process.removeListener(signal, process.listeners(signal).at(-1) as () => void);
      }
    }
  }
});

it.each([
  { label: 'nonempty serviceSources', serviceSources: ['opencode'] },
  { label: 'empty serviceSources', serviceSources: [] as string[] }
])('updates an existing automatic-pool receipt when installService([]) clears a previous opt-in ($label)', async ({ serviceSources }) => {
  const config = join(directory, 'grunt');
  const initialRegistry = serviceSources.length
    ? bundledRegistry
    : { ...bundledRegistry, adapters: [], retired: [...new Set([...(bundledRegistry.retired ?? []), 'beatapi'])] };
  if (serviceSources.length) {
    await installService(serviceSources);
  } else {
    await rm(join(config, 'installed-sources.json'));
    await installService(undefined, { registry: initialRegistry });
  }
  await writeAutomaticPool(config, serviceSources, [...serviceSources, 'antseed-vikey'], bundledRegistry);
  const unit = await readFile(join(directory, 'xdg/systemd/user/grunt.service'), 'utf8');
  const unitEnvLines = [...unit.matchAll(/^Environment="(.+)"$/gm)].map(match => match[1]!).join(' ');
  const parsedEnv = serviceEnvironment(unitEnvLines);

  fixture.spawn.mockClear(); fixture.copy.mockClear();
  fixture.execFile.mockImplementation(async (_binary: string, args: string[]) => ({
    stdout: args.includes('LoadState') ? 'loaded'
      : args.includes('ActiveState') ? 'active'
      : args.includes('EnvironmentFiles') || args.includes('UnsetEnvironment') ? ''
      : unitEnvLines,
    stderr: ''
  }));

  await installService([]);
  expect(JSON.parse(await readFile(join(config, 'installed-sources.json'), 'utf8'))).toEqual([]);
  expect(JSON.parse(await readFile(join(config, AUTOMATIC_POOL_FILE), 'utf8'))).toEqual({
    version: 1, mode: 'automatic', serviceSources, selectedSources: []
  });

  fixture.serve.mockReturnValue({ close: vi.fn() });
  const signals = ['SIGINT', 'SIGTERM'] as const;
  const listeners = signals.map(signal => process.listenerCount(signal));
  const restarted = start({
    ...parsedEnv,
    GRUNT_REGISTRY_URL: 'http://127.0.0.1:0/registry',
    GRUNT_BACKGROUND_ACCOUNT_ACQUISITION: '0'
  });
  const dispatch: (request: Request) => Promise<Response> = fixture.serve.mock.calls.at(-1)![0].fetch;
  try {
    const response = await dispatch(new Request('http://127.0.0.1:18792/v1/status'));
    const ids = ((await response.json()).sources as { id: string }[]).map(source => source.id);
    expect(ids).not.toContain('antseed-vikey');
  } finally {
    await restarted.close();
    for (const [index, signal] of signals.entries()) {
      while (process.listenerCount(signal) > listeners[index]!) {
        process.removeListener(signal, process.listeners(signal).at(-1) as () => void);
      }
    }
  }
});

it('keeps a manually empty service without an automatic-pool receipt empty on no-argument reinstall when manifest is missing', async () => {
  const config = join(directory, 'grunt');
  await rm(join(config, 'installed-sources.json'));
  await installService([]);
  await expect(stat(join(config, AUTOMATIC_POOL_FILE))).rejects.toMatchObject({ code: 'ENOENT' });

  const unit = await readFile(join(directory, 'xdg/systemd/user/grunt.service'), 'utf8');
  const unitEnvLines = [...unit.matchAll(/^Environment="(.+)"$/gm)].map(match => match[1]!).join(' ');
  const parsedEnv = serviceEnvironment(unitEnvLines);
  await rm(join(config, 'installed-sources.json'));

  fixture.spawn.mockClear(); fixture.copy.mockClear();
  fixture.execFile.mockImplementation(async (_binary: string, args: string[]) => ({
    stdout: args.includes('LoadState') ? 'loaded'
      : args.includes('ActiveState') ? 'active'
      : args.includes('EnvironmentFiles') || args.includes('UnsetEnvironment') ? ''
      : unitEnvLines,
    stderr: ''
  }));

  await installService();
  await expect(stat(join(config, AUTOMATIC_POOL_FILE))).rejects.toMatchObject({ code: 'ENOENT' });

  fixture.serve.mockReturnValue({ close: vi.fn() });
  const signals = ['SIGINT', 'SIGTERM'] as const;
  const listeners = signals.map(signal => process.listenerCount(signal));
  const running = start({
    ...parsedEnv,
    GRUNT_REGISTRY_URL: 'http://127.0.0.1:0/registry',
    GRUNT_BACKGROUND_ACCOUNT_ACQUISITION: '0'
  });
  const dispatch: (request: Request) => Promise<Response> = fixture.serve.mock.calls.at(-1)![0].fetch;
  try {
    const response = await dispatch(new Request('http://127.0.0.1:18792/v1/status'));
    const activeIds = ((await response.json()).sources as { id: string; state: string }[])
      .filter(source => source.state !== 'disabled')
      .map(source => source.id);
    expect(activeIds).toEqual([]);
  } finally {
    await running.close();
    for (const [index, signal] of signals.entries()) {
      while (process.listenerCount(signal) > listeners[index]!) {
        process.removeListener(signal, process.listeners(signal).at(-1) as () => void);
      }
    }
  }
});

it.each([['EnvironmentFiles', '/etc/grunt.env'], ['UnsetEnvironment', 'GRUNT_SOURCES']])(
  'ignores a service source selection overridden by %s', async (property, value) => {
    fixture.execFile.mockImplementation(async (_binary: string, args: string[]) => ({
      stdout: args.includes('Environment') ? 'GRUNT_SOURCES=kilo' : args.includes(property) ? value : '', stderr: ''
    }));
    await expect(serviceSources()).resolves.toBeUndefined();
  }
);
