import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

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

/** Platform browser openers a native CLI may launch for a sign-in URL. */
const BROWSER_OPENERS = ['open', 'xdg-open', 'x-www-browser', 'www-browser'] as const;

/**
 * Writes `script` as every browser opener in `directory`, so a CLI run with
 * that directory first on PATH reaches the shim instead of a real browser.
 */
export async function writeBrowserOpenerShims(directory: string, script: string, mode: number): Promise<void> {
  for (const name of BROWSER_OPENERS) await writeFile(join(directory, name), script, { mode, flag: 'wx' });
}
