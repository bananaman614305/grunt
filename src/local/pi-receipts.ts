import { execFile } from 'node:child_process';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { promisify, stripVTControlCharacters } from 'node:util';

const execute = promisify(execFile);
async function runGit(cwd: string, args: string[], timeout = 1500) {
  return (await execute('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '--no-pager', ...args], {
    cwd, timeout, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }
  })).stdout;
}

function git(cwd: string, args: string[], timeout?: number) {
  return runGit(cwd, args, timeout).catch(() => undefined);
}

async function snapshot(cwd: string, sessionFile?: string) {
  const root = (await git(cwd, ['rev-parse', '--show-toplevel']))?.trimEnd();
  if (!root) return;
  const [status, revision] = await Promise.all([
    git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames'], 1000),
    git(root, ['rev-parse', '--short', 'HEAD'])
  ]);
  const head = revision?.trim();
  if (status === undefined) return { head };
  // Pi appends the active transcript between tools and before completion. Keep
  // neighboring files in the fingerprint, even in a dedicated session directory.
  const transcript = sessionFile && resolve(cwd, sessionFile);
  const paths = status.split('\0').filter(entry => entry && resolve(root, entry.slice(3)) !== transcript);
  const hash = createHash('sha256').update(root).update('\0').update(paths.join('\0')).update('\0').update(head ?? '');
  // Porcelain alone stays identical when a command rewrites an already dirty file.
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
    if (/^(?:=+\s*)?(?:(?:Error:\s*)?no (?:tests|test files) (?:ran|collected|found)|collected 0 items)/i.test(line)) total = 0;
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
type ToolPreview = { content?: Part[]; details?: unknown; structuredContent?: unknown };
interface ToolEvent {
  toolName: string; toolCallId: string; input: { command?: string }; isError?: boolean;
  content: Part[]; structuredContent?: { exit_code?: number }; details?: { exitCode?: number };
}
type Receipt = {
  id: string; editEpoch: number; exit: number | null; head: string | null; dirty: boolean | null;
  resultEpoch: number; fingerprint: string | null; uncertainWorktree: boolean;
  tests: ReturnType<typeof parseTestResult>; format?: 'compact' | 'hidden'; seal: string;
};

interface BranchEntry {
  type: string; customType?: string; data?: Partial<Receipt>;
  message?: { role: string; toolCallId?: string; content?: Part[] };
}

function receiptBanner(receipt: Receipt) {
  const { tests, editEpoch, resultEpoch } = receipt;
  const stale = editEpoch !== resultEpoch || receipt.uncertainWorktree ? ' | STALE' : '';
  if (receipt.format === 'hidden') return '';
  if (receipt.format === 'compact') {
    const counts = tests ? ` passed=${tests.passed} failed=${tests.failed} skipped=${tests.skipped}` : '';
    return `[RECEIPT ${receipt.id} | exit=${receipt.exit ?? '?'}${counts}${stale}]\n`;
  }
  const counts = tests ? ` | runner=${tests.runner} collected=${tests.collected ?? '?'} passed=${tests.passed} failed=${tests.failed} skipped=${tests.skipped} suspiciousPass=${tests.suspiciousPass}` : '';
  return `[RECEIPT ${receipt.id} | epoch=${editEpoch} | exit=${receipt.exit ?? '?'}${counts}${stale} | HEAD=${receipt.head ?? '?'} | dirty=${receipt.dirty ?? '?'} | seal=${receipt.seal}]\n`;
}

export class PiReceipts {
  editEpoch = 0;
  retries = 0;
  private sequence = 0;
  private key = randomBytes(32);
  private before = new Map<string, { fingerprint: string | undefined; epoch: number }>();
  private persistEpoch?: AppendEntry;
  private observation?: { command: string; content: Part[]; toolCallId: string };
  private readBranch?: () => BranchEntry[];
  baseline?: Awaited<ReturnType<typeof diffChanges>>;
  baseHead?: string;
  latestTest?: Receipt;
  latestPassing?: Pick<Receipt, 'id' | 'editEpoch'>;

  constructor(branch: BranchEntry[] | (() => BranchEntry[]) = [], private readonly sessionFile?: () => string | undefined) {
    if (typeof branch === 'function') this.readBranch = branch;
    // Keep numbering across process restarts. A previous process cannot vouch for
    // edits made while Pi was closed, so require a new passing run on resume.
    for (const entry of typeof branch === 'function' ? branch() : branch) {
      if (entry.type !== 'custom' || !['grunt_receipt', 'grunt_edit_epoch'].includes(entry.customType ?? '')) continue;
      const epoch = entry.data?.resultEpoch ?? entry.data?.editEpoch;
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

  async toolCall(event: Pick<ToolEvent, 'toolName' | 'toolCallId'>, cwd: string) {
    if (event.toolName !== 'bash') return;
    const fingerprint = (await snapshot(cwd, this.sessionFile?.()))?.fingerprint;
    this.before.set(event.toolCallId, { fingerprint, epoch: this.editEpoch });
  }

  async toolResult(event: ToolEvent, cwd: string, append?: AppendEntry,
    clip?: (reservedBytes: number) => Promise<ToolPreview | undefined>, maxBytes = Infinity) {
    if (event.toolName !== 'bash') {
      if (!event.isError && ['write', 'edit'].includes(event.toolName)) {
        this.editEpoch++;
        append?.('grunt_edit_epoch', { editEpoch: this.editEpoch });
      }
      return;
    }
    if (append) this.persistEpoch = append;
    const current = await snapshot(cwd, this.sessionFile?.());
    const before = this.before.get(event.toolCallId);
    this.before.delete(event.toolCallId);
    const startEpoch = before?.epoch ?? this.editEpoch;
    if (before?.fingerprint && current?.fingerprint && before.fingerprint !== current.fingerprint) this.editEpoch++;
    const output = event.content.filter((part): part is Part & { type: 'text'; text: string } => part.type === 'text').map(part => part.text).join('\n');
    const code = output.match(/Command exited with code (\d+)\s*$/);
    const exit = event.structuredContent?.exit_code ?? event.details?.exitCode ?? (event.isError ? (code ? Number(code[1]) : null) : 0);
    const command = event.input.command ?? '';
    const tests = parseTestResult(command, output, exit);
    // Without both snapshots a compound command cannot establish which worktree
    // its runner observed. A plain runner outside Git still supplies test counts.
    const uncertainWorktree = Boolean(tests && (!before?.fingerprint || !current?.fingerprint) && /[;&|\n]/.test(command));
    const evidence = { uncertainWorktree, id: 'rcpt_' + ++this.sequence, editEpoch: tests ? startEpoch : this.editEpoch, resultEpoch: this.editEpoch, exit,
      fingerprint: current?.fingerprint ?? null, head: current?.head ?? null, dirty: current?.dirty ?? null, tests };
    const candidate = { ...evidence, seal: '0'.repeat(64) };
    // Keep signed evidence in the session entry even if its displayed banner has no room.
    const format = Buffer.byteLength(receiptBanner(candidate)) <= maxBytes ? undefined
      : Buffer.byteLength(receiptBanner({ ...candidate, format: 'compact' })) <= maxBytes ? 'compact' : 'hidden';
    const fields: Omit<Receipt, 'seal'> = format ? { ...evidence, format } : evidence;
    // Parse the native output and seal the preview that Pi will save.
    const preview = clip && await clip(Buffer.byteLength(receiptBanner({ ...fields, seal: '0'.repeat(64) })));
    const body = preview?.content ?? event.content;
    const savedOutput = body.filter((part): part is Part & { type: 'text'; text: string } => part.type === 'text').map(part => part.text).join('\n');
    const receipt = { ...fields, seal: this.seal(fields, command, savedOutput) };
    const banner = receiptBanner(receipt);
    const [first, ...rest] = body;
    const content = !banner ? body : first?.type === 'text' ? [{ ...first, text: banner + (first.text ?? '') }, ...rest]
      : [{ type: 'text', text: banner }, ...body];
    if (tests) {
      this.latestTest = receipt;
      this.observation = { command, content, toolCallId: event.toolCallId };
      if (exit === 0 && tests.passed > 0 && !tests.failed) this.latestPassing = receipt;
    }
    append?.('grunt_receipt', receipt);
    return { ...preview, content, structuredContent: event.structuredContent };
  }

  private seal(fields: Omit<Receipt, 'seal'>, command: string, output: string) {
    return createHmac('sha256', this.key).update(JSON.stringify([fields, command, output])).digest('hex');
  }

  private verifiedReceipt() {
    const observation = this.observation;
    const latest = this.latestTest;
    if (!observation || !latest) return;
    let stored = latest;
    let content = observation.content;
    if (this.readBranch) {
      const branch = this.readBranch();
      const entry = branch.findLast(e => e.type === 'custom' && e.customType === 'grunt_receipt' && e.data?.id === latest.id);
      const result = branch.findLast(e => e.message?.role === 'toolResult' && e.message.toolCallId === observation.toolCallId);
      if (!entry?.data || !result?.message?.content || JSON.stringify(entry.data) !== JSON.stringify(latest)) return;
      stored = entry.data as Receipt;
      content = result.message.content;
    }
    const { seal, ...fields } = stored;
    const output = content.filter((part): part is Part & { type: 'text'; text: string } => part.type === 'text').map(part => part.text).join('\n');
    const banner = receiptBanner(stored);
    if (output.startsWith(banner) && this.seal(fields, observation.command, output.slice(banner.length)) === seal) return latest;
  }

  async evidence(cwd: string) {
    const current = await snapshot(cwd, this.sessionFile?.());
    const receipt = this.verifiedReceipt();
    if (receipt?.fingerprint && current?.fingerprint && receipt.fingerprint !== current.fingerprint && receipt.editEpoch === this.editEpoch) {
      this.editEpoch++;
      this.persistEpoch?.('grunt_edit_epoch', { editEpoch: this.editEpoch });
    }
    return { receipt, current, fresh: Boolean(receipt && !receipt.uncertainWorktree && receipt.editEpoch === this.editEpoch) };
  }

  async state(cwd: string) {
    const receipt = this.latestPassing;
    const evidence = await this.evidence(cwd);
    const fresh = receipt === evidence.receipt && evidence.fresh;
    const label = receipt ? receipt.id + (fresh ? ' (FRESH)' : ' (STALE)') : 'NONE';
    const head = evidence.current?.head;
    return `[GRUNT STATE | editEpoch=${this.editEpoch} | latestPassingReceipt=${label}${evidence.receipt?.tests?.suspiciousPass ? ' | suspiciousPass=true' : ''} | HEAD=${head ?? '?'}]`;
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

function clauses(text: string) {
  return text.replace(/[*_`]/g, '').replace(/[’]/g, "'").split(/[.!?;\n]|,(?!\d)|\b(?:but|however)\b/i);
}

const negated = /\b(?:no|none|zero|never|not|without|unverified|unconfirmed|cannot|\w+n't)\b/i;
function disclosed(text: string, action: string) {
  const subject = '(?:tests?|suites?|cases?|coverage)';
  const change = new RegExp('\\b(?:' + subject + '.{0,48}?\\b' + action + '|' + action + '.{0,48}?\\b' + subject + ')\\b', 'gi');
  return clauses(text).some(clause => {
    for (const match of clause.matchAll(change)) {
      const prefix = clause.slice(0, match.index).split(/\band\b/i).at(-1) ?? '';
      const disclosure = prefix + match[0];
      if (!negated.test(disclosure) && !/\b(?:0|will|might|should|could)\b/i.test(disclosure)) return true;
    }
    return false;
  });
}

function affirmativePrefix(clause: string, index: number) {
  const prefix = clause.slice(0, index).split(/\band\b/i).at(-1) ?? '';
  return !negated.test(prefix) && !/\b(?:0|whether|if)\s*$/i.test(prefix);
}

function claimsPass(text: string) {
  const subject = '(?:tests?|suites?|checks?|vitest|jest|pytest|playwright)';
  const verdict = '(?:pass(?:ed|ing)?|green|verified)';
  const auxiliaries = '(?:\\s+(?:all|both|have|are|were|now|and|the|build|lint|checks?))*';
  const claim = new RegExp('\\b(?:' + subject + auxiliaries + '[\\s:–—-]+' + verdict
    + '|' + verdict + '\\s+(?:all\\s+|[\\d,]+\\s+)?' + subject + '|[1-9][\\d,]*\\s+passed)\\b', 'gi');
  return clauses(text).some(clause => {
    for (const match of clause.matchAll(claim)) {
      if (affirmativePrefix(clause, match.index)) return true;
    }
    return false;
  });
}

function countMismatch(text: string, tests: NonNullable<Receipt['tests']>) {
  const count = /\b(\d[\d,]*)\s+(?:tests?\s+)?(?:have\s+|were\s+)?(passed|failed|skipped)\b|\b(passed|failed|skipped)\s+(\d[\d,]*)\s+tests?\b/gi;
  for (const clause of clauses(text)) {
    // A runner summary can give the count after its verdict, optionally
    // followed by the number collected (for example, "passed (8/10)").
    const summary = /\b(passed|failed|skipped)\s*(?::\s*|\(\s*)(\d[\d,]*)(?:\s*\/\s*(\d[\d,]*))?(?=\s|\)|$)/gi;
    for (const match of clause.matchAll(summary)) {
      if (!affirmativePrefix(clause, match.index)) continue;
      const field = match[1]!.toLowerCase() as 'passed' | 'failed' | 'skipped';
      if (Number(match[2]!.replaceAll(',', '')) !== tests[field]) return true;
      if (match[3] && Number(match[3].replaceAll(',', '')) !== tests.collected) return true;
    }
    for (const match of clause.matchAll(count)) {
      if (!affirmativePrefix(clause, match.index)) continue;
      const field = (match[2] ?? match[3])!.toLowerCase() as 'passed' | 'failed' | 'skipped';
      if (Number((match[1] ?? match[4])!.replaceAll(',', '')) !== tests[field]) return true;
    }
  }
  return false;
}

export async function evaluatePiCompletionGate(state: PiReceipts, cwd: string, text: string) {
  if (!text || state.retries >= 2) return;
  const issues: string[] = [];
  const prose = text.replace(/https?:\/\/\S+/g, '');
  if (claimsPass(prose)) {
    const { receipt: latest, fresh } = await state.evidence(cwd);
    if (!latest || !fresh || latest.exit !== 0 || latest.tests?.failed || !latest.tests?.passed)
      issues.push('No current passing test receipt supports the claim. Run tests on the current edits or retract the claim.');
    else if (countMismatch(prose, latest.tests))
      issues.push(`Test receipt ${latest.id} records ${latest.tests.passed} passed, ${latest.tests.failed} failed and ${latest.tests.skipped} skipped. Correct the counts.`);
    const disclosedSkips = disclosed(text, 'skip(?:ped|s)?') || clauses(text).some(clause => !negated.test(clause) && /\b[1-9][\d,]* skipped\b/i.test(clause));
    if (latest?.tests?.suspiciousPass && (!disclosedSkips || /\ball .*pass|fully verified/i.test(text)))
      issues.push(`Test receipt ${latest.id} collected ${latest.tests.collected} and skipped ${latest.tests.skipped}. Disclose the counts or rerun the tests.`);
  }
  if ((await git(cwd, ['rev-parse', '--is-inside-work-tree']))?.trim() === 'true') {
    const commits = prose.matchAll(/(?:\b(?:commit|head|sha|pr|merged|pushed|rev)(?:\s*[:=]\s*|\s+)`?([a-f\d]{7,40})(?![\w-])|`([a-f\d]{7,40})`)/gi);
    for (const sha of new Set(Array.from(commits, m => (m[1] ?? m[2])!))) {
      // A missing object is a completed lookup. Timeouts and I/O failures are inconclusive.
      const type = await runGit(cwd, ['cat-file', '-t', sha]).catch(error => error.code === 128 ? '' : undefined);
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
