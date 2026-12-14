import { gruntEnv } from '../brand.js';
import { providerQuotaPolicy } from './quota-policy.js';
import { Chalk } from 'chalk';
import { stripVTControlCharacters } from 'node:util';
import type { PoolSnapshot, PoolState, SourceSnapshot } from './source-status.js';
import type { Harness } from './harnesses.js';
import {
  fetchStatus,
  fetchStatusObservation,
  installedPort,
  isSnapshotStale,
  parsePort,
  providerDisplayName,
  resolvePoolState,
  sanitizeTerminalText as safe
} from './daemon-client.js';

export { fetchStatus, installedPort, parseStatus } from './daemon-client.js';

const poolStateLabels: Record<PoolState, string> = {
  idle: 'idle',
  working: 'working',
  switching: 'switching provider',
  transient_error: 'transient error',
  provider_exhausted: 'provider exhausted',
  globally_exhausted: 'GLOBALLY EXHAUSTED'
};
const labels: Record<string, string> = {
  unknown: '? Unknown', available: '~ Available', ready: '✓ Ready', answering: '→ Answering',
  connecting: '~ Connecting', verifying: '~ Verifying', limited: '! Limited', error: '× Error',
  disabled: '- Disabled', unavailable: '- Unavailable', approval: '! Approval'
};
function cellWidth(c: string) {
  const cp = c.codePointAt(0)!;
  if (/\p{Mark}/u.test(c) || cp === 0x200d || cp === 0xfe0f) return 0;
  return cp >= 0x1100 && (cp <= 0x115f || cp === 0x2329 || cp === 0x232a || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe10 && cp <= 0xfe6f) || (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x1f300 && cp <= 0x1faff) || cp >= 0x20000) ? 2 : 1;
}
function width(value: string) { return [...stripVTControlCharacters(value)].reduce((sum, c) => sum + cellWidth(c), 0); }
function fit(value: string, limit: number, pad = false) {
  const input = safe(value); let output = '', used = 0;
  const clipped = width(input) > limit;
  for (const c of input) {
    const size = cellWidth(c);
    if (used + size > Math.max(0, limit - (clipped ? 1 : 0))) break;
    output += c; used += size;
  }
  if (clipped && limit > 0) { output += '…'; used++; }
  return output + (pad ? ' '.repeat(Math.max(0, limit - used)) : '');
}
function duration(ms: number) { return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`; }
function countdown(until: number, now: number) {
  const seconds = Math.max(0, Math.ceil((until - now) / 1000));
  return seconds < 60 ? `${seconds}s` : seconds < 3600 ? `${Math.ceil(seconds / 60)}m` : `${Math.ceil(seconds / 3600)}h`;
}
export interface DashboardRenderOptions {
  width?: number; height?: number; color?: boolean; now?: number; selected?: number; details?: boolean;
  interactive?: boolean; offline?: boolean; showDisabled?: boolean; notice?: string;
}
export function renderDashboard(snapshot: PoolSnapshot, options: DashboardRenderOptions = {}) {
  const columns = Math.max(20, Math.min(240, Math.floor(options.width ?? 80)));
  const now = options.now ?? Date.now(), chalk = new Chalk({ level: options.color ? 1 : 0 });
  const offline = options.offline || isSnapshotStale(snapshot, now);
  const approvals = new Set(snapshot.sources.filter(source => source.state === 'approval').map(source => source.id));
  const paint = (value: string, state: string) => {
    if (offline) return chalk.gray(value);
    if (state === 'ready' || state === 'available') return state === 'ready' ? chalk.green(value) : chalk.gray(value);
    if (state === 'answering') return chalk.cyan(value);
    if (state === 'connecting' || state === 'verifying') return chalk.blue(value);
    if (state === 'limited' || state === 'approval') return chalk.yellow(value);
    if (state === 'error') return chalk.red(value);
    return chalk.gray(value);
  };
  const all = snapshot.sources;
  const visible = all.filter(s => s.state !== 'disabled' || options.showDisabled);
  const selectedIndex = Math.max(0, Math.min(visible.length - 1, options.selected ?? 0));
  const stateOf = (source: SourceSnapshot) => offline ? 'unknown' : approvals.has(source.id) && !source.active ? 'approval' : source.state;
  const counts = new Map<string, number>();
  for (const source of all) { const state = stateOf(source); counts.set(state, (counts.get(state) ?? 0) + 1); }
  const lines: string[] = [];
  const add = (value = '') => lines.push(value);
  add(chalk.bold('grunt / sources') + (columns >= 60 ? chalk.gray(' · live local status') : ''));
  add(chalk.gray('─'.repeat(columns)));
  if (offline) {
    add(chalk.red(fit('Daemon offline or status stale', columns)));
    add(chalk.gray(fit('Ready sources cannot be confirmed.', columns)));
  } else {
    const ready = all.filter(source => {
      const state = stateOf(source);
      return state === 'ready' || (state === 'answering' && source.lastSuccessAt !== undefined);
    }).length;
    const pieces = [paint(`${ready} ready`, 'ready')];
    const available = counts.get('available') ?? 0;
    const connecting = (counts.get('connecting') ?? 0) + (counts.get('verifying') ?? 0);
    const approval = counts.get('approval') ?? 0;
    if (available) pieces.push(chalk.gray(`${available} available`));
    if (connecting) pieces.push(paint(`${connecting} connecting`, 'connecting'));
    if (approval) pieces.push(paint(`${approval} approval${approval === 1 ? '' : 's'}`, 'approval'));
    if (counts.get('limited')) pieces.push(paint(`${counts.get('limited')} limited`, 'limited'));
    if (counts.get('error')) pieces.push(paint(`${counts.get('error')} error${counts.get('error') === 1 ? '' : 's'}`, 'error'));
    // Wrap summary at separators so narrow panes keep every count legible.
    let line = '';
    for (const piece of pieces) {
      if (line && width(line) + 3 + width(piece) > columns) { add(line); line = piece; }
      else line += (line ? ' · ' : '') + piece;
    }
    add(line);
    const activeLabel = `${snapshot.activeRequests} request${snapshot.activeRequests === 1 ? '' : 's'} active`;
    const { state: poolState, earliestResetAt } = resolvePoolState(snapshot);
    if (poolState === 'globally_exhausted') {
      const reset = earliestResetAt && earliestResetAt > now
        ? ` · next reset in ${countdown(earliestResetAt, now)}`
        : '';
      add(chalk.red(fit(`× GLOBALLY EXHAUSTED${reset} · run usegrunt setup`, columns)));
    } else if (poolState && poolState !== 'idle' && poolState !== 'working') {
      const tag = poolStateLabels[poolState];
      const painted = poolState === 'transient_error' ? chalk.red(tag) : chalk.yellow(tag);
      const plain = `${activeLabel} · ${tag}`;
      add(width(plain) <= columns ? chalk.gray(`${activeLabel} · `) + painted : chalk.gray(fit(plain, columns)));
    } else {
      add(chalk.gray(fit(activeLabel, columns)));
    }
  }
  add();
  const wide = columns >= 72, mid = columns >= 48;
  const sourceWidth = Math.min(19, Math.max(10, Math.floor(columns * (wide ? .23 : .48))));
  const stateWidth = wide ? 17 : columns - sourceWidth - 2;
  const modelWidth = wide ? columns - sourceWidth - stateWidth - 12 : 0;
  add(chalk.gray(fit('SOURCE', sourceWidth, true) + '  ' + fit('STATE', stateWidth, true) + (wide ? '  ' + fit('MODEL', modelWidth, true) + '  ' + fit('REPLY', 6) : '')));
  // Keep source selection visible even in short split panes.
  const hasApproval = !offline && approvals.size > 0;
  const hasHidden = !options.showDisabled && all.some(source => source.state === 'disabled');
  const selectedDetails = options.details ? visible[selectedIndex] : undefined;
  const maintenance = selectedDetails?.maintenance;
  const maintenanceLines = maintenance ? 2 + (maintenance.lastCheckedAt !== undefined ? 1 : 0) : 0;
  const causeLines = selectedDetails?.failureCause && !offline ? 1 : 0;
  const reserved = 4 + (hasApproval ? 2 : 0) + (hasHidden ? 1 : 0) + (options.details ? 7 + maintenanceLines + causeLines : 0);
  let rowLimit = Math.max(1, (options.height ?? 100) - lines.length - reserved);
  if (rowLimit < visible.length) rowLimit = Math.max(1, rowLimit - 1);
  const start = Math.max(0, selectedIndex - rowLimit + 1), rows = visible.slice(start, start + rowLimit);
  if (!rows.length) add(chalk.gray(fit('No source observations yet.', columns)));
  rows.forEach((source, offset) => {
    const state = stateOf(source), selected = start + offset === selectedIndex;
    const title = `${selected && options.interactive !== false ? '>' : ' '} ${providerDisplayName(source.id)}`;
    const label = (labels[state] ?? labels.unknown!) + (source.active > 1 && !offline ? ` (${source.active})` : '');
    const model = source.model ?? 'Not observed';
    const reply = source.lastReplyMs === undefined ? '—' : duration(source.lastReplyMs);
    add((selected ? chalk.bold : (s: string) => s)(fit(title, sourceWidth, true)) + '  ' + paint(fit(label, stateWidth, true), state) + (wide ? '  ' + chalk.gray(fit(model, modelWidth, true)) + '  ' + chalk.gray(fit(reply, 6)) : ''));
  });
  if (rows.length < visible.length) add(chalk.gray(fit(`${start + 1}–${start + rows.length} of ${visible.length} sources${options.interactive === false ? ' · expand pane for all' : ' · ↑↓ to scroll'}`, columns)));
  const disabled = all.filter(source => source.state === 'disabled').length;
  if (disabled && !options.showDisabled) add(chalk.gray(fit(`${disabled} disabled source${disabled === 1 ? '' : 's'} hidden${options.interactive === false ? '' : ' · d to show'}`, columns)));
  if (options.details && visible[selectedIndex]) {
    const selected = visible[selectedIndex]!;
    add(); add(chalk.bold(fit(providerDisplayName(selected.id), columns)));
    add(fit(`Model: ${selected.model ?? 'Not observed'}`, columns));
    if (selected.detail && !offline) add(chalk.gray(fit(selected.detail, columns)));
    if (selected.failureCause && !offline) {
      const http = selected.httpStatus !== undefined ? ` (HTTP ${selected.httpStatus})` : '';
      add(chalk.yellow(fit(`Cause: ${selected.failureCause}${http}`, columns)));
    }
    if (selected.lastSuccessAt) add(chalk.gray(fit(`Last success: ${new Date(selected.lastSuccessAt).toISOString()}`, columns)));
    if (selected.retryAt && !offline) add(chalk.yellow(fit(`Retry in ${countdown(selected.retryAt, now)} (reported or routing cooldown)`, columns)));
    if (maintenance) {
      add(chalk.gray(fit(`Daily check: ${maintenance.outcome ?? 'scheduled'}${maintenance.evidence ? ` · ${maintenance.evidence}` : ''}${maintenance.code ? ` (${maintenance.code})` : ''}`, columns)));
      if (maintenance.lastCheckedAt !== undefined) add(chalk.gray(fit(`Last check: ${new Date(maintenance.lastCheckedAt).toISOString()}`, columns)));
      add(chalk.gray(fit(`Next check: ${offline ? 'status stale' : maintenance.nextCheckAt > now ? `in ${countdown(maintenance.nextCheckAt, now)}` : 'due'}`, columns)));
    }
    const quota = selected.quotaPolicy ?? providerQuotaPolicy(selected.id);
    add(chalk.gray(fit(quota ? `Free quota · ${quota.detail}` : 'Credit balance: not reported', columns)));
  }
  add(); add(chalk.gray('─'.repeat(columns)));
  if (!offline && approvals.size) {
    const ids = [...approvals];
    add(chalk.yellow(fit(`${approvals.size} action${approvals.size === 1 ? '' : 's'} needed · ${ids.map(providerDisplayName).join(', ')}`, columns)));
    const target = ids.length === 1 ? ids[0]! : '<provider>';
    add(fit(`Run usegrunt setup or usegrunt add ${target} to resume.`, columns));
    add(chalk.gray(fit('Other ready sources keep working.', columns)));
  } else if (options.notice) add(chalk.yellow(fit(options.notice, columns)));
  else add(chalk.gray(fit(offline ? 'Run usegrunt setup if the daemon is stopped.' : 'Available = configured; ready = verified reply.', columns)));
  add(chalk.gray(fit(options.interactive === false ? 'Live view: usegrunt status --watch' : mid ? '↑↓ select · enter details · a approvals · d disabled · q close view' : '↑↓ select · enter details · q close', columns)));
  return lines.join('\n');
}

type DashboardOutput = Pick<NodeJS.WriteStream, 'write' | 'on' | 'off'> & { isTTY?: boolean; columns?: number; rows?: number };
type DashboardInput = Pick<NodeJS.ReadStream, 'on' | 'off' | 'resume' | 'pause' | 'isPaused'> & { isTTY?: boolean; isRaw?: boolean; readableFlowing?: boolean | null; ref?: () => unknown; unref?: () => unknown; setRawMode?: (mode: boolean) => unknown };
export interface DashboardOptions {
  port: number; env?: NodeJS.ProcessEnv; signal?: AbortSignal; fetcher?: typeof fetch; interval?: number;
  input?: DashboardInput; output?: DashboardOutput; interactive?: boolean;
}
export interface DashboardHandle { stop(): Promise<void>; done: Promise<void>; pause(): void; resume(): void }
async function resolveWatchSnapshot(snapshot: PoolSnapshot, port: number, fetcher?: typeof fetch, signal?: AbortSignal): Promise<PoolSnapshot> {
  if (snapshot.pool || snapshot.poolState || isSnapshotStale(snapshot)) return snapshot;
  const observation = await fetchStatusObservation(port, fetcher, signal);
  const pool = resolvePoolState(snapshot, observation, Date.now());
  return { ...snapshot, pool, poolState: pool.state };
}

export function startDashboard(options: DashboardOptions): DashboardHandle {
  const input = options.input ?? process.stdin, output = options.output ?? process.stdout;
  if (!output.isTTY || (options.env ?? process.env).TERM === 'dumb' || options.signal?.aborted) return { done: Promise.resolve(), stop: async () => {}, pause: () => {}, resume: () => {} };
  const interactive = options.interactive === true && input.isTTY === true;
  const env = options.env ?? process.env, controller = new AbortController();
  let snapshot: PoolSnapshot = { version: 1, updatedAt: Date.now(), sources: [], activeRequests: 0 };
  let offline = false, selected = 0, details = false, showDisabled = false, notice = '';
  let paused = false, screen = false, closed = false, pendingKey = '';
  let done!: () => void;
  const stopped = new Promise<void>(resolve => { done = resolve; });
  const previousRaw = input.isRaw ?? false, previousPaused = input.isPaused(), previousFlowing = input.readableFlowing;
  const leave = () => { if (screen) { output.write('\u001b[?25h\u001b[?1049l'); screen = false; } };
  const paint = () => {
    if (closed || paused) { leave(); return; }
    if (!screen) { output.write('\u001b[?1049h\u001b[?25l'); screen = true; }
    output.write('\u001b[H\u001b[2J' + renderDashboard(snapshot, { width: output.columns ?? 80, height: output.rows ?? 24, color: env.NO_COLOR === undefined && env.TERM !== 'dumb', selected, details, offline, interactive, showDisabled, notice }));
  };
  const close = () => {
    if (closed) return;
    closed = true; controller.abort();
    process.off('SIGINT', close); process.off('SIGTERM', close); process.off('SIGINT', interrupt); process.off('SIGTERM', terminate); process.off('exit', leave); options.signal?.removeEventListener('abort', close);
    output.off('resize', paint);
    if (interactive) {
      input.off('data', key); input.off('end', close); input.off('close', close);
      input.setRawMode?.(previousRaw);
      // A fresh TTY starts with readableFlowing=null but isPaused()=false.
      // Leaving it resumed after removing our listener keeps the CLI alive.
      if (previousPaused || previousFlowing !== true) { input.pause(); input.unref?.(); }
    }
    leave(); done();
  };
  const signalClose = (signal: 'SIGINT' | 'SIGTERM', handler: () => void) => {
    const ownedElsewhere = process.listeners(signal).some(listener => listener !== handler);
    close();
    // Passive rendering must restore the terminal without replacing setup's
    // existing cancellation behavior or consuming the default signal action.
    if (!ownedElsewhere) {
      let relayed = false;
      const relay = () => { if (!relayed) { relayed = true; clearTimeout(flushDeadline); process.kill(process.pid, signal); } };
      // A custom output may ignore write callbacks; it must not consume Ctrl-C.
      const flushDeadline = setTimeout(relay, 100);
      output.write('', relay);
    }
  };
  const interrupt = () => signalClose('SIGINT', interrupt);
  const terminate = () => signalClose('SIGTERM', terminate);
  const key = (chunk: Buffer | string) => {
    if (closed || paused) return;
    pendingKey += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk;
    while (pendingKey) {
      if ('\u001b[A'.startsWith(pendingKey) || '\u001b[B'.startsWith(pendingKey)) { if (pendingKey.length < 3) break; }
      if (pendingKey.startsWith('\u001b[A')) { selected = Math.max(0, selected - 1); pendingKey = pendingKey.slice(3); }
      else if (pendingKey.startsWith('\u001b[B')) { selected = Math.min(snapshot.sources.filter(s => showDisabled || s.state !== 'disabled').length - 1, selected + 1); pendingKey = pendingKey.slice(3); }
      else {
        const char = pendingKey[0]; pendingKey = pendingKey.slice(1);
        if (char === 'q' || char === '\u0003' || char === '\u0004') { close(); return; }
        if (char === '\r' || char === '\n') details = !details;
        if (char === 'd') { showDisabled = !showDisabled; selected = 0; }
        if (char === 'a') notice = 'Run usegrunt setup in its own terminal to resume approvals.';
      }
    }
    paint();
  };
  process.once('exit', leave);
  if (interactive) { process.once('SIGINT', close); process.once('SIGTERM', close); }
  else { process.prependOnceListener('SIGINT', interrupt); process.prependOnceListener('SIGTERM', terminate); }
  options.signal?.addEventListener('abort', close, { once: true });
  output.on('resize', paint);
  if (interactive) { if (previousFlowing !== true) input.ref?.(); input.setRawMode?.(true); input.on('data', key); input.on('end', close); input.on('close', close); input.resume(); }
  const poll = (async () => {
    while (!closed) {
      try {
        const status = await fetchStatus({ port: options.port, ...(options.fetcher ? { fetcher: options.fetcher } : {}), signal: controller.signal });
        snapshot = await resolveWatchSnapshot(status, options.port, options.fetcher, controller.signal);
        offline = false;
      }
      catch { if (closed) break; offline = true; }
      paint();
      if (!closed) await new Promise<void>(resolve => {
        const finish = () => { clearTimeout(timer); controller.signal.removeEventListener('abort', finish); resolve(); };
        const timer = setTimeout(finish, Math.max(100, options.interval ?? 1000));
        controller.signal.addEventListener('abort', finish, { once: true });
        if (controller.signal.aborted) finish();
      });
    }
  })().finally(close);
  return { done: stopped.then(() => poll), stop: async () => { close(); await poll; }, pause: () => { paused = true; leave(); }, resume: () => { paused = false; paint(); } };
}

export interface StatusCommandOptions { env?: NodeJS.ProcessEnv; input?: DashboardInput; output?: DashboardOutput; fetcher?: typeof fetch; signal?: AbortSignal; interval?: number;
  // Harnesses to look for; a snapshot then ends with an opt-in launch line for each one that is installed and configured.
  harnesses?: readonly Harness[] }
export async function statusCommand(args: string[], options: StatusCommandOptions = {}) {
  const env = options.env ?? process.env, input = options.input ?? process.stdin, output = options.output ?? process.stdout;
  let watch = false, json = false, portText = gruntEnv('PORT', env);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--watch') watch = true;
    else if (arg === '--json') json = true;
    else if (arg === '--port' && args[i + 1] !== undefined) portText = args[++i]!;
    else throw new Error('Usage: usegrunt status [--watch] [--json] [--port <1-65535>]');
  }
  portText ??= String(await installedPort(env));
  const port = parsePort(portText);
  if (json && watch) throw new Error('Use --json for one snapshot or --watch for the terminal dashboard. Run: usegrunt status --watch');
  if (watch && output.isTTY && input.isTTY && env.TERM !== 'dumb') {
    await startDashboard({ ...options, env, input, output, port, interactive: true }).done;
    return;
  }
  let snapshot: PoolSnapshot;
  try { snapshot = await fetchStatus({ port, ...(options.fetcher ? { fetcher: options.fetcher } : {}), ...(options.signal ? { signal: options.signal } : {}) }); }
  catch { throw new Error(`Grunt status unavailable on 127.0.0.1:${port}. Run usegrunt setup if the daemon is stopped.`); }
  if (json) {
    output.write(JSON.stringify(snapshot, null, 2) + '\n');
    return;
  }
  if (watch) {
    snapshot = await resolveWatchSnapshot(snapshot, port, options.fetcher, options.signal);
    output.write(renderDashboard(snapshot, { width: output.columns ?? 80, color: output.isTTY === true && env.NO_COLOR === undefined && env.TERM !== 'dumb', interactive: false }) + '\n');
  } else {
    const { statusReport } = await import('./status-report.js');
    output.write(await statusReport(snapshot, port, options.fetcher ?? fetch, options.signal) + '\n');
  }
  if (!options.harnesses) return;
  const { configuredHarnesses, launchLines } = await import('./harnesses.js');
  const lines = launchLines(await configuredHarnesses([...options.harnesses], env.PATH), port);
  if (lines.length) output.write(lines.join('\n') + '\n');
}
