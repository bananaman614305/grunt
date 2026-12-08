import { afterEach, expect, it, vi } from 'vitest';
import { admitListed } from './fixtures/admitted-models.js';
import { chmod, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { once } from 'node:events';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { inputRefusal, quotaHintSeconds, RoutingHistory, MAX_BENCH_SECONDS, ROUTING_HISTORY_TTL_MS, withRoutingWorkload } from './routing-history.js';
import { MAX_QUOTA_DELAY_SECONDS } from './quota-timing.js';
import { posterior } from './bandit.js';
import { inputLimitModel, SourceStatus } from './source-status.js';
import { RETIRE_AFTER_FAILURES, StickyRouter } from './routing.js';
import { SourceError } from './source.js';
import type { ModelRequest, Source } from './source.js';
import type { Client } from '@libsql/client';
import type * as LibsqlClient from '@libsql/client';
import { bundledRegistry } from '../registry.js';

// Lets a test make a sibling process's lock refuse one exact statement on the store's own
// connection, fail the next connection attempts, and records each refused COMMIT. A statement left attached to the connection can be
// finalized later by garbage collection, so an eventual commit alone does not prove it was never stuck.
const libsql = vi.hoisted(() => ({ refuse: undefined as { sql: string, lock: () => () => void } | undefined, commitFailures: [] as string[], failConnects: 0 }));
vi.mock('@libsql/client', async importOriginal => {
  const actual = await importOriginal<typeof LibsqlClient>();
  return { ...actual, createClient: (config: Parameters<typeof actual.createClient>[0]) => {
    if (libsql.failConnects > 0) { libsql.failConnects--; throw new Error('transient reconnect failure'); }
    const client = actual.createClient(config), execute = client.execute.bind(client), transaction = client.transaction.bind(client);
    client.execute = (async (statement: Parameters<typeof execute>[0]) => {
      const refuse = libsql.refuse;
      if (statement !== refuse?.sql) return execute(statement);
      libsql.refuse = undefined;
      // Load the schema first, so the lock refuses the statement's step, not its prepare.
      await execute('SELECT 1 FROM sqlite_master LIMIT 1');
      const unlock = refuse.lock();
      try { return await execute(statement); } finally { unlock(); }
    }) as typeof client.execute;
    client.transaction = (async (mode?: Parameters<typeof transaction>[0]) => {
      const tx = await transaction(mode), executeMultiple = tx.executeMultiple.bind(tx);
      tx.executeMultiple = async (sql: string) => {
        try { return await executeMultiple(sql); }
        catch (error) { if (sql === 'COMMIT') libsql.commitFailures.push((error as Error).message); throw error; }
      };
      return tx;
    }) as typeof client.transaction;
    return client;
  } };
});

const roots: string[] = [], stores: RoutingHistory[] = [], routers: StickyRouter[] = [];
async function directory() { const path = await mkdtemp(join(tmpdir(), 'grunt-routing-history-')); roots.push(path); return path; }
async function open(path: string) { const store = await RoutingHistory.open(path); stores.push(store); return store; }
const request: ModelRequest = { model: 'grunt', messages: [{ role: 'user', content: 'PRIVATE_PROMPT' }], tools: [], cwd: '/tmp', stream: false };
const source = (id: string): Source & { complete: ReturnType<typeof vi.fn> } => ({ id, available: vi.fn(async () => true), healthCheck: vi.fn(async () => true), complete: vi.fn(async () => ({ text: 'PRIVATE_ANSWER' })) });
const modelKey = (id: string) => inputLimitModel(bundledRegistry.adapters.find(adapter => adapter.id === id));
function router(sources: Source[], status: SourceStatus, now: () => number) {
  const value = new StickyRouter(sources, { registry: () => admitListed({ ...bundledRegistry, adapters: sources.map(s => ({ ...bundledRegistry.adapters.find(a => a.id === s.id)!, weight: 1, fit: 'possible' as const })) }), observation: status, now, random: () => 0 }); routers.push(value); return value;
}
afterEach(async () => { await Promise.all(routers.splice(0).map(r => r.close())); await Promise.all(stores.splice(0).map(s => s.close())); await Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))); vi.restoreAllMocks(); });

it('restores completed-call weights across restart without granting availability or readiness', async () => {
  let now = 10000; const path = await directory(), store = await open(path), status = new SourceStatus(['kilo'], () => now);
  await status.setRoutingHistory(store);
  const one = source('kilo'); one.complete.mockImplementation(async () => { now += 2000; return { text: 'PRIVATE_ANSWER', outputTokens: 100 }; });
  await status.complete(one, request, new AbortController().signal); await status.complete(one, request, new AbortController().signal);
  const evidence = status.localEvidence('kilo'); expect(evidence.wins).toBeGreaterThan(1);
  await store.close(); stores.splice(stores.indexOf(store), 1);
  const restarted = new SourceStatus(['kilo'], () => now); await restarted.setRoutingHistory(await open(path));
  expect(restarted.localEvidence('kilo')).toEqual(evidence);
  expect(restarted.routingAvailability('kilo', 30000, 5000)).toBeUndefined();
  expect(restarted.snapshot({ ids: ['kilo'], disabled: new Set(), pending: new Set(), verifying: new Set(), preparing: new Set() }).sources[0]).toMatchObject({ state: 'unknown', active: 0 });
  expect(JSON.stringify(restarted.snapshot({ ids: ['kilo'], disabled: new Set(), pending: new Set(), verifying: new Set(), preparing: new Set() }))).not.toContain('lastSuccessAt');
});

it('skips a repeat oversized request when the first limit write fails and retries persistence', async () => {
  const store = await open(await directory()), primary = source('opencode'), backup = source('kilo');
  const status = new SourceStatus([primary.id, backup.id]);
  await status.setRoutingHistory(store);
  const dispatch = router([primary, backup], status, Date.now);
  primary.complete.mockRejectedValue(new SourceError('refused', 'too large', undefined, undefined, { failureReason: 'request_context' }));
  vi.spyOn(store, 'updateInputLimit').mockRejectedValueOnce(new Error('disk busy'));
  for (const sessionId of ['first', 'repeat']) {
    await dispatch.complete({ ...request, sessionId }, AbortSignal.timeout(2000));
    expect(primary.complete).toHaveBeenCalledOnce();
  }
  expect(backup.complete).toHaveBeenCalledTimes(2);
  expect((await store.snapshot()).inputLimits).toContainEqual({
    source: primary.id, ceiling: expect.any(Number), revision: expect.any(String), model: modelKey(primary.id), at: expect.any(Number)
  });
});

it.each([19, 15])('preserves a sibling refusal at %i when retrying an older pinned success', async ceiling => {
  const path = await directory();
  const first = await open(path), sibling = await open(path);
  const primary = source('opencode'), backup = source('kilo');
  await first.updateInputLimit(primary.id, { refusal: inputRefusal(19, modelKey(primary.id), Date.now()) });
  const status = new SourceStatus([primary.id, backup.id]);
  await status.setRoutingHistory(first);
  const dispatch = router([primary, backup], status, Date.now);
  const large = { ...request, messages: [{ role: 'user', content: 'abc'.repeat(40) }] };
  vi.spyOn(first, 'record').mockRejectedValueOnce(new Error('disk busy'));
  await dispatch.complete({ ...large, model: primary.id }, AbortSignal.timeout(2000));
  await sibling.updateInputLimit(primary.id, { refusal: inputRefusal(ceiling, modelKey(primary.id), Date.now()) });
  vi.spyOn(first, 'updateInputLimit').mockRejectedValueOnce(new Error('still busy'));
  await dispatch.complete({ ...large, sessionId: 'during-retry' }, AbortSignal.timeout(2000));
  await dispatch.complete({ ...large, sessionId: 'after-retry' }, AbortSignal.timeout(2000));
  expect(primary.complete).toHaveBeenCalledOnce();
  expect(backup.complete).toHaveBeenCalledTimes(2);
  expect((await sibling.snapshot()).inputLimits).toContainEqual(expect.objectContaining({ source: primary.id, ceiling }));
});

it.each(['before revisions', 'after the previous reset', 'zero timestamp'])('drops legacy input limits (%s) and keeps limits learned afterwards', async schema => {
  const path = await directory(), file = join(path, 'routing-history.db');
  const { createClient } = await import('@libsql/client');
  await writeFile(file, '', { mode: 0o600 });
  const legacy = createClient({ url: pathToFileURL(file).href });
  const model = modelKey('kilo'), now = Date.now();
  try {
    const revisions = schema === 'before revisions' ? '' : ', revision TEXT NOT NULL';
    const scope = schema === 'zero timestamp' ? ', model TEXT NOT NULL, at REAL NOT NULL' : '';
    const args = ['kilo', 7, ...(revisions ? ['old'] : []), ...(scope ? [model, 0] : [])];
    await legacy.batch([
      `CREATE TABLE routing_input_limit (source TEXT PRIMARY KEY, ceiling INTEGER NOT NULL${revisions}${scope})`,
      { sql: `INSERT INTO routing_input_limit VALUES (${args.map(() => '?').join(',')})`, args },
      'CREATE TABLE routing_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
      "INSERT INTO routing_meta VALUES ('input_limit_reset_1','1')"
    ], 'write');
  } finally { legacy.close(); }
  const store = await open(path);
  expect((await store.snapshot(now)).inputLimits).toBeUndefined();
  await store.updateInputLimit('kilo', { refusal: inputRefusal(4000, model, now) }, now);
  await store.close();
  expect((await (await open(path)).snapshot(now)).inputLimits).toEqual([{ source: 'kilo', ceiling: 4000, revision: expect.any(String), model, at: now }]);
});

it.each(['different model', 'expired', 'future dated'])('replaces a tighter persisted limit when it is %s', async previous => {
  const store = await open(await directory());
  const now = Date.now(), model = modelKey('kilo');
  const oldAt = previous === 'expired' ? now - ROUTING_HISTORY_TTL_MS - 1 : previous === 'future dated' ? now + 1 : now;
  const old = inputRefusal(7, previous === 'different model' ? 'prior-model' : model, oldAt);
  await store.updateInputLimit('kilo', { refusal: old }, oldAt);
  expect((await store.snapshot(now)).inputLimits).toEqual(previous === 'different model' ? [{ source: 'kilo', ...old }] : undefined);
  const replacement = inputRefusal(40, model, now);
  await store.updateInputLimit('kilo', { refusal: replacement }, now);
  expect((await store.snapshot(now)).inputLimits).toEqual([{ source: 'kilo', ...replacement }]);
});

it('persists the tightest refusal until a larger input succeeds', async () => {
  const path = await directory(), store = await open(path);
  const model = modelKey('kilo'), at = Date.now();
  await Promise.all([30, 20, 40].map(tokens => store.updateInputLimit('kilo', { refusal: inputRefusal(tokens - 1, model, at) })));
  await store.close();

  const restarted = await open(path);
  const limit = [{ source: 'kilo', ceiling: 19, revision: expect.any(String), model, at }];
  expect((await restarted.snapshot()).inputLimits).toEqual(limit);
  const status = new SourceStatus(['kilo']);
  await status.setRoutingHistory(restarted);
  const kilo = source('kilo');
  expect(status.inputLimit(kilo)).toBe(19);
  expect(status.inputLimit({ ...kilo, maxInputTokens: 10 })).toBe(10);
  const complete = (text: string) => status.complete(kilo, {
    ...request, messages: [{ role: 'user', content: text }]
  }, AbortSignal.timeout(1000));
  // The estimator includes six tokens of framing and one token per three bytes.
  await complete('abc'.repeat(13));
  expect((await restarted.snapshot()).inputLimits).toEqual(limit);
  vi.spyOn(restarted, 'record').mockRejectedValueOnce(new Error('disk busy'));
  await complete('abc'.repeat(14));
  expect((await restarted.snapshot()).inputLimits).toEqual(limit);
  vi.spyOn(restarted, 'updateInputLimit').mockRejectedValueOnce(new Error('still busy'));
  await status.refreshRoutingHistory();
  expect(status.inputLimit(kilo)).toBe(Infinity);
  await status.refreshRoutingHistory();
  expect(status.inputLimit(kilo)).toBe(Infinity);
  expect((await restarted.snapshot()).inputLimits).toBeUndefined();
});

it.each(['quota', 'upstream'] as const)('migrates legacy Kilo %s holds once and preserves subsequent pool exhaustion', async code => {
  const path = await directory(), now = 10000, store = await open(path);
  await store.record('kilo', 'interactive-tools', true, now);
  await store.failure('kilo', new SourceError(code, 'legacy', 28800), 28800, false, now);
  await store.failure('reflection-beam', new SourceError('quota', 'legacy', 28800), 28800, false, now);
  await store.close();
  const { createClient } = await import('@libsql/client');
  const client = createClient({ url: pathToFileURL(join(path, 'routing-history.db')).href });
  try { await client.execute('PRAGMA user_version=1'); } finally { client.close(); }
  const migrated = await open(path), snapshot = await migrated.snapshot(now);
  expect(snapshot.backoff.map(row => row.source).sort()).toEqual(code === 'quota' ? ['reflection-beam'] : ['kilo', 'reflection-beam']);
  expect(snapshot.performance.find(row => row.profile === 'interactive-tools')?.value.bandit.wins).toBe(1);
  if (code === 'quota') {
    const status = new SourceStatus(['kilo'], () => now); await status.setRoutingHistory(migrated);
    const kilo = source('kilo');
    await expect(router([kilo], status, () => now).complete({ ...request, model: 'kilo' }, AbortSignal.timeout(1000))).resolves.toEqual({ text: 'PRIVATE_ANSWER' });
    expect(kilo.complete).toHaveBeenCalledOnce();
  }
  const exhausted = await migrated.failure('kilo', new SourceError('quota', 'pool exhausted', 3600), 3600, false, now + 1);
  await migrated.close();
  const restarted = await open(path);
  expect((await restarted.snapshot(now + 1)).backoff.find(row => row.source === 'kilo')?.value).toEqual(exhausted);
});

it('serializes sibling writers without losing observations and projects only allowlisted numeric metadata', async () => {
  const path = await directory(), first = await open(path), second = await open(path);
  await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? first : second).record('kilo', 'interactive-text', true, 10000 + i)));
  const value = (await first.snapshot(11000)).performance.find(x => x.profile === 'all')!.value;
  expect(value.bandit.wins).toBeGreaterThan(19.9);
  expect(value.bandit.wins).toBeLessThanOrEqual(20);
  const failure = new SourceError('upstream', 'PRIVATE_ERROR sk-private-secret', undefined, 'PRIVATE_OUTPUT', { failureReason: 'response_json', httpStatus: 200 });
  await first.failure('kilo', failure, 900, true, 12000);
  const text = (await readFile(join(path, 'routing-history.db'))).toString('utf8');
  expect(text).not.toMatch(/PRIVATE_|sk-private|prompt|output/);
  expect((await second.snapshot(12000)).backoff[0]!.value.signature).toBe('upstream:200:response_json:');
});

it('penalizes slow failed attempts and keeps workload-specific suitability separate', async () => {
  let now = 10000; const status = new SourceStatus(['kilo'], () => now), one = source('kilo');
  const meanSuccess = (workload?: Parameters<SourceStatus['localEvidence']>[1]) => {
    const p = posterior(status.localEvidence('kilo', workload));
    return p.alpha / (p.alpha + p.beta);
  };
  for (let i = 0; i < 3; i++) await withRoutingWorkload('interactive-text', () => status.complete(one, request, new AbortController().signal));
  const good = meanSuccess();
  one.complete.mockImplementation(async () => { now += 60000; throw new SourceError('upstream', 'PRIVATE_ERROR'); });
  for (let i = 0; i < 3; i++) await withRoutingWorkload('background-tools', () => status.complete(one, request, new AbortController().signal)).catch(() => {});
  expect(meanSuccess()).toBeLessThan(good);
  expect(meanSuccess('interactive-text')).toBeGreaterThan(meanSuccess('background-tools'));
});

it('benches repeated identical failures for at most fifteen minutes, never retires, and clears on an admitted reply', async () => {
  let now = 10000; const path = await directory(), history = await open(path), status = new SourceStatus(['kilo', 'livekit'], () => now); await status.setRoutingHistory(history);
  const failing = source('kilo'), fallback = source('livekit'); failing.complete.mockRejectedValue(new SourceError('upstream', 'PRIVATE_ERROR', undefined, undefined, { failureReason: 'response_json' }));
  const value = router([failing, fallback], status, () => now);
  for (let i = 0; i < RETIRE_AFTER_FAILURES + 1; i++) {
    await value.complete({ ...request, model: 'kilo', userMessages: ['task-' + i] }, AbortSignal.timeout(1000)).catch(() => {});
    expect(value.cooldown('kilo')!.until - now).toBe(MAX_BENCH_SECONDS * 1000);
    expect(value.retired('kilo')).toBe(false);
    now = value.cooldown('kilo')!.until + 1;
  }
  expect(failing.complete).toHaveBeenCalledTimes(RETIRE_AFTER_FAILURES + 1);
  failing.complete.mockResolvedValue({ text: 'recovered' });
  await value.complete({ ...request, model: 'kilo', userMessages: ['recover'] }, AbortSignal.timeout(1000));
  expect(value.cooldown('kilo')).toBeUndefined();
  expect((await history.snapshot(now)).backoff).toEqual([]);
});

it.each([['quota', 1234, 429], ['upstream', 4, 503]] as const)('preserves explicit %s timing across repeats and restart', async (code, retry, httpStatus) => {
  let now = 10000; const path = await directory(), history = await open(path), status = new SourceStatus(['kilo', 'livekit'], () => now); await status.setRoutingHistory(history);
  const one = source('kilo'), two = source('livekit'); one.complete.mockRejectedValue(new SourceError(code, 'PRIVATE_ERROR', retry, undefined, httpStatus ? { httpStatus } : undefined));
  const value = router([one, two], status, () => now);
  for (let i = 0; i < 3; i++) { await value.complete({ ...request, userMessages: ['task-' + i] }, AbortSignal.timeout(1000)); expect(value.cooldown('kilo')!.until - now).toBe(retry * 1000); now += retry * 1000 + 1; }
  const restarted = new SourceStatus(['kilo', 'livekit'], () => now); await restarted.setRoutingHistory(await open(path));
  const restored = router([one, two], restarted, () => now); expect(restored.cooldown('kilo')!.until).toBe(value.cooldown('kilo')!.until);
});

it('does not revive cooldowns or performance indefinitely and leaves explicit source guards authoritative', async () => {
  let now = 10000; const path = await directory(), store = await open(path);
  await store.record('kilo', 'interactive-text', true, now); await store.record('kilo', 'interactive-text', true, now);
  await store.failure('kilo', new SourceError('upstream', 'PRIVATE'), 900, true, now);
  now += ROUTING_HISTORY_TTL_MS + 1; const status = new SourceStatus(['kilo'], () => now); await status.setRoutingHistory(store);
  expect(status.localEvidence('kilo')).toEqual({ wins: 0, losses: 0, speedCount: 0, logTtft: 0, logTps: 0 }); expect(status.routingBackoff('kilo')).toBeUndefined();
  const denied = source('kilo'); denied.acceptsRequest = () => false;
  await expect(router([denied], status, () => now).complete({ ...request, model: 'kilo' }, AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'refused' }); expect(denied.complete).not.toHaveBeenCalled();
});

it('ignores caller cancellations, and metadata cannot erase a repeated failure streak', async () => {
  let now = 10000; const path = await directory(), store = await open(path), status = new SourceStatus(['kilo'], () => now); await status.setRoutingHistory(store);
  const failure = new SourceError('upstream', 'PRIVATE_ERROR'); await status.failureBackoff('kilo', failure, 900, true);
  now += 1000; await status.available(source('kilo'), true); await status.failureBackoff('kilo', failure, 900, true);
  expect(status.routingBackoff('kilo')!.streak).toBe(2);
  const one = source('kilo'), cancel = new AbortController(); one.complete.mockImplementation(async () => { cancel.abort(); throw new SourceError('cancelled', 'PRIVATE'); });
  await expect(status.complete(one, request, cancel.signal)).rejects.toMatchObject({ code: 'cancelled' });
  expect((await store.snapshot(now)).performance).toEqual([]); expect(status.routingBackoff('kilo')!.streak).toBe(2);
});

it('observes a sibling admitted recovery that clears an upstream or a quota bench', async () => {
  let now = 10000; const path = await directory(), one = await open(path), two = await open(path), status = new SourceStatus(['kilo'], () => now); await status.setRoutingHistory(one);
  await status.failureBackoff('kilo', new SourceError('upstream', 'PRIVATE'), 900, true);
  now += 1000; await two.record('kilo', 'interactive-text', true, now); await status.refreshRoutingHistory(); expect(status.routingBackoff('kilo')).toBeUndefined();
  await status.failureBackoff('kilo', new SourceError('quota', 'PRIVATE', 3600), 3600, false); expect(status.routingBackoff('kilo')).toMatchObject({ code: 'quota' });
  now += 1000; await two.record('kilo', 'interactive-text', true, now); await status.refreshRoutingHistory(); expect(status.routingBackoff('kilo')).toBeUndefined();
});

it('rejects unsafe files and newer schemas without deleting them; malformed advisory rows are ignored', async () => {
  const path = await directory(), db = join(path, 'routing-history.db'); await writeFile(db, 'private corrupt fixture', { mode: 0o600 });
  await expect(RoutingHistory.open(path)).rejects.toBeDefined(); expect(await readFile(db, 'utf8')).toBe('private corrupt fixture');
  await rm(db); const secret = join(path, 'other'); await writeFile(secret, 'PRIVATE', { mode: 0o600 }); await symlink(secret, db); await expect(RoutingHistory.open(path)).rejects.toBeDefined(); await rm(db);
  await writeFile(db, '', { mode: 0o644 }); await expect(RoutingHistory.open(path)).rejects.toBeDefined(); await chmod(db, 0o600);
  const store = await open(path); const { createClient } = await import('@libsql/client'); const client = createClient({ url: pathToFileURL(db).href });
  await client.execute({ sql: 'INSERT INTO routing_performance VALUES (?,?,?,?)', args: ['kilo', 'all', JSON.stringify({ samples: 4, reliability: 2, latencyMs: 1000, failureCostMs: 0, at: 10000, private: 'PRIVATE' }), 10000] });
  expect((await store.snapshot(10000)).performance).toEqual([]);
  await store.close(); stores.splice(stores.indexOf(store), 1); await client.execute('PRAGMA user_version=99'); client.close();
  await expect(RoutingHistory.open(path)).rejects.toThrow('Routing history requires');
});

it('keeps accepted replies and original errors intact when advisory persistence fails', async () => {
  let now = 10000; const history = await open(await directory()), status = new SourceStatus(['kilo'], () => now); await status.setRoutingHistory(history);
  vi.spyOn(history, 'record').mockRejectedValue(new Error('PRIVATE_STORAGE_FAILURE'));
  vi.spyOn(history, 'failure').mockRejectedValue(new Error('PRIVATE_STORAGE_FAILURE'));
  const one = source('kilo'), result = { text: 'accepted' }; one.complete.mockResolvedValue(result);
  expect(await status.complete(one, request, new AbortController().signal)).toBe(result);
  const error = new SourceError('upstream', 'PRIVATE_ERROR'); one.complete.mockRejectedValue(error); now += 1000;
  await expect(status.complete(one, request, new AbortController().signal)).rejects.toBe(error);
  expect((await status.failureBackoff('kilo', error, 900, true)).until).toBe(now + 900000);
  now += 1000; expect((await status.failureBackoff('kilo', error, 900, true)).until).toBe(now + MAX_BENCH_SECONDS * 1000);
  await Promise.all([history.close(), history.close()]);
});

it('keeps atomic samples across independent runtime processes sharing the private database', async () => {
  const path = await directory(), store = await open(path);
  const script = `const {RoutingHistory}=await import(process.argv[1]); const store=await RoutingHistory.open(process.argv[2]); for(let i=0;i<8;i++)await store.record('kilo','interactive-text',true,10000+i); await store.close();`;
  await Promise.all([0, 1].map(() => promisify(execFile)(process.execPath, ['--import', createRequire(import.meta.url).resolve('tsx'), '--input-type=module', '-e', script, new URL('./routing-history.ts', import.meta.url).href, path], { cwd: process.cwd(), timeout: 15000, env: { PATH: process.env.PATH ?? '/usr/bin:/bin' } })));
  const wins = (await store.snapshot(11000)).performance.find(row => row.profile === 'all')!.value.bandit.wins;
  expect(wins).toBeGreaterThan(15.9);
  expect(wins).toBeLessThanOrEqual(16);
});

it('preserves the outstanding absolute quota deadline against sibling failures and shorter quota hints', async () => {
  const path = await directory(), first = await open(path), second = await open(path);
  const quota = await first.failure('kilo', new SourceError('quota', 'PRIVATE', 86400), 86400, false, 10000);
  expect(await second.failure('kilo', new SourceError('upstream', 'PRIVATE'), 900, true, 11000)).toMatchObject({ code: 'quota', signature: 'upstream:::', streak: 1, until: quota.until });
  const shorter = await second.failure('kilo', new SourceError('quota', 'PRIVATE', 60), 60, false, 12000);
  expect(shorter.until).toBe(quota.until); expect(shorter.at).toBeGreaterThanOrEqual(quota.at);
  const later = await first.failure('kilo', new SourceError('quota', 'PRIVATE', 90000), 90000, false, 13000);
  expect(later.until).toBe(90013000);
  // A stale long quota uses its original deadline, never arrival time plus its old delay.
  const delayed = await second.failure('kilo', new SourceError('quota', 'PRIVATE', 100000), 100000, false, 12500);
  expect(delayed.until).toBe(100012500); expect(delayed.at).toBe(later.at);
});

it('ignores stale adaptive failures instead of rewinding or escalating a newer hold', async () => {
  const path = await directory(), first = await open(path), second = await open(path), error = new SourceError('upstream', 'PRIVATE');
  await first.failure('kilo', error, 900, true, 20000);
  const newest = await second.failure('kilo', error, 900, true, 30000);
  expect(newest).toMatchObject({ at: 30000, streak: 2, until: 30000 + MAX_BENCH_SECONDS * 1000 });
  expect(await first.failure('kilo', error, 900, true, 25000)).toEqual(newest);
  expect((await second.snapshot(31000)).backoff[0]!.value).toEqual(newest);
});

it('does not let late admitted replies erase newer failures or fabricate a later recovery timestamp', async () => {
  const path = await directory(), first = await open(path), second = await open(path), error = new SourceError('upstream', 'PRIVATE');
  await first.record('kilo', 'interactive-text', false, 30000);
  const failure = await first.failure('kilo', error, 900, true, 30000);
  await second.record('kilo', 'interactive-text', true, 25000);
  const state = await first.snapshot(31000);
  expect(state.backoff[0]!.value).toEqual(failure);
  expect(state.performance.find(row => row.profile === 'all')!.value.lastSuccessAt).toBe(25000);
  await second.record('kilo', 'interactive-text', true, 32000);
  expect((await first.snapshot(33000)).backoff).toEqual([]);
  const stale = await first.failure('kilo', error, 900, true, 31000);
  expect(stale.until).toBeLessThanOrEqual(32000);
  expect((await second.snapshot(33000)).backoff).toEqual([]);
});

it('uses the same monotonic quota and failure merge in SourceStatus without storage', async () => {
  let now = 10000; const status = new SourceStatus(['kilo'], () => now);
  const quota = await status.failureBackoff('kilo', new SourceError('quota', 'PRIVATE'), 86400, false);
  now = 11000; expect(await status.failureBackoff('kilo', new SourceError('upstream', 'PRIVATE'), 900, true)).toMatchObject({ code: 'quota', signature: 'upstream:::', streak: 1, until: quota.until });
  now = 12000; expect((await status.failureBackoff('kilo', new SourceError('quota', 'PRIVATE'), 60, false)).until).toBe(quota.until);
  status.clearRoutingBackoff('kilo'); now = 20000;
  await status.failureBackoff('kilo', new SourceError('upstream', 'PRIVATE'), 900, true);
  now = 30000; const newest = await status.failureBackoff('kilo', new SourceError('upstream', 'PRIVATE'), 900, true);
  now = 25000; expect(await status.failureBackoff('kilo', new SourceError('upstream', 'PRIVATE'), 900, true)).toEqual(newest);
});

it('installs a stronger sibling quota returned by storage even when its observation timestamp is older', async () => {
  const now = 11000; const path = await directory(), first = await open(path), second = await open(path), status = new SourceStatus(['kilo'], () => now); await status.setRoutingHistory(second);
  const quota = await first.failure('kilo', new SourceError('quota', 'PRIVATE'), 86400, false, 10000);
  expect(await status.failureBackoff('kilo', new SourceError('upstream', 'PRIVATE'), 900, true)).toMatchObject({ code: 'quota', signature: 'upstream:::', streak: 1, until: quota.until });
  expect(status.routingBackoff('kilo')).toMatchObject({ code: 'quota', signature: 'upstream:::', streak: 1, until: quota.until });
});


it('preserves newer in-memory failure and recovery ordering for late completions', async () => {
  let now = 30000; const status = new SourceStatus(['kilo'], () => now), error = new SourceError('upstream', 'PRIVATE');
  const newer = await status.failureBackoff('kilo', error, 900, true);
  now = 25000; await status.complete(source('kilo'), request, new AbortController().signal);
  expect(status.routingRecoveryAt('kilo')).toBe(25000);
  expect(status.routingBackoff('kilo')).toEqual(newer);
  now = 32000; await status.complete(source('kilo'), request, new AbortController().signal);
  expect(status.routingBackoff('kilo')).toBeUndefined();
  now = 31000; expect((await status.failureBackoff('kilo', error, 900, true)).until).toBe(31000);
  expect(status.routingBackoff('kilo')).toBeUndefined();
});

it('returns the newer existing failure when a delayed pre-recovery failure is ignored', async () => {
  let now = 34000; const path = await directory(), first = await open(path), second = await open(path);
  const status = new SourceStatus(['kilo'], () => now); await status.setRoutingHistory(second);
  await first.record('kilo', 'interactive-text', true, 32000);
  const error = new SourceError('upstream', 'PRIVATE');
  const latest = await status.failureBackoff('kilo', error, 900, true);
  now = 31000;
  expect(await status.failureBackoff('kilo', error, 900, true)).toEqual(latest);
  expect(status.routingBackoff('kilo')).toEqual(latest);
  expect((await first.snapshot(35000)).backoff[0]!.value).toEqual(latest);
});

it('does not restore a persisted failure result after a newer reply finishes during its await', async () => {
  let now = 30000; const history = await open(await directory()), status = new SourceStatus(['kilo'], () => now); await status.setRoutingHistory(history);
  const failure = history.failure.bind(history);
  let release!: () => void, stored!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const ready = new Promise<void>(resolve => { stored = resolve; });
  vi.spyOn(history, 'failure').mockImplementation(async (...args) => { const value = await failure(...args); stored(); await wait; return value; });
  const pending = status.failureBackoff('kilo', new SourceError('upstream', 'PRIVATE'), 900, true);
  await ready; now = 32000;
  await status.complete(source('kilo'), request, new AbortController().signal);
  release(); expect((await pending).until).toBeLessThanOrEqual(now);
  expect(status.routingBackoff('kilo')).toBeUndefined();
  expect((await history.snapshot(now)).backoff).toEqual([]);
});


it('replaces a connection poisoned by a failed BEGIN without replaying observations', async () => {
  const path = await directory(), history = await open(path);
  const script = `import {createClient} from '@libsql/client'; const client=createClient({url:process.argv[1]}); const tx=await client.transaction('write'); console.log('locked'); for await (const chunk of process.stdin) {} await tx.rollback(); tx.close(); client.close();`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, pathToFileURL(join(path, 'routing-history.db')).href], { cwd: process.cwd(), stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = once(child, 'exit');
  try {
    await once(child.stdout, 'data');
    // Opening an existing schema must not demand a write lock or rerun DDL.
    expect((await (await open(path)).snapshot(11000)).performance).toEqual([]);
    const pending = history.record('kilo', 'interactive-text', true, 10000);
    // A healthy sibling can hold the database beyond the old ~110 ms retry budget.
    await new Promise(resolve => setTimeout(resolve, 250)); child.stdin.end();
    await pending;
    expect((await history.snapshot(11000)).performance.find(row => row.profile === 'all')!.value.bandit.wins).toBe(1);
  } finally { child.stdin.end(); await exited; }
});


it('commits after startup schema DDL is refused by a sibling lock', async () => {
  const path = await directory();
  await (await open(path)).close();
  const Database = createRequire(createRequire(import.meta.url).resolve('@libsql/client'))('libsql') as new (path: string) => { exec(sql: string): void, close(): void };
  libsql.refuse = { sql: "CREATE TABLE IF NOT EXISTS routing_input_limit (source TEXT PRIMARY KEY, ceiling INTEGER NOT NULL, revision TEXT NOT NULL DEFAULT '', model TEXT NOT NULL DEFAULT '', at REAL NOT NULL DEFAULT 0)", lock: () => {
    const sibling = new Database(join(path, 'routing-history.db'));
    sibling.exec('BEGIN EXCLUSIVE');
    return () => { sibling.exec('ROLLBACK'); sibling.close(); };
  } };
  const history = await open(path);
  expect(libsql.refuse).toBeUndefined();
  libsql.commitFailures = [];
  await history.record('kilo', 'interactive-text', true, 10000);
  // The refused DDL must not stay attached to the connection that later commits.
  expect(libsql.commitFailures).toEqual([]);
  expect((await history.snapshot(11000)).performance.find(row => row.profile === 'all')!.value.bandit.wins).toBe(1);
});

it('commits the next write exactly once after a sibling lock outlasts the BEGIN retry deadline', async () => {
  const path = await directory(), history = await open(path);
  const Database = createRequire(createRequire(import.meta.url).resolve('@libsql/client'))('libsql') as new (path: string) => { exec(sql: string): void, close(): void };
  const sibling = new Database(join(path, 'routing-history.db'));
  sibling.exec('BEGIN IMMEDIATE');
  try { await expect(history.record('kilo', 'interactive-text', true, 10000)).rejects.toMatchObject({ code: 'SQLITE_BUSY' }); }
  finally { sibling.exec('ROLLBACK'); sibling.close(); }
  libsql.commitFailures = [];
  await history.record('kilo', 'interactive-text', true, 10001);
  // The last refused BEGIN must not stay attached to the connection that commits next.
  expect(libsql.commitFailures).toEqual([]);
  expect((await history.snapshot(11000)).performance.find(row => row.profile === 'all')!.value.bandit.wins).toBe(1);
});

it('reopens a connection whose final reconnect failed, and saves the next write exactly once', async () => {
  const path = await directory(), history = await open(path);
  const Database = createRequire(createRequire(import.meta.url).resolve('@libsql/client'))('libsql') as new (path: string) => { exec(sql: string): void, close(): void };
  const sibling = new Database(join(path, 'routing-history.db'));
  sibling.exec('BEGIN IMMEDIATE');
  // The first refused BEGIN is already past the deadline, and its reconnect fails once.
  const clock = vi.spyOn(performance, 'now').mockReturnValueOnce(1000).mockReturnValue(4000);
  libsql.failConnects = 1;
  try { await expect(history.record('kilo', 'interactive-text', true, 10000)).rejects.toMatchObject({ code: 'SQLITE_BUSY' }); }
  finally { clock.mockRestore(); sibling.exec('ROLLBACK'); sibling.close(); }
  expect(libsql.failConnects).toBe(0);
  libsql.commitFailures = [];
  await history.record('kilo', 'interactive-text', true, 10001);
  expect(libsql.commitFailures).toEqual([]);
  expect((await history.snapshot(11000)).performance.find(row => row.profile === 'all')!.value.bandit.wins).toBe(1);
});

it.each(['EXCLUSIVE', 'IMMEDIATE'])('opens a usable store behind a short %s sibling writer without resetting observations', async mode => {
  const path = await directory(), history = await open(path);
  await history.record('kilo', 'interactive-text', true, 10000);
  const script = `import {createRequire} from 'node:module'; const require=createRequire(import.meta.resolve('@libsql/client')); const Database=require('libsql'); const db=new Database(process.argv[1]); const mode=process.argv[2]; if (mode==='IMMEDIATE') db.exec('DROP TABLE routing_input_limit'); db.exec('BEGIN ' + mode); console.log('locked'); for await(const chunk of process.stdin) {} db.exec('ROLLBACK'); db.close();`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, join(path, 'routing-history.db'), mode], { cwd: process.cwd(), stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = once(child, 'exit');
  try {
    await once(child.stdout, 'data');
    const pending = open(path);
    // The exclusive lock blocks metadata reads. The immediate lock lets reads through but blocks schema writes.
    const opened = pending.then(value => ({ value }), error => ({ error }));
    // A healthy sibling can hold the database beyond the old ~110 ms retry budget.
    await new Promise(resolve => setTimeout(resolve, 250)); child.stdin.end();
    const result = await opened;
    if ('error' in result) throw result.error;
    expect((await result.value.snapshot(11000)).performance.find(row => row.profile === 'all')!.value.bandit.wins).toBe(1);
    await result.value.record('kilo', 'interactive-text', true, 12000);
    expect((await history.snapshot(13000)).performance.find(row => row.profile === 'all')!.value.bandit.wins).toBeGreaterThan(1.9);
  } finally { child.stdin.end(); await exited; }
});


it('rejects exhausted startup read contention without deleting durable observations', async () => {
  const path = await directory(), history = await open(path);
  await history.record('kilo', 'interactive-text', true, 10000);
  const script = `import {createRequire} from 'node:module'; const require=createRequire(import.meta.resolve('@libsql/client')); const Database=require('libsql'); const db=new Database(process.argv[1]); db.exec('BEGIN EXCLUSIVE'); console.log('locked'); for await(const chunk of process.stdin) {} db.exec('ROLLBACK'); db.close();`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, join(path, 'routing-history.db')], { cwd: process.cwd(), stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = once(child, 'exit');
  try {
    await once(child.stdout, 'data');
    await expect(RoutingHistory.open(path)).rejects.toMatchObject({ code: 'SQLITE_BUSY' });
  } finally { child.stdin.end(); await exited; }
  expect((await (await open(path)).snapshot(11000)).performance.find(row => row.profile === 'all')!.value.bandit.wins).toBe(1);
});

it.each([false, true])('keeps concurrent HTTP 529 stragglers in one episode and never retires on sequential post-cooldown 529s (stored=%s)', async stored => {
  let now = 10000;
  const path = await directory();
  const status = new SourceStatus(['runcrate', 'livekit'], () => now);
  if (stored) await status.setRoutingHistory(await open(path));
  const failing = source('runcrate'), fallback = source('livekit');
  const overload = () => new SourceError('upstream', 'Temporary overload', 11, undefined, { httpStatus: 529 });
  const value = router([failing, fallback], status, () => now);

  // Five concurrent in-flight 529s from one short burst must NOT advance the streak or retire the route.
  const firstStart = now;
  for (let i = 0; i < RETIRE_AFTER_FAILURES; i++) {
    await value.recordFailure('runcrate', overload());
    expect(status.routingBackoff('runcrate')!.streak).toBe(1);
    expect(value.retired('runcrate')).toBe(false);
    now += 200;
  }
  expect(value.cooldown('runcrate')!.until).toBe(firstStart + 4 * 200 + 11000);

  // Sequential post-cooldown 529s lengthen a short bench but never retire the route.
  now = value.cooldown('runcrate')!.until + 1;
  failing.complete.mockRejectedValue(overload());
  const expectedAfterBurst = [60, 120, 240, 480, 480, 480];
  for (const [offset, seconds] of expectedAfterBurst.entries()) {
    await value.complete({ ...request, userMessages: [`hinted 529 task ${offset}`] }, AbortSignal.timeout(1000));
    expect(value.cooldown('runcrate')!.until - now).toBe(seconds * 1000);
    expect(status.routingBackoff('runcrate')!.streak).toBe(Math.min(RETIRE_AFTER_FAILURES, offset + 2));
    expect(value.retired('runcrate')).toBe(false);
    now += seconds * 1000 + 1;
  }
  expect(failing.complete).toHaveBeenCalledTimes(expectedAfterBurst.length);
  if (stored) {
    const restored = new SourceStatus(['runcrate', 'livekit'], () => now);
    await restored.setRoutingHistory(await open(path));
    expect(router([failing, fallback], restored, () => now).retired('runcrate')).toBe(false);
  }
  // A success resets the streak and a fresh 529 honors its short hint again.
  failing.complete.mockResolvedValueOnce({ text: 'runcrate recovered' });
  await expect(value.complete({ ...request, model: 'runcrate', userMessages: ['trial recovery'] }, AbortSignal.timeout(1000))).resolves.toEqual({ text: 'runcrate recovered' });
  expect(value.retired('runcrate')).toBe(false);
  now += 1000;
  await value.complete({ ...request, userMessages: ['fresh 529 blip'] }, AbortSignal.timeout(1000));
  expect(value.cooldown('runcrate')!.until - now).toBe(11000);
  expect(status.routingBackoff('runcrate')!.streak).toBe(1);
});

it.each([false, true])('does not advance the HTTP 529 streak when a pre-cooldown in-flight response arrives after the cooldown expires (stored=%s)', async stored => {
  let now = 10000;
  const path = await directory();
  const status = new SourceStatus(['runcrate', 'livekit'], () => now);
  if (stored) await status.setRoutingHistory(await open(path));
  const failing = source('runcrate'), fallback = source('livekit');
  const rejects: ((reason: SourceError) => void)[] = [];
  failing.complete.mockImplementation(() => new Promise((_resolve, reject) => { rejects.push(reject); }));
  const value = router([failing, fallback], status, () => now);
  const overload = () => new SourceError('upstream', 'Temporary overload', 4, undefined, { httpStatus: 529 });

  // Both requests are admitted to runcrate before any cooldown exists.
  const first = value.complete({ ...request, model: 'runcrate', userMessages: ['in-flight 1'] }, AbortSignal.timeout(5000))
    .then(() => undefined, error => error);
  await vi.waitFor(() => expect(rejects).toHaveLength(1));
  now = 10100;
  const second = value.complete({ ...request, model: 'runcrate', userMessages: ['in-flight 2'] }, AbortSignal.timeout(5000))
    .then(() => undefined, error => error);
  await vi.waitFor(() => expect(rejects).toHaveLength(2));

  // First response starts the 4-second cooldown at t=10500 (until t=14500).
  now = 10500;
  rejects[0]!(overload());
  await first;
  expect(status.routingBackoff('runcrate')).toMatchObject({ streak: 1, until: 14500 });
  expect(value.retired('runcrate')).toBe(false);

  // Second response (admitted at t=10100) arrives just after the cooldown expires at t=14600:
  // it must NOT advance the streak or escalate to 60s before a fresh post-cooldown retry runs.
  now = 14600;
  rejects[1]!(overload());
  await second;
  expect(status.routingBackoff('runcrate')).toMatchObject({ streak: 1, until: 14500 });
  expect(value.retired('runcrate')).toBe(false);
  if (stored) {
    const restored = new SourceStatus(['runcrate', 'livekit'], () => now);
    await restored.setRoutingHistory(await open(path));
    expect(restored.routingBackoff('runcrate')).toMatchObject({ streak: 1, until: 14500 });
  }

  // A fresh request admitted after the cooldown (t=14601) failing with 529 now advances the streak and escalates to 60s.
  now = 14601;
  failing.complete.mockRejectedValueOnce(overload());
  await value.complete({ ...request, userMessages: ['post-cooldown retry'] }, AbortSignal.timeout(1000));
  expect(status.routingBackoff('runcrate')).toMatchObject({ streak: 2, until: 14601 + 60000 });
  expect(value.retired('runcrate')).toBe(false);
});

it.each([false, true])('benches five admitted outages briefly without retiring the route (stored=%s)', async stored => {
  let now = 10000;
  const path = await directory();
  const status = new SourceStatus(['runcrate'], () => now);
  if (stored) await status.setRoutingHistory(await open(path));
  const one = source('runcrate');
  one.complete.mockRejectedValue(new SourceError('upstream', 'Synthetic outage'));
  const value = router([one], status, () => now);
  for (let i = 0; i < RETIRE_AFTER_FAILURES; i++) {
    await value.complete({ ...request, userMessages: [`admitted task ${i}`] }, AbortSignal.timeout(1000)).catch(() => {});
    expect(value.cooldown('runcrate')!.until - now).toBeLessThanOrEqual(MAX_BENCH_SECONDS * 1000);
    now = value.cooldown('runcrate')!.until + 1;
  }
  expect(value.retired('runcrate')).toBe(false);
  if (stored) {
    const restored = new SourceStatus(['runcrate'], () => now);
    await restored.setRoutingHistory(await open(path));
    expect(router([one], restored, () => now).retired('runcrate')).toBe(false);
  }
  one.complete.mockResolvedValueOnce({ text: 'recovered' });
  await expect(value.complete({ ...request, userMessages: ['after the bench'] }, AbortSignal.timeout(1000))).resolves.toEqual({ text: 'recovered' });
  expect(one.complete).toHaveBeenCalledTimes(RETIRE_AFTER_FAILURES + 1);
  expect(value.cooldown('runcrate')).toBeUndefined();
});

it('reads a retirement or a days-long bench written by an older version as one short bench', async () => {
  const path = await directory(), store = await open(path), at = 10000;
  const { createClient } = await import('@libsql/client');
  const client = createClient({ url: pathToFileURL(join(path, 'routing-history.db')).href });
  try {
    for (const [id, value] of [
      ['runcrate', { code: 'upstream', signature: 'outage:::', streak: 5, at, until: at + 4 * 3600000, trials: 3 }],
      ['tokenharbor', { code: 'quota', signature: 'quota:::', streak: 1, at, until: at + 7 * 86400000, quotaUntil: at + 7 * 86400000 }]
    ] as const) await client.execute({ sql: 'INSERT INTO routing_backoff(source,value,at) VALUES (?,?,?)', args: [id, JSON.stringify(value), at] });
  } finally { client.close(); }
  const rows = (await store.snapshot(at + 1000)).backoff;
  expect(rows.find(row => row.source === 'runcrate')?.value).toEqual({ code: 'upstream', signature: 'outage:::', streak: 5, at, until: at + MAX_BENCH_SECONDS * 1000 });
  expect(rows.find(row => row.source === 'tokenharbor')).toBeUndefined();
  const status = new SourceStatus(['runcrate', 'tokenharbor'], () => at + MAX_BENCH_SECONDS * 1000 + 1);
  await status.setRoutingHistory(store);
  const value = router([source('runcrate'), source('tokenharbor')], status, () => at + MAX_BENCH_SECONDS * 1000 + 1);
  expect(value.retired('runcrate')).toBe(false);
  expect(value.cooldown('runcrate')!.until).toBeLessThan(at + MAX_BENCH_SECONDS * 1000 + 1);
  expect(value.cooldown('tokenharbor')).toBeUndefined();
});

it.each([false, true])('counts five HTTP 502 failures after an admitted quota response without shortening its deadline or retiring (stored=%s)', async stored => {
  let now = 10000;
  const path = await directory();
  const status = new SourceStatus(['runcrate'], () => now);
  if (stored) await status.setRoutingHistory(await open(path));
  const one = source('runcrate');
  const rejects: ((error: SourceError) => void)[] = [];
  // Admission includes asynchronous filesystem work, so completion order need not match launch order.
  one.complete.mockImplementation((input: ModelRequest) => new Promise((_resolve, reject) => {
    rejects[Number(input.userMessages![0]!.split(' ').at(-1))] = reject;
  }));
  const value = router([one], status, () => now);
  const turns = Array.from({ length: 6 }, (_, i) => value.complete({ ...request, userMessages: [`quota-first task ${i}`] }, AbortSignal.timeout(5000))
    .then(() => undefined, error => error));
  try {
    await vi.waitFor(() => expect(rejects.filter(Boolean)).toHaveLength(6));
    rejects[0]!(new SourceError('quota', 'Reset in sixty seconds', 60));
    await turns[0];
    expect(value.cooldown('runcrate')!.until).toBe(70000);
    for (let i = 1; i <= 5; i++) {
      now += 1000;
      rejects[i]!(new SourceError('upstream', 'Temporary upstream error', undefined, undefined, { httpStatus: 502 }));
      await turns[i];
      expect(value.cooldown('runcrate')!.until).toBeGreaterThanOrEqual(70000);
      expect(status.routingBackoff('runcrate')).toMatchObject({ code: 'quota', signature: 'outage:::', streak: i, quotaUntil: 70000 });
      expect(value.retired('runcrate')).toBe(false);
    }
    if (stored) {
      const restored = new SourceStatus(['runcrate'], () => now);
      await restored.setRoutingHistory(await open(path));
      expect(router([one], restored, () => now).retired('runcrate')).toBe(false);
    }
    now = value.cooldown('runcrate')!.until + 1;
    one.complete.mockResolvedValueOnce({ text: 'after the bench' });
    await expect(value.complete({ ...request, userMessages: ['after the bench'] }, AbortSignal.timeout(1000))).resolves.toEqual({ text: 'after the bench' });
    expect(one.complete).toHaveBeenCalledTimes(7);
  } finally {
    for (const reject of rejects) reject(new SourceError('cancelled', 'Test cleanup'));
    await Promise.all(turns);
  }
});

it.each([false, true])('a successful admitted reply clears the failure streak and the quota hold (stored=%s)', async stored => {
  let now = 10000;
  const path = await directory();
  const status = new SourceStatus(['runcrate'], () => now);
  if (stored) await status.setRoutingHistory(await open(path));
  const one = source('runcrate'), value = router([one], status, () => now);
  await status.failureBackoff('runcrate', new SourceError('quota', 'Daily reset'), 60, false);
  for (let i = 0; i < 5; i++) {
    now += 1000;
    await status.failureBackoff('runcrate', new SourceError('upstream', 'Temporary error', undefined, undefined, { httpStatus: 502 }), 4, false);
  }
  expect(value.cooldown('runcrate')!.until).toBeGreaterThanOrEqual(70000);
  now += 1000;
  await status.complete(one, request, new AbortController().signal);
  expect(value.retired('runcrate')).toBe(false);
  expect(value.cooldown('runcrate')).toBeUndefined();
  if (stored) {
    const restored = new SourceStatus(['runcrate'], () => now);
    await restored.setRoutingHistory(await open(path));
    expect(router([one], restored, () => now).cooldown('runcrate')).toBeUndefined();
  }
  await expect(value.complete({ ...request, userMessages: ['after the success'] }, AbortSignal.timeout(1000))).resolves.toEqual({ text: 'PRIVATE_ANSWER' });
});

it.each([false, true])('clears an upstream cooldown and a quota bench only with a reply to a request that started after them (stored=%s)', async stored => {
  let now = 10000;
  const path = await directory();
  const status = new SourceStatus(['runcrate'], () => now);
  if (stored) await status.setRoutingHistory(await open(path));
  const one = source('runcrate');
  const admitted: { resolve(value: { text: string }): void; reject(error: SourceError): void }[] = [];
  // Match deferred replies to their task rather than filesystem-dependent admission order.
  one.complete.mockImplementation((input: ModelRequest) => new Promise((resolve, reject) => {
    admitted[Number(input.userMessages![0]!.split(' ').at(-1))] = { resolve, reject };
  }));
  const value = router([one], status, () => now);
  const turns = Array.from({ length: 3 }, (_, i) => value.complete({ ...request, userMessages: [`quota and recovery ${i}`] }, AbortSignal.timeout(5000))
    .then(result => result, error => error));
  try {
    await vi.waitFor(() => expect(admitted.filter(Boolean)).toHaveLength(3));
    admitted[0]!.reject(new SourceError('quota', 'Reset in sixty seconds', 60));
    await turns[0];
    now = 11000;
    admitted[1]!.reject(new SourceError('upstream', 'Temporary failure', undefined, undefined, { httpStatus: 502 }));
    await turns[1];
    expect(value.cooldown('runcrate')!.until).toBe(71000);
    const sibling = stored ? new SourceStatus(['runcrate'], () => now) : undefined;
    if (sibling) await sibling.setRoutingHistory(await open(path));
    now = 12000;
    admitted[2]!.resolve({ text: 'Sibling recovered' });
    expect(await turns[2]).toEqual({ text: 'Sibling recovered' });
    // That reply belongs to a request admitted before both failures, so it clears neither of them.
    expect(value.cooldown('runcrate')?.until).toBe(71000);
    if (sibling) {
      await sibling.refreshRoutingHistory();
      expect(router([one], sibling, () => now).cooldown('runcrate')?.until).toBe(71000);
    }
    // A request that starts after the failures and succeeds clears both, in memory and on disk.
    now = 13000;
    one.complete.mockResolvedValueOnce({ text: 'Available after the success' });
    await expect(value.complete({ ...request, model: 'runcrate', userMessages: ['named after the failures'] }, AbortSignal.timeout(1000))).resolves.toEqual({ text: 'Available after the success' });
    expect(value.cooldown('runcrate')).toBeUndefined();
    if (sibling) {
      const restored = new SourceStatus(['runcrate'], () => now);
      await restored.setRoutingHistory(await open(path));
      expect(router([one], restored, () => now).cooldown('runcrate')).toBeUndefined();
    }
    expect(one.complete).toHaveBeenCalledTimes(4);
  } finally {
    for (const turn of admitted) turn.reject(new SourceError('cancelled', 'Test cleanup'));
    await Promise.all(turns);
  }
});


it('retries a real COMMIT reader lock without duplicating samples, then clears the quota on the admitted reply', async () => {
  const path = await directory(), history = await open(path);
  const quota = await history.failure('kilo', new SourceError('quota', 'PRIVATE'), 86400, false, 10000);
  // A shared reader allows BEGIN IMMEDIATE and the writes, but blocks COMMIT's
  // exclusive lock in DELETE journal mode. Hold it until COMMIT actually fails.
  const script = `import {createRequire} from 'node:module'; const require=createRequire(import.meta.resolve('@libsql/client')); const Database=require('libsql'); const db=new Database(process.argv[1]); db.exec('BEGIN'); db.prepare('SELECT * FROM routing_backoff').all(); console.log('reading'); for await(const chunk of process.stdin) {} db.exec('ROLLBACK'); db.close();`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, join(path, 'routing-history.db')], { cwd: process.cwd(), stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = once(child, 'exit');
  let busy!: (value: unknown) => void;
  const commitBlocked = new Promise<unknown>(resolve => { busy = resolve; });
  const client = (history as unknown as { client: Client }).client, transaction = client.transaction.bind(client);
  const begin = vi.spyOn(client, 'transaction').mockImplementation(async mode => {
    const tx = await transaction(mode), executeMultiple = tx.executeMultiple.bind(tx), commit = tx.commit.bind(tx);
    // Observe either implementation so this fixture also fails promptly on the
    // old settling commit() API, rather than depending on a test timeout.
    vi.spyOn(tx, 'commit').mockImplementation(async () => { try { await commit(); } catch (error) { busy(error); throw error; } });
    vi.spyOn(tx, 'executeMultiple').mockImplementation(async sql => { try { await executeMultiple(sql); } catch (error) { busy(error); throw error; } });
    return tx;
  });
  try {
    await once(child.stdout, 'data');
    const outcome = history.record('kilo', 'interactive-text', true, 11000).then(value => ({ value }), error => ({ error }));
    expect(await commitBlocked).toMatchObject({ code: 'SQLITE_BUSY' });
    child.stdin.end(); await exited;
    const result = await outcome; if ('error' in result) throw result.error;
    expect(begin).toHaveBeenCalledTimes(1); // Retrying COMMIT must keep ownership and never replay the SQL unit.
    const snapshot = await history.snapshot(12000);
    expect(snapshot.performance.map(row => row.value.bandit.wins)).toEqual([1, 1]);
    expect(quota.until).toBeGreaterThan(11000);
    expect(snapshot.backoff).toEqual([]);
    await history.record('kilo', 'interactive-text', true, 12000);
    expect((await history.snapshot(13000)).performance.every(row => row.value.bandit.wins > 1.9)).toBe(true);
  } finally { child.stdin.end(); await exited; }
});

it('bounds COMMIT reader retries and rolls back all uncommitted observations', async () => {
  const path = await directory(), history = await open(path);
  const quota = await history.failure('kilo', new SourceError('quota', 'PRIVATE'), 86400, false, 10000);
  const script = `import {createRequire} from 'node:module'; const require=createRequire(import.meta.resolve('@libsql/client')); const Database=require('libsql'); const db=new Database(process.argv[1]); db.exec('BEGIN'); db.prepare('SELECT * FROM routing_backoff').all(); console.log('reading'); for await(const chunk of process.stdin) {} db.exec('ROLLBACK'); db.close();`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, join(path, 'routing-history.db')], { cwd: process.cwd(), stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = once(child, 'exit');
  try {
    await once(child.stdout, 'data');
    // Advance only the bounded retry clock, without waiting two real seconds.
    const clock = vi.spyOn(performance, 'now').mockReturnValueOnce(1000).mockReturnValue(4000);
    await expect(history.record('kilo', 'interactive-text', true, 11000)).rejects.toMatchObject({ code: 'SQLITE_BUSY' });
    clock.mockRestore(); child.stdin.end(); await exited;
    const snapshot = await history.snapshot(12000);
    expect(snapshot.performance).toEqual([]); expect(snapshot.backoff[0]!.value).toEqual(quota);
    await history.record('kilo', 'interactive-text', true, 12000);
    expect((await history.snapshot(13000)).performance.map(row => row.value.bandit.wins)).toEqual([1, 1]);
  } finally { child.stdin.end(); await exited; }
});


it('does not retry non-contention COMMIT failures or keep their uncommitted samples', async () => {
  const history = await open(await directory()), client = (history as unknown as { client: Client }).client;
  const transaction = client.transaction.bind(client), failure = Object.assign(new Error('synthetic disk failure'), { code: 'SQLITE_IOERR' });
  let commits = 0;
  const begin = vi.spyOn(client, 'transaction').mockImplementation(async mode => {
    const tx = await transaction(mode), executeMultiple = tx.executeMultiple.bind(tx);
    vi.spyOn(tx, 'executeMultiple').mockImplementation(async sql => {
      if (sql === 'COMMIT') { commits++; throw failure; }
      await executeMultiple(sql);
    });
    return tx;
  });
  await expect(history.record('kilo', 'interactive-text', true, 10000)).rejects.toBe(failure);
  expect(begin).toHaveBeenCalledTimes(1); expect(commits).toBe(1);
  expect((await history.snapshot(11000)).performance).toEqual([]);
  begin.mockRestore();
  await history.record('kilo', 'interactive-text', true, 12000);
  expect((await history.snapshot(13000)).performance.map(row => row.value.bandit.wins)).toEqual([1, 1]);
});

it('escalates consecutive bad tool replies and clears the hold on a newer text reply while ignoring a late pre-failure reply', async () => {
  let now = 10000;
  const path = await directory();
  const history = await open(path);
  const status = new SourceStatus(['kilo'], () => now);
  await status.setRoutingHistory(history);
  const one = source('kilo'), value = router([one], status, () => now);
  const bad = new SourceError('upstream', 'Invalid tool call', undefined, undefined, { httpStatus: 200, failureReason: 'response_tools' });
  // Consecutive bad tool replies without an intervening success escalate [30s, 60s, 120s].
  for (const seconds of [30, 60, 120]) {
    await value.recordFailure('kilo', bad);
    const until = now + seconds * 1000;
    expect(value.cooldown('kilo')?.until).toBe(until);
    expect((await history.snapshot(now)).backoff[0]?.value.until).toBe(until);
    now = until + 1;
  }
  // A late text reply that started BEFORE the failure must NOT clear the newer tool hold.
  let releaseLate!: () => void;
  const lateDone = new Promise<void>(resolve => { releaseLate = resolve; });
  one.complete.mockImplementationOnce(async () => { await lateDone; return { text: 'late text' }; });
  const lateCall = withRoutingWorkload('interactive-text', () => status.complete(one, request, new AbortController().signal));
  now += 500;
  await value.recordFailure('kilo', bad);
  const heldUntil = now + 240_000;
  now += 500;
  releaseLate();
  await lateCall;
  expect(withRoutingWorkload('interactive-tools', () => value.cooldown('kilo')?.until)).toBe(heldUntil);
  expect((await history.snapshot(now)).backoff[0]?.value.until).toBe(heldUntil);
  // A newer text reply that starts AFTER the failure clears the bad-tool-reply hold in memory and SQLite.
  now += 500;
  await withRoutingWorkload('background-text', () => status.complete(one, request, new AbortController().signal));
  expect(status.routingBackoff('kilo')).toBeUndefined();
  expect(withRoutingWorkload('interactive-tools', () => value.cooldown('kilo'))).toBeUndefined();
  expect((await (await open(path)).snapshot(now)).backoff).toEqual([]);
});

it.each([false, true])('clears both general outage and bad-tool-reply holds on a newer text reply (stored=%s)', async stored => {
  const path = stored ? await directory() : undefined;
  let now = 10000;
  const one = source('kilo');
  let status = new SourceStatus([one.id], () => now);
  if (path) await status.setRoutingHistory(await open(path));
  let routes = router([one], status, () => now);
  const bad = new SourceError('upstream', 'Invalid tool call', undefined, undefined, { httpStatus: 200, failureReason: 'response_tools' });
  await routes.recordFailure(one.id, bad);
  const tool = { at: now, until: now + 30000, streak: 1 };
  now += 1000;
  await routes.recordFailure(one.id, new SourceError('upstream', 'Gateway', 5, undefined, { httpStatus: 503 }));
  expect(status.routingBackoff(one.id)).toMatchObject({ signature: 'outage:::', until: now + 5000, tool });
  expect(withRoutingWorkload('interactive-text', () => routes.cooldown(one.id)?.until)).toBe(now + 5000);
  expect(withRoutingWorkload('interactive-tools', () => routes.cooldown(one.id)?.until)).toBe(tool.until);
  now++;
  await withRoutingWorkload('interactive-text', () => status.complete(one, request, new AbortController().signal));
  if (path) {
    const reopened = await open(path);
    expect((await reopened.snapshot(now)).backoff).toEqual([]);
    status = new SourceStatus([one.id], () => now);
    await status.setRoutingHistory(reopened);
    routes = router([one], status, () => now);
  }
  expect(status.routingBackoff(one.id)).toBeUndefined();
  expect(withRoutingWorkload('background-text', () => routes.cooldown(one.id))).toBeUndefined();
  expect(withRoutingWorkload('background-tools', () => routes.cooldown(one.id))).toBeUndefined();
});

it('keeps a tool hold separate when verification clears a quota bench, across reload', async () => {
  let now = 10000;
  const path = await directory(), history = await open(path);
  const status = new SourceStatus(['kilo'], () => now);
  await status.setRoutingHistory(history);
  const routes = router([source('kilo')], status, () => now);
  await routes.recordFailure('kilo', new SourceError('quota', 'quota reset', 15));
  const reset = now + 15000;
  now++;
  await routes.recordFailure('kilo', new SourceError('upstream', 'Invalid call', undefined, undefined, { httpStatus: 200, failureReason: 'response_tools' }));
  const until = now + 30000;
  routes.verified('kilo', false);
  await status.flushRoutingHistory();
  const restored = new SourceStatus(['kilo'], () => now);
  await restored.setRoutingHistory(await open(path));
  const next = router([source('kilo')], restored, () => now);
  expect(reset).toBeGreaterThan(now);
  expect(withRoutingWorkload('interactive-text', () => next.cooldown('kilo'))).toBeUndefined();
  expect(withRoutingWorkload('interactive-tools', () => next.cooldown('kilo')?.until)).toBe(until);
  next.verified('kilo', true);
  await restored.flushRoutingHistory();
  expect(next.cooldown('kilo')).toBeUndefined();
  expect((await history.snapshot(now)).backoff[0]?.value.tool).toBeUndefined();
});

it('upgrades a legacy SQLite database with EMA columns and routing_tool_gate while keeping Thompson bandit evidence', async () => {
  const now = 50_000, path = await directory(), initial = await open(path);
  await initial.close();
  stores.splice(stores.indexOf(initial), 1);
  const { createClient } = await import('@libsql/client');
  const client = createClient({ url: pathToFileURL(join(path, 'routing-history.db')).href });
  const savedBandit = { wins: 7.5, losses: 1.25, speedCount: 5, logTtft: 30, logTps: 15 };
  try {
    await client.execute('CREATE TABLE IF NOT EXISTS routing_tool_gate (source TEXT PRIMARY KEY, strikes INTEGER NOT NULL, at REAL NOT NULL DEFAULT 0)');
    await client.execute({ sql: 'INSERT INTO routing_tool_gate(source,strikes,at) VALUES (?,?,?)', args: ['kilo', 2, now] });
    await client.execute({
      sql: 'INSERT INTO routing_performance VALUES (?,?,?,?)',
      args: ['kilo', 'interactive-tools', JSON.stringify({
        bandit: savedBandit, samples: 12, reliability: 0.2, latencyMs: 5000, failureCostMs: 9000,
        deadlineRate: 0.8, toolFaultRate: 0.6, at: now, lastSuccessAt: now - 1000
      }), now]
    });
  } finally { client.close(); }
  const upgraded = await open(path);
  const snap = await upgraded.snapshot(now);
  expect(snap.performance).toEqual([{
    source: 'kilo',
    profile: 'interactive-tools',
    value: { bandit: savedBandit, at: now, lastSuccessAt: now - 1000 }
  }]);
  const status = new SourceStatus(['kilo'], () => now);
  await status.setRoutingHistory(upgraded);
  expect(status.localEvidence('kilo', 'interactive-tools')).toEqual(savedBandit);
  // New writes use the simplified Thompson-only shape without legacy EMA keys.
  await upgraded.record('kilo', 'interactive-tools', true, now + 1000);
  const after = (await upgraded.snapshot(now + 1000)).performance.find(row => row.profile === 'interactive-tools')!.value;
  expect(Object.keys(after).sort()).toEqual(['at', 'bandit', 'lastSuccessAt']);
  expect(after.bandit.wins).toBeGreaterThan(8);
});

it('hydrates legacy reliability without inferring speed and isolates repeated personal quotas', async () => {
  const now = 50_000, path = await directory(), history = await open(path);
  const { createClient } = await import('@libsql/client');
  const client = createClient({ url: pathToFileURL(join(path, 'routing-history.db')).href });
  try {
    await client.execute({ sql: 'INSERT INTO routing_performance VALUES (?,?,?,?)', args: ['kilo', 'interactive-text',
      JSON.stringify({ samples: 4, reliability: .75, latencyMs: 500, failureCostMs: 250, at: now }), now] });
  } finally { client.close(); }
  const status = new SourceStatus(['kilo'], () => now);
  await status.setRoutingHistory(history);
  const before = status.localEvidence('kilo', 'interactive-text');
  expect(before).toMatchObject({ wins: 2.25, losses: .75, speedCount: 0 });
  const one = source('kilo');
  one.complete.mockRejectedValue(new SourceError('quota', 'personal quota', 60));
  for (let i = 0; i < 3; i++) await expect(status.complete(one, request, AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'quota' });
  expect(status.localEvidence('kilo', 'interactive-text')).toEqual(before);
  expect((await history.snapshot(now)).performance[0]?.value.bandit).toEqual(before);
});

it('does not let a reply to an older request clear a newer quota bench, in memory or on disk, as the clock advances', async () => {
  let now = 10_000;
  const path = await directory(), history = await open(path);
  const status = new SourceStatus(['kilo'], () => now);
  await status.setRoutingHistory(history);
  const one = source('kilo');
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  one.complete.mockImplementationOnce(async () => { await held; return { text: 'older reply' }; })
    .mockRejectedValueOnce(new SourceError('quota', 'Out of quota', 60));
  const value = router([one], status, () => now);
  const older = value.complete({ ...request, model: 'kilo', userMessages: ['older'] }, AbortSignal.timeout(2000));
  await vi.waitFor(() => expect(one.complete).toHaveBeenCalledTimes(1));
  now += 1000;
  await expect(value.complete({ ...request, model: 'kilo', userMessages: ['newer'] }, AbortSignal.timeout(2000))).rejects.toMatchObject({ code: 'quota' });
  const until = value.cooldown('kilo')!.until;
  now += 1000;
  release();
  await expect(older).resolves.toEqual({ text: 'older reply' });
  expect(value.cooldown('kilo')?.until).toBe(until);
  await status.refreshRoutingHistory();
  expect(value.cooldown('kilo')?.until).toBe(until);
  const restarted = new SourceStatus(['kilo'], () => now);
  await restarted.setRoutingHistory(await open(path));
  expect(router([one], restarted, () => now).cooldown('kilo')?.until).toBe(until);
  await expect(value.complete({ ...request, userMessages: ['automatic'] }, AbortSignal.timeout(2000))).rejects.toBeDefined();
  expect(one.complete).toHaveBeenCalledTimes(2);
});

it('keeps a provider 429 retry deadline at the parser limit in routing, status and history', async () => {
  const now = 10_000, seconds = MAX_QUOTA_DELAY_SECONDS;
  const path = await directory(), history = await open(path);
  const status = new SourceStatus(['kilo'], () => now);
  await status.setRoutingHistory(history);
  const value = router([source('kilo')], status, () => now);
  const failure = new SourceError('quota', 'Too many requests', seconds, undefined, { httpStatus: 429 });
  await value.recordFailure('kilo', failure);
  status.failed('kilo', 'quota', quotaHintSeconds(failure));
  expect(value.cooldown('kilo')).toEqual({ until: now + seconds * 1000, code: 'quota' });
  expect(status.snapshot({ ids: ['kilo'], disabled: new Set(), pending: new Set(), verifying: new Set(), preparing: new Set() }).sources[0]).toMatchObject({ retryAt: now + seconds * 1000 });
  const restarted = new SourceStatus(['kilo'], () => now);
  await restarted.setRoutingHistory(await open(path));
  expect(router([source('kilo')], restarted, () => now).cooldown('kilo')?.until).toBe(now + seconds * 1000);
});

it('removes the quota component from mixed legacy holds on restart', async () => {
  const path = await directory(), store = await open(path), at = Date.now();
  await store.close();
  stores.splice(stores.indexOf(store), 1);
  const { createClient } = await import('@libsql/client');
  const client = createClient({ url: pathToFileURL(join(path, 'routing-history.db')).href });
  const quotaUntil = at + 780000;
  const tool = { at, until: at + 20000, streak: 1 };
  const row = { v: 2, code: 'quota', signature: 'outage:::', at, until: quotaUntil, quotaUntil, streak: 1 };
  try {
    for (const [id, value] of [['kilo', row], ['opencode', { ...row, until: quotaUntil + 1000, tool }]] as const) {
      await client.execute({ sql: 'INSERT INTO routing_backoff VALUES (?,?,?)', args: [id, JSON.stringify(value), at] });
    }
  } finally { client.close(); }
  const status = new SourceStatus(['kilo', 'opencode'], () => at);
  await status.setRoutingHistory(await open(path));
  const kilo = source('kilo');
  await expect(router([kilo], status, () => at).complete(request, AbortSignal.timeout(2000))).resolves.toMatchObject({ text: 'PRIVATE_ANSWER' });
  expect(kilo.complete).toHaveBeenCalledOnce();
  expect(status.routingBackoff('opencode')).toMatchObject({ code: 'upstream', until: quotaUntil + 1000, tool });
  expect(status.routingBackoff('opencode')).not.toHaveProperty('quotaUntil');
});
