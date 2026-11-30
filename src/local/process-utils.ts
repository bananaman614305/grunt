import type { ChildProcess } from 'node:child_process';

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

// Strips ANSI CSI and OSC escape sequences from CLI tool output.
export function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '');
}

export function killProcessGroup(pid: number | undefined, signal: NodeJS.Signals = 'SIGKILL'): void {
  if (!pid) return;
  try {
    if (process.platform !== 'win32') process.kill(-pid, signal);
    else process.kill(pid, signal);
  } catch {
    try { process.kill(pid, signal); } catch { /* Process already exited. */ }
  }
}

export function terminateProcessGroup(child: Pick<ChildProcess, 'pid' | 'kill' | 'once'>, graceMs = 1000): NodeJS.Timeout | undefined {
  killProcessGroup(child.pid, 'SIGTERM');
  const timer = setTimeout(() => killProcessGroup(child.pid, 'SIGKILL'), graceMs);
  timer.unref();
  child.once('close', () => clearTimeout(timer));
  return timer;
}
