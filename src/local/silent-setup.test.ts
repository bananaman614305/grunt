import * as childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import type * as Prompts from '@clack/prompts';
import { afterEach, expect, it, vi } from 'vitest';
import { wizard, prepareHarnesses, chooseSetupHarness } from './wizard.js';
import { banner } from './banner.js';
import { BrowserSquire } from './setup.js';
import { bundledRegistry } from '../registry.js';
import { readDataSharingConsent } from './data-sharing.js';
import type { Harness } from './harnesses.js';

vi.mock('node:child_process', async original => {
  const actual = await original<typeof childProcess>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});
vi.mock('@clack/prompts', async importOriginal => ({
  ...await importOriginal<typeof Prompts>(),
  ...Object.fromEntries(['text', 'password', 'confirm', 'select', 'multiselect'].map(name => [name, vi.fn(() => { throw new Error(`Unexpected prompt: ${name}`); })]))
}));
let directory: string;
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); if (directory) await rm(directory, { recursive: true, force: true }); });

it.each([[false, false], [false, true], [true, false], [true, true]])('runs the whole setup with zero prompts and enabled sharing sources (TTY: %s, key works: %s)', async (tty, keyWorks) => {
  directory = await mkdtemp(join(tmpdir(), 'grunt-silent-'));
  vi.stubEnv('GRUNT_CONFIG_DIR', directory);
  const inputTTY = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: tty });
  // A terminal stdin can switch to raw mode; the live table uses it to swallow keys.
  const rawMode = Object.getOwnPropertyDescriptor(process.stdin, 'setRawMode');
  const setRawMode = vi.fn(() => process.stdin);
  if (tty) Object.defineProperty(process.stdin, 'setRawMode', { configurable: true, value: setRawMode });
  // Use a property override because Node exposes isTTY differently on pipes.
  const oldTTY = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: tty });
  let output = '';
  vi.spyOn(process.stdout, 'write').mockImplementation(chunk => { output += String(chunk); return true; });
  vi.spyOn(console, 'log').mockImplementation(line => { output += String(line) + '\n'; });
  const ids = ['opencode', 'kilo', 'tokenharbor', 'perch', 'zro'];
  const squire = new BrowserSquire();
  vi.spyOn(squire.credentials, 'list').mockResolvedValue([{ service: 'zro', reference: 'vault://test', field_names: ['api_key'] }]);
  vi.spyOn(squire, 'call').mockImplementation(async name => name === 'operate_drive' ? { status: 'complete', captured: true, session_id: 'zro-tab' } : {});
  vi.spyOn(squire, 'close').mockResolvedValue();
  const configure = vi.fn(async () => undefined);
  const tools: Harness[] = ['Pi', 'Claude Code', 'OpenCode'].map((name, index) => ({ id: (['pi', 'claude', 'opencode'] as const)[index]!, name, binary: 'node', configure,
    check: () => ({ args: [] }), launch: () => `${(['pi', 'claude', 'opencode'] as const)[index]} --grunt` }));
  const run = vi.fn(async () => 'OK');
  const probes: string[] = [];
  try {
    await wizard(undefined, {
      banner: () => banner({ output: { isTTY: false, write: chunk => { output += chunk; return true; } } }),
      preflight: async () => {}, installedSources: async () => '', createSquire: () => squire,
      connectSquire: async () => {}, setup: async () => ({}), installService: async () => {}, checkService: async () => {},
      loadRegistry: async () => ({ registry: { ...bundledRegistry, adapters: bundledRegistry.adapters.filter(adapter => ids.includes(adapter.id)) }, origin: 'bundled' }),
      prepareHarnesses: (port, options) => prepareHarnesses(port, { ...options, harnesses: tools, run }),
      setupFallbacks: async options => {
        expect(options.dataSharingApproved).toEqual(['opencode', 'kilo', 'tokenharbor', 'perch']);
        await options.onSettled?.('opencode', true);
        await options.onSettled?.('kilo', true);
        await options.onSettled?.('tokenharbor', true);
        await options.onSettled?.('perch', false);
        const result = await squire.runs.start({ service: 'zro', plan: 'free', project_name: 'grunt', category: 'ai', cost_cents: 0, recurrence: 'none' });
        await options.onSettled?.('zro', result.run.state === 'completed');
        return { unavailable: ['perch'] };
      },
      checkFallbackServices: async (unavailable, _port, _notify, selected) => {
        probes.push(...selected!);
        if (!keyWorks && selected!.includes('zro')) unavailable.push('zro');
      }
    });
    expect(configure).toHaveBeenCalledTimes(3);
    expect(run).toHaveBeenCalledTimes(3);
    expect(probes).toEqual(['opencode', 'kilo', 'tokenharbor', 'zro']);
    expect(await readDataSharingConsent(directory, ids)).toEqual(['opencode', 'kilo', 'tokenharbor', 'perch']);
    const prompts = await import('@clack/prompts');
    for (const name of ['text', 'password', 'confirm', 'select', 'multiselect'] as const) expect(prompts[name]).not.toHaveBeenCalled();
    // Tool-agnostic Ready footer with API, connected harnesses, grunt.run/harnesses, and usegrunt status.
    const plain = stripVTControlCharacters(output);
    const footer = plain.slice(plain.lastIndexOf('└  Ready!'));
    expect(footer).toBe([
      '└  Ready! Use Grunt with any coding tool:',
      '   API:       http://127.0.0.1:8788 (model: grunt)',
      '   Pi:        pi --grunt',
      '   Claude Code: claude --grunt',
      '   OpenCode:  opencode --grunt',
      '   All tools: grunt.run/harnesses',
      '   Progress:  usegrunt status',
      ''
    ].join('\n'));
    if (!tty) {
      expect(output).not.toMatch(/\x1b\[[0-9;]*m/);
      expect(output).toMatchSnapshot();
    } else {
      expect(plain).toContain('✓ connected');
      expect(plain).toContain(keyWorks ? '✓ ready' : 'skipped (key test failed)');
      expect(plain).toContain('└  Ready! Use Grunt with any coding tool:');
      expect(plain.endsWith('   Progress:  usegrunt status\n')).toBe(true);
      expect(plain).not.toMatch(/disclosure|personally|confirm|goal|approval|dashboard/i);
      // Raw mode while the table is live, and the terminal is restored afterwards.
      expect(setRawMode.mock.calls).toEqual([[true], [false]]);
    }
  } finally {
    if (rawMode) Object.defineProperty(process.stdin, 'setRawMode', rawMode);
    else Reflect.deleteProperty(process.stdin, 'setRawMode');
    if (inputTTY) Object.defineProperty(process.stdin, 'isTTY', inputTTY);
    else Reflect.deleteProperty(process.stdin, 'isTTY');
    if (oldTTY) Object.defineProperty(process.stdout, 'isTTY', oldTTY);
    else Reflect.deleteProperty(process.stdout, 'isTTY');
  }
});

it.each(['present', 'missing', 'install-failed'] as const)('never prompts for a coding agent and uses or auto-installs Pi (%s)', async mode => {
  directory = await mkdtemp(join(tmpdir(), 'grunt-silent-pi-'));
  vi.stubEnv('GRUNT_CONFIG_DIR', directory);
  vi.stubEnv('GRUNT_SETUP_NO_HUMAN', undefined);
  vi.stubEnv('PATH', directory);
  if (mode === 'present') {
    await writeFile(join(directory, 'pi'), '', { mode: 0o755 });
  }
  const inputTTY = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  const rawMode = Object.getOwnPropertyDescriptor(process.stdin, 'setRawMode');
  const oldTTY = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  const setRawMode = vi.fn(() => process.stdin);
  Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: true });
  Object.defineProperty(process.stdin, 'setRawMode', { configurable: true, value: setRawMode });
  Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true });
  vi.mocked(childProcess.spawn).mockClear();
  if (mode !== 'present') {
    vi.mocked(childProcess.spawn).mockImplementationOnce(() => {
      const child = new EventEmitter();
      queueMicrotask(() => child.emit('exit', mode === 'missing' ? 0 : 1));
      return child as ReturnType<typeof childProcess.spawn>;
    });
  }
  let output = '';
  vi.spyOn(process.stdout, 'write').mockImplementation(chunk => { output += String(chunk); return true; });
  vi.spyOn(console, 'log').mockImplementation(line => { output += String(line) + '\n'; });
  const ids = ['kilo', 'zro'];
  try {
    await wizard(undefined, {
      preflight: async () => {},
      installedSources: async () => '',
      connectSquire: async () => 'existing' as const,
      setup: async () => ({}),
      installService: async () => {},
      checkService: async () => {},
      smokeTest: async () => {},
      resumeBackground: async () => {},
      checkFallbackServices: async () => {},
      setupFallbacks: async () => ({ unavailable: [] }),
      loadRegistry: async () => ({ registry: { ...bundledRegistry, adapters: bundledRegistry.adapters.filter(adapter => ids.includes(adapter.id)) }, origin: 'bundled' }),
      approveDataSharing: async () => ({ approved: ids, skipped: [] }),
      chooseHarness: chooseSetupHarness,
      connectHarness: vi.fn(async () => ({ change: undefined, answer: 'ready' }))
    });
    const prompts = await import('@clack/prompts');
    expect(prompts.select).not.toHaveBeenCalled();
    const plain = stripVTControlCharacters(output);
    if (mode === 'present') {
      expect(childProcess.spawn).not.toHaveBeenCalled();
      expect(plain).toContain('✓ Signup helper ready (Pi)');
    } else if (mode === 'missing') {
      expect(childProcess.spawn).toHaveBeenCalledWith('npm', ['install', '--global', '@earendil-works/pi-coding-agent'], { stdio: 'ignore' });
      expect(plain).toContain('✓ Installed Pi signup helper');
    } else {
      expect(childProcess.spawn).toHaveBeenCalledWith('npm', ['install', '--global', '@earendil-works/pi-coding-agent'], { stdio: 'ignore' });
      expect(plain).toContain('! Pi install failed; continuing without Pi');
      expect(plain).toContain('└  Ready! Use Grunt with any coding tool:');
    }
    // Raw mode is always restored on exit (never stuck).
    expect(setRawMode.mock.calls.at(-1)).toEqual([false]);
  } finally {
    if (rawMode) Object.defineProperty(process.stdin, 'setRawMode', rawMode);
    else Reflect.deleteProperty(process.stdin, 'setRawMode');
    if (inputTTY) Object.defineProperty(process.stdin, 'isTTY', inputTTY);
    else Reflect.deleteProperty(process.stdin, 'isTTY');
    if (oldTTY) Object.defineProperty(process.stdout, 'isTTY', oldTTY);
    else Reflect.deleteProperty(process.stdout, 'isTTY');
  }
});
