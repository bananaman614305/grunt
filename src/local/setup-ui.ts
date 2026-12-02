import { stripVTControlCharacters } from 'node:util';
import { Chalk } from 'chalk';

export const SPINNER_FRAMES = ['◒', '◐', '◓', '◑'] as const;

const ANSI_TOKEN = /\x1b\[[0-9;?]*[ -/]*[@-~]|./gu;

export type StyleOutput = { isTTY?: boolean };

export function supportsColor(output: StyleOutput = process.stdout, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') return false;
  if (env.FORCE_COLOR !== undefined) return env.FORCE_COLOR !== '0';
  return Boolean(output.isTTY) && env.TERM !== 'dumb';
}

export function visibleLength(text: string): number {
  return [...stripVTControlCharacters(text)].length;
}

// Truncate to at most `width` visible columns while keeping ANSI style codes balanced.
export function fitAnsi(text: string, width: number): string {
  if (width <= 0) return '';
  if (visibleLength(text) <= width) return text;
  const limit = Math.max(0, width - 1);
  let out = '';
  let visible = 0;
  let hasAnsi = false;
  for (const [token] of text.matchAll(ANSI_TOKEN)) {
    if (token.startsWith('\x1b[')) {
      out += token;
      hasAnsi = true;
    } else {
      if (visible >= limit) break;
      out += token;
      visible++;
    }
  }
  return `${out}…${hasAnsi ? '\x1b[0m' : ''}`;
}

export function createSetupUI(output: StyleOutput = process.stdout, env: NodeJS.ProcessEnv = process.env) {
  const chalk = new Chalk({ level: supportsColor(output, env) ? 1 : 0 });
  const bar = chalk.gray('│');
  return {
    chalk,
    header: (title: string) => `${chalk.gray('┌')}  ${chalk.bold(title)}`,
    blank: () => bar,
    phase: (title: string) => `${chalk.green('◇')}  ${chalk.bold(title)}`,
    phaseActive: (title: string) => `${chalk.cyan('◆')}  ${chalk.bold(title)}`,
    line: (text: string) => `${bar}  ${text}`,
    indent: (text: string) => `${bar}    ${text}`,
    success: (text: string) => `${bar}  ${chalk.green('✓')} ${text}`,
    info: (text: string) => `${bar}  ${chalk.dim(`· ${text}`)}`,
    warn: (text: string) => `${bar}  ${chalk.yellow('!')} ${text}`,
    error: (text: string) => `${bar}  ${chalk.red('✗')} ${text}`,
    spinner: (frame: string, label: string, elapsedSeconds: number) => {
      const suffix = elapsedSeconds > 0 ? ` (${elapsedSeconds}s)…` : '…';
      return `${bar}  ${chalk.cyan(frame)} ${label}${suffix}`;
    },
    end: (title: string) => `${chalk.gray('└')}  ${chalk.bold(title)}`,
    footerRow: (label: string, value: string) => `   ${chalk.dim(label.padEnd(10))} ${value}`,
    status: (text: string) => {
      if (text.startsWith('✓')) return chalk.green(text);
      if (text.startsWith('✗')) return chalk.red(text);
      if (text.startsWith('skipped') || text.startsWith('needs you')) return chalk.yellow(text);
      return chalk.dim(text);
    }
  };
}

export type SetupUI = ReturnType<typeof createSetupUI>;

export function wrapWords(text: string, maxWidth: number): string[] {
  if (maxWidth <= 0 || visibleLength(text) <= maxWidth) return [text];
  const lines: string[] = [];
  let current = '';
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (!current) current = word;
    else if (visibleLength(current) + 1 + visibleLength(word) <= maxWidth) current += ` ${word}`;
    else { lines.push(current); current = word; }
  }
  if (current) lines.push(current);
  return lines.length ? lines : [''];
}
