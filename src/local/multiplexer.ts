import { randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { constants } from 'node:fs';
import { delimiter, join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { SourceError } from './source-contract.js';
import { missingBinaryMessage } from './dependency-hints.js';
import { killProcessGroup } from './process-utils.js';
const exec = promisify(execFile);
export async function executable(name: string) {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    try { const path = join(dir, name); await access(path, constants.X_OK); return path; } catch { /* next PATH entry */ }
  }
  throw new SourceError('not_installed', missingBinaryMessage(name, `${name} is not installed or executable on PATH`));
}
export interface Multiplexer {
  start(id: string, cwd: string, binary: string, continuation?: string): Promise<void>;
  send(id: string, prompt: string): Promise<void>;
  stop(id: string): Promise<void>;
  close?(): Promise<void>;
}
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
export class Tmux implements Multiplexer {
  private socket = `grunt-local-${process.pid}-${randomUUID()}`;
  private closed = false;
  private launches = new Set<Promise<unknown>>();
  private async run(args: string[], input?: string) {
    const command = exec(await executable('tmux'), args, { timeout: 5000, maxBuffer: 65536 });
    if (input !== undefined) command.child.stdin?.end(input);
    return command;
  }
  async start(id: string, cwd: string, binary: string, continuation?: string) {
    // Keep the private server alive across empty-session handoffs. Closing the
    // daemon kills this socket explicitly, without touching the user's server.
    if (this.closed) throw new SourceError('upstream', 'grunt multiplexer is closed');
    const launch = this.run(['-L', this.socket, 'new-session', '-d', '-s', id, '-c', cwd, '-x', '180', '-y', '50', `${quote(binary)} --cwd ${quote(cwd)}${continuation ? ` --continue ${quote(continuation)}` : ''}`, ';', 'set-option', '-s', 'exit-empty', 'off']);
    this.launches.add(launch);
    try { await launch; } finally { this.launches.delete(launch); }
  }
  async send(id: string, prompt: string) {
    // Bracketed paste preserves multiline transcripts and avoids shell/key interpretation.
    await this.run(['-L', this.socket, 'load-buffer', '-b', id, '-'], prompt);
    try { await this.run(['-L', this.socket, 'paste-buffer', '-p', '-b', id, '-t', `${id}:0.0`]); }
    finally { await this.run(['-L', this.socket, 'delete-buffer', '-b', id]); }
    await this.run(['-L', this.socket, 'send-keys', '-t', `${id}:0.0`, 'Enter']);
  }
  async close() {
    this.closed = true;
    await Promise.allSettled([...this.launches]);
    await this.run(['-L', this.socket, 'kill-server']).catch(() => {});
  }
  async stop(id: string) { await this.run(['-L', this.socket, 'kill-session', '-t', id]).catch(() => {}); }
}

export async function openSandboxPane(
  command: { binary: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv },
  signal: AbortSignal
) {
  const tmux = await executable('tmux');
  const directory = await mkdtemp(join(tmpdir(), 'grunt-pty-'));
  const socket = ['-S', join(directory, 'tmux.sock')];
  const env = { PATH: '/usr/bin:/bin', HOME: directory, LANG: command.env.LANG };
  const server = spawn(tmux, [...socket, '-f', '/dev/null', '-D'], { env, stdio: 'ignore', detached: true, shell: false });
  const exited = once(server, 'close').catch(() => {});
  server.on('error', () => {});
  const limit = new AbortController();
  const active = AbortSignal.any([signal, limit.signal]);
  const run = (args: string[], activeSignal?: AbortSignal) => exec(tmux, [...socket, ...args], {
    env, timeout: 2000, maxBuffer: 256 * 1024, ...(activeSignal ? { signal: activeSignal } : {})
  });
  let closing: Promise<void> | undefined;
  let panePid: number | undefined;
  const pane = 'turn:0.0';
  const readPanePid = async () => {
    const { stdout } = await run(['display-message', '-p', '-t', pane, '#{pane_pid}']);
    const pid = Number(stdout.trim());
    return Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid ? pid : undefined;
  };
  const close = () => closing ??= (async () => {
    const group = panePid ?? await readPanePid().catch(() => undefined);
    if (group) {
      killProcessGroup(group);
      // tmux owns the lead process and can reap it while the server is alive.
      // Descendants may briefly be zombies after a group kill.
      const deadline = performance.now() + 2000;
      while (performance.now() < deadline) {
        try { process.kill(-group, 0); } catch { break; }
        const { stdout } = await exec('/bin/ps', ['-axo', 'pgid=,stat='], { timeout: 500, maxBuffer: 256 * 1024 }).catch(() => ({ stdout: '' }));
        if (!stdout.split('\n').some(line => {
          const [id, state] = line.trim().split(/\s+/);
          return Number(id) === group && state && !state.startsWith('Z');
        })) break;
        await delay(25);
      }
    }
    await run(['kill-server']).catch(() => {});
    if (server.exitCode === null && server.signalCode === null) killProcessGroup(server.pid, 'SIGTERM');
    await exited;
    await rm(directory, { recursive: true, force: true });
  })();
  const runActive = async (args: string[]) => {
    active.throwIfAborted();
    try { return await run(args, active); }
    catch (error) { active.throwIfAborted(); throw error; }
  };
  try {
    while (!(await runActive(['show-options', '-s', 'exit-empty']).then(() => true, () => false))) {
      if (server.exitCode !== null || server.signalCode !== null || !server.pid) throw new SourceError('upstream', 'Private tmux server exited during startup');
      await delay(25, undefined, { signal: active });
    }
    await runActive(['set-option', '-g', 'remain-on-exit', 'on']);
    // tmux treats a trailing semicolon as a command delimiter even in argv.
    // Escape it for tmux. The multi-argument form executes env directly.
    const args = [...Object.entries(command.env).map(([key, value]) => `${key}=${value ?? ''}`), command.binary, ...command.args]
      .map(arg => arg.replace(/;$/, '\\;'));
    const control = spawn(tmux, [...socket, '-C', 'new-session', '-s', 'turn', '-c', command.cwd.replace(/;$/, '\\;'),
      '/usr/bin/env', '-i', ...args], { env, stdio: ['pipe', 'pipe', 'ignore'], shell: false });
    control.on('error', error => limit.abort(error));
    control.stdin.on('error', () => {});
    control.once('exit', () => limit.abort(new SourceError('upstream', 'Private terminal control session exited')));
    let bytes = 0, activity = performance.now(), tail = '', lines = '', output = '', submitted = false, pasteReady = false;
    control.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > 1024 * 1024) {
        limit.abort(new SourceError('upstream', 'Declarative terminal output exceeded limit'));
        return;
      }
      lines += chunk;
      let boundary: number;
      while ((boundary = lines.indexOf('\n')) >= 0) {
        const line = lines.slice(0, boundary);
        lines = lines.slice(boundary + 1);
        const frame = /^%output %\d+ (.*)$/.exec(line);
        if (!frame) continue;
        activity = performance.now();
        const decoded = frame[1]!.replace(/\\([0-7]{3})/g, (_all, octal: string) => String.fromCharCode(parseInt(octal, 8)));
        tail = (tail + decoded).slice(-4096);
        const enabled = tail.lastIndexOf('\x1b[?2004h');
        const disabled = tail.lastIndexOf('\x1b[?2004l');
        if (enabled !== disabled) pasteReady = enabled > disabled;
        if (submitted) output = (output + decoded).slice(-65536);
      }
    });
    while (!(await runActive(['has-session', '-t', 'turn']).then(() => true, () => false))) {
      await delay(25, undefined, { signal: active });
    }
    panePid = await readPanePid();
    // The control client's input closes if Grunt dies. Let tmux then close its pane.
    await runActive(['set-option', '-s', 'exit-unattached', 'on']);
    control.stdin.write('refresh-client -C 180x50\n');
    return {
      async screen({ scrollback = true } = {}) {
        const { stdout } = await runActive(['capture-pane', '-p', '-J', ...(scrollback ? ['-S', '-'] : []), '-t', pane]);
        return stdout.trimEnd();
      },
      async state() {
        const { stdout } = await runActive(['display-message', '-p', '-t', pane, '#{pane_dead}:#{pane_dead_status}']);
        const [dead, status] = stdout.trim().split(':');
        return { exited: dead === '1', succeeded: dead === '1' && status === '0', pasteReady, activity, output };
      },
      async submit(prompt: string, enter = true) {
        active.throwIfAborted();
        if (prompt) {
          const load = run(['load-buffer', '-b', 'prompt', '-'], active);
          load.child.stdin?.on('error', () => {});
          load.child.stdin?.end(prompt);
          await load;
          await runActive(['paste-buffer', '-d', '-p', '-r', '-b', 'prompt', '-t', pane]);
        }
        submitted = true;
        if (enter) await runActive(['send-keys', '-t', pane, 'Enter']);
      },
      close
    };
  } catch (error) {
    await close();
    throw error;
  }
}

export function terminalPasteText(text: string, singleLine = false): string {
  const controls = singleLine ? /[\u0000-\u001f\u007f-\u009f]/gu : /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu;
  return text.replace(/\r\n?/g, '\n').replace(controls, '');
}
