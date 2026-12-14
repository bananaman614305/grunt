import { observeTerminal } from './terminal.js';
import { createSetupUI, fitAnsi, SPINNER_FRAMES, visibleLength } from './setup-ui.js';
import type { SetupUI } from './setup-ui.js';

// Pads by printed width, so ANSI colors and wide glyphs keep the status column aligned.
const padVisible = (text: string, width: number) => text + ' '.repeat(Math.max(0, width - visibleLength(text)));

type Output = Pick<NodeJS.WriteStream, 'write' | 'isTTY'> & { columns?: number; rows?: number };
type Input = Pick<NodeJS.ReadStream, 'isTTY' | 'setRawMode' | 'resume' | 'pause' | 'on' | 'off'>;
type Stream = Pick<NodeJS.WriteStream, 'write'>;
type Write = NodeJS.WriteStream['write'];

export interface SetupTableOptions {
  // false: collect rows but draw nothing until start(). Setup prints its
  // preliminary steps first and shows the table only for the signups.
  live?: boolean;
  // Streams whose other writes are held while the table is live, so nothing
  // lands between two redraws. Defaults to stdout and stderr for stdout.
  capture?: Stream[];
  // Keys pressed while the table is live. Defaults to stdin for stdout.
  input?: Input;
  // Render inside the Clack rail with animated spinner and compact provider list.
  rail?: boolean;
}

export type WaitAnnouncement = boolean | { tty?: boolean; log?: boolean };

// One terminal region for setup. Pipes receive each completed row once.
export class SetupTable {
  private rows = new Map<string, { kind: string; name: string; status: string }>();
  private drawn: string[] = [];
  private started = false;
  private live: boolean;
  private rail: boolean;
  private status = '';
  private background = 0;
  private frame = 0;
  private waits = new Set<{ label: string | (() => string); started: number; visibleLabel?: string }>();
  private ticker: NodeJS.Timeout | undefined;
  private held: string[] = [];
  private hooks: { stream: Stream; write: Write }[] = [];
  private write: (text: string) => void;
  private capture: Stream[];
  private stopObserving: (() => void) | undefined;
  private paused = false;
  private done = false;
  private input: Input | undefined;
  private raw = false;
  private stopKeys: (() => void) | undefined;
  constructor(private output: Output = process.stdout, options: SetupTableOptions = {}) {
    this.live = options.live ?? true;
    this.rail = options.rail ?? false;
    this.capture = options.capture ?? (output === process.stdout ? [process.stdout, process.stderr] : []);
    this.input = options.input ?? (output === process.stdout ? process.stdin : undefined);
    const write = output.write;
    this.write = text => { write.call(output, text); };
  }
  private cachedUI: SetupUI | undefined;
  private ui() {
    return this.cachedUI ??= createSetupUI(this.output);
  }
  set(kind: 'tool' | 'source', name: string, status: string) {
    this.rows.set(`${kind}:${name}`, { kind, name, status });
    if (!this.live) return;
    // While a prompt owns the terminal, keep the update and draw on resume.
    if (this.output.isTTY) { if (!this.done && !this.paused) this.draw(); }
    else if (status !== 'connecting' && !status.startsWith('waiting')) this.printRow(kind, name, status);
  }
  setBackground(sources: readonly string[]) {
    for (const id of sources) this.rows.delete(`source:${id}`);
    this.background = sources.length;
    if (this.output.isTTY && this.tableVisible()) this.redraw();
  }
  rowCount() {
    return this.rows.size;
  }
  // Show the table and keep it in one place until finish().
  start() {
    if (this.live) return;
    this.live = true;
    if (!this.output.isTTY) {
      for (const row of this.rows.values()) if (row.status !== 'connecting' && !row.status.startsWith('waiting')) this.printRow(row.kind, row.name, row.status);
      return;
    }
    this.watch();
    this.captureKeys();
    this.redraw();
  }
  private watch() {
    if (this.stopObserving) return;
    this.hook();
    // A prompt (for example browser verification) owns the terminal: remove
    // the table, let the prompt print, then draw the table again below it.
    this.stopObserving = observeTerminal(busy => {
      if (busy && !this.paused) {
        this.paused = true;
        this.erase();
        this.unhook();
        this.flush();
      } else if (!busy && this.paused) {
        this.paused = false;
        this.hook();
        this.draw();
      }
    });
  }
  // Keep one elapsed-time line, including before the table starts and after it
  // finishes. A nested wait describes the work currently blocking its caller.
  async wait<T>(label: string | (() => string), task: () => Promise<T>, announce: WaitAnnouncement = false): Promise<T> {
    const ttyImmediate = typeof announce === 'boolean' ? announce : Boolean(announce.tty);
    const logAnnounce = typeof announce === 'boolean' ? announce : Boolean(announce.log);
    if (!this.output.isTTY) {
      if (logAnnounce) {
        const text = typeof label === 'function' ? label() : label;
        this.step(this.rail ? this.ui().spinner(SPINNER_FRAMES[0], text, 0) : `… ${text}`);
      }
      return task();
    }
    if (this.waits.size === 0) this.frame = 0;
    const wait = { label, started: performance.now() };
    this.waits.add(wait);
    const draw = () => { this.watch(); this.redraw(); };
    // A quick background or cleanup operation need not flash a new line.
    if (ttyImmediate || this.tableVisible() || this.stopObserving) draw();
    this.ticker ??= setInterval(() => {
      if (this.rail) this.frame = (this.frame + 1) % SPINNER_FRAMES.length;
      draw();
    }, this.rail ? 250 : 1000).unref();
    try { return await task(); }
    finally {
      if (this.waits.delete(wait)) {
        if (this.waits.size === 0) this.stopTicker();
        if (this.tableVisible() || (this.waits.size && this.stopObserving)) this.redraw();
        else {
          this.erase();
          this.stopWatching();
        }
      }
    }
  }
  // Human action can be required while an automated step is still running.
  notice(line: string) {
    const redraw = this.drawn.length > 0;
    if (redraw) this.erase();
    this.write(`${line}\n`);
    if (redraw) this.redraw();
  }
  private redraw() {
    if (!this.paused) this.draw();
  }
  private stopTicker() {
    clearInterval(this.ticker);
    this.ticker = undefined;
  }
  private stopWatching() {
    this.stopObserving?.();
    this.stopObserving = undefined;
    this.paused = false;
    this.unhook();
    this.flush();
  }
  private tableVisible() {
    return this.live && !this.done;
  }
  // From now until finish(), keys pressed on the terminal are read and ignored
  // instead of echoing into setup's output. A prompt that owns the terminal
  // gets stdin back in its normal mode.
  captureKeys() {
    if (this.stopKeys || this.done || !this.output.isTTY) return;
    this.stopKeys = observeTerminal(busy => { if (busy) this.release(); else this.listen(); });
  }
  // A key pressed in cooked mode echoes into setup's output (an arrow key prints
  // ^[OA). Read keys in raw mode and ignore them; Ctrl+C still interrupts setup.
  private key = (data: Buffer) => {
    if (!data.includes(3)) return;
    this.release();
    process.kill(process.pid, 'SIGINT');
  };
  private listen() {
    if (this.raw || !this.input?.isTTY) return;
    this.input.setRawMode(true);
    this.raw = true;
    this.input.on('data', this.key);
    this.input.resume();
  }
  private release() {
    if (!this.raw || !this.input) return;
    this.input.off('data', this.key);
    this.input.setRawMode(false);
    this.input.pause();
    this.raw = false;
  }
  // A setup step that happens while the table is live: one status line inside
  // the table region. Before start() it is a plain line.
  step(line: string) {
    if (!this.live || this.done) { this.write(`${line}\n`); return; }
    if (!this.output.isTTY) { this.write(`${line}\n`); return; }
    this.status = line;
    if (!this.paused) this.draw();
  }
  finish() {
    // Keys go back to the terminal even when the table never went live.
    this.stopKeys?.();
    this.release();
    if (this.done) return;
    this.waits.clear();
    this.stopTicker();
    if (!this.output.isTTY) { this.done = true; return; }
    const showTable = this.tableVisible();
    const columns = this.width();
    let visibleRows: string[] = [];
    if (showTable) {
      this.status = '';
      const layout = this.layout(columns);
      if (!layout.compact) visibleRows = layout.rowTexts;
      this.redraw();
      if (this.drawn.length) this.write('\n');
    } else this.erase();
    this.done = true;
    this.drawn = [];
    this.stopWatching();
    for (const [index, row] of [...this.rows.values()].entries()) {
      if (visibleLength(visibleRows[index] ?? '') > Math.max(1, columns - 1)) {
        const detail = `${row.name}: ${row.status}`;
        this.write(`${this.rail ? this.ui().line(detail) : detail}\n`);
      }
    }
  }
  private printRow(kind: string, name: string, status: string) {
    if (this.rail) {
      this.write(`${this.ui().line(`${padVisible(name, 16)} ${status}`)}\n`);
      return;
    }
    if (!this.started) { this.write('type    name                  status\n'); this.started = true; }
    this.write(this.line(kind, name, status) + '\n');
  }
  private hook() {
    for (const stream of this.capture) {
      const write = stream.write;
      this.hooks.push({ stream, write });
      stream.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
        this.held.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString());
        const callback = rest.find(item => typeof item === 'function') as (() => void) | undefined;
        if (callback) queueMicrotask(callback);
        return true;
      }) as Write;
    }
  }
  private unhook() {
    for (const { stream, write } of this.hooks.splice(0).reverse()) stream.write = write;
  }
  private flush() {
    const held = this.held.splice(0).join('');
    if (held) this.write(held.endsWith('\n') ? held : `${held}\n`);
  }
  private line(kind: string, name: string, status: string) {
    return `${kind.padEnd(7)} ${padVisible(name, 21)} ${status}`;
  }
  private width() {
    const columns = this.output.columns;
    return columns && columns > 0 ? columns : 80;
  }
  private rowLines(columns: number): { header?: string; rows: string[] } {
    const rows = [...this.rows.values()];
    if (!rows.length) return { rows: [] };
    // Leave the last column empty: some terminals wrap when it is written.
    const width = Math.max(1, columns - 1);
    if (this.rail) {
      const ui = this.ui();
      const contentWidth = Math.max(1, width - 3);
      const nameWidth = Math.min(Math.max(4, ...rows.map(row => visibleLength(row.name))), Math.max(4, Math.floor(contentWidth / 3)));
      return {
        rows: rows.map(row => ui.line(`${padVisible(fitAnsi(row.name, nameWidth), nameWidth)} ${ui.status(row.status)}`))
      };
    }
    if (columns >= 80) {
      return {
        header: 'type    name                  status',
        rows: rows.map(row => this.line(row.kind, row.name, row.status))
      };
    }
    // Narrow terminals (phones) drop the type column and shorten the name.
    const nameWidth = Math.min(Math.max(4, ...rows.map(row => visibleLength(row.name))), Math.max(4, Math.floor(width / 3)));
    return {
      header: `${'name'.padEnd(nameWidth)} status`,
      rows: rows.map(row => `${padVisible(fitAnsi(row.name, nameWidth), nameWidth)} ${row.status}`)
    };
  }
  private height() {
    const rows = this.output.rows;
    return rows && rows > 0 ? rows : 24;
  }
  private layout(columns: number) {
    const ui = this.rail ? this.ui() : undefined;
    const current = [...this.waits].at(-1);
    const label = typeof current?.label === 'function' ? current.label() : current?.label;
    if (current && label !== undefined && label !== current.visibleLabel) {
      if (current.visibleLabel !== undefined) current.started = performance.now();
      current.visibleLabel = label;
    }
    const elapsed = current ? Math.floor((performance.now() - current.started) / 1000) : 0;
    const status = current
      ? (ui ? ui.spinner(SPINNER_FRAMES[this.frame % SPINNER_FRAMES.length]!, label ?? '', elapsed) : `… ${elapsed}s ${label}`)
      : this.status;
    const footer = status ? [status] : [];
    if (!this.tableVisible()) return { lines: footer, compact: false, rowTexts: [] as string[] };
    const { header, rows } = this.rowLines(columns);
    const background = !this.rail && this.background ? `${this.background} more continue in the background` : '';
    const lines = [...(header ? [header] : []), ...rows, ...(background ? [background] : []), ...footer];
    if (lines.length <= this.height()) return { lines, compact: false, rowTexts: rows };
    const all = [...this.rows.values()];
    const ready = all.filter(row => row.status.startsWith('✓')).length;
    const pending = all.filter(row => row.status === 'connecting' || row.status.startsWith('waiting')).length;
    const attention = all.length - ready - pending;
    const summaryText = [ready ? `${ready} ready` : '', pending ? `${pending} in progress` : '',
      attention ? `${attention} need attention` : ''].filter(Boolean).join(' · ');
    const summary = summaryText ? (ui ? ui.line(summaryText) : summaryText) : '';
    return { lines: [summary, background, status].filter(Boolean).slice(-this.height()), compact: true, rowTexts: [] as string[] };
  }
  // The cursor stays on the last row. Bound movement to the visible screen
  // even if a resize reflowed or scrolled the previous frame.
  private rewind(columns: number) {
    if (!this.drawn.length) return '';
    const rowsAbove = this.drawn.slice(0, -1).reduce((total, line) => total + Math.max(1, Math.ceil(visibleLength(line) / columns)), 0);
    const up = Math.min(rowsAbove, this.height() - 1);
    return `${up ? `\x1b[${up}A` : ''}\r`;
  }
  private erase() {
    if (this.drawn.length) this.write(`${this.rewind(this.width())}\x1b[J`);
    this.drawn = [];
  }
  private draw() {
    const columns = this.width();
    const lines = this.layout(columns).lines.map(line => fitAnsi(line, Math.max(1, columns - 1)));
    let frame = this.rewind(columns);
    frame += lines.map(line => `\x1b[2K${line}`).join('\r\n');
    frame += '\x1b[J\r';
    this.write(frame);
    this.drawn = lines;
  }
}
