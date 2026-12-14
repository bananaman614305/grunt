import { withHistoricalKilo } from './fixtures/kilo-registry.js';
import { stripVTControlCharacters } from 'node:util';
import * as childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as Prompts from '@clack/prompts';
import { select } from '@clack/prompts';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { legacyPollinationsRegistry } from './fixtures/declarative-transport.js';
import type { setupFallbacks } from './fallback-setup.js';
import { SetupTable } from './setup-table.js';
import { withTerminal } from './terminal.js';
import { chooseSetupHarness, wizard } from './wizard.js';

vi.mock('node:child_process', async original => {
  const actual = await original<typeof childProcess>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});
vi.mock('@clack/prompts', async importOriginal => ({
  ...await importOriginal<typeof Prompts>(),
  ...Object.fromEntries(['text', 'password', 'confirm', 'select', 'multiselect'].map(name => [name, vi.fn(() => { throw new Error(`Unexpected prompt: ${name}`); })])),
  isCancel: (value: unknown) => typeof value === 'symbol'
}));
let directory: string | undefined;
afterEach(async () => {
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  if (directory) await rm(directory, { recursive: true, force: true });
  directory = undefined;
});

// A small terminal model: auto-wrap at the last column, cursor up, erase line,
// erase below. That is all the table writes.
class Screen {
  lines: string[][] = [[]];
  row = 0;
  col = 0;
  private top = 0;
  isTTY = true as const;
  constructor(public columns: number, public rows = 40) {}
  private cell() {
    this.top = Math.max(this.top, this.row - this.rows + 1);
    while (this.lines.length <= this.row) this.lines.push([]);
    return this.lines[this.row]!;
  }
  write(data: string) {
    const pattern = /\x1b\[[0-9;]*m|\x1b\[(\d*)([AJK])|\r|\n|[^\x1b\r\n]/gu;
    for (const [token, count, command] of data.matchAll(pattern)) {
      if (token.startsWith('\x1b[') && token.endsWith('m')) continue;
      if (command === 'A') { this.row = Math.max(this.top, this.row - Number(count || 1)); }
      else if (command === 'K') this.cell().splice(0);
      else if (command === 'J') { this.cell().splice(this.col); this.lines.splice(this.row + 1); }
      else if (token === '\r') this.col = 0;
      else if (token === '\n') { this.row++; this.col = 0; this.cell(); }
      else {
        if (this.col >= this.columns) { this.row++; this.col = 0; }
        const line = this.cell();
        while (line.length < this.col) line.push(' ');
        line[this.col++] = token;
      }
    }
    return true;
  }
  // The model never drops lines, so this is scrollback plus the screen.
  text() { return this.lines.map(line => line.join('').trimEnd()).filter(Boolean); }
}

const rows: [kind: 'tool' | 'source', name: string, status: string][] = [
  ['tool', 'claude-code', 'connecting'], ['source', 'kilo', 'connecting'], ['source', 'pollinations', 'connecting'],
  ['source', 'mistral-vibe', 'connecting'], ['source', 'nous', 'connecting'], ['source', 'kilo', '✓ ready'],
  ['source', 'pollinations', 'skipped (browser could not continue)'], ['tool', 'claude-code', '✓ connected'],
  ['source', 'mistral-vibe', 'skipped (browser could not continue)'], ['source', 'nous', 'needs you (Nous login)']
];

it.each([40, 50, 60, 80])('keeps each row on one line with no stale characters at %i columns', columns => {
  const screen = new Screen(columns);
  const table = new SetupTable(screen);
  const frames: string[] = [];
  const write = screen.write.bind(screen);
  screen.write = (data: string) => { frames.push(data); return write(data); };
  for (const [kind, name, status] of rows) table.set(kind, name, status);
  for (const frame of frames) {
    for (const line of frame.replace(/\x1b\[\d*[AJK]|\r/g, '').split('\n')) expect([...line].length).toBeLessThan(columns);
  }
  const text = screen.text();
  expect(text).toHaveLength(6);
  expect(text[0]).toMatch(/^(type\s+)?name\s+status$/);
  const final = { 'claude-code': '✓ connected', kilo: '✓ ready', pollinations: 'skipped (browser', 'mistral-vibe': 'skipped (browser', nous: 'needs you (Nous login)' };
  for (const [index, [name, status]] of Object.entries(final).entries()) {
    expect(text[index + 1]).toMatch(new RegExp(`^(tool|source)?\\s*${name}\\s+${status.replace(/[()]/g, '\\$&')}`));
  }
});

it.each([1, 4, 12, 40])('summarizes overflowing provider rows without scrolling the live table (%i rows)', height => {
  const screen = new Screen(54, height);
  const table = new SetupTable(screen);
  table.set('source', 'kilo', '✓ ready');
  table.set('source', 'pollinations', 'skipped (browser needs confirmation)');
  const background = Array.from({ length: 44 }, (_, i) => `provider-${i}`);
  for (const id of background) table.set('source', id, 'connecting');
  expect(screen.text()).toEqual(['1 ready · 44 in progress · 1 need attention']);
  table.setBackground(background);
  table.finish();
  expect(screen.text()).toEqual(height === 1 ? ['44 more continue in the background'] : [
    'name         status',
    'kilo         ✓ ready',
    'pollinations skipped (browser needs confirmation)',
    '44 more continue in the background'
  ]);
});

it('auto-installs Pi without prompting and keeps one compact rail list in place through setup', async () => {
  directory = await mkdtemp(join(tmpdir(), 'grunt-setup-table-'));
  vi.stubEnv('GRUNT_CONFIG_DIR', directory);
  vi.stubEnv('GRUNT_SETUP_NO_HUMAN', undefined);
  vi.stubEnv('NO_COLOR', undefined);
  vi.stubEnv('TERM', 'xterm-256color');
  vi.stubEnv('PATH', directory);
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });
  onTestFinished(() => vi.useRealTimers());
  const screen = new Screen(54);
  const frames: string[] = [];
  const write = (chunk: unknown) => { frames.push(String(chunk)); return screen.write(String(chunk)); };
  for (const [name, value] of [['isTTY', true], ['columns', 54]] as const) {
    const previous = Object.getOwnPropertyDescriptor(process.stdout, name);
    Object.defineProperty(process.stdout, name, { configurable: true, value });
    onTestFinished(() => { if (previous) Object.defineProperty(process.stdout, name, previous); else Reflect.deleteProperty(process.stdout, name); });
  }
  for (const [name, value] of [['isTTY', true], ['setRawMode', vi.fn()]] as const) {
    const previous = Object.getOwnPropertyDescriptor(process.stdin, name);
    Object.defineProperty(process.stdin, name, { configurable: true, value });
    onTestFinished(() => { if (previous) Object.defineProperty(process.stdin, name, previous); else Reflect.deleteProperty(process.stdin, name); });
  }
  vi.spyOn(process.stdout, 'write').mockImplementation(write);
  vi.spyOn(process.stderr, 'write').mockImplementation(write);
  // Vitest captures console itself; route it through stdout like Node does.
  vi.spyOn(console, 'log').mockImplementation((line: unknown) => { process.stdout.write(`${String(line)}\n`); });
  const ids = ['kilo', 'pollinations', 'zro', 'nous'];
  const setupRegistry = withHistoricalKilo(legacyPollinationsRegistry);
  const kiloFrames: string[] = [], smokeFrames: string[] = [];
  const installFrames: string[] = [];
  vi.mocked(childProcess.spawn).mockImplementationOnce(() => {
    const child = new EventEmitter();
    installFrames.push(screen.text().at(-1)!);
    vi.advanceTimersByTime(3100);
    installFrames.push(screen.text().at(-1)!);
    queueMicrotask(() => child.emit('exit', 0));
    return child as ReturnType<typeof childProcess.spawn>;
  });
  const { BrowserSquire } = await import('./setup.js');
  const squire = new BrowserSquire();
  vi.spyOn(squire, 'close').mockImplementation(async () => {});
  const signups = vi.fn(async (options: Parameters<typeof setupFallbacks>[0]) => {
    for (const id of options.adapters) {
      // Output from Squire, debug lines and child processes during signups.
      console.log(`squire chatter for ${id}`);
      process.stderr.write(`grunt setup: ${id}: debug\n`);
      if (id === 'zro') await withTerminal(async () => {
        console.log('[sudo] password for grunt:');
        // A row changes while the prompt is still open.
        await options.onAttemptResult?.({ id, status: 'opened', reused: false, stage: 'commit' });
        console.log('tmux installed');
      });
      else await options.onAttemptResult?.(id === 'nous'
        ? { id, status: 'failed', reused: false, stage: 'acquire', reason: 'needs Nous login' }
        : { id, status: 'opened', reused: false, stage: 'commit' });
    }
    return { unavailable: options.adapters.filter(id => id === 'nous') };
  });
  await wizard(undefined, {
    preflight: vi.fn(async () => {}), connectSquire: vi.fn(async () => 'existing' as const),
    setup: vi.fn(async () => ({})), installedSources: vi.fn(async () => ''),
    loadRegistry: vi.fn(async () => ({ registry: { ...setupRegistry, adapters: ids.map(id => setupRegistry.adapters.find(adapter => adapter.id === id)!)
      .map(adapter => ({ ...adapter, status: 'active' as const })) }, origin: 'remote' as const })),
    approveDataSharing: vi.fn(async options => { options.notice?.('Data sharing on: nous. Off: GRUNT_SETUP_NO_DATA_SHARING=1'); return { approved: ids, skipped: [] }; }),
    installService: vi.fn(async () => {}), checkService: vi.fn(async () => {}),
    // Grunt answers only once zro is ready, so three signups run under the compact rail list.
    smokeTest: vi.fn<(port: number, signal: AbortSignal) => Promise<void>>().mockImplementationOnce(async () => {
      smokeFrames.push(screen.text().at(-1)!);
      vi.advanceTimersByTime(2100);
      smokeFrames.push(screen.text().at(-1)!);
      throw new Error('quota exhausted');
    }).mockRejectedValueOnce(new Error('quota exhausted')).mockResolvedValue(),
    resumeBackground: vi.fn(async () => {}),
    checkServiceSources: vi.fn(async () => {}),
    checkFallbackServices: vi.fn(async (_unavailable, _port, _notify, selected) => {
      if (selected?.[0] !== 'kilo') return;
      kiloFrames.push(screen.text().at(-1)!);
      vi.advanceTimersByTime(3100);
      kiloFrames.push(screen.text().at(-1)!);
    }),
    setupFallbacks: signups,
    chooseHarness: chooseSetupHarness, connectHarness: vi.fn(async () => ({ change: undefined, answer: 'ready' })),
    createSquire: () => squire
  });
  const text = screen.text();
  const output = frames.join('');
  // Never prompts with select; installs Pi directly with animated Clack rail spinner.
  expect(select).not.toHaveBeenCalled();
  expect(installFrames).toEqual(['│  ◒ Installing Pi signup helper…', '│  ◒ Installing Pi signup helper (3s)…']);
  expect(childProcess.spawn).toHaveBeenCalledWith('npm', ['install', '--global', '@earendil-works/pi-coding-agent'], { stdio: 'ignore' });
  expect(text).toContain('│  ✓ Installed Pi signup helper');
  expect(kiloFrames).toEqual(['│  ◒ Checking free provider (kilo)…', '│  ◒ Checking free provider (kilo) (3s)…']);
  expect(smokeFrames).toEqual(['│  ◒ Testing live reply from Grunt…', '│  ◒ Testing live reply from Grunt (2s)…']);
  expect(text.some(line => /^│\s+[◒◐◓◑]/.test(line))).toBe(false);
  // Real ANSI styling is emitted on TTY.
  expect(output).toMatch(/\x1b\[\d+m/);
  // No legacy `name status` header in rail mode, and every rendered line fits within 54 visible columns.
  expect(text.some(line => /^name\s+status$/.test(line))).toBe(false);
  for (const line of text) expect([...line].length, line).toBeLessThanOrEqual(54);
  const at = (pattern: RegExp) => text.findIndex(line => pattern.test(line));
  const steps = [
    /^┌  grunt setup$/,
    /^◇  Local setup$/,
    /^│  ✓ Installed Pi signup helper$/,
    /^│  ✓ Local service running \(port \d+\)$/
  ];
  const positions = steps.map(at);
  expect(positions.every(position => position >= 0)).toBe(true);
  expect(positions).toEqual([...positions].sort((a, b) => a - b));
  // Only providers that actually ran sit in the compact rail list (progressive display, no untouched nous row).
  const kiloRow = at(/^│  kilo\s+✓ ready$/);
  expect(kiloRow).toBeGreaterThan(positions.at(-1)!);
  expect(text.slice(kiloRow, kiloRow + 3)).toEqual([
    expect.stringMatching(/^│  kilo\s+✓ ready$/),
    expect.stringMatching(/^│  pollinations\s+✓ ready$/),
    expect.stringMatching(/^│  zro\s+✓ ready$/)
  ]);
  expect(text.some(line => /^│  nous\s+/.test(line))).toBe(false);
  // A terminal prompt printed while the table was paused, above the provider list.
  expect(at(/^\[sudo\] password for grunt:$/)).toBeLessThan(kiloRow);
  expect(at(/^tmux installed$/)).toBe(at(/^\[sudo\] password for grunt:$/) + 1);
  // Output held during signups prints once each.
  for (const id of ['pollinations', 'zro']) expect(text.filter(line => line === `grunt setup: ${id}: debug`)).toHaveLength(1);
  expect(text.some(line => /nous: debug/.test(line))).toBe(false);
  const after = text.slice(kiloRow + 3);
  expect(after).toContain('│  ✓ Signed in — 1 more provider in background');
  expect(after).toContain('└  Ready! Use Grunt with any coding tool:');
  expect(after).toContain('   API:       http://127.0.0.1:8788 (model: grunt)');
  expect(after).toContain('   Pi:        pi --provider grunt --model grunt');
  expect(after).toContain('   All tools: grunt.run/harnesses');
  expect(after).toContain('   Progress:  npx usegrunt status');
});

it('measures ANSI-styled rail rows by visible width and respects NO_COLOR', async () => {
  vi.stubEnv('NO_COLOR', undefined);
  vi.stubEnv('TERM', 'xterm-256color');
  const screen = new Screen(54);
  const frames: string[] = [];
  const write = screen.write.bind(screen);
  screen.write = (data: string) => { frames.push(data); return write(data); };
  const table = new SetupTable(screen, { rail: true });
  table.set('source', 'kilo', '✓ ready');
  table.set('source', 'pollinations', 'skipped (browser needs extra verification step here)');
  table.finish();
  expect(frames.join('')).toMatch(/\x1b\[\d+m/);
  for (const frame of frames) {
    for (const rawLine of frame.replace(/\x1b\[\d*[AJK]|\r/g, '').split('\n')) {
      const plain = stripVTControlCharacters(rawLine);
      if (plain.startsWith('│  pollinations: ')) continue;
      expect([...plain].length, plain).toBeLessThan(54);
    }
  }
  expect(screen.text().join('')).toContain('pollinations: skipped (browser needs extra verification step here)');

  vi.stubEnv('NO_COLOR', '1');
  const plainScreen = new Screen(54);
  const plainFrames: string[] = [];
  const plainWrite = plainScreen.write.bind(plainScreen);
  plainScreen.write = (data: string) => { plainFrames.push(data); return plainWrite(data); };
  const plainTable = new SetupTable(plainScreen, { rail: true });
  plainTable.set('source', 'kilo', '✓ ready');
  plainTable.finish();
  expect(plainFrames.join('')).not.toMatch(/\x1b\[[0-9;]*m/);
  expect(plainScreen.text()).toEqual(['│  kilo ✓ ready']);

  // Piped output (non-TTY) never emits ANSI codes even when FORCE_COLOR=1 is set.
  vi.stubEnv('NO_COLOR', undefined);
  vi.stubEnv('FORCE_COLOR', '1');
  const pipedChunks: string[] = [];
  const pipedOutput = { isTTY: false as const, write: (chunk: string) => { pipedChunks.push(chunk); return true; } };
  const pipedTable = new SetupTable(pipedOutput, { rail: true });
  pipedTable.set('source', 'kilo', '✓ ready');
  pipedTable.finish();
  const { createSetupUI } = await import('./setup-ui.js');
  const pipedUi = createSetupUI(pipedOutput);
  const pipedAll = [pipedChunks.join(''), pipedUi.header('grunt setup'), pipedUi.phase('Local setup'), pipedUi.success('Signup helper ready (Pi)'), pipedUi.end('Ready!')].join('\n');
  expect(pipedAll).not.toMatch(/\x1b\[[0-9;]*m/);
  expect(pipedAll).toContain('┌  grunt setup');
  expect(pipedAll).toContain('│  kilo             ✓ ready');
});

it('holds a line written between two redraws instead of leaving a second header', () => {
  const screen = new Screen(50);
  const table = new SetupTable(screen, { live: false, capture: [screen] });
  table.set('source', 'nous', 'connecting');
  table.start();
  screen.write('✓ squire: signed in\n');
  table.set('source', 'nous', 'needs you (Nous login)');
  expect(screen.text()).toEqual(['name status', 'nous needs you (Nous login)']);
  table.finish();
  expect(screen.text()).toEqual(['name status', 'nous needs you (Nous login)', '✓ squire: signed in']);
});

// Public terminal contract: finish prints full details only for clipped rows.
// These worked widths allow 5 columns for "nous " below 80, and 30 above it.
// Reject both duplicate visible statuses and loss of clipped diagnostics.
it.each([40, 50, 79, 80, 100].flatMap(columns =>
  (['tool', 'source'] as const).flatMap(kind => [false, true].map(clipped => ({ columns, kind, clipped })))
))('prints details only for clipped $kind rows at $columns columns ($clipped)', ({ columns, kind, clipped }) => {
  const screen = new Screen(100);
  const table = new SetupTable(screen);
  const statusWidth = columns - 1 - (columns < 80 ? 5 : 30);
  const status = 'x'.repeat(statusWidth + Number(clipped));
  table.set(kind, 'nous', status);
  // Finish must use the new terminal width, including layout changes.
  screen.columns = columns;
  table.finish();
  const text = screen.text();
  if (!clipped) expect(text).toHaveLength(2);
  expect(text[1]).toBe(`${columns < 80 ? 'nous ' : `${kind.padEnd(7)} nous${' '.repeat(18)}`}${clipped ? `${status.slice(0, -2)}…` : status}`);
  if (clipped) expect(text.slice(2).join('')).toBe(`nous: ${status}`);
});

it('keeps row updates during a prompt and draws them once the prompt ends', async () => {
  const screen = new Screen(50);
  const table = new SetupTable(screen, { live: false, capture: [screen] });
  table.set('source', 'kilo', 'connecting');
  table.set('source', 'zro', 'connecting');
  table.start();
  await table.wait('Signing up zro', async () => {
    table.notice('Open the browser to continue');
    expect(screen.text().at(-1)).toMatch(/^… \d+s Signing up zro$/);
    await withTerminal(async () => {
      screen.write('Verify zro in your browser\n');
      table.set('source', 'kilo', '✓ ready');
      expect(screen.text()).toEqual(['Open the browser to continue', 'Verify zro in your browser']);
      screen.write('Finished verifying zro? yes\n');
    });
    expect(screen.text().at(-1)).toMatch(/^… \d+s Signing up zro$/);
  });
  table.set('source', 'zro', '✓ ready');
  table.finish();
  expect(screen.text()).toEqual(['Open the browser to continue', 'Verify zro in your browser',
    'Finished verifying zro? yes', 'name status', 'kilo ✓ ready', 'zro  ✓ ready']);
});

it('swallows arrow keys while live, hands stdin to a prompt, and keeps Ctrl+C', async () => {
  const screen = new Screen(50);
  const keys = Object.assign(new EventEmitter(), { isTTY: true, setRawMode: vi.fn(), resume: vi.fn(), pause: vi.fn() });
  const table = new SetupTable(screen, { live: false, capture: [screen], input: keys as unknown as NodeJS.ReadStream });
  table.set('source', 'kilo', 'connecting');
  table.start();
  expect(keys.setRawMode.mock.calls).toEqual([[true]]);
  // Raw mode: the terminal does not echo ^[OA or ^[[B into the table.
  keys.emit('data', Buffer.from('\x1bOA\x1b[B'));
  expect(screen.text()).toEqual(['name status', 'kilo connecting']);
  // A prompt owns stdin in cooked mode, then the table takes it back.
  await withTerminal(async () => { expect(keys.setRawMode.mock.calls).toEqual([[true], [false]]); expect(keys.listenerCount('data')).toBe(0); });
  expect(keys.setRawMode.mock.calls).toEqual([[true], [false], [true]]);
  const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
  keys.emit('data', Buffer.from([3]));
  expect(kill).toHaveBeenCalledWith(process.pid, 'SIGINT');
  expect(keys.setRawMode.mock.calls.at(-1)).toEqual([false]);
  table.finish();
  expect(keys.setRawMode.mock.calls).toEqual([[true], [false], [true], [false]]);
  expect(keys.listenerCount('data')).toBe(0);
  expect(screen.text()).toEqual(['name status', 'kilo connecting']);
});

it('ignores keys during the steps before the table appears and restores the terminal at the end', async () => {
  const screen = new Screen(50);
  const keys = Object.assign(new EventEmitter(), { isTTY: true, setRawMode: vi.fn(), resume: vi.fn(), pause: vi.fn() });
  const table = new SetupTable(screen, { live: false, capture: [screen], input: keys as unknown as NodeJS.ReadStream });
  table.captureKeys();
  expect(keys.setRawMode.mock.calls).toEqual([[true]]);
  keys.emit('data', Buffer.from('\x1bOA'));
  // Setup can end before the table is ever shown; the terminal is still restored.
  table.finish();
  expect(keys.setRawMode.mock.calls).toEqual([[true], [false]]);
  expect(keys.pause).toHaveBeenCalledOnce();
  expect(keys.listenerCount('data')).toBe(0);
  table.captureKeys();
  expect(keys.setRawMode).toHaveBeenCalledTimes(2);
});

it('writes non-live steps to its own output and aligns ANSI and wide row names by printed width', () => {
  const written: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const quiet = new SetupTable({ isTTY: false, write: (data: string) => { written.push(data); return true; } }, { live: false });
  quiet.step('Checking data sharing settings');
  expect(written).toEqual(['Checking data sharing settings\n']);
  expect(log).not.toHaveBeenCalled();

});

// Status column per row, in printed cells: the two-cell glyphs take one string index each.
const readyColumns = (lines: string[]) => lines.filter(line => line.includes('ready')).map(line => {
  const index = line.indexOf('ready');
  return index + (line.slice(0, index).includes('模型') ? 2 : 0);
});
const alignedNames: [string, string][] = [['\x1b[1mkilo\x1b[22m', 'ready'], ['模型', 'ready'], ['pollinations', 'ready']];

it.each([40, 100])('aligns ANSI and wide row names by printed width in a live %i-column terminal', columns => {
  const screen = new Screen(columns);
  const table = new SetupTable(screen);
  for (const [name, status] of alignedNames) table.set('source', name, status);
  const statusColumns = readyColumns(screen.text());
  expect(statusColumns).toHaveLength(3);
  expect(new Set(statusColumns).size).toBe(1);
});

it.each([false, true])('aligns ANSI and wide row names by printed width in piped output (rail %s)', rail => {
  const written: string[] = [];
  const table = new SetupTable({ isTTY: false, write: (data: string) => { written.push(data); return true; } }, { rail });
  for (const [name, status] of alignedNames) table.set('source', name, status);
  const statusColumns = readyColumns(stripVTControlCharacters(written.join('')).split('\n'));
  expect(statusColumns).toHaveLength(3);
  expect(new Set(statusColumns).size).toBe(1);
});
