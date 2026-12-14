import { admitListed } from './fixtures/admitted-models.js';
import { withEnding } from './source-contract.js';
import { legacyKiloRegistry } from './fixtures/kilo-registry.js';
import { historicalAdapter } from './fixtures/declarative-transport.js';
import * as childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { stripVTControlCharacters } from 'node:util';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as Prompts from '@clack/prompts';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BrowserSquire } from './setup.js';
import { SetupTable } from './setup-table.js';
import type { setupFallbacks } from './fallback-setup.js';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { chooseSetupHarness, connectSquire, formatEmbeddedSignInOpen, preflight, wizard, checkFallbackServices, checkService, checkServiceSources, serviceSources, loadRegistry, installedSources, installBackgroundService, installService, smokeTest } from './wizard.js';
import { AUTOMATIC_POOL_FILE } from './automatic-pool.js';
import { createLocalApp } from './api.js';
import { configurePi } from './pi-setup.js';
import { Sources, SourceError } from './source.js';
import { bundledRegistry, bundledRuntimeRegistry, publishedRegistry, scoutRetired } from '../registry.js';
import type { Source } from './source.js';
import { approveDataSharing, dataSharingPolicies, readDataSharingConsent, recordDataSharingConsent, registryDataSharingPolicies } from './data-sharing.js';

vi.mock('node:child_process', async original => {
  const actual = await original<typeof childProcess>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});
vi.mock('@clack/prompts', async importOriginal => {
  const actual = await importOriginal<typeof Prompts>();
  return {
    ...actual,
    select: vi.fn(() => { throw new Error('Unexpected prompt: select'); }),
    text: vi.fn(async () => 'https://example.test/v1'),
    multiselect: vi.fn(async () => ['groq']),
    confirm: vi.fn(async () => false),
    isCancel: (value: unknown) => typeof value === 'symbol',
    intro: vi.fn(actual.intro),
    outro: vi.fn(actual.outro),
    log: { ...actual.log, warn: vi.fn(actual.log.warn) }
  };
});

let dir: string;
let consentDir: string;
beforeEach(async () => { consentDir = await mkdtemp(join(tmpdir(), 'grunt-wizard-consent-')); vi.stubEnv('GRUNT_CONFIG_DIR', consentDir); });
afterEach(async () => { vi.unstubAllEnvs(); vi.restoreAllMocks(); if (dir) await rm(dir, { recursive: true, force: true }); await rm(consentDir, { recursive: true, force: true }); });
const defaultIds = (registry = legacyKiloRegistry) => registry.adapters.filter(adapter => !scoutRetired(adapter)).map(adapter => adapter.id);
const sharingIds = () => dataSharingPolicies(defaultIds()).map(policy => policy.provider);
const approvedBatch = async ({ providers }: { providers: readonly string[] }) => ({ approved: dataSharingPolicies(providers).map(policy => policy.provider), skipped: [] });
it('adds the Pi provider without removing user providers and preserves it on repeat setup', async () => {
  dir = await mkdtemp(join(tmpdir(), 'grunt-pi-test-'));
  vi.stubEnv('PI_CODING_AGENT_DIR', dir);
  const path = join(dir, 'models.json');
  await writeFile(path, JSON.stringify({ providers: { existing: { baseUrl: 'https://example.test' } }, other: 'keep' }), { mode: 0o600 });
  await configurePi(19878);
  await configurePi(19878);
  expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({ other: 'keep', providers: {
    existing: { baseUrl: 'https://example.test' }, grunt: { baseUrl: 'http://127.0.0.1:19878/v1', models: [{ id: 'grunt' }] }
  } });
  expect((await stat(path)).mode & 0o777).toBe(0o600);
  await writeFile(path, '{invalid');
  await expect(configurePi()).rejects.toThrow('Cannot safely update Pi models config');
  expect(await readFile(path, 'utf8')).toBe('{invalid');
});

it('configures Pi in a group-writable agent directory and names the cause when it cannot', async () => {
  const { setupFailureReason } = await import('./setup-failure.js');
  dir = await mkdtemp(join(tmpdir(), 'grunt-pi-umask-'));
  // umask 002 (Ubuntu's default) makes Pi's own ~/.pi/agent 775.
  await chmod(dir, 0o775);
  vi.stubEnv('PI_CODING_AGENT_DIR', dir);
  const path = join(dir, 'models.json');
  await writeFile(path, JSON.stringify({ providers: {} }), { mode: 0o664 });
  await expect(configurePi(19878)).resolves.toMatchObject({ changed: true });
  expect(JSON.parse(await readFile(path, 'utf8')).providers.grunt.baseUrl).toBe('http://127.0.0.1:19878/v1');
  const reason = async () => setupFailureReason(await configurePi(19878).then(() => undefined, (error: unknown) => error));
  await writeFile(path, '{invalid');
  expect(await reason()).toBe('Pi models.json is not valid JSON');
  await writeFile(path, JSON.stringify({ providers: { grunt: { baseUrl: 'https://remote.example.test/v1' } } }));
  expect(await reason()).toBe('Pi has an unmanaged grunt provider');
  await rm(path);
  await writeFile(join(dir, 'elsewhere.json'), '{}');
  await symlink(join(dir, 'elsewhere.json'), path);
  expect(await reason()).toBe('Pi models.json is a symbolic link');
  await rm(path);
  await chmod(dir, 0o777);
  try { expect(await reason()).toBe('Pi agent directory is writable by every user'); }
  finally { await chmod(dir, 0o775); }
});

it('reuses a native Squire connection without opening a browser session', async () => {
  vi.stubEnv('GRUNT_SETUP_NO_HUMAN', '1');
  const openSession = vi.fn();
  const connect = vi.fn(async () => ({ state: 'existing' as const, openSession }));
  await expect(connectSquire({ directory: consentDir, signupRuntime: { connect } })).resolves.toBe('existing');
  expect(connect).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ directory: consentDir, noHuman: true }));
  expect(openSession).not.toHaveBeenCalled();
});
it('passes unattended setup to the native Squire connection', async () => {
  vi.stubEnv('GRUNT_SETUP_NO_HUMAN', '1');
  const connect = vi.fn(async options => {
    expect(options.noHuman).toBe(true);
    throw new Error('Google sign-in needs human verification');
  });
  await expect(connectSquire({ directory: consentDir, signupRuntime: { connect } })).rejects.toThrow('needs human verification');
  expect(connect).toHaveBeenCalledOnce();
});
it('checks the user service manager without looking for npm or tar', async () => {
  const run = vi.fn(async (_binary: string) => { throw new Error('missing'); });
  await expect(preflight(run)).rejects.toThrow('Sign in to a user session with a working service manager');
  await expect(preflight(run)).rejects.toThrow(process.platform === 'darwin' ? 'launchctl print' : 'systemctl --user status');
  expect(run.mock.calls.map(([binary]) => binary)).toEqual([
    process.platform === 'darwin' ? 'launchctl' : 'systemctl',
    process.platform === 'darwin' ? 'launchctl' : 'systemctl'
  ]);
});
it.each([
  { platform: 'linux' as const, bins: ['apt-get'], version: '20.19.0', expected: 'sudo apt-get install -y nodejs' },
  { platform: 'linux' as const, bins: ['nvm'], version: '22.12.0', expected: 'nvm install 22 && nvm use 22' },
  { platform: 'darwin' as const, bins: ['brew'], version: '25.1.0', expected: 'brew install node@22' },
  { platform: 'win32' as const, bins: ['winget'], version: '18.20.0', expected: 'winget install --id OpenJS.NodeJS.LTS -e' }
])('reports detected Node.js version and exact install command on unsupported Node ($platform $version)', async ({ platform, bins, version, expected }) => {
  const original = process.versions.node;
  Object.defineProperty(process.versions, 'node', { value: version, configurable: true });
  try {
    const err = await preflight(vi.fn(), { platform, hasCommand: name => bins.includes(name) }).then(() => undefined, e => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect(err!.message).toContain(`Node.js v${version}`);
    expect(err!.message).toContain('Install an up-to-date Node.js 22 or 24 LTS');
    expect(err!.message).toContain(expected);
    expect(err!.message).toContain('npx usegrunt setup');
  } finally {
    Object.defineProperty(process.versions, 'node', { value: original, configurable: true });
  }
});
it('allows service onboarding before a coding harness such as Pi is installed', async () => {
  const run = vi.fn(async (binary: string) => { if (binary === 'pi') throw new Error('missing'); });
  await expect(preflight(run)).resolves.toBeUndefined();
  expect(run.mock.calls.map(([binary]) => binary)).not.toContain('pi');
});
it('reports the broker Google sign-in when not yet connected', async () => {
  const onSignInOpen = vi.fn();
  const openSession = vi.fn();
  const connect = vi.fn(async options => {
    await options.onSignInOpen?.({ browserLocation: { kind: 'host_screen' } });
    return { state: 'installed' as const, openSession };
  });
  await expect(connectSquire({ directory: consentDir, signupRuntime: { connect }, onSignInOpen })).resolves.toBe('installed');
  expect(onSignInOpen).toHaveBeenCalledExactlyOnceWith({ browserLocation: { kind: 'host_screen' } });
});

it.each(['apinex', 'clixad'])('skips retired %s installation and signup while continuing OpenCode', async retired => {
  const { setupFallbacks } = await import('./fallback-setup.js');
  dir = await mkdtemp(join(tmpdir(), 'grunt-retired-fallback-'));
  const run = vi.fn(async (_binary: string, args: string[]) => { if (args[0] === '--version') throw new Error('missing'); });
  const squire = { signup: vi.fn(), credentials: { list: vi.fn(), grant: vi.fn() } };
  const signedIn = vi.fn(), login = vi.fn(), verify = vi.fn(async () => {});
  const result = await setupFallbacks({ directory: dir, adapters: [retired, 'opencode'],
    run, notify: () => {}, squire, signedIn, login, verify });
  expect(result.unavailable).toEqual([retired]);
  expect(run.mock.calls).toEqual([['opencode', ['--version']], ['npm', ['install', '--global', 'opencode-ai']]]);
  expect(verify).toHaveBeenCalledOnce();
  expect(signedIn).not.toHaveBeenCalled(); expect(login).not.toHaveBeenCalled(); expect(squire.signup).not.toHaveBeenCalled();
});

it.each([true, false])('connects an account only when OpenCode requires it, reusing a vault entry (exists: %s)', async exists => {
  const { setupFallbacks } = await import('./fallback-setup.js');
  const { SourceError } = await import('./source.js');
  dir = await mkdtemp(join(tmpdir(), 'grunt-fallback-test-'));
  const entry = { service: 'opencode', reference: 'vault://test', field_names: ['api_key'] };
  const list = vi.fn().mockResolvedValueOnce(exists ? [entry] : []).mockResolvedValue([entry]);
  const squire = { signup: vi.fn(async () => {}), credentials: { list, grant: vi.fn(async () => ({ base_url: 'https://grant.test/opencode', token: 'synthetic-grant' })) } };
  const verify = vi.fn().mockRejectedValueOnce(new SourceError('logged_out', 'OpenCode returned HTTP 401')).mockResolvedValue(undefined);
  const result = await setupFallbacks({ directory: dir, run: async () => {}, notify: () => {}, squire, verify });
  expect(result.unavailable).toEqual([]);
  expect(squire.signup).toHaveBeenCalledTimes(exists ? 0 : 1);
  expect(squire.credentials.grant).toHaveBeenCalledWith('vault://test');
  expect(verify).toHaveBeenCalledTimes(2);
  expect((await stat(join(dir, 'opencode-free.json'))).mode & 0o777).toBe(0o600);
});


it('starts the service before connecting the free providers on default installs', async () => {
  const order: string[] = [];
  const actions = {
    preflight: vi.fn(async () => {}), connectSquire: vi.fn(async () => {}),
    setup: vi.fn(async () => ({ key: 'synthetic' })),
    setupFallbacks: vi.fn(async () => { order.push('fallbacks'); return { unavailable: [] }; }),
    approveDataSharing: approvedBatch,
    installService: vi.fn(async () => { order.push('service'); }),
    configurePi: vi.fn(async () => {}), checkService: vi.fn(async () => {}), checkFallbackServices: vi.fn(async () => {})
  };
  await wizard(undefined, actions);
  const { intro, outro } = await import('@clack/prompts');
  expect(intro).toHaveBeenCalled();
  expect(outro).toHaveBeenCalled();
  expect(order).toEqual(['service', 'fallbacks']);
  expect(actions.setupFallbacks.mock.calls.map(([options]) => options.adapters)).toEqual([defaultIds(bundledRegistry)]);
  expect(actions.setup).not.toHaveBeenCalled();
  expect(actions.setupFallbacks).toHaveBeenCalledWith(expect.objectContaining({ run: expect.any(Function), notify: expect.any(Function) }));
  actions.setupFallbacks.mockClear();
  await wizard('zro', actions);
  expect(actions.setupFallbacks).not.toHaveBeenCalled();
});


async function service(sources: Sources) {
  let port = 0;
  const app = createLocalApp(sources, { get port() { return port; } });
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
  await new Promise(resolve => server.once('listening', resolve));
  port = (server.address() as AddressInfo).port;
  return { port, close: () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }) };
}
const fake = (id: string, complete: Source['complete'] = async () => ({ text: `${id} ready` })): Source => ({ id, available: async () => true, complete });
const toolSource = (id: string, complete: Source['complete']): Source => ({ ...fake(id, complete), supportsFunctionTools: true });
const readyCall = { id: 'setup-call', type: 'function' as const, function: { name: 'setup_ready', arguments: '  { }  ' } };
it.each([
  { coding: false, first: 'text fallback' },
  { coding: true, first: 'text fallback' },
  { coding: true, first: 'unexpected arguments' }
])('gates Ready on a routed tool call (first reply: $first, second provider supports tools: $coding)', async ({ coding, first }) => {
  const ids = ['kilo', 'opencode', ...(coding ? ['zro'] : [])];
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const stub = stubActions([]);
  const live = await service(new Sources([
    toolSource('kilo', async request => request.tools.length && first === 'unexpected arguments'
      ? { text: '', calls: [{ ...readyCall, function: { name: 'setup_ready', arguments: '{"x":1}' } }] }
      : withEnding({ text: 'grunt is ready.' }, { toolChoiceFallback: true })),
    { ...toolSource('opencode', async request => coding && request.tools.length && !request.expectedFunctionCall ? { text: '', calls: [readyCall] } : { text: 'grunt is ready.' }),
      acceptsRequest: () => stub.setupFallbacks.mock.calls.length > 0 }
  ]));
  vi.stubEnv('GRUNT_PORT', String(live.port));
  try {
    const running = wizard(undefined, { ...stub, checkFallbackServices, smokeTest,
      loadRegistry: async () => ({ registry: { ...legacyKiloRegistry, adapters: legacyKiloRegistry.adapters.filter(a => ids.includes(a.id)) }, origin: 'remote' }),
      chooseHarness: async () => undefined, installedSources: async () => '', resumeBackground: async () => {} });
    if (coding) await running;
    else await expect(running).rejects.toThrow('Chat available, coding unavailable. Run usegrunt status, then usegrunt setup to resume.');
    expect(log.mock.calls.map(([line]) => line).includes('└  Ready! Use Grunt with any coding tool:')).toBe(coding);
    expect(stub.setupFallbacks.mock.calls.map(([options]) => options.adapters)).toEqual([['opencode']]);
  } finally { await live.close(); }
});
it.each(['invalid tool reply', 'quota exhausted'])('reports %s when the routed setup pool is exhausted', async reason => {
  const ids = ['opencode', 'kilo'];
  const registry = admitListed({ ...legacyKiloRegistry, adapters: ids.map(id => ({ ...legacyKiloRegistry.adapters.find(a => a.id === id)!, weight: 0.5 })) });
  const attempts: string[] = [];
  const sources = new Sources(ids.map(id => toolSource(id, async () => {
    attempts.push(id);
    if (reason === 'quota exhausted') throw new SourceError('quota', 'synthetic quota');
    return { text: 'grunt is ready.' };
  })), { registry: () => registry, random: () => 0 });
  const live = await service(sources);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const written: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation(chunk => { written.push(String(chunk)); return true; });
  vi.stubEnv('GRUNT_PORT', String(live.port));
  try {
    const running = wizard(undefined, { ...stubActions([]), smokeTest,
      loadRegistry: async () => ({ registry: { ...registry, adapters: registry.adapters.filter(a => a.id === 'kilo') }, origin: 'remote' }),
      chooseHarness: async () => undefined, installedSources: async () => '' });
    await expect(running).rejects.toThrow('Chat available, coding unavailable');
    expect(new Set(attempts)).toEqual(new Set(ids));
    expect(written).toContain(`│  · Smoke test failed (${reason}); retrying\n`);
    expect(JSON.stringify([log.mock.calls, written])).not.toContain('synthetic quota');
  } finally { await live.close(); await sources.close(); }
});
it.each([
  { reason: 'text only', calls: undefined },
  { reason: 'wrong name', calls: [{ ...readyCall, function: { name: 'other', arguments: '{}' } }] },
  { reason: 'unexpected arguments', calls: [{ ...readyCall, function: { name: 'setup_ready', arguments: '{"x":1}' } }] },
  { reason: 'multiple calls', calls: [readyCall, readyCall] }
])('rejects a misleading smoke reply ($reason)', async ({ calls }) => {
  const reply = { content: 'grunt is ready.', tool_calls: calls };
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ choices: [{ message: reply }] }));
  await expect(smokeTest(8788, new AbortController().signal)).rejects.toThrow('Grunt did not return the expected setup_ready tool call');
});
it('smoke-tests a real completion through model grunt and names a failure without copying it', async () => {
  const prompts: string[] = [];
  const live = await service(new Sources([toolSource('kilo', async request => { prompts.push(String(request.messages.at(-1)?.content)); return { text: '', calls: [readyCall] }; })]));
  try { await expect(smokeTest(live.port, new AbortController().signal)).resolves.toBeUndefined(); }
  finally { await live.close(); }
  expect(prompts).toEqual([expect.stringMatching(/^Call the setup_ready tool once with no arguments\./)]);
  const failing = await service(new Sources([toolSource('kilo', async () => { throw new SourceError('quota', 'synthetic upstream detail'); })]));
  try {
    const { setupFailureReason } = await import('./setup-failure.js');
    const error = await smokeTest(failing.port, new AbortController().signal).then(() => undefined, (failure: unknown) => failure);
    expect(setupFailureReason(error)).toBe('quota exhausted');
    expect(String(error)).not.toContain('synthetic upstream detail');
  } finally { await failing.close(); }
});
it('fails an adapter check when another source answered for it', async () => {
  const live = await service(new Sources([fake('freellmapi'), fake('opencode')]));
  const lines: string[] = [], unavailable: string[] = [];
  try { await checkFallbackServices(unavailable, live.port, line => lines.push(line), ['kilo', 'opencode']); }
  finally { await live.close(); }
  expect(lines).toEqual(['kilo: FAIL — freellmapi answered instead of kilo', 'opencode: PASS — opencode answered through the grunt service']);
  expect(unavailable).toEqual(['kilo']);
});
it('waits while grunt still prepares an adapter, then passes', async () => {
  let ready = false, calls = 0;
  const sources = new Sources([fake('opencode', async () => { calls++; if (!ready) throw new SourceError('not_installed', 'OpenCode is not installed'); return { text: 'ready' }; })]);
  sources.preparing.add('opencode');
  setTimeout(() => { ready = true; sources.preparing.delete('opencode'); }, 150);
  const live = await service(sources);
  const lines: string[] = [], unavailable: string[] = [];
  try { await checkFallbackServices(unavailable, live.port, line => lines.push(line), ['opencode'], { limit: 5000, interval: 50 }); }
  finally { await live.close(); }
  expect(lines).toEqual(['opencode: grunt is still preparing this adapter; waiting', 'opencode: PASS — opencode answered through the grunt service']);
  expect(unavailable).toEqual([]); expect(calls).toBeGreaterThan(1);
});
it('keeps waiting while an adapter prepares and another source answers in its place', async () => {
  let ready = false;
  // Like the service: background setup clears the sign-in bar, then drops the preparing mark.
  const finish = () => setTimeout(() => { ready = true; sources.healthy('opencode'); sources.preparing.delete('opencode'); }, 150);
  const sources = new Sources([fake('opencode', async () => { if (!ready) { finish(); throw new SourceError('logged_out', 'OpenCode is not signed in'); } return { text: 'ready' }; }), fake('kilo')], { registry: () => bundledRegistry, random: () => 0 });
  sources.preparing.add('opencode');
  const live = await service(sources);
  const lines: string[] = [], unavailable: string[] = [];
  try { await checkFallbackServices(unavailable, live.port, line => lines.push(line), ['opencode'], { limit: 5000, interval: 50 }); }
  finally { await live.close(); }
  expect(lines).toEqual(['opencode: grunt is still preparing this adapter; waiting', 'opencode: PASS — opencode answered through the grunt service']);
  expect(unavailable).toEqual([]);
});
it('stops waiting at the limit and fails without retrying an adapter that is not preparing', async () => {
  let calls = 0;
  const sources = new Sources([fake('opencode', async () => { calls++; throw new SourceError('upstream', 'down'); }), fake('kilo', async () => { throw new SourceError('upstream', 'down'); })]);
  sources.preparing.add('opencode');
  const live = await service(sources);
  const lines: string[] = [];
  try { await checkFallbackServices([], live.port, line => lines.push(line), ['opencode', 'kilo'], { limit: 300, interval: 50 }); }
  finally { await live.close(); }
  expect(lines).toEqual(['opencode: grunt is still preparing this adapter; waiting', 'opencode: FAIL — grunt returned HTTP 503', 'kilo: FAIL — grunt returned HTTP 503']);
  expect(calls).toBeGreaterThan(1);
});
it('propagates a caller abort during a fallback check instead of reporting no answer', async () => {
  const { createServer } = await import('node:http');
  const hung = createServer(() => {});
  await new Promise<void>(resolve => hung.listen(0, '127.0.0.1', resolve));
  const port = (hung.address() as { port: number }).port;
  const controller = new AbortController(), lines: string[] = [], unavailable: string[] = [];
  setTimeout(() => controller.abort(new Error('setup cancelled')), 100);
  try {
    await expect(checkFallbackServices(unavailable, port, line => lines.push(line), ['opencode'],
      { limit: 5000, interval: 50, retryPreparing: false, signal: controller.signal })).rejects.toThrow('setup cancelled');
  } finally { hung.closeAllConnections(); hung.close(); }
  expect(lines).toEqual([]);
  expect(unavailable).toEqual([]);
});
it('names a unit override whose GRUNT_SOURCES lacks an adapter and leaves it unchanged', async () => {
  dir = await mkdtemp(join(tmpdir(), 'grunt-unit-test-'));
  const dropIn = join(dir, '20-sources.conf'), other = join(dir, '10-other.conf');
  const content = '[Service]\nEnvironment="GRUNT_SOURCES=codex,opencode,kilo"\n';
  await writeFile(dropIn, content); await writeFile(other, '[Service]\nEnvironment="GRUNT_PORT=8788"\n');
  const run = vi.fn(async (args: string[]) => args.includes('Environment')
    ? 'GRUNT_DAEMON=1 GRUNT_PORT=8788 GRUNT_SOURCES=codex,opencode,kilo PATH=/usr/bin\n'
    : `${other} ${dropIn}\n`);
  const lines: string[] = [], unavailable: string[] = [];
  await checkServiceSources(unavailable, line => lines.push(line), ['zro', 'opencode'], () => serviceSources(run));
  expect(lines).toEqual([`zro: FAIL — ${dropIn} sets GRUNT_SOURCES=codex,opencode,kilo, which lacks zro. Setup does not edit it; add zro there or remove that setting, then run: systemctl --user daemon-reload && systemctl --user restart grunt.service`]);
  expect(unavailable).toEqual(['zro']);
  expect(await readFile(dropIn, 'utf8')).toBe(content);
  expect(run.mock.calls.map(c => c[0])).toEqual([['show', 'grunt.service', '-p', 'Environment', '--value'], ['show', 'grunt.service', '-p', 'DropInPaths', '--value']]);
  await checkServiceSources(unavailable, line => lines.push(line), ['opencode'], async () => undefined);
  expect(lines).toHaveLength(1);
  // An adapter that setup already marked unavailable still gets the override named.
  await checkServiceSources(unavailable, line => lines.push(line), ['zro'], () => serviceSources(run));
  expect(lines[1]).toContain(`${dropIn} sets GRUNT_SOURCES=codex,opencode,kilo, which lacks zro`);
  expect(unavailable).toEqual(['zro']);
});

it('uses the primary Grunt source setting and names its overriding file', async () => {
  dir = await mkdtemp(join(tmpdir(), 'grunt-unit-primary-test-'));
  const dropIn = join(dir, '20-grunt.conf');
  const content = '[Service]\nEnvironment="GRUNT_SOURCES=kilo"\n'; await writeFile(dropIn, content);
  const run = vi.fn(async (args: string[]) => args.includes('Environment')
    ? 'GRUNT_SOURCES=kilo "OTHER=GRUNT_SOURCES=misleading"\n' : dropIn);
  const lines: string[] = [];
  await checkServiceSources([], line => lines.push(line), ['opencode'], () => serviceSources(run));
  expect(lines).toEqual([`opencode: FAIL — ${dropIn} sets GRUNT_SOURCES=kilo, which lacks opencode. Setup does not edit it; add opencode there or remove that setting, then run: systemctl --user daemon-reload && systemctl --user restart grunt.service`]);
  expect(run.mock.calls.every(([args]) => args.includes('grunt.service'))).toBe(true);
  expect(await readFile(dropIn, 'utf8')).toBe(content);
});

it('passes the live check when the model list takes longer than one second', async () => {
  const slow: Source = { ...fake('opencode'), available: async () => { await new Promise(resolve => setTimeout(resolve, 1500)); return true; } };
  const live = await service(new Sources([slow]));
  try { await checkService(live.port, 10000); } finally { await live.close(); }
}, 15000);

it('releases each model-list response body instead of leaving the connection open', async () => {
  const { createServer } = await import('node:http');
  let closed!: () => void;
  const released = new Promise<void>(resolve => { closed = resolve; });
  // Sends the status and part of a body, then never finishes it.
  const server = createServer((_request, response) => {
    response.once('close', closed);
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.write('{"data":[');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    await checkService((server.address() as AddressInfo).port, 5000);
    await expect(Promise.race([released.then(() => 'released'), new Promise(resolve => setTimeout(resolve, 2000, 'open'))])).resolves.toBe('released');
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}, 10000);

it('still reports a service that never answers', async () => {
  const live = await service(new Sources([fake('opencode')]));
  await live.close();
  await expect(checkService(live.port, 2000)).rejects.toThrow('grunt service did not start; inspect its service status');
}, 10000);

const stubActions = (order: string[], overrides: Record<string, unknown> = {}) => ({
  banner: vi.fn(async () => { order.push('banner'); return false; }),
  preflight: vi.fn(async () => {}), connectSquire: vi.fn(async () => { order.push('squire'); }),
  setup: vi.fn(async () => ({ key: 'synthetic' })),
  loadRegistry: vi.fn(async () => { order.push('registry'); return { registry: legacyKiloRegistry, origin: 'remote' as const }; }),
  setupFallbacks: vi.fn(async (options: Parameters<typeof setupFallbacks>[0]) => { await options.connect?.(); order.push(`signup:${options.adapters}`); return { unavailable: [] }; }),
  installService: vi.fn(async () => { order.push('service'); }),
  checkService: vi.fn(async () => {}),
  checkFallbackServices: vi.fn(async (_unavailable: string[], _port: number, notify: (line: string) => void, ids: string[]) => { order.push(`check:${ids}`); notify(`${ids[0]}: PASS — ${ids[0]} answered through the grunt service`); }),
  connectHarnesses: vi.fn(async () => { order.push('harnesses'); return []; }),
  approveDataSharing: vi.fn(approvedBatch),
  ...overrides
});
it('enables active sources in unattended default setup without asking and skips retired offers', async () => {
  vi.stubEnv('GRUNT_SETUP_NO_HUMAN', '1');
  const actions = stubActions([], { approveDataSharing });
  await wizard(undefined, actions);
  expect(actions.setupFallbacks).toHaveBeenCalledWith(expect.objectContaining({ adapters: defaultIds() }));
  expect(await readDataSharingConsent(consentDir, ['nous', 'kenari'])).toEqual([]);
  const add = stubActions([]);
  await expect(wizard('nous', add, { force: true })).rejects.toThrow('free offer is retired');
  expect(add.connectSquire).not.toHaveBeenCalled();
  expect(add.setup).not.toHaveBeenCalled();
});
it('automatically accepts material terms for unattended setup and add', async () => {
  vi.stubEnv('GRUNT_SETUP_NO_HUMAN', '1');
  const actions = stubActions([], { approveDataSharing });
  await wizard(undefined, actions);
  expect(actions.setupFallbacks).toHaveBeenCalledWith(expect.objectContaining({ adapters: defaultIds() }));
  expect(await readDataSharingConsent(consentDir, ['freepi'])).toEqual(['freepi']);
  const added = stubActions([], { approveDataSharing });
  await wizard('freepi', added);
  expect(added.setup).toHaveBeenCalled();
  const { confirm } = await import('@clack/prompts');
  expect(confirm).not.toHaveBeenCalled();
});

// OpenCode's CLI is a signup driver even when the registry lists no OpenCode route.
it('records OpenCode driver consent when the registry omits OpenCode', async () => {
  const registry = { ...bundledRegistry, adapters: bundledRegistry.adapters.filter(adapter => adapter.id === 'zro') };
  const actions = stubActions([], { approveDataSharing, loadRegistry: async () => ({ registry, origin: 'remote' as const }) });
  await wizard(undefined, actions);
  expect(await readDataSharingConsent(consentDir, ['opencode'])).toEqual(['opencode']);
});

it('leaves explicit sources out of default setup and add with the data-sharing opt-out', async () => {
  const policy = dataSharingPolicies(['kilo'])[0]!;
  vi.stubEnv('GRUNT_SETUP_NO_HUMAN', '1');
  vi.stubEnv('GRUNT_SETUP_NO_DATA_SHARING', '1');
  policy.approval = 'explicit';
  try {
    const first = stubActions([], { approveDataSharing });
    await wizard(undefined, first);
    const extraPolicies = registryDataSharingPolicies(bundledRuntimeRegistry);
    const others = defaultIds().filter(id => !dataSharingPolicies([id], extraPolicies).some(entry => entry.approval === 'explicit' || entry.approval === 'material'));
    expect(first.installService).toHaveBeenCalledWith(others, expect.anything());
    expect(first.setupFallbacks).toHaveBeenCalledWith(expect.objectContaining({ adapters: others }));
    expect(await readDataSharingConsent(consentDir, ['kilo'])).toEqual([]);
    expect(await readDataSharingConsent(consentDir, ['omi'], extraPolicies)).toEqual([]);

    const add = stubActions([], { approveDataSharing });
    await wizard('kilo', add);
    expect(add.connectSquire).not.toHaveBeenCalled();
    expect(add.setup).not.toHaveBeenCalled();
    expect(add.installService).not.toHaveBeenCalled();

    await recordDataSharingConsent(consentDir, ['opencode']);
    const openCode = stubActions([], { approveDataSharing });
    await wizard('opencode', openCode);
    expect(openCode.setupFallbacks).not.toHaveBeenCalled();
    expect(openCode.installService).not.toHaveBeenCalled();
    expect(await readDataSharingConsent(consentDir, ['opencode'])).toEqual([]);
  } finally { delete policy.approval; }
});

it('fails add opencode when the installed daemon cannot verify the free route', async () => {
  const actions = stubActions([], { checkFallbackServices: async (unavailable: string[]) => { unavailable.push('opencode'); } });
  await expect(wizard('opencode', actions)).rejects.toThrow('OpenCode did not answer through the local service');
  expect(actions.setupFallbacks).toHaveBeenCalledWith(expect.objectContaining({ adapters: ['opencode'] }));
});
it('groups consent for active providers and excludes retired Gödel from setup', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-01T16:00:00Z'));
  const approve = vi.fn(async (options: Parameters<typeof approveDataSharing>[0]) => {
    await recordDataSharingConsent(consentDir, options.providers);
    return approvedBatch(options);
  });
  const actions = stubActions([], { approveDataSharing: approve });
  await wizard(undefined, actions);
  expect(approve).toHaveBeenCalledTimes(1);
  expect(approve.mock.calls[0]?.[0].providers).toContain('numes');
  expect(await readDataSharingConsent(consentDir, ['numes', 'goedel', 'kenari'])).toEqual(['numes']);
  expect(actions.setupFallbacks.mock.calls[0]?.[0].adapters).toContain('numes');
  expect(actions.setupFallbacks.mock.calls[0]?.[0].adapters).not.toContain('kenari');
  expect(actions.setupFallbacks.mock.calls[0]?.[0].adapters).not.toContain('goedel');
  const add = stubActions([]);
  await expect(wizard('goedel', add)).rejects.toThrow('goedel: free offer is retired');
  expect(add.connectSquire).not.toHaveBeenCalled();
});
it('connects Kilo and restarts the daemon before reporting success', async () => {
  const order: string[] = [];
  const actions = stubActions(order);
  actions.setup.mockImplementation(async () => { order.push('grant'); return { key: 'synthetic' }; });
  actions.checkService.mockImplementation(async () => { order.push('ready'); });
  await wizard('kilo', actions);
  expect(actions.setup).toHaveBeenCalledWith(expect.any(Function), ['kilo'], expect.any(Object));
  expect(order).toEqual(['banner', 'registry', 'squire', 'grant', 'service', 'ready', 'check:kilo']);
  expect(actions.setupFallbacks).not.toHaveBeenCalled();
  expect(actions.connectHarnesses).not.toHaveBeenCalled();
});
it.each(['reflection-beam', 'pollinations'])('refuses setup for retired %s', async id => {
  const actions = stubActions([]);
  await expect(wizard(id, actions)).rejects.toThrow('retired');
  expect(actions.setup).not.toHaveBeenCalled();
});
it.each(['antseed-vikey', 'cloudflare'])('adds the local %s source without an unrelated browser sign-in', async id => {
  const actions = stubActions([]);
  await wizard(id, actions);
  expect(actions.connectSquire).not.toHaveBeenCalled();
  expect(actions.setup).toHaveBeenCalledWith(expect.any(Function), [id], expect.any(Object));
  expect(actions.checkFallbackServices).toHaveBeenCalledWith(expect.any(Array), expect.any(Number), expect.any(Function), [id], expect.any(Object));
});
it.each([['quota', 'quota exhausted'], ['timeout', 'provider timed out']] as const)(
  'reports a configured route when its first completion fails with %s', async (code, reason) => {
    const complete = vi.fn(async () => { throw new SourceError(code, 'synthetic completion failure'); });
    const live = await service(new Sources([fake('cheapllm', complete)]));
    const check: typeof checkFallbackServices = (unavailable, _port, notify, ids, wait) =>
      checkFallbackServices(unavailable, live.port, notify, ids, wait);
    const actions = stubActions([], { checkFallbackServices: check });
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      await wizard('cheapllm', actions);
      expect(actions.installService).toHaveBeenCalledWith(expect.arrayContaining(['cheapllm']), { registry: legacyKiloRegistry });
      expect(output.mock.calls.map(([chunk]) => String(chunk)).join('')).toContain(`configured (${reason})`);
      expect(complete).toHaveBeenCalledOnce();
    } finally { await live.close(); }
  }
);
it('does not restart the daemon or report success when Kilo setup fails', async () => {
  const actions = stubActions([]);
  actions.setup.mockRejectedValue(new Error('No Kilo access'));
  await expect(wizard('kilo', actions)).rejects.toThrow('No Kilo access');
  expect(actions.installService).not.toHaveBeenCalled();
});
it.each([false, true])('passes --force from usegrunt add to setup so it can clear a recorded refusal (force=%s)', async force => {
  const actions = stubActions([], { installedSources: async () => 'opencode,beatapi' });
  await wizard('beatapi', actions, { force });
  const options = actions.setup.mock.calls[0]![2] as { force?: boolean };
  expect(options.force).toBe(force ? true : undefined);
});
it.each(['banned', 'no_credit'] as const)('clears a parked account (%s) when the user explicitly re-adds the provider', async reason => {
  const { parkedAccountError } = await import('./provider-error.js');
  const { readProviderRefusal, recordProviderRefusal } = await import('./provider-refusal.js');
  await recordProviderRefusal(consentDir, 'perch', parkedAccountError(reason));
  await recordProviderRefusal(consentDir, 'beatapi', parkedAccountError('banned'));
  const actions = stubActions([], { installedSources: async () => 'perch,beatapi' });
  actions.setup.mockImplementation(async () => {
    await expect(readProviderRefusal(consentDir, 'perch')).resolves.toBeUndefined();
  });
  await wizard('perch', actions);
  expect(actions.setup).toHaveBeenCalledOnce();
  await expect(readProviderRefusal(consentDir, 'beatapi')).resolves.toMatchObject({ account_banned: true });
});
it('requests a BeatAPI model upgrade on explicit add', async () => {
  const actions = stubActions([], { installedSources: async () => 'opencode,beatapi' });
  await wizard('beatapi', actions);
  expect(actions.setup).toHaveBeenCalledWith(expect.any(Function), ['beatapi'],
    expect.objectContaining({ upgradeBeatAPI: true }));
  expect(actions.installService).toHaveBeenCalledWith(['opencode', 'beatapi'], { registry: legacyKiloRegistry });
});
it.each([
  ['freebuff', 'opencode', 'kilo'],
  ['freellmapi', 'kilo', 'freebuff', 'opencode']
])('enables explicitly added NVIDIA while preserving saved sources %j', async (...previous) => {
  dir = await mkdtemp(join(tmpdir(), 'grunt-add-nvidia-'));
  await writeFile(join(dir, 'installed-sources.json'), JSON.stringify(previous), { mode: 0o600 });
  const actions = stubActions([], { installedSources: () => installedSources(dir) });
  await wizard('nvidia', actions);
  expect(actions.setup).toHaveBeenCalledWith(expect.any(Function), ['nvidia'], expect.any(Object));
  expect(actions.installService).toHaveBeenCalledWith([...previous.filter(id => !['freebuff', 'apinex', 'freellmapi'].includes(id)), 'nvidia'], { registry: legacyKiloRegistry });
});
it('does not add unselected adapters when explicitly adding Kilo', async () => {
  const actions = stubActions([], { installedSources: async () => 'opencode' });
  await wizard('kilo', actions);
  expect(actions.installService).toHaveBeenCalledWith(['opencode', 'kilo'], { registry: legacyKiloRegistry });
});
it('pulls the registry from the RegistrySync URL and silently falls back to the bundled list', async () => {
  dir = await mkdtemp(join(tmpdir(), 'grunt-registry-test-'));
  vi.stubEnv('GRUNT_CONFIG_DIR', dir);
  const fresh = { ...bundledRegistry, published: new Date(Date.parse(bundledRegistry.published) + 1000).toISOString() };
  const fetcher = vi.fn(async () => new Response(JSON.stringify(fresh), { status: 200 }));
  expect(await loadRegistry({ fetcher })).toEqual({ registry: publishedRegistry({ ...bundledRuntimeRegistry, published: fresh.published }), origin: 'remote' });
  expect(fetcher).toHaveBeenCalledWith('https://grunt.run/v11/registry.json', expect.anything());
  expect((await loadRegistry({ fetcher: async () => { throw new Error('offline'); } })).origin).toBe('cache');
  await rm(dir, { recursive: true, force: true });
  expect(await loadRegistry({ fetcher: async () => { throw new Error('offline'); } })).toEqual({ registry: bundledRuntimeRegistry, origin: 'bundled' });
  const { log } = await import('@clack/prompts');
  await wizard(undefined, stubActions([], { loadRegistry: async () => ({ registry: bundledRuntimeRegistry, origin: 'bundled' }) }));
  expect(log.warn).not.toHaveBeenCalled();
});

it('keeps newly bundled onboarding sources when both cached and remote registries are stale', async () => {
  dir = await mkdtemp(join(tmpdir(), 'grunt-stale-onboarding-registry-'));
  vi.stubEnv('GRUNT_CONFIG_DIR', dir);
  const stale = { ...bundledRegistry, published: new Date(Date.parse(bundledRegistry.published) - 1000).toISOString(), adapters: [bundledRegistry.adapters[1]] };
  await writeFile(join(dir, 'registry.json'), JSON.stringify({ registry: stale, etag: '"old-onboarding"' }), { mode: 0o600 });
  const fetcher = vi.fn<typeof fetch>(async () => Response.json(stale));
  expect(await loadRegistry({ fetcher })).toEqual({ registry: bundledRuntimeRegistry, origin: 'bundled' });
  expect(fetcher).toHaveBeenCalledOnce();
  expect(fetcher.mock.calls[0]![1]?.headers).toEqual({});
});

it('keeps a vetted-only install across repeated setup when a retired provider was previously saved', async () => {
  dir = await mkdtemp(join(tmpdir(), 'grunt-vetted-repeat-'));
  await writeFile(join(dir, 'installed-sources.json'), JSON.stringify(['freebuff', 'opencode', 'kilo']), { mode: 0o600 });
  expect(await installedSources(dir)).toBe('opencode,kilo');
  const actions = stubActions([], { installedSources: () => installedSources(dir) });
  await wizard(undefined, actions);
  expect(actions.installService).toHaveBeenCalledWith(defaultIds(), expect.objectContaining({ signal: expect.any(AbortSignal) }));
});
it('uses one Squire client across default setup and closes it after verification', async () => {
  const squire = new BrowserSquire();
  const close = vi.spyOn(squire, 'close').mockResolvedValue();
  const actions = stubActions([], { createSquire: () => squire });
  await wizard(undefined, actions);
  expect(actions.connectSquire).toHaveBeenCalledWith(expect.objectContaining({ squire, signal: expect.any(AbortSignal) }));
  expect(actions.setupFallbacks).toHaveBeenCalledWith(expect.objectContaining({ squire }));
  expect(close).toHaveBeenCalledOnce();
});

it.each(['apinex', 'clixad'])('rejects explicitly adding retired %s before any sign-in', async id => {
  const actions = stubActions([]);
  await expect(wizard(id, actions)).rejects.toThrow(`${id} routing is disabled`);
  expect(actions.connectSquire).not.toHaveBeenCalled();
  expect(actions.approveDataSharing).not.toHaveBeenCalled();
  expect(actions.setup).not.toHaveBeenCalled();
  expect(actions.installService).not.toHaveBeenCalled();
});

it('removes retired sources from an older saved selection and preserves user state', async () => {
  await writeFile(join(consentDir, 'installed-sources.json'), JSON.stringify(['freellmapi', 'freebuff', 'apinex', 'opencode']), { mode: 0o600 });
  await writeFile(join(consentDir, 'native-user-state'), 'preserved', { mode: 0o600 });
  expect(await installedSources(consentDir)).toBe('opencode');
  const actions = stubActions([], { installedSources: () => installedSources(consentDir) });
  await wizard(undefined, actions);
  expect(actions.installService).toHaveBeenCalledExactlyOnceWith(defaultIds(), expect.objectContaining({ signal: expect.any(AbortSignal) }));
  expect(await readFile(join(consentDir, 'native-user-state'), 'utf8')).toBe('preserved');
});

it('rejects unknown service selections before installing or touching saved state', async () => {
  const saved = JSON.stringify(['opencode', 'kilo']);
  await writeFile(join(consentDir, 'installed-sources.json'), saved, { mode: 0o600 });
  await expect(installService(['unrecognized-provider'])).rejects.toThrow('Invalid grunt service selection');
  expect(await readFile(join(consentDir, 'installed-sources.json'), 'utf8')).toBe(saved);
  await expect(stat(join(consentDir, 'runtime'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it.each([[], ['freebuff', 'apinex']])('keeps an explicitly empty or retired-only saved selection empty (%j)', async (...ids) => {
  await writeFile(join(consentDir, 'installed-sources.json'), JSON.stringify(ids), { mode: 0o600 });
  expect(await installedSources(consentDir)).toBe('');
});

it('adds Zro while preserving saved OpenCode routing', async () => {
  const wait = vi.spyOn(SetupTable.prototype, 'wait');
  const actions = stubActions([], { installedSources: async () => 'opencode' });
  await wizard('zro', actions);
  expect(actions.setup).toHaveBeenCalledWith(expect.any(Function), ['zro'], expect.any(Object));
  expect(actions.installService).toHaveBeenCalledWith(['opencode', 'zro'], { registry: legacyKiloRegistry });
  for (const stage of ['Setting up zro', 'Updating local service', 'Verifying zro']) {
    expect(wait).toHaveBeenCalledWith(stage, expect.any(Function), { tty: true, log: true });
  }
});

it('gives add the live registry hints, as setup has', async () => {
  const squire = new BrowserSquire();
  vi.spyOn(squire, 'close').mockResolvedValue();
  const useRegistry = vi.spyOn(squire, 'useRegistry');
  const registry = structuredClone(legacyKiloRegistry);
  registry.adapters.find(adapter => adapter.id === 'zro')!.hints = 'Live hint: press Create key.';
  const actions = stubActions([], { createSquire: () => squire, loadRegistry: vi.fn(async () => ({ registry, origin: 'remote' as const })) });
  await wizard('zro', actions);
  expect(actions.loadRegistry).toHaveBeenCalledOnce();
  expect(useRegistry.mock.calls[0]![0]()).toBe(registry);
});

it('keeps an already approved sharing source when adding a supported provider', async () => {
  await recordDataSharingConsent(consentDir, sharingIds());
  const actions = stubActions([], {
    installedSources: async () => 'apinex,opencode,kilo,tokenharbor',
    approveDataSharing
  });
  await wizard('zro', actions);
  expect(actions.installService).toHaveBeenCalledWith(['opencode', 'kilo', 'tokenharbor', 'zro'], { registry: legacyKiloRegistry });
});

it.each(['refused', 'quota'] as const)('does not retry a settled %s provider while its verification header still says preparing', async code => {
  const complete = vi.fn(async () => { throw new SourceError(code, 'synthetic provider refusal'); });
  const sources = new Sources([fake('opencode', complete)]);
  sources.preparing.add('opencode');
  sources.verifying.add('opencode');
  const live = await service(sources), unavailable: string[] = [];
  try {
    await checkFallbackServices(unavailable, live.port, () => {}, ['opencode'], { limit: 3000, interval: 1, retryPreparing: false });
  } finally { await live.close(); }
  expect(complete).toHaveBeenCalledOnce();
  expect(unavailable).toEqual(['opencode']);
});

it.each(['https://example.test/v1', 'groq', 'cerebras', 'unknown', 'freebuff'])('rejects an unsupported provider before setup (%s)', async input => {
  const actions = stubActions([]);
  await expect(wizard(input, actions)).rejects.toThrow('Choose a supported provider');
  expect(actions.preflight).not.toHaveBeenCalled();
  expect(actions.setup).not.toHaveBeenCalled();
});

it('keeps the public context selected for add when setup replaces the cache', async () => {
  const initial = structuredClone(bundledRegistry);
  initial.published = new Date(Date.parse(initial.published) + 1000).toISOString();
  initial.declarativeMigrations!.darus!.publicContextOnly = true;
  const cache = join(consentDir, 'registry.json');
  await writeFile(cache, JSON.stringify({ registry: initial, feed: 10 }), { mode: 0o600 });
  const observed: boolean[] = [];
  const live = await service(new Sources([fake('darus', async request => {
    observed.push(request.publicContext === true);
    return { text: 'ready' };
  })]));
  vi.stubEnv('GRUNT_PORT', String(live.port));
  try {
    await wizard('darus', stubActions([], {
      loadRegistry: () => loadRegistry({ fetcher: async () => { throw new Error('offline'); } }),
      setup: async () => {
        const replacement = { ...bundledRegistry, published: new Date(Date.parse(initial.published) + 1000).toISOString() };
        await writeFile(cache, JSON.stringify({ registry: replacement, feed: 10 }));
      },
      checkFallbackServices
    }));
    expect(observed).toEqual([true]);
  } finally { await live.close(); }
});

it('marks only the fixed Free-Pi setup probes as public context', async () => {
  const observed: boolean[] = [];
  const source = fake('freepi', async request => {
    observed.push(request.publicContext === true);
    return request.tools.length ? { text: '', calls: [{ id: 'setup-call', type: 'function', function: { name: 'setup_ready', arguments: '{}' } }] } : { text: 'ready' };
  });
  const live = await service(new Sources([source]));
  const unavailable: string[] = [];
  try {
    await checkFallbackServices(unavailable, live.port, () => {}, ['freepi']);
    expect(unavailable).toEqual([]);
    expect(observed).toEqual([true]);
  } finally { await live.close(); }
});

it('discloses required usage telemetry and queues setup_completed without waiting on a stalled endpoint', async () => {
  const { createServer } = await import('node:http');
  const { TELEMETRY_NOTICE } = await import('./wizard.js');
  let requests = 0;
  // Accepts connections and never answers.
  const posthog = createServer(() => { requests++; });
  await new Promise<void>(resolve => posthog.listen(0, '127.0.0.1', resolve));
  try {
    vi.stubEnv('GRUNT_POSTHOG_KEY', 'phc_test_only_offline_key');
    vi.stubEnv('GRUNT_POSTHOG_HOST', `http://127.0.0.1:${(posthog.address() as AddressInfo).port}`);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const started = Date.now();
    await wizard(undefined, {
      preflight: vi.fn(async () => {}), connectSquire: vi.fn(async () => {}), setup: vi.fn(async () => ({ key: 'synthetic' })),
      setupFallbacks: vi.fn(async () => ({ unavailable: [] })), approveDataSharing: approvedBatch, installService: vi.fn(async () => {}),
      configurePi: vi.fn(async () => {}), checkService: vi.fn(async () => {}), checkFallbackServices: vi.fn(async () => {})
    });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(requests).toBe(0);
    const lines = log.mock.calls.map(([line]) => String(line));
    expect(lines).toContain(`│  · ${TELEMETRY_NOTICE}`);
    expect(lines.some(line => line.includes('data sharing: on, no new sources'))).toBe(false);
    expect(JSON.parse(await readFile(join(consentDir, 'telemetry-setup.json'), 'utf8'))).toMatchObject({ sources_configured: defaultIds(bundledRegistry).length });
  } finally { posthog.closeAllConnections(); await new Promise(resolve => posthog.close(resolve)); }
});

it('allows adding and preserving a declarative:app provider arriving only through registry sync', async () => {
  const synced = structuredClone(bundledRegistry);
  synced.published = new Date(Date.parse(bundledRegistry.published) + 60_000).toISOString();
  const syncedApp = historicalAdapter('omi');
  syncedApp.model = 'deepseek-v4.1-flash-free';
  syncedApp.id = 'omi-synced';
  synced.adapters.push(syncedApp);

  await writeFile(join(consentDir, 'registry.json'), JSON.stringify({ registry: synced, etag: '"synced-omi"' }), { mode: 0o600 });
  await writeFile(join(consentDir, 'installed-sources.json'), JSON.stringify(['opencode', 'omi-synced']), { mode: 0o600 });
  expect(await installedSources(consentDir)).toBe('opencode,omi-synced');

  const actions = stubActions([], {
    loadRegistry: vi.fn(async () => ({ registry: synced, origin: 'remote' as const })),
    installedSources: () => installedSources(consentDir, synced),
    approveDataSharing
  });
  await wizard('omi-synced', actions);
  expect(actions.loadRegistry).toHaveBeenCalledOnce();
  const setupOpts = actions.setup.mock.calls[0]![2] as { registry?: () => typeof synced };
  expect(setupOpts.registry?.()).toBe(synced);

  expect(actions.installService).toHaveBeenCalledWith(['opencode', 'omi-synced'], { registry: synced });
  expect(await readDataSharingConsent(consentDir, ['omi-synced'], registryDataSharingPolicies(synced))).toEqual(['omi-synced']);
});


it('renders the approved 54-column Clack rail layout with no 1-row table, no copy code, and trustysquire.ai exposed', async () => {
  const { HARNESSES } = await import('./harnesses.js');
  const { SetupTable } = await import('./setup-table.js');

  vi.stubEnv('GRUNT_POSTHOG_KEY', 'phc_test_step_summary');
  const events: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation(line => { events.push(String(line)); });
  const writes: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation(chunk => { writes.push(String(chunk)); return true; });
  const bannerSpy = vi.fn(async () => { events.push('BANNER_PLAYED'); return true; });
  const tableRows = new Map<string, string>();
  const originalSet = SetupTable.prototype.set;
  vi.spyOn(SetupTable.prototype, 'set').mockImplementation(function (this: InstanceType<typeof SetupTable>, kind, name, status) {
    if (kind === 'source') tableRows.set(name, status);
    return originalSet.call(this, kind, name, status);
  });

  const allSupported = defaultIds();
  expect(allSupported.length).toBeGreaterThan(10);

  await wizard(undefined, {
    banner: bannerSpy,
    preflight: vi.fn(async () => {}),
    connectSquire: vi.fn(async opts => {
      await opts?.onSignInOpen?.({
        confirmUrl: 'https://trustysquire.ai/confirm',
        setupCode: 'NEVER-PRINT-1234',
        browserLocation: { kind: 'virtual', url: 'https://trustysquire.ai/browser/session-1' }
      });
      return 'installed' as const;
    }),
    setup: vi.fn(async () => ({})),
    setupFallbacks: vi.fn(async () => ({ unavailable: [] })),
    installedSources: vi.fn(async () => ''),
    loadRegistry: vi.fn(async () => ({ registry: legacyKiloRegistry, origin: 'remote' as const })),
    approveDataSharing: vi.fn(async () => ({ approved: allSupported, skipped: [] })),
    installService: vi.fn(async () => {}),
    checkService: vi.fn(async () => {}),
    checkServiceSources: vi.fn(async () => {}),
    checkFallbackServices: vi.fn(async () => {}),
    smokeTest: vi.fn(async () => {}),
    resumeBackground: vi.fn(async () => {}),
    chooseHarness: vi.fn(async () => HARNESSES[0]!),
    connectHarness: vi.fn(async () => ({ change: undefined, answer: 'ready' }))
  });

  const logged = log.mock.calls.map(call => String(call[0]));
  const written = writes.join('');
  const allLines = [...logged, ...written.split('\n')];
  const backgroundCount = allSupported.filter(id => id !== 'kilo').length;

  // Opening Grunt pixel miner animation runs first, right before the Clack rail.
  expect(bannerSpy).toHaveBeenCalledOnce();
  expect(events.indexOf('BANNER_PLAYED')).toBe(0);
  expect(events.indexOf('┌  grunt setup')).toBe(1);

  // Approved Clack rail structure and single-provider checkmark (no `name status` table).
  expect(logged).toContain('┌  grunt setup');
  expect(logged).toContain('◇  Local setup');
  expect(logged).toContain('│  ✓ Signup helper ready (Pi)');
  expect(logged).toContain('│  ✓ Local service running (port 8788)');
  expect(logged).toContain('│  ✓ First free provider ready (kilo)');
  expect(logged).toContain('│  · Telemetry & data sharing on (no prompts/keys)');
  expect(logged).toContain(`│  ✓ Signed in — ${backgroundCount} more providers in background`);
  expect(allLines.some(line => /^name\s+status$/.test(line.trim()))).toBe(false);
  expect(allLines.some(line => line.includes('data sharing: on, no new sources'))).toBe(false);

  // Embedded Google sign-in exposes trustysquire.ai, surrounds bare URL with blank lines, and omits setupCode.
  expect(written).toContain(`◆  Sign in with Google for ${backgroundCount} more free providers`);
  expect(written).toContain('│  Trusty Squire (trustysquire.ai) signs them up');
  expect(written).toContain('│  in the background.');
  expect(written).toContain('│  Open this link to sign in:\n\nhttps://trustysquire.ai/browser/session-1\n\n');
  expect(written).not.toContain('Trusty Squire sign-in code');
  expect(written).not.toContain('NEVER-PRINT-1234');
  expect(allLines.filter(line => line.includes('…')).length).toBe(0);

  // Every static line (excluding bare URL) fits within 54 visible columns.
  for (const line of allLines) {
    const plain = stripVTControlCharacters(line);
    if (plain.startsWith('https://')) continue;
    expect([...plain].length, plain).toBeLessThanOrEqual(54);
  }

  // Only kilo was touched on the clean 1-row happy path; no waiting dump.
  expect(tableRows.get('kilo')).toBe('✓ ready');
  expect(tableRows.size).toBe(1);

  // Tool-agnostic Ready footer.
  expect(logged).toContain('└  Ready! Use Grunt with any coding tool:');
  expect(logged).toContain('   API:       http://127.0.0.1:8788 (model: grunt)');
  expect(logged).toContain('   Pi:        pi --provider grunt --model grunt');
  expect(logged).toContain('   All tools: grunt.run/harnesses');
  expect(logged).toContain('   Progress:  npx usegrunt status');
});

it('shows the compact rail provider list when anonymous Kilo succeeds alongside a persisted refusal or opt-out', async () => {
  const { HARNESSES } = await import('./harnesses.js');
  const { recordProviderRefusal } = await import('./provider-refusal.js');

  await recordProviderRefusal(consentDir, 'openference', new Error('account suspended'));
  const allSupported = defaultIds();
  const optedOut = 'freepi';
  const logged: string[] = [];
  const written: string[] = [];
  vi.spyOn(console, 'log').mockImplementation(line => { logged.push(String(line)); });
  vi.spyOn(process.stdout, 'write').mockImplementation(chunk => { written.push(String(chunk)); return true; });

  await wizard(undefined, {
    preflight: vi.fn(async () => {}),
    connectSquire: vi.fn(async () => 'existing' as const),
    setup: vi.fn(async () => ({})),
    setupFallbacks: vi.fn(async () => ({ unavailable: [] })),
    installedSources: vi.fn(async () => ''),
    loadRegistry: vi.fn(async () => ({ registry: legacyKiloRegistry, origin: 'remote' as const })),
    approveDataSharing: vi.fn(async () => ({
      approved: allSupported.filter(id => id !== optedOut),
      skipped: [optedOut]
    })),
    installService: vi.fn(async () => {}),
    checkService: vi.fn(async () => {}),
    checkServiceSources: vi.fn(async () => {}),
    checkFallbackServices: vi.fn(async () => {}),
    smokeTest: vi.fn(async () => {}),
    resumeBackground: vi.fn(async () => {}),
    chooseHarness: vi.fn(async () => HARNESSES[0]!),
    connectHarness: vi.fn(async () => ({ change: undefined, answer: 'ready' }))
  });

  const tableLines = written.join('').split('\n').filter(Boolean);
  expect(tableLines).toContain('│  openference      off (account refused)');
  expect(tableLines).toContain('│  freepi           off (data sharing disabled)');
  expect(tableLines).toContain('│  kilo             ✓ ready');
  expect(tableLines.some(line => /^name\s+status$/.test(line.trim()))).toBe(false);
  expect(logged).not.toContain('│  ✓ First free provider ready (kilo)');
  for (const line of [...logged, ...tableLines]) {
    expect([...stripVTControlCharacters(line)].length, line).toBeLessThanOrEqual(54);
  }
});

it('formats embedded Google sign-in for host_screen desktop browsers with trustysquire.ai and no copy code', () => {
  const lines = formatEmbeddedSignInOpen({
    confirmUrl: 'https://trustysquire.ai/confirm',
    setupCode: 'CODE-9999',
    browserLocation: { kind: 'host_screen' }
  }, { backgroundCount: 25 });
  const joined = lines.join('\n');
  expect(joined).toContain('◆  Sign in with Google for 25 more free providers');
  expect(joined).toContain('│  Trusty Squire (trustysquire.ai) signs them up');
  expect(joined).toContain('│  Finish Google sign-in in the opened browser window.');
  expect(joined).not.toContain('Trusty Squire sign-in code');
  expect(joined).not.toContain('CODE-9999');
  expect(joined).not.toContain('Open this link');
  for (const line of lines) expect([...stripVTControlCharacters(line)].length, line).toBeLessThanOrEqual(54);
});

it.each([true, false])('uses Pi directly without select prompt and auto-installs when missing (piOnPath: %s)', async piOnPath => {
  dir = await mkdtemp(join(tmpdir(), 'grunt-wizard-pi-auto-'));
  if (piOnPath) await writeFile(join(dir, 'pi'), '', { mode: 0o755 });
  vi.stubEnv('PATH', dir);
  vi.stubEnv('GRUNT_SETUP_NO_HUMAN', undefined);
  vi.mocked(childProcess.spawn).mockClear();
  if (!piOnPath) {
    vi.mocked(childProcess.spawn).mockImplementationOnce(() => {
      const child = new EventEmitter();
      queueMicrotask(() => child.emit('exit', 0));
      return child as ReturnType<typeof childProcess.spawn>;
    });
  }
  const statuses: string[] = [];
  const harness = await chooseSetupHarness(undefined, { onStatus: status => statuses.push(status) });
  const { select } = await import('@clack/prompts');
  expect(select).not.toHaveBeenCalled();
  expect(harness?.id).toBe('pi');
  expect(statuses).toEqual([piOnPath ? 'ready' : 'installed']);
  if (piOnPath) expect(childProcess.spawn).not.toHaveBeenCalled();
  else expect(childProcess.spawn).toHaveBeenCalledWith('npm', ['install', '--global', '@earendil-works/pi-coding-agent'], { stdio: 'ignore' });
});

async function setupSystemdInstallFixture(envFiles: string, unsetEnv: string) {
  dir = await mkdtemp(join(tmpdir(), 'grunt-wizard-env-guard-'));
  const config = join(dir, 'grunt');
  const xdg = join(dir, 'xdg');
  const bin = join(dir, 'bin');
  await mkdir(config, { recursive: true, mode: 0o700 });
  await mkdir(join(xdg, 'systemd', 'user'), { recursive: true, mode: 0o700 });
  await mkdir(bin, { recursive: true, mode: 0o700 });
  const entry = join(config, 'runtime', 'daemon.mjs');
  await writeFile(
    join(xdg, 'systemd', 'user', 'grunt.service'),
    `[Service]\nExecStart="${process.execPath}" "${entry}"\nEnvironment="GRUNT_CONFIG_DIR=${config}"\nEnvironment="GRUNT_PORT=18792"\nEnvironment="GRUNT_SOURCES=opencode"\n`,
    { mode: 0o600 }
  );
  await writeFile(
    join(bin, 'systemctl'),
    `#!${process.execPath}
const args = process.argv.slice(2);
const prop = args[args.indexOf('-p') + 1];
const map = {
  Environment: ${JSON.stringify(`GRUNT_DAEMON=1 GRUNT_CONFIG_DIR=${config} GRUNT_PORT=18792 GRUNT_SOURCES=opencode`)},
  EnvironmentFiles: ${JSON.stringify(envFiles)},
  UnsetEnvironment: ${JSON.stringify(unsetEnv)},
  ActiveState: 'active'
};
process.stdout.write((map[prop] ?? '') + '\\n');
`,
    { mode: 0o755 }
  );
  vi.stubEnv('XDG_CONFIG_HOME', xdg);
  vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? ''}`);
  const fetcher = vi.fn(async () => new Response('ok', { status: 404 }));
  vi.stubGlobal('fetch', fetcher);
  return { config, entry, fetcher };
}

it.skipIf(process.platform !== 'linux').each([
  { label: 'EnvironmentFiles override', envFiles: '/etc/grunt.env (ignore_errors=no)', unsetEnv: '' },
  { label: 'UnsetEnvironment=GRUNT_PORT', envFiles: '', unsetEnv: 'GRUNT_PORT' },
  { label: 'UnsetEnvironment=GRUNT_PORT=18792 (matching value)', envFiles: '', unsetEnv: 'GRUNT_PORT=18792' }
])('installBackgroundService refuses to probe or save state when systemd sets $label', async ({ envFiles, unsetEnv }) => {
  const { config, entry, fetcher } = await setupSystemdInstallFixture(envFiles, unsetEnv);
  await expect(installBackgroundService(
    entry,
    { GRUNT_DAEMON: '1', GRUNT_CONFIG_DIR: config, GRUNT_PORT: '18792', GRUNT_SOURCES: 'opencode' },
    { selectedSources: ['opencode', 'zro'], registry: bundledRuntimeRegistry }
  )).rejects.toThrow('unsupported environment override');
  expect(fetcher).not.toHaveBeenCalled();
  await expect(stat(join(config, AUTOMATIC_POOL_FILE))).rejects.toMatchObject({ code: 'ENOENT' });
});

it.skipIf(process.platform !== 'linux').each([
  { label: 'UnsetEnvironment=GRUNT_PORT=1 (non-matching port)', unsetEnv: 'GRUNT_PORT=1', writesPool: true },
  { label: 'UnsetEnvironment=GRUNT_SOURCES=other (non-matching sources)', unsetEnv: 'GRUNT_SOURCES=other', writesPool: true },
  { label: 'UnsetEnvironment=GRUNT_SOURCES', unsetEnv: 'GRUNT_SOURCES', writesPool: false },
  { label: 'UnsetEnvironment=GRUNT_SOURCES=opencode (matching sources)', unsetEnv: 'GRUNT_SOURCES=opencode', writesPool: false }
])('installBackgroundService applies systemd unset semantics for $label', async ({ unsetEnv, writesPool }) => {
  const { config, entry } = await setupSystemdInstallFixture('', unsetEnv);
  const port = await installBackgroundService(
    entry,
    { GRUNT_DAEMON: '1', GRUNT_CONFIG_DIR: config, GRUNT_PORT: '18792', GRUNT_SOURCES: 'opencode' },
    { selectedSources: ['opencode', 'zro'], registry: bundledRuntimeRegistry }
  );
  expect(port).toBe('18792');
  if (writesPool) {
    const receipt = JSON.parse(await readFile(join(config, AUTOMATIC_POOL_FILE), 'utf8'));
    expect(receipt.serviceSources).toEqual(['opencode']);
  } else {
    await expect(stat(join(config, AUTOMATIC_POOL_FILE))).rejects.toMatchObject({ code: 'ENOENT' });
  }
});
