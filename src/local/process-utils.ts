import { spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '');
}

/** Terminal output without ANSI codes or carriage returns. */
export const stripTerminalAnsi = (value: string): string => stripAnsi(value).replaceAll('\r', '');

export function killProcessGroup(pid: number | undefined, signal: NodeJS.Signals = 'SIGKILL'): void {
  if (!pid) return;
  try {
    if (process.platform !== 'win32') process.kill(-pid, signal);
    else process.kill(pid, signal);
  } catch {
    try { process.kill(pid, signal); } catch { /* Process already exited. */ }
  }
}

/** Platform browser openers a native CLI may launch for a sign-in URL. */
const BROWSER_OPENERS = ['open', 'xdg-open', 'x-www-browser', 'www-browser'] as const;

/**
 * Writes `script` as every browser opener in `directory`, so a CLI run with
 * that directory first on PATH reaches the shim instead of a real browser.
 */
export async function writeBrowserOpenerShims(directory: string, script: string, mode: number): Promise<void> {
  for (const name of BROWSER_OPENERS) await writeFile(join(directory, name), script, { mode, flag: 'wx' });
}

export interface RunProcessGroupOptions {
  cwd?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  input?: string | Uint8Array | undefined;
  signal?: AbortSignal | undefined;
  timeoutMs?: number | undefined;
  maxStdoutBytes?: number | undefined;
  maxStderrBytes?: number | undefined;
  maxOutputBytes?: number | undefined;
  ignoreStdout?: boolean | undefined;
  ignoreStderr?: boolean | undefined;
  killGraceMs?: number | undefined;
  descriptors?: readonly number[] | undefined;
  onStdout?: ((chunk: Buffer) => void) | undefined;
}

export interface ProcessGroupResult {
  code: number | null;
  exitSignal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  oversized: boolean;
  timedOut: boolean;
  aborted: boolean;
}

function isProcessGroupAlive(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    if (process.platform !== 'win32') process.kill(-pid, 0);
    else process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function waitForProcessGroupExit(pid: number | undefined, timeoutMs = 250): Promise<void> {
  if (!isProcessGroupAlive(pid)) return;
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline && isProcessGroupAlive(pid)) {
    await delay(5);
  }
}

export async function runProcessGroup(
  binary: string,
  args: readonly string[],
  options: RunProcessGroupOptions = {}
): Promise<ProcessGroupResult> {
  options.signal?.throwIfAborted();
  return new Promise<ProcessGroupResult>((resolveResult, reject) => {
    const hasInput = options.input !== undefined;
    const child = spawn(binary, args, {
      ...(options.cwd ? { cwd: options.cwd } : {}),
      env: options.env ?? process.env,
      stdio: [
        hasInput ? 'pipe' : 'ignore',
        options.ignoreStdout ? 'ignore' : 'pipe',
        options.ignoreStderr ? 'ignore' : 'pipe',
        ...(options.descriptors ?? [])
      ],
      detached: process.platform !== 'win32',
      windowsHide: true
    });
    const maxStdout = options.maxStdoutBytes ?? options.maxOutputBytes ?? 8 * 1024 * 1024;
    const maxStderr = options.maxStderrBytes ?? 65536;
    const maxCombined = options.maxOutputBytes;
    const graceMs = options.killGraceMs ?? 1000;

    const stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBuf = Buffer.alloc(0);
    let combinedBytes = 0;
    let oversized = false;
    let timedOut = false;
    let aborted = false;
    let terminating = false;
    let forceTimer: ReturnType<typeof setTimeout> | undefined;
    let escalatePromise: Promise<void> | undefined;

    const terminate = () => {
      if (terminating) return;
      terminating = true;
      killProcessGroup(child.pid, 'SIGTERM');
      escalatePromise = new Promise<void>(done => {
        forceTimer = setTimeout(() => {
          forceTimer = undefined;
          killProcessGroup(child.pid, 'SIGKILL');
          done();
        }, graceMs);
      });
    };

    const onAbort = () => {
      aborted = true;
      terminate();
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    if (options.signal?.aborted) onAbort();

    const timeoutTimer = options.timeoutMs !== undefined
      ? setTimeout(() => {
        timedOut = true;
        terminate();
      }, options.timeoutMs)
      : undefined;

    const cleanupTimers = () => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      options.signal?.removeEventListener('abort', onAbort);
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      combinedBytes += chunk.length;
      if (stdoutBytes > maxStdout || (maxCombined !== undefined && combinedBytes > maxCombined)) {
        oversized = true;
        stdoutChunks.length = 0;
        terminate();
        return;
      }
      stdoutChunks.push(chunk);
      options.onStdout?.(chunk);
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      combinedBytes += chunk.length;
      if (maxCombined !== undefined && combinedBytes > maxCombined) {
        oversized = true;
        stdoutChunks.length = 0;
        terminate();
        return;
      }
      if (maxStderr <= 0) return;
      if (chunk.length >= maxStderr) {
        stderrBuf = Buffer.from(chunk.subarray(chunk.length - maxStderr));
      } else if (stderrBuf.length + chunk.length > maxStderr) {
        const keep = maxStderr - chunk.length;
        stderrBuf = Buffer.concat([stderrBuf.subarray(stderrBuf.length - keep), chunk], maxStderr);
      } else {
        stderrBuf = stderrBuf.length === 0 ? Buffer.from(chunk) : Buffer.concat([stderrBuf, chunk]);
      }
    });

    if (hasInput && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(options.input);
    }

    child.once('error', error => {
      cleanupTimers();
      if (forceTimer) clearTimeout(forceTimer);
      reject(error);
    });

    child.once('close', async (code, exitSignal) => {
      cleanupTimers();
      if (isProcessGroupAlive(child.pid)) {
        if (terminating && escalatePromise) {
          await escalatePromise;
        }
        if (forceTimer) clearTimeout(forceTimer);
        if (isProcessGroupAlive(child.pid)) {
          killProcessGroup(child.pid, 'SIGKILL');
          await waitForProcessGroupExit(child.pid);
        }
      } else if (forceTimer) {
        clearTimeout(forceTimer);
      }
      resolveResult({
        code,
        exitSignal,
        stdout: oversized ? '' : Buffer.concat(stdoutChunks, stdoutBytes).toString('utf8'),
        stderr: stderrBuf.toString('utf8'),
        oversized,
        timedOut,
        aborted: aborted || Boolean(options.signal?.aborted)
      });
    });
  });
}
