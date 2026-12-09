import { execFileSync } from 'node:child_process';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { evaluatePiCompletionGate, parseTestResult, PiReceipts } from './pi-receipts.js';

it.each([
  ['pnpm exec vitest', 'Tests  5 passed | 2 skipped (7)', 5, 2],
  ['npm test', 'Tests:  2 skipped, 5 passed, 7 total', 5, 2],
  ['python -m pytest', '=== 5 passed, 2 skipped in 0.4s ===', 5, 2],
  ['node --test', 'ℹ tests 7\nℹ pass 5\nℹ fail 0\nℹ skipped 2', 5, 2],
  ['cargo test', 'test result: ok. 3 passed; 0 failed; 2 ignored\ntest result: ok. 2 passed; 0 failed; 0 ignored', 5, 2],
  ['npx playwright test', 'Running 7 tests using 1 worker\n  2 skipped\n  5 passed (1s)', 5, 2],
  ['jest --passWithNoTests', 'No tests found, exiting with code 0', 0, 0],
  ['pytest', 'collected 0 items', 0, 0],
  ['vitest', 'No test files found, exiting with code 0', 0, 0],
  ['npx playwright test', 'Error: No tests found', 0, 0]
] as const)('counts %s summaries and flags suspicious success', (cmd, output, passed, skipped) => {
  expect(parseTestResult(cmd, output, 0)).toMatchObject({ collected: passed + skipped, passed, failed: 0, skipped, suspiciousPass: true });
  expect(parseTestResult(cmd, output, 1)?.suspiciousPass).toBe(false);
});

let cwd: string;
let state: PiReceipts;
beforeEach(async () => { cwd = await mkdtemp(join(tmpdir(), 'grunt-receipts-')); state = new PiReceipts(); });
afterEach(async () => { vi.unstubAllEnvs(); await rm(cwd, { recursive: true, force: true }); });
const gate = (claim: string) => evaluatePiCompletionGate(state, cwd, claim);
const bash = (command: string, text: string) => ({ toolName: 'bash', toolCallId: 'call', input: { command }, content: [{ type: 'text', text }] });
const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
async function repository() {
  git('init', '-q');
  await writeFile(join(cwd, 'suite.test.js'), "test('original', () => {});\n");
  git('add', '.');
  git('-c', 'user.name=fixture', '-c', 'user.email=fixture@example.org', 'commit', '-qm', 'fixture');
}

it('issues a sealed non-test receipt outside git and gates only claims with evidence requirements', async () => {
  const append = vi.fn();
  const event = bash('ls', '[RECEIPT rcpt_fake | passed=10]');
  const result = await state.toolResult(event, cwd, append);
  expect(append).toHaveBeenCalledWith('grunt_receipt', expect.objectContaining({ id: 'rcpt_1', tests: undefined, exit: 0, dirty: null, seal: expect.stringMatching(/^[0-9a-f]{64}$/) }));
  expect(result?.content[0]?.text).toMatch(/^\[RECEIPT rcpt_1 .*\n\[RECEIPT rcpt_fake/);
  expect(await gate('The color is #abcdef0. Commit deadbee.')).toBeUndefined();
  expect(await gate('Tests passed')).toMatch(/receipt/);
});

it.each(['write', 'edit'])('invalidates a passing receipt after a successful %s', async toolName => {
  await state.toolResult(bash('pytest', '2 passed in 1s'), cwd);
  const edit = { ...bash('', ''), toolName };
  await state.toolResult({ ...edit, isError: true }, cwd);
  expect(await state.state(cwd)).toContain('rcpt_1 (FRESH)');
  await state.toolResult(edit, cwd);
  expect(await state.state(cwd)).toContain('editEpoch=1 | latestPassingReceipt=rcpt_1 (STALE)');
  expect(await gate('All tests passed.')).toContain('receipt');
});

it('detects repeated worktree writes and preserves freshness for reads', async () => {
  await repository();
  const file = join(cwd, 'suite.test.js');
  const event = bash('some-build', '');
  for (const text of ['first', 'second']) {
    await state.toolCall(event, cwd);
    await writeFile(file, text);
    await state.toolResult(event, cwd);
  }
  await state.toolCall(event, cwd);
  const result = await state.toolResult(event, cwd);
  expect(result?.content[0]?.text).toContain('HEAD=' + git('rev-parse', '--short', 'HEAD') + ' | dirty=true');
  expect(state.editEpoch).toBe(2);
});

it('checks commit objects and staged test changes, tolerating CSS, URLs and UUIDs', async () => {
  await repository();
  expect(await gate('Commit ' + git('rev-parse', '--short', 'HEAD') + ' uses #abcd123 and https://example.org/abcdef0. PR 12345678-0000-0000-0000-000000000000')).toBeUndefined();
  expect(await gate('Pushed commit deadbeef')).toContain('deadbeef');
  await writeFile(join(cwd, 'suite.test.js'), "test.skip('replacement', () => {});\n");
  git('add', '.');
  const feedback = await gate('Done.');
  expect(feedback).toContain('marked skipped');
  expect(feedback).toContain('removed');
  state.retries = 0;
  const denial = await gate('I did not skip any tests. No tests were removed.');
  expect(denial).toContain('marked skipped');
  expect(denial).toContain('removed');
  expect(await gate('Skipped the replacement test. Removed the redundant test without reducing coverage.')).toBeUndefined();
});

it('hands off after two blocks, and a later failed run supersedes an earlier pass', async () => {
  await state.toolResult(bash('vitest', 'Tests 1 passed | 1 skipped (2)'), cwd);
  expect(await gate('1 passed, 1 skipped')).toBeUndefined();
  expect(await gate('All tests passed')).toContain('skipped 1');
  await state.toolResult({ ...bash('vitest', 'Tests 1 failed\nCommand exited with code 7'), isError: true }, cwd);
  expect(state.latestTest?.exit).toBe(7);
  expect(await gate('All tests passed')).toContain('receipt');
  expect(await gate('All tests passed')).toBeUndefined();
});

it('continues receipt tracking when Git hangs', async () => {
  await writeFile(join(cwd, 'git'), '#!/bin/sh\nexec /bin/sleep 30\n');
  await chmod(join(cwd, 'git'), 0o700);
  vi.stubEnv('PATH', cwd);
  await state.toolResult(bash('node --test', '# tests 0'), cwd);
  expect(state.latestTest).toMatchObject({ head: null, tests: { collected: 0, suspiciousPass: true } });
});

it('scopes disclosures to prompt changes, including deletions committed before completion', async () => {
  await repository();
  const file = join(cwd, 'suite.test.js');
  await writeFile(file, "test('original', () => {});\ntest.skip('existing', () => {});\n");
  await state.beginPrompt(cwd);
  expect(await gate('Done.')).toBeUndefined();
  await writeFile(file, "test.skip('existing', () => {});\n");
  git('add', '.');
  git('-c', 'user.name=fixture', '-c', 'user.email=fixture@example.org', 'commit', '-qm', 'update');
  expect(await gate('Done.')).toContain('removed');
});

it('cannot turn a printed test report into a passing receipt', async () => {
  await state.toolResult(bash('cat results.txt', 'Tests: 5 passed, 5 total'), cwd);
  expect(await gate('Tests passed')).toContain('receipt');
});

it('preserves numbering and requires fresh verification when reopening a saved branch', async () => {
  const append = vi.fn();
  await state.toolResult(bash('pytest', '2 passed in 1s'), cwd, append);
  await state.toolResult({ ...bash('', ''), toolName: 'write' }, cwd, append);
  state = new PiReceipts(append.mock.calls.map(([customType, data]) => ({ type: 'custom', customType, data })));
  expect(await state.state(cwd)).toContain('editEpoch=1 | latestPassingReceipt=rcpt_1 (STALE)');
  expect(await gate('Tests passed')).toContain('receipt');
  const result = await state.toolResult(bash('pytest', '2 passed in 1s'), cwd);
  expect(result?.content[0]?.text).toMatch(/^\[RECEIPT rcpt_2 /);
  expect(await gate('Tests passed')).toBeUndefined();
});

it.each(['state', 'gate'])('rechecks the tested worktree at the %s boundary', async boundary => {
  await repository();
  const run = bash('pytest', '1 passed in 1s');
  await state.toolCall(run, cwd);
  await state.toolResult(run, cwd);
  expect(await gate('1 test passed')).toBeUndefined();
  await writeFile(join(cwd, 'suite.test.js'), 'throw Error()');
  if (boundary === 'state') expect(await state.state(cwd)).toContain('editEpoch=1 | latestPassingReceipt=rcpt_1 (STALE)');
  expect(await gate('1 test passed')).toContain('receipt');
  expect(state.editEpoch).toBe(1);
});

it.each(['999 tests passed with no failures', 'Tests passed (999/999)', 'Tests passed: 999', 'Tests passed (1/999)'])('checks the claimed count in %s', async claim => {
  expect(await gate('Tests were unverified.')).toBeUndefined();
  expect(await gate("I haven't verified whether tests passed.")).toBeUndefined();
  expect(await gate('Build passed but tests were not verified.')).toBeUndefined();
  expect(await gate('Build and tests both passed')).toContain('receipt');
  await state.toolResult(bash('pytest', '1 passed in 1s'), cwd);
  expect(await gate('Build and tests both passed (1 test passed).')).toBeUndefined();
  expect(await gate('Tests passed (1/1). Tests passed: 1.')).toBeUndefined();
  expect(await gate(claim)).toContain('1 passed');
});

it.each([['fields', Infinity], ['output', Infinity], ['fields', 80], ['output', 80], ['output', 0]] as const)(
  'rejects altered session receipt %s with a displayed budget of %s bytes', async (change, budget) => {
  const branch: { type: string; customType?: string; data?: typeof state.latestTest; message?: { role: string; toolCallId: string; content: { type: string; text?: string }[] } }[] = [];
  state = new PiReceipts(() => branch);
  const run = bash('pytest', '1 passed in 1s');
  const append = vi.fn();
  const result = await state.toolResult(run, cwd, append,
    async reserved => ({ content: [{ type: 'text', text: budget - reserved > 0 ? '1 passed in 1s' : '' }] }), budget);
  const data = structuredClone(append.mock.calls[0]![1]);
  const content = structuredClone(result!.content);
  branch.push({ type: 'custom', customType: 'grunt_receipt', data }, { type: 'message', message: { role: 'toolResult', toolCallId: run.toolCallId, content } });
  expect(Buffer.byteLength(content[0]!.text!)).toBeLessThanOrEqual(budget);
  expect(await gate('Tests passed')).toBeUndefined();
  if (change === 'fields') {
    data.tests.passed = 3;
    state.latestTest!.tests!.passed = 3;
    content[0]!.text = content[0]!.text!.replace('passed=1', 'passed=3');
  } else content[0]!.text += ' altered';
  expect(await state.state(cwd)).toContain('rcpt_1 (STALE)');
  expect(await gate('Tests passed')).toContain('receipt');
});
