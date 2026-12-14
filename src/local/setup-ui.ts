import { Writable } from 'node:stream';
import { stripVTControlCharacters } from 'node:util';
import { intro, log, outro, symbol } from '@clack/prompts';
import { Chalk } from 'chalk';

export const SPINNER_FRAMES = ['◒', '◐', '◓', '◑'] as const;

const ANSI_TOKEN = /\x1b\[[0-9;?]*[ -/]*[@-~]|./gu;

export type StyleOutput = { isTTY?: boolean };

/**
 * Setup follows FORCE_COLOR and ignores an empty NO_COLOR. The status
 * dashboard's policy ignores FORCE_COLOR and treats any NO_COLOR as off.
 */
export interface ColorPolicy { forceColor: boolean; emptyNoColorDisables: boolean }
export const SETUP_COLOR_POLICY: ColorPolicy = { forceColor: true, emptyNoColorDisables: false };
export const DASHBOARD_COLOR_POLICY: ColorPolicy = { forceColor: false, emptyNoColorDisables: true };

export function supportsColor(output: StyleOutput = process.stdout, env: NodeJS.ProcessEnv = process.env, policy: ColorPolicy = SETUP_COLOR_POLICY): boolean {
  if (!output.isTTY) return false;
  if (env.NO_COLOR !== undefined && (policy.emptyNoColorDisables || env.NO_COLOR !== '')) return false;
  if (policy.forceColor && env.FORCE_COLOR !== undefined) return env.FORCE_COLOR !== '0';
  return env.TERM !== 'dumb';
}

export function cellWidth(c: string): number {
  const cp = c.codePointAt(0)!;
  if (/\p{Mark}/u.test(c) || cp === 0x200d || cp === 0xfe0f) return 0;
  return cp >= 0x1100 && (cp <= 0x115f || cp === 0x2329 || cp === 0x232a || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe10 && cp <= 0xfe6f) || (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x1f300 && cp <= 0x1faff) || cp >= 0x20000) ? 2 : 1;
}

export function visibleLength(text: string): number {
  return [...stripVTControlCharacters(text)].reduce((sum, c) => sum + cellWidth(c), 0);
}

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
      const size = cellWidth(token);
      if (visible + size > limit) break;
      out += token;
      visible += size;
    }
  }
  return `${out}…${hasAnsi ? '\x1b[0m' : ''}`;
}

function renderClack(render: (output: Writable) => void, color: boolean): string {
  let text = '';
  const capture = new Writable({
    write(chunk, _encoding, callback) {
      text += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString();
      callback();
    }
  });
  render(capture);
  const normalized = color ? text : stripVTControlCharacters(text);
  return normalized.replace(/\n$/, '');
}

export function createSetupUI(output: StyleOutput = process.stdout, env: NodeJS.ProcessEnv = process.env) {
  const color = supportsColor(output, env);
  const chalk = new Chalk({ level: color ? 1 : 0 });
  const line = (text: string) => renderClack(out => log.message(text, { output: out, spacing: 0 }), color);
  return {
    chalk,
    header: (title: string) => renderClack(out => intro(chalk.bold(title), { output: out }), color),
    blank: () => renderClack(out => log.message('', { output: out, spacing: 0 }), color),
    phase: (title: string) => renderClack(out => log.step(chalk.bold(title), { output: out, spacing: 0 }), color),
    phaseActive: (title: string) => renderClack(
      out => log.message(chalk.bold(title), { output: out, spacing: 0, symbol: symbol('active') }),
      color
    ),
    line,
    indent: (text: string) => line(`  ${text}`),
    success: (text: string) => line(`${chalk.green('✓')} ${text}`),
    info: (text: string) => line(chalk.dim(`· ${text}`)),
    warn: (text: string) => line(`${chalk.yellow('!')} ${text}`),
    error: (text: string) => line(`${chalk.red('✗')} ${text}`),
    spinner: (frame: string, label: string, elapsedSeconds: number) => {
      const suffix = elapsedSeconds > 0 ? ` (${elapsedSeconds}s)…` : '…';
      return line(`${chalk.cyan(frame)} ${label}${suffix}`);
    },
    end: (title: string) => {
      const rendered = renderClack(out => outro(chalk.bold(title), { output: out }), color);
      return rendered.trimEnd().split('\n').at(-1) ?? rendered;
    },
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
