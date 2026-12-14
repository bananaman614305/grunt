import { chmod, mkdir, mkdtemp, open, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHmac, randomUUID } from 'node:crypto';
import type * as crypto from 'node:crypto';
import { constants } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { VerificationBroker, parseVerificationBrokerRequest } from './verification-broker.js';
import type { VerificationBrokerRunner, VerificationBrokerRequest } from './verification-broker.js';
import { createVerificationBrokerFileClient, tickVerificationBroker } from './verification-broker-client.js';
import { captureVerificationState, signVerificationReceipt, verificationEnvironmentDigest } from './verification.js';
import type { VerificationPlan } from './verification.js';
import { createWorkTimingObserver } from './work-timing.js';
import type { DiagnosticEvent } from './diagnostics.js';
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof fs>();
  return { ...actual, open: vi.fn(actual.open), readFile: vi.fn(actual.readFile) };
});

vi.mock('node:crypto', async importOriginal => {
  const actual = await importOriginal<typeof crypto>();
  return { ...actual, createHmac: vi.fn(actual.createHmac) };
});

const exec = promisify(execFile);
let root: string, project: string, authority: string;
const plan: VerificationPlan = { version: 1, id: 'publish', mode: 'release', checks: [{ id: 'unit', command: 'trusted synthetic unit command', timeoutSeconds: 5, artifactPaths: ['dist'] }] };
const environmentDigest = verificationEnvironmentDigest({ FIXTURE: 'synthetic' });
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'grunt-broker-')); project = join(root, 'project'); authority = join(root, 'authority');
  await mkdir(project, { mode: 0o700 }); await mkdir(join(project, 'dist')); await writeFile(join(project, 'input.txt'), 'original'); await writeFile(join(project, 'dist/play.txt'), 'built');
  await exec('git', ['init', '-q'], { cwd: project }); await exec('git', ['add', '.'], { cwd: project });
  await exec('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'fixture'], { cwd: project });
});
afterEach(async () => { vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }); });
async function fixture(runner: VerificationBrokerRunner = async r => {
  expect(await readFile(join(r.workspaceRoot, 'input.txt'), 'utf8')).toBe('original');
  expect(r.command).toBe(plan.checks[0]!.command); expect(r.workspaceRoot).not.toBe(project);
  return { exitCode: 0 };
}, options: Partial<Parameters<typeof VerificationBroker.open>[0]> = {}) {
  const run = vi.fn(runner), broker = await VerificationBroker.open({ projectRoot: project, authorityDirectory: authority, plans: [plan], runner: run, environmentDigest, ...options });
  const state = await captureVerificationState(project);
  const request: VerificationBrokerRequest = { version: 1, id: randomUUID(), planId: plan.id, checkId: 'unit', expectedHead: state.head, expectedTreeDigest: state.treeDigest };
  return { broker, request, run };
}
it('executes a policy-pinned check against a private exact-head snapshot and signs host-only release authority', async () => {
  const f = await fixture(), result = await f.broker.run(f.request);
  expect(result.state).toBe('completed'); expect(result.receipt?.signature).toMatch(/^[a-f0-9]{64}$/); expect(f.run).toHaveBeenCalledTimes(1);
  expect((await f.broker.verifiedReceipt(f.request.id)).verified).toBe(true);
  expect((await f.broker.verifyPlan('publish', [f.request.id])).checkIds).toEqual(['unit']);
  expect(await readFile(join(project, 'input.txt'), 'utf8')).toBe('original');
  await expect(readFile(join(project, 'authority.key'))).rejects.toMatchObject({ code: 'ENOENT' });
});
it('records setup, queue, capture and verification stages without replacing authenticated outcomes', async () => {
  const events: DiagnosticEvent[] = [], timing = createWorkTimingObserver({ sink: { record: e => events.push(e) } });
  const f = await fixture(async () => ({ exitCode: 0 }), { timing });
  expect((await f.broker.run(f.request)).state).toBe('completed');
  expect((await f.broker.run(f.request)).state).toBe('completed'); expect(f.run).toHaveBeenCalledTimes(1);
  const finished = events.filter(e => e.type === 'work.finish');
  expect(finished).toEqual(expect.arrayContaining([
    expect.objectContaining({ stage: 'queue', parentId: f.request.id, outcome: 'passed' }),
    expect.objectContaining({ stage: 'verification', parentId: f.request.id, outcome: 'passed' }),
    expect.objectContaining({ stage: 'verification', workDisposition: 'reused', outcome: 'passed' }),
    expect.objectContaining({ stage: 'tool', outcome: 'passed', workDisposition: 'fresh' }),
    expect.objectContaining({ stage: 'capture', outcome: 'passed' })
  ]));
  const verification = events.find(e => e.type === 'work.start' && e.stage === 'verification')!;
  expect(finished.find(e => e.stage === 'capture')?.parentId).toBe(verification.requestId);
  expect(JSON.stringify(events)).not.toContain(project); expect(JSON.stringify(events)).not.toContain(plan.checks[0]!.command);
  expect(finished.some(e => e.stage === 'task')).toBe(false);
});
it('records failed verification and tool results even when a command returns normally', async () => {
  const events: DiagnosticEvent[] = [], timing = createWorkTimingObserver({ sink: { record: e => events.push(e) } });
  const f = await fixture(async () => ({ exitCode: 7 }), { timing }); expect((await f.broker.run(f.request)).state).toBe('failed');
  const finished = events.filter(e => e.type === 'work.finish');
  expect(finished).toEqual(expect.arrayContaining([expect.objectContaining({ stage: 'tool', outcome: 'failed' }), expect.objectContaining({ stage: 'verification', outcome: 'failed' })]));
  await expect(f.broker.verifiedReceipt(f.request.id)).rejects.toThrow();
});
it('captures a shared plan once after authenticating every receipt and rejects later artifact edits', async () => {
  const multi: VerificationPlan = { ...plan, checks: [...plan.checks, { ...plan.checks[0]!, id: 'browser', command: 'trusted browser fixture' }] };
  const broker = await VerificationBroker.open({ projectRoot: project, authorityDirectory: authority, plans: [multi], runner: async () => ({ exitCode: 0 }), environmentDigest });
  const state = await captureVerificationState(project), ids: string[] = [];
  for (const check of multi.checks) {
    const id = randomUUID(); ids.push(id);
    expect((await broker.run({ version: 1, id, planId: multi.id, checkId: check.id, expectedHead: state.head, expectedTreeDigest: state.treeDigest })).state).toBe('completed');
  }
  const observed = vi.spyOn(fs, 'open'), count = () => observed.mock.calls.filter(([path]) => path === join(project, 'input.txt')).length;
  expect((await broker.verifyPlan(multi.id, ids)).checkIds).toEqual(['unit', 'browser']);
  expect(count()).toBe(1);
  await writeFile(join(project, 'dist/play.txt'), 'edited artifact');
  await expect(broker.verifyPlan(multi.id, ids)).rejects.toThrow('changed');
  expect(count()).toBe(2);
});
it('never accepts model commands, unknown plans, or a different expected head/tree', async () => {
  const f = await fixture();
  expect(() => parseVerificationBrokerRequest({ ...f.request, command: 'forged command' })).toThrow();
  expect(() => f.broker.run({ ...f.request, planId: 'model-controlled' })).toThrow();
  const result = await f.broker.run({ ...f.request, expectedTreeDigest: 'f'.repeat(64) });
  expect(result.state).toBe('failed'); expect(f.run).not.toHaveBeenCalled(); await expect(f.broker.verifiedReceipt(f.request.id)).rejects.toThrow();
});
it('rejects dirty or ignored-artifact changes and never runs a mismatched release check', async () => {
  const f = await fixture(); await writeFile(join(project, 'input.txt'), 'modified');
  expect((await f.broker.run(f.request)).state).toBe('failed'); expect(f.run).not.toHaveBeenCalled();
});
it('authenticates receipts from protected host state, rejecting writable copied/forged authority', async () => {
  const f = await fixture(); await f.broker.run(f.request);
  const path = join(authority, 'requests', f.request.id, 'verification.json'), original = JSON.parse(await readFile(path, 'utf8'));
  await writeFile(path, JSON.stringify({ ...original, exitCode: 99 }));
  await expect(f.broker.verifiedReceipt(f.request.id)).rejects.toThrow();
});
it('does not reuse an authenticated check after source or artifact bytes change', async () => {
  const f = await fixture(); await f.broker.run(f.request); await writeFile(join(project, 'dist/play.txt'), 'different');
  await expect(f.broker.verifiedReceipt(f.request.id)).rejects.toThrow();
});
it('isolates execution from main-agent changes and invalidates a changed original checkout', async () => {
  const f = await fixture(async r => {
    await writeFile(join(project, 'input.txt'), 'concurrent main edit');
    expect(await readFile(join(r.workspaceRoot, 'input.txt'), 'utf8')).toBe('original');
    return { exitCode: 0 };
  });
  const result = await f.broker.run(f.request); expect(result.state).toBe('failed'); expect(result.code).toBe('inputs_changed');
  expect(result.receipt?.unchanged).toBe(false); expect(await readFile(join(project, 'input.txt'), 'utf8')).toBe('concurrent main edit');
});
it('never publishes a failed, interrupted, or throwing runner as success, without retaining raw errors', async () => {
  const f = await fixture(async () => { throw new Error('private upstream fixture-secret'); });
  const result = await f.broker.run(f.request); expect(result.state).toBe('failed'); expect(JSON.stringify(result)).not.toContain('fixture-secret');
  await expect(f.broker.verifiedReceipt(f.request.id)).rejects.toThrow();
});
it.each([
  { label: 'message', error: () => Object.assign(new Error('runner failed with key synthetic-runner-secret-1234'), { code: 'EPIPE' }), printed: 'Error code=EPIPE' },
  { label: 'code', error: () => Object.assign(new Error('runner failed'), { code: 'synthetic-runner-secret-1234' }), printed: 'Error code=other' },
  { label: 'name', error: () => Object.assign(new Error('runner failed'), { name: 'SyntheticRunnerSecretKey' }), printed: 'Error' },
  { label: 'changing name', error: () => {
    let reads = 0;
    const error = new Error('runner failed');
    Object.defineProperty(error, 'name', { get: () => (reads++ % 2 === 0 ? 'TypeError' : 'synthetic-runner-secret-name') });
    return error;
  }, printed: 'TypeError' },
  { label: 'changing code', error: () => {
    let reads = 0;
    const error = new Error('runner failed');
    Object.defineProperty(error, 'code', { get: () => (reads++ % 2 === 0 ? 'EPIPE' : 'synthetic-runner-secret-code') });
    return error;
  }, printed: 'Error code=EPIPE' },
  { label: 'throwing name', error: () => {
    const error = new Error('runner failed');
    Object.defineProperty(error, 'name', { get: () => { throw new Error('synthetic-runner-secret-getter'); } });
    return error;
  }, printed: 'Error' }
])('keeps a synthetic secret in the runner error $label out of verification debug output', async ({ error, printed }) => {
  vi.stubEnv('GRUNT_SETUP_DEBUG', '1');
  const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const f = await fixture(async () => { throw error(); });
    expect((await f.broker.run(f.request)).state).toBe('failed');
    const output = stderr.mock.calls.map(call => call.join(' ')).join('\n');
    expect(output).toContain(`grunt verification: ${f.request.id}`);
    expect(output).toContain(`: ${printed}`);
    expect(output.toLowerCase()).not.toContain('synthetic');
    expect(output).not.toContain('runner failed');
  } finally { stderr.mockRestore(); vi.unstubAllEnvs(); }
});
it('records nonzero check exit codes as authenticated failures rather than release proof', async () => {
  const f = await fixture(async () => ({ exitCode: 7 })); const r = await f.broker.run(f.request);
  expect(r.state).toBe('failed'); expect(r.receipt?.exitCode).toBe(7); await expect(f.broker.verifiedReceipt(f.request.id)).rejects.toThrow();
});
it('is idempotent for concurrent duplicate requests and across broker instances', async () => {
  const f = await fixture(); const results = await Promise.all([f.broker.run(f.request), f.broker.run({ ...f.request })]);
  expect(results.map(r => r.state)).toEqual(['completed', 'completed']); expect(f.run).toHaveBeenCalledTimes(1);
  const again = await VerificationBroker.open({ projectRoot: project, authorityDirectory: authority, plans: [plan], runner: f.run, environmentDigest });
  expect((await again.run(f.request)).state).toBe('completed'); expect(f.run).toHaveBeenCalledTimes(1);
  await expect(again.run({ ...f.request, expectedHead: '1'.repeat(40) })).rejects.toThrow();
});
it('blocks changed trusted execution environment from reusing an old receipt', async () => {
  const f = await fixture(); await f.broker.run(f.request);
  const changed = await VerificationBroker.open({ projectRoot: project, authorityDirectory: authority, plans: [plan], runner: f.run, environmentDigest: 'a'.repeat(64) });
  await expect(changed.verifiedReceipt(f.request.id)).rejects.toThrow();
});
it('refuses exposed/symlinked authority, unsafe key permissions, and unsafe request paths', async () => {
  await expect(VerificationBroker.open({ projectRoot: project, authorityDirectory: join(project, 'authority'), plans: [plan], runner: async () => ({ exitCode: 0 }), environmentDigest })).rejects.toThrow();
  const f = await fixture(); await chmod(join(authority, 'authority.key'), 0o644);
  await expect(VerificationBroker.open({ projectRoot: project, authorityDirectory: authority, plans: [plan], runner: f.run, environmentDigest })).rejects.toThrow();
  await expect(f.broker.status('../escape')).rejects.toThrow();
  const alias = join(root, 'authority-alias'); await symlink(authority, alias);
  await expect(VerificationBroker.open({ projectRoot: project, authorityDirectory: alias, plans: [plan], runner: f.run, environmentDigest })).rejects.toThrow();
});
it('provides plan/check-only Pi file transport and authoritative finite host ticks', async () => {
  const f = await fixture(), channels = { projectRoot: project, inboxDirectory: join(root, 'inbox'), resultDirectory: join(root, 'results') };
  const client = createVerificationBrokerFileClient(channels), queued = await client.start({ planId: 'publish', checkId: 'unit' }, { cwd: project });
  expect((await client.status({ id: queued.id }, { cwd: project })).state).toBe('queued');
  const results = await tickVerificationBroker({ ...channels, broker: f.broker }); expect(results[0]?.state).toBe('completed');
  const result = await client.result({ id: queued.id }, { cwd: project }); expect(result.state).toBe('completed'); expect(result.verified).toBe(false);
  expect((await f.broker.verifiedReceipt(queued.id)).verified).toBe(true);
  expect(f.run).toHaveBeenCalledTimes(1); expect(await tickVerificationBroker({ ...channels, broker: f.broker })).toEqual([]);
});
it('rejects symlinked request files without following them or executing a check', async () => {
  const f = await fixture(), channels = { projectRoot: project, inboxDirectory: join(root, 'inbox'), resultDirectory: join(root, 'results') };
  await mkdir(channels.inboxDirectory, { mode: 0o700 }); await symlink(join(authority, 'authority.key'), join(channels.inboxDirectory, f.request.id + '.json'));
  expect(await tickVerificationBroker({ ...channels, broker: f.broker })).toEqual([]); expect(f.run).not.toHaveBeenCalled();
  expect(JSON.parse(await readFile(join(channels.resultDirectory, f.request.id + '.json'), 'utf8')).code).toBe('invalid_request');
  expect((await readFile(join(authority, 'authority.key'))).byteLength).toBe(32);
});
it('pins result directory descriptors while a worker renames its channel during execution', async () => {
  const channels = { projectRoot: project, inboxDirectory: join(root, 'inbox'), resultDirectory: join(root, 'results') };
  const f = await fixture(async () => { await rename(channels.resultDirectory, channels.resultDirectory + '-original'); await symlink(authority, channels.resultDirectory); return { exitCode: 0 }; });
  const client = createVerificationBrokerFileClient(channels), queued = await client.start({ planId: 'publish', checkId: 'unit' }, { cwd: project });
  expect((await tickVerificationBroker({ ...channels, broker: f.broker }))[0]?.state).toBe('completed');
  await expect(readFile(join(authority, queued.id + '.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(JSON.parse(await readFile(join(channels.resultDirectory + '-original', queued.id + '.json'), 'utf8')).state).toBe('completed');
});
it('does not mistake dot-prefixed project children for an authority outside the project', async () => {
  await expect(VerificationBroker.open({ projectRoot: project, authorityDirectory: join(project, '..authority'), plans: [plan], runner: async () => ({ exitCode: 0 }), environmentDigest })).rejects.toThrow();
});
it('executes a shared request once when two host broker instances receive it concurrently', async () => {
  let release: () => void = () => {};
  const pending = new Promise<void>(resolve => { release = resolve; });
  const f = await fixture(async () => { await pending; return { exitCode: 0 }; });
  const other = await VerificationBroker.open({ projectRoot: project, authorityDirectory: authority, plans: [plan], runner: f.run, environmentDigest });
  const first = f.broker.run(f.request); const second = other.run({ ...f.request });
  release();
  const results = await Promise.all([first, second]);
  expect(results.some(r => r.state === 'completed')).toBe(true); expect(f.run).toHaveBeenCalledTimes(1);
});
it('reconciles a dead host owner without rerunning its check or deleting its partial snapshot', async () => {
  const f = await fixture(), path = join(authority, 'requests', f.request.id);
  await mkdir(path); await writeFile(join(path, 'request.json'), JSON.stringify(f.request), { mode: 0o600 });
  await writeFile(join(path, 'status.json'), JSON.stringify({ version: 1, id: f.request.id, planId: 'publish', checkId: 'unit', state: 'running', ownerPid: 2147483647, ownerStartTicks: '1' }), { mode: 0o600 });
  const snapshot = join(authority, 'snapshots', f.request.id); await mkdir(snapshot); await writeFile(join(snapshot, 'partial'), 'preserve');
  const result = await f.broker.run(f.request); expect(result.state).toBe('failed'); expect(result.code).toBe('interrupted'); expect(f.run).not.toHaveBeenCalled();
  expect(await readFile(join(snapshot, 'partial'), 'utf8')).toBe('preserve');
});
it.each(['published', 'recovered'])('authenticates each receipt once when verifying a plan from %s status', async source => {
  const f = await fixture(); await f.broker.run(f.request);
  if (source === 'recovered') {
    await writeFile(join(authority, 'requests', f.request.id, 'status.json'), JSON.stringify({ version: 1, id: f.request.id, planId: 'publish', checkId: 'unit', state: 'running', ownerPid: 2147483647, ownerStartTicks: '1' }), { mode: 0o600 });
  }
  vi.mocked(createHmac).mockClear();
  expect((await f.broker.verifyPlan('publish', [f.request.id])).checkIds).toEqual(['unit']);
  expect(createHmac).toHaveBeenCalledTimes(1);
  expect(await f.broker.status(f.request.id)).toMatchObject({ state: 'completed' });
});
it('treats a host owner with an unreadable start time as gone when one was recorded', async () => {
  const f = await fixture(), path = join(authority, 'requests', f.request.id);
  await mkdir(path); await writeFile(join(path, 'request.json'), JSON.stringify(f.request), { mode: 0o600 });
  await writeFile(join(path, 'status.json'), JSON.stringify({ version: 1, id: f.request.id, planId: 'publish', checkId: 'unit', state: 'running', ownerPid: process.pid, ownerStartTicks: '1' }), { mode: 0o600 });
  const actualReadFile = vi.mocked(fs.readFile).getMockImplementation()!;
  vi.mocked(fs.readFile).mockImplementation(((file: Parameters<typeof fs.readFile>[0], ...rest: unknown[]) => {
    if (file === `/proc/${process.pid}/stat`) return Promise.reject(Object.assign(new Error('unreadable'), { code: 'EACCES' }));
    return (actualReadFile as (...args: unknown[]) => unknown)(file, ...rest);
  }) as typeof fs.readFile);
  expect(await f.broker.status(f.request.id)).toMatchObject({ state: 'failed', code: 'interrupted' });
});
it('recovers a completed authenticated receipt if the host exited before final status publication', async () => {
  const f = await fixture(); await f.broker.run(f.request);
  await writeFile(join(authority, 'requests', f.request.id, 'status.json'), JSON.stringify({ version: 1, id: f.request.id, planId: 'publish', checkId: 'unit', state: 'running', ownerPid: 2147483647, ownerStartTicks: '1' }));
  expect((await f.broker.status(f.request.id))?.state).toBe('completed'); expect((await f.broker.verifiedReceipt(f.request.id)).verified).toBe(true); expect(f.run).toHaveBeenCalledTimes(1);
});
it('prunes only old terminal host receipts that are not protected by pending publication', async () => {
  let now = Date.now(); const f = await fixture();
  const broker = await VerificationBroker.open({ projectRoot: project, authorityDirectory: authority, plans: [plan], runner: f.run, environmentDigest, now: () => now });
  await broker.run(f.request); now += 8 * 86400000;
  expect(await broker.prune([f.request.id])).toEqual({ removed: 0 }); expect(await broker.prune([])).toEqual({ removed: 1 });
  expect(await broker.status(f.request.id)).toBeUndefined();
});

it('rejects a worker-created FIFO result without waiting for a writer', async () => {
  const channels = { projectRoot: project, inboxDirectory: join(root, 'inbox'), resultDirectory: join(root, 'results') };
  const client = createVerificationBrokerFileClient(channels), queued = await client.start({ planId: 'publish', checkId: 'unit' }, { cwd: project });
  const path = join(channels.resultDirectory, queued.id + '.json'); await exec('mkfifo', ['-m', '600', path]);
  const pending = client.result({ id: queued.id }, { cwd: project }).then(() => 'accepted', () => 'rejected');
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<string>(resolve => { timer = setTimeout(() => resolve('blocked'), 500); });
  const outcome = await Promise.race([pending, deadline]); if (timer) clearTimeout(timer);
  // If a regression blocks in open(), release it before asserting, so no worker/thread is abandoned.
  const release = await open(path, constants.O_RDWR | constants.O_NONBLOCK); await release.close(); await pending;
  expect(outcome).toBe('rejected');
});

it('rejects absent required artifacts both at execution and when authenticating a completed receipt', async () => {
  await rm(join(project, 'dist'), { recursive: true }); await exec('git', ['add', '-u'], { cwd: project });
  await exec('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'remove fixture artifacts'], { cwd: project });
  const f = await fixture(), result = await f.broker.run(f.request);
  expect(result.state).toBe('failed'); expect(result.receipt?.after.missingArtifacts).toEqual(['dist']);
  await expect(f.broker.verifiedReceipt(f.request.id)).rejects.toThrow();
  // Simulate authentic evidence from an older broker: host authentication must independently fail closed.
  const path = join(authority, 'requests', f.request.id);
  const legacy = signVerificationReceipt({ ...result.receipt!, state: 'completed' }, await readFile(join(authority, 'authority.key')));
  await writeFile(join(path, 'verification.json'), JSON.stringify(legacy), { mode: 0o600 });
  await writeFile(join(path, 'status.json'), JSON.stringify({ ...result, state: 'completed', receipt: undefined }), { mode: 0o600 });
  await expect(f.broker.verifiedReceipt(f.request.id)).rejects.toThrow();
});

it('disables local replacement objects for every broker clone and checkout', async () => {
  const bin = join(root, 'bin'); await mkdir(bin);
  // Synthetic Git shim checks only broker snapshot operations, then delegates to real Git.
  await writeFile(join(bin, 'git'), `#!${process.execPath}\nconst {spawnSync}=require('node:child_process');\nconst args=process.argv.slice(2);\nif(args.some(a=>a==='clone'||a==='checkout')&&process.env.GIT_NO_REPLACE_OBJECTS!=='1')process.exit(93);\nconst result=spawnSync('/usr/bin/git',args,{stdio:'inherit'});process.exit(result.status??1);\n`, { mode: 0o700 });
  const previousPath = process.env.PATH; process.env.PATH = bin + ':' + previousPath;
  try { const f = await fixture(); expect((await f.broker.run(f.request)).state).toBe('completed'); expect(f.run).toHaveBeenCalledTimes(1); }
  finally { process.env.PATH = previousPath; }
});
