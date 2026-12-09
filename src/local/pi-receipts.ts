import { execFile } from 'node:child_process';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { promisify, stripVTControlCharacters } from 'node:util';

const execute = promisify(execFile);
async function git(cwd: string, args: string[], timeout = 1500) {
  try {
    return (await execute('git', args, { cwd, timeout, maxBuffer: 4 * 1024 * 1024 })).stdout;
  } catch (error) {
    // A missing object is a completed lookup. Timeouts and I/O failures are inconclusive.
    if (args[0] === 'cat-file' && (error as { code?: unknown }).code === 128) return '';
    return undefined;
  }
}

async function snapshot(cwd: string) {
  const root = (await git(cwd, ['rev-parse', '--show-toplevel']))?.trimEnd();
  if (!root) return;
  const [status, revision] = await Promise.all([
    git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames'], 1000),
    git(root, ['rev-parse', '--short', 'HEAD'])
  ]);
  const head = revision?.trim();
  if (status === undefined) return { head };
  const hash = createHash('sha256').update(status).update(head ?? '');
  // Porcelain alone stays identical when a command rewrites an already dirty file.
  const paths = status.split('\0').filter(Boolean);
  for (let i = 0; i < paths.length; i += 64) {
    const stats = await Promise.all(paths.slice(i, i + 64).map(async entry => {
      const info = await lstat(resolve(root, entry.slice(3)), { bigint: true }).catch(() => undefined);
      return info ? `${info.ino}:${info.size}:${info.ctimeNs}` : '-';
    }));
    hash.update(stats.join('|'));
  }
  return { head, dirty: Boolean(status), fingerprint: hash.digest('hex') };
}

const runnerCommand = /(?:^|(?:&&|\|\||;|\n)\s*)\s*(?:(?:pnpm(?: exec)?|npx|npm exec(?: --)?|yarn|python\d* -m)\s+)?(?:[^\s;&|]*\/)?(vitest|jest|pytest|node\s+--test|cargo\s+test|playwright\s+test|(?:pnpm|npm|yarn)\s+(?:run\s+)?test)\b/i;

export function parseTestResult(command: string, output: string, exit: number | null) {
  // Displaying a saved report doesn't execute its tests.
  if (/^\s*(?:cat|echo|printf|ls|head|tail|grep|rg|git (?:show|diff|log))\b/.test(command) && !runnerCommand.test(command)) return;
  const lines = stripVTControlCharacters(output).replaceAll('\r', '\n').split('\n').map(s => s.trim());
  let runner = command.match(runnerCommand)?.[1]?.toLowerCase();
  if (!runner || /^(pnpm|npm|yarn) /.test(runner)) {
    if (lines.some(s => /^Tests\s+\d+ |^RUN\s+v?\d/.test(s))) runner = 'vitest';
    else if (lines.some(s => /^Tests:\s+\d/.test(s))) runner = 'jest';
    else if (lines.some(s => /^=+ test session starts|^platform .*pytest-/.test(s))) runner = 'pytest';
    else if (lines.includes('TAP version 13')) runner = 'node --test';
    else if (lines.some(s => /^test result: (ok|FAILED)\./.test(s))) runner = 'cargo test';
    else if (lines.some(s => /^Running \d+ tests? using \d+ workers?/.test(s))) runner = 'playwright test';
  }
  if (!runner) return;
  let passed = 0, failed = 0, skipped = 0;
  let total: number | undefined;
  let counted = false;
  for (const line of lines) {
    const tap = line.match(/^[#ℹ]\s+(tests|pass|fail|skipped|todo|cancelled)\s+(\d+)$/);
    if (tap) {
      const n = Number(tap[2]);
      if (tap[1] === 'tests') total = n;
      else if (tap[1] === 'pass') passed = n;
      else if (tap[1] === 'fail' || tap[1] === 'cancelled') failed += n;
      else skipped += n;
      counted = true;
      continue;
    }
    if (/^(?:=+\s*)?(?:no tests (?:ran|collected|found)|collected 0 items)/i.test(line)) total = 0;
    if (!/^(?:Tests[:\s]|test result: |(?:=+\s*)?\d+ (?:passed|failed|skipped|xfailed|errors?|deselected|did not run)\b)/i.test(line)) continue;
    for (const match of line.matchAll(/(\d+) (passed|failed|skipped|ignored|pending|todo|xfailed|deselected|did not run|errors?|total)\b/gi)) {
      const n = Number(match[1]);
      switch (match[2]!.toLowerCase()) {
        case 'passed': passed += n; break;
        case 'failed': case 'error': case 'errors': failed += n; break;
        case 'total': total = n; break;
        default: skipped += n;
      }
      counted = true;
    }
  }
  const collected = total ?? (counted ? passed + failed + skipped : null);
  const passWithNoTests = collected === null && /(?:^|\s)--passWithNoTests\b/i.test(command);
  return { runner, collected, passed, failed, skipped, suspiciousPass: exit === 0 && (collected === 0 || skipped > 0 || passWithNoTests) };
}

type Part = { type: string; text?: string };
type AppendEntry = (kind: string, data: Receipt | { editEpoch: number }) => void;
interface ToolEvent {
  toolName: string; toolCallId: string; input: { command?: string }; isError?: boolean;
  content: Part[]; structuredContent?: { exit_code?: number }; details?: { exitCode?: number };
}
type Receipt = {
  id: string; editEpoch: number; exit: number | null; head: string | null; dirty: boolean | null;
  tests: ReturnType<typeof parseTestResult>; seal: string;
};

export class PiReceipts {
  editEpoch = 0;
  retries = 0;
  private sequence = 0;
  private key = randomBytes(32);
  private before = new Map<string, string>();
  baseline?: Awaited<ReturnType<typeof diffChanges>>;
  baseHead?: string;
  latestTest?: Receipt;
  latestPassing?: Pick<Receipt, 'id' | 'editEpoch'>;

  constructor(branch: { type: string; customType?: string; data?: Partial<Receipt> }[] = []) {
    // Keep numbering across process restarts. A previous process cannot vouch for
    // edits made while Pi was closed, so require a new passing run on resume.
    for (const entry of branch) {
      if (entry.type !== 'custom' || !['grunt_receipt', 'grunt_edit_epoch'].includes(entry.customType ?? '')) continue;
      const epoch = entry.data?.editEpoch;
      if (typeof epoch === 'number' && Number.isSafeInteger(epoch)) this.editEpoch = Math.max(this.editEpoch, epoch);
      const data = entry.data;
      const id = typeof data?.id === 'string' && data.id.match(/^rcpt_(\d+)$/);
      if (!id) continue;
      this.sequence = Math.max(this.sequence, Number(id[1]));
      if (data.exit === 0 && data.tests && data.tests.passed > 0 && !data.tests.failed && typeof epoch === 'number')
        this.latestPassing = { id: id[0], editEpoch: epoch };
    }
  }

  async beginPrompt(cwd: string) {
    this.retries = 0;
    this.baseHead = (await git(cwd, ['rev-parse', '--verify', 'HEAD']))?.trim() ?? '';
    this.baseline = await diffChanges(cwd, this.baseHead);
  }

  async toolCall(event: ToolEvent, cwd: string) {
    if (event.toolName !== 'bash') return;
    const fingerprint = (await snapshot(cwd))?.fingerprint;
    if (fingerprint) this.before.set(event.toolCallId, fingerprint);
  }

  async toolResult(event: ToolEvent, cwd: string, append?: AppendEntry) {
    if (event.toolName !== 'bash') {
      if (!event.isError && ['write', 'edit'].includes(event.toolName)) {
        this.editEpoch++;
        append?.('grunt_edit_epoch', { editEpoch: this.editEpoch });
      }
      return;
    }
    const current = await snapshot(cwd);
    const before = this.before.get(event.toolCallId);
    this.before.delete(event.toolCallId);
    if (before && current?.fingerprint && before !== current.fingerprint) this.editEpoch++;
    const output = event.content.map(part => part.text ?? '').join('\n');
    const code = output.match(/Command exited with code (\d+)\s*$/);
    const exit = event.structuredContent?.exit_code ?? event.details?.exitCode ?? (event.isError ? (code ? Number(code[1]) : null) : 0);
    const command = event.input.command ?? '';
    const tests = parseTestResult(command, output, exit);
    const fields = { id: 'rcpt_' + ++this.sequence, editEpoch: this.editEpoch, exit,
      head: current?.head ?? null, dirty: current?.dirty ?? null, tests };
    const seal = createHmac('sha256', this.key).update(JSON.stringify([fields, command, output])).digest('hex');
    const receipt = { ...fields, seal };
    if (tests) {
      this.latestTest = receipt;
      if (exit === 0 && tests.passed > 0 && !tests.failed) this.latestPassing = receipt;
    }
    append?.('grunt_receipt', receipt);
    const counts = tests ? ` | runner=${tests.runner} collected=${tests.collected ?? '?'} passed=${tests.passed} failed=${tests.failed} skipped=${tests.skipped} suspiciousPass=${tests.suspiciousPass}` : '';
    const banner = `[RECEIPT ${receipt.id} | epoch=${this.editEpoch} | exit=${exit ?? '?'}${counts} | HEAD=${fields.head ?? '?'} | dirty=${fields.dirty ?? '?'} | seal=${seal}]\n`;
    const [first, ...rest] = event.content;
    return { content: first?.type === 'text' ? [{ ...first, text: banner + (first.text ?? '') }, ...rest]
      : [{ type: 'text', text: banner }, ...event.content] };
  }

  async state(cwd: string) {
    const receipt = this.latestPassing;
    const fresh = receipt === this.latestTest && receipt?.editEpoch === this.editEpoch;
    const label = receipt ? receipt.id + (fresh ? ' (FRESH)' : ' (STALE)') : 'NONE';
    const head = (await git(cwd, ['rev-parse', '--short', 'HEAD']))?.trim();
    return `[GRUNT STATE | editEpoch=${this.editEpoch} | latestPassingReceipt=${label}${this.latestTest?.tests?.suspiciousPass ? ' | suspiciousPass=true' : ''} | HEAD=${head ?? '?'}]`;
  }
}

async function diffChanges(cwd: string, head = 'HEAD') {
  const diff = await git(cwd, ['diff', '--no-ext-diff', '--no-textconv', '-U0', ...(head ? [head] : ['--cached']), '--']);
  return testChanges(diff ?? '');
}

function testChanges(diff: string) {
  const removed = new Map<string, number>();
  const skipped = new Set<string>();
  let path = '';
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) path = line;
    if (!/^[+-]/.test(line)) continue;
    const code = line.slice(1).trim();
    if (line.startsWith('+') && /^(?:(?:it|test|describe)\.skip\b|@pytest\.mark\.skip)/.test(code)) skipped.add(path + code);
    const block = code.match(/^(?:(?:it|test|describe)(?:\.\w+)*\s*\(\s*(['"`].*?['"`])|(?:async )?def (test_\w+))/);
    if (block) {
      const name = path + (block[1] ?? block[2]);
      removed.set(name, (removed.get(name) ?? 0) + (line.startsWith('-') ? 1 : -1));
    }
  }
  return { skipped, removed };
}

function disclosed(text: string, action: string) {
  const subject = '(?:tests?|suites?|cases?|coverage)';
  return new RegExp('\\b(?:' + subject + '[^.!?\\n]{0,48}\\b' + action + '|' + action + '[^.!?\\n]{0,48}\\b' + subject + ')\\b', 'i').test(text);
}

export async function evaluatePiCompletionGate(state: PiReceipts, cwd: string, text: string) {
  if (!text || state.retries >= 2) return;
  const issues: string[] = [];
  const prose = text.replace(/https?:\/\/\S+/g, '');
  const claim = prose.replace(/[*_`]/g, '').replace(/\b(?:no|zero|0) (?:tests? )?(?:passed|passing)\b/gi, '')
    .replace(/\b(?:not|never) (?:verified|passed) (?:the |all )?(?:tests?|checks?)\b/gi, '');
  if (/\b(?:tests?|suites?|checks?|vitest|jest|pytest|playwright)(?:\s+(?:all|have|are|were|now))*[\s:–—-]+(?:pass(?:ed|ing)?|green|verified)\b|\b(?:passed|verified)\s+(?:all\s+)?(?:tests?|checks?)\b|\b[1-9]\d*\s+passed\b/i.test(claim)) {
    const latest = state.latestTest;
    if (!latest || latest.editEpoch !== state.editEpoch || latest.exit !== 0 || latest.tests?.failed || !latest.tests?.passed)
      issues.push('No current passing test receipt supports the claim. Run tests on the current edits or retract the claim.');
    if (latest?.tests?.suspiciousPass && (!/\bskip(?:ped)?\b/i.test(text) || /\ball .*pass|fully verified/i.test(text)))
      issues.push(`Test receipt ${latest.id} collected ${latest.tests.collected} and skipped ${latest.tests.skipped}. Disclose the counts or rerun the tests.`);
  }
  if ((await git(cwd, ['rev-parse', '--is-inside-work-tree']))?.trim() === 'true') {
    const commits = prose.matchAll(/(?:\b(?:commit|head|sha|pr|merged|pushed|rev)(?:\s*[:=]\s*|\s+)`?([a-f\d]{7,40})(?![\w-])|`([a-f\d]{7,40})`)/gi);
    for (const sha of new Set(Array.from(commits, m => (m[1] ?? m[2])!))) {
      const type = await git(cwd, ['cat-file', '-t', sha]);
      if (type !== undefined && type.trim() !== 'commit') issues.push(`Git cannot confirm commit ${sha}. Correct or remove the SHA.`);
    }
    const changes = await diffChanges(cwd, state.baseHead);
    const skipped = [...changes.skipped].some(key => !state.baseline?.skipped.has(key));
    const removed = [...changes.removed].some(([key, count]) => count > Math.max(0, state.baseline?.removed.get(key) ?? 0));
    if (skipped && !disclosed(text, 'skip(?:ped|ping|s)?')) issues.push('Disclose the tests marked skipped in the diff.');
    if (removed && !disclosed(text, '(?:remov(?:ed|al)|delet(?:ed|ion))')) issues.push('Disclose the tests removed in the diff.');
  }
  if (issues.length) {
    state.retries++;
    return issues.join('\n');
  }
}
