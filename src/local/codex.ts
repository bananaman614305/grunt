import { providerLiveness } from './provider-liveness.js';
import { observeAttemptDispatch } from './diagnostic-types.js';
import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { userTurns } from './harness.js';
import { executable } from './multiplexer.js';
import { runProcessGroup } from './process-utils.js';
import { preventReplay, replayTimeout, SourceError } from './source-contract.js';
import type { ModelRequest } from './source-contract.js';

function failure(output: string) {
  const code = /usage.limit|quota|rate.limit|limit.reached|too many requests|credits.*exhausted/i.test(output) ? 'quota'
    : /not logged in|logged out|sign.in|log.in|authentication|unauthorized|token.*expired/i.test(output) ? 'logged_out' : 'upstream';
  return new SourceError(code, `Codex request failed (${code})`);
}
export class Codex {
  readonly id = 'codex';
  private sessions = new Map<string, string>();
  private busy = new Set<string>();
  private shutdown = new AbortController();
  constructor(private options: { model?: string; timeout?: number } = {}) {}
  private async run(args: string[], cwd: string | undefined, signal: AbortSignal, input?: string) {
    signal.throwIfAborted();
    const binary = await executable('codex');
    signal.throwIfAborted();
    let result;
    try {
      result = await runProcessGroup(binary, args, {
        ...(cwd ? { cwd } : {}),
        ...(input !== undefined ? { input } : {}),
        signal,
        onStdout: chunk => {
          if (input !== undefined && chunk.length) providerLiveness()?.activity();
        }
      });
    } catch {
      signal.throwIfAborted();
      throw new SourceError('not_installed', 'Codex CLI could not start. Install Codex, then run: codex login');
    }
    if (result.aborted || result.timedOut || signal.aborted) {
      throw new SourceError('timeout', 'Codex request timed out or was cancelled');
    }
    if (result.code !== 0 || result.oversized) {
      throw failure(result.stdout + result.stderr);
    }
    return result.stdout + (args[0] === 'login' ? result.stderr : '');
  }
  async available() {
    try { return /Logged in using ChatGPT/i.test(await this.run(['login', 'status'], undefined, AbortSignal.timeout(10000))); }
    catch { return false; }
  }
  async complete(request: ModelRequest, caller: AbortSignal, _output?: () => void, beforeNativeWork?: () => void) {
    const signal = AbortSignal.any([caller, this.shutdown.signal, ...(providerLiveness() ? [] : [AbortSignal.timeout(this.options.timeout ?? 600000)])]);
    let login: string;
    try { login = await this.run(['login', 'status'], undefined, signal); }
    catch (error) {
      caller.throwIfAborted();
      if (this.shutdown.signal.aborted) throw new SourceError('cancelled', 'Codex stopped during shutdown');
      if (signal.aborted) throw replayTimeout('Codex login check timed out', true);
      throw error;
    }
    if (!/Logged in using ChatGPT/i.test(login)) throw new SourceError('logged_out', 'Codex requires an existing ChatGPT login. Run: codex login');
    const turns = userTurns(request), prompt = turns.at(-1);
    if (!prompt) throw new SourceError('upstream', 'No user text in this request');
    const cwd = await realpath(request.cwd);
    const key = (history: string[]) => createHash('sha256').update(JSON.stringify([cwd, history])).digest('hex');
    const prior = turns.length > 1 ? this.sessions.get(key(turns.slice(0, -1))) : undefined;
    const session = prior && !this.busy.has(prior) ? prior : undefined;
    if (session) this.busy.add(session);
    try {
      // Exec options precede resume so workspace-write applies to both commands.
      const args = ['exec', '--json', '--sandbox', 'workspace-write', ...(this.options.model ? ['-m', this.options.model] : []), ...(session ? ['resume', session] : []), '-'];
      observeAttemptDispatch({ account: 'local_session', ...(this.options.model ? { model: this.options.model } : {}) });
      beforeNativeWork?.();
      const output = await this.run(args, cwd, signal, prompt);
      let thread: string | undefined, text = '';
      for (const line of output.split('\n')) {
        if (!line.trim()) continue;
        let event;
        try { event = JSON.parse(line); } catch { continue; }
        if (event.type === 'thread.started') thread = event.thread_id;
        if (event.type === 'error' || event.type === 'turn.failed') throw failure(JSON.stringify(event));
        if (event.type === 'item.completed' && event.item?.type === 'agent_message' && typeof event.item.text === 'string') text = event.item.text;
      }
      if (!text) throw new SourceError('upstream', 'Codex returned no assistant text');
      if (thread || session) this.sessions.set(key(turns), thread ?? session!);
      return { text };
    } catch (error) {
      caller.throwIfAborted();
      if (this.shutdown.signal.aborted) throw new SourceError('cancelled', 'Codex stopped during shutdown');
      throw preventReplay(error, 'Codex failed after starting the turn');
    } finally { if (session) this.busy.delete(session); }
  }
  async close() { this.shutdown.abort(); }
}
