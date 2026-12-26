import { execFile } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { chmod, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { createClient } from '@libsql/client';
import { afterEach, expect, it } from 'vitest';
import { configuredQuotaKey } from './provider-capacity-scope.js';
import { CAPACITY_BUCKET_MS, CAPACITY_USAGE_TTL_MS, RoutingHistory } from './routing-history.js';
import type { CapacityScopeKey } from './routing-history.js';

const now = 1_800_000_000_000;
const account: CapacityScopeKey = `account:${'a'.repeat(64)}`;
const allowance: CapacityScopeKey = `allowance:${'a'.repeat(64)}`;
const alternate: CapacityScopeKey = `account:${'b'.repeat(64)}`;
const ip: CapacityScopeKey = `ip:${'c'.repeat(64)}`;
const source = 'first-provider';
const otherSource = 'second-provider';
const paths: string[] = [], stores: RoutingHistory[] = [];

async function open(path?: string) {
  if (!path) { path = await mkdtemp(join(tmpdir(), 'grunt-capacity-storage-')); paths.push(path); }
  const history = await RoutingHistory.open(path);
  stores.push(history);
  return { path, history, file: join(path, 'routing-history.db') };
}

afterEach(async () => {
  await Promise.all(stores.splice(0).map(store => store.close()));
  await Promise.all(paths.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

it('aggregates actual attempts including failures and cancellations, and separates known zero from omitted counters', async () => {
  const { history } = await open();
  expect(await history.capacitySnapshot([], CAPACITY_BUCKET_MS, now)).toMatchObject({ complete: false, providers: new Map() });
  await history.recordCapacityUsage(source, { at: now, outcome: 'passed', inputTokens: 100, outputTokens: 0, scopeKey: account }, now);
  await history.recordCapacityUsage(source, { at: now + 5, outcome: 'failed', rateLimited: true, inputTokens: 7, scopeKey: account }, now + 5);
  await history.recordCapacityUsage(source, { at: now + 15, outcome: 'cancelled', inputTokens: -1, outputTokens: 9, scopeKey: ip }, now + 15);
  await history.recordCapacityUsage(otherSource, { at: now + 20, outcome: 'failed' }, now + 20);
  const scopes = [{ source, scopeKey: account }, { source, scopeKey: account }, { source, scopeKey: alternate }];
  expect((await history.capacitySnapshot(scopes, CAPACITY_BUCKET_MS, now + 30)).complete).toBe(false);
  const result = await history.capacitySnapshot(scopes, CAPACITY_BUCKET_MS, now + CAPACITY_BUCKET_MS);
  expect(result).toMatchObject({ from: now, until: now + CAPACITY_BUCKET_MS, complete: true, quota: new Map() });
  expect(result.providers.get(source)).toEqual({ attempts: 3, passed: 1, failed: 1, cancelled: 1, rateLimited: 1,
    inputTokens: 107, outputTokens: 9, knownInput: 2, unknownInput: 1, knownOutput: 2, unknownOutput: 1 });
  expect(result.providers.get(otherSource)).toMatchObject({ attempts: 1, inputTokens: 0, unknownInput: 1, unknownOutput: 1 });
  expect(result.scopedUsage.get(source)?.get(account)).toEqual({ attempts: 2, passed: 1, failed: 1, cancelled: 0, rateLimited: 1,
    inputTokens: 107, outputTokens: 0, knownInput: 2, unknownInput: 0, knownOutput: 1, unknownOutput: 1 });
  expect([...result.scopedUsage.get(source)!.keys()]).toEqual([account]);
});

it('retains the longest active verified deadline only for the exact provider and scope', async () => {
  const { file, path, history } = await open();
  const scope = { source, scopeKey: account };
  const query = [scope, { source, scopeKey: ip }, { source, scopeKey: alternate }, { source: otherSource, scopeKey: account }];
  await history.recordCapacityQuota(source, account, { observedAt: now, resetAt: now + 5000 }, now);
  await history.recordCapacityQuota(source, ip, { observedAt: now, resetAt: now + 9000 }, now);
  await history.recordCapacityQuota(source, account, { observedAt: now + 50, resetAt: now + 100 }, now + 50);
  await history.recordCapacityQuota(otherSource, account, { observedAt: now + 50, resetAt: now + 3000 }, now + 50);
  await expect(history.recordCapacityQuota(source, 'account:private-credential', { observedAt: now, resetAt: now + 5000 }, now)).rejects.toThrow();
  await expect(history.recordCapacityQuota(source, account, { observedAt: now + 500, resetAt: now + 5000 }, now)).rejects.toThrow();
  expect((await history.capacitySnapshot([], CAPACITY_BUCKET_MS, now + 50)).quota.size).toBe(0);
  await history.close();
  const reopened = (await open(path)).history;
  const result = await reopened.capacitySnapshot(query, CAPACITY_BUCKET_MS, now + 3000);
  expect(result.quota.get(source)).toEqual(new Map([[account, { observedAt: now, resetAt: now + 5000 }], [ip, { observedAt: now, resetAt: now + 9000 }]]));
  expect(result.quota.has(otherSource)).toBe(false);
  expect((await reopened.capacitySnapshot([scope], CAPACITY_BUCKET_MS, now + 5000)).quota.size).toBe(0);
  expect((await readFile(file)).includes('private-credential')).toBe(false);
  expect((await stat(file)).mode & 0o777).toBe(0o600);
  await reopened.close();
  await chmod(file, 0o644);
  await expect(RoutingHistory.open(path)).rejects.toThrow('private');
});

it('refreshes one scope from a sibling write without relying on a prior capacity snapshot', async () => {
  const { path, history: reader } = await open();
  const { history: writer } = await open(path);
  const scope = { source, scopeKey: account };
  expect((await reader.capacitySnapshot([scope], CAPACITY_BUCKET_MS, now)).quota.size).toBe(0);
  const hold = { observedAt: now + 10, resetAt: now + 500 };
  await writer.recordCapacityQuota(source, account, hold, hold.observedAt);
  expect(await reader.capacityQuota(source, account, now)).toBeUndefined();
  expect(await reader.capacityQuota(source, account, hold.observedAt)).toEqual(hold);
  expect(await reader.capacityQuota(source, alternate, hold.observedAt)).toBeUndefined();
  expect(await reader.capacityQuota(otherSource, account, hold.observedAt)).toBeUndefined();
  expect(await reader.capacityQuota(source, account, hold.resetAt)).toBeUndefined();
  await expect(reader.capacityQuota(source, 'account:private-credential', hold.observedAt)).rejects.toThrow('private');
});

it('preserves simultaneous observations and the longest quota hold across independent processes', async () => {
  const { path, history } = await open();
  const script = `
    import { RoutingHistory } from ${JSON.stringify(new URL('./routing-history.ts', import.meta.url).href)};
    const [path, id, key, time, reset] = process.argv.slice(1);
    const now = Number(time), history = await RoutingHistory.open(path);
    try {
      for (let i = 0; i < 16; i++) await history.recordCapacityUsage(id, {at: now, outcome:'failed', rateLimited:true, inputTokens:2, scopeKey:key}, now);
      await history.recordCapacityQuota(id, key.replace('account:', 'allowance:'), {observedAt:now, resetAt:now + Number(reset)}, now);
      await history.recordCapacityQuota(id, key, {observedAt:now, resetAt:now + Number(reset)}, now);
    } finally { await history.close(); }
  `;
  const child = promisify(execFile);
  const concurrent = [2000, 4000].map(reset => child(process.execPath,
    ['--import', 'tsx', '--input-type=module', '-e', script, path, source, account, String(now), String(reset)], { timeout: 10_000 }));
  const local = Array.from({ length: 16 }, () => history.recordCapacityUsage(source, { at: now, outcome: 'passed', inputTokens: 1, outputTokens: 1 }, now));
  await Promise.all([...concurrent, ...local]);
  const result = await history.capacitySnapshot([{ source, scopeKey: account }], CAPACITY_BUCKET_MS, now + 10);
  expect(result.providers.get(source)).toMatchObject({ attempts: 48, passed: 16, failed: 32, rateLimited: 32, inputTokens: 80, outputTokens: 16, unknownOutput: 32 });
  expect(result.scopedUsage.get(source)?.get(account)?.attempts).toBe(32);
  expect(result.quota.get(source)?.get(account)?.resetAt).toBe(now + 4000);
  await history.recordCapacityQuota(otherSource, allowance, { observedAt: now, resetAt: now + 100 }, now);
  const alias = await history.capacitySnapshot([{ source: otherSource, scopeKey: allowance }], CAPACITY_BUCKET_MS, now + 10);
  expect(alias.quota.get(otherSource)?.get(allowance)?.resetAt).toBe(now + 4000);
  expect(alias.scopedUsage.has(otherSource)).toBe(false);
  expect((await history.capacityQuota(otherSource, allowance, now))?.resetAt).toBe(now + 4000);
  expect(await history.capacityQuota(otherSource, allowance, now + 4000)).toBeUndefined();
});

it('bounds retained buckets and marks evicted windows incomplete across restart', async () => {
  const { path, file, history } = await open();
  await history.recordCapacityUsage(source, { at: now, outcome: 'passed' }, now);
  const client = createClient({ url: pathToFileURL(file).href });
  try {
    // Populate close to the global cap without running thousands of write transactions.
    await client.execute({ sql: `WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<4095)
      INSERT INTO routing_capacity_usage(bucket,source,scope,passed,failed,cancelled,rate_limited,in_tokens,out_tokens,unknown_in,unknown_out)
      SELECT ?,printf('seed%04d',i),?,1,0,0,0,0,0,1,1 FROM ids`, args: [now, account] });
    await history.recordCapacityUsage(otherSource, { at: now + CAPACITY_BUCKET_MS, outcome: 'passed' }, now + CAPACITY_BUCKET_MS);
    expect((await client.execute('SELECT count(*) AS count FROM routing_capacity_usage')).rows[0]?.count).toBe(4096);
    expect((await stat(file)).size).toBeLessThan(2 * 1024 * 1024);
    await history.close();
    const reopened = (await open(path)).history;
    expect((await reopened.capacitySnapshot([], CAPACITY_BUCKET_MS, now + CAPACITY_BUCKET_MS)).complete).toBe(false);
    await reopened.recordCapacityUsage(otherSource, { at: now + 2 * CAPACITY_BUCKET_MS, outcome: 'passed' }, now + 2 * CAPACITY_BUCKET_MS);
    expect((await reopened.capacitySnapshot([], CAPACITY_BUCKET_MS, now + 2 * CAPACITY_BUCKET_MS)).complete).toBe(true);
    const later = now + CAPACITY_USAGE_TTL_MS + 3 * CAPACITY_BUCKET_MS;
    expect((await reopened.capacitySnapshot([], CAPACITY_BUCKET_MS, later)).providers.size).toBe(0);
    await reopened.recordCapacityUsage(otherSource, { at: later, outcome: 'failed' }, later);
    expect((await client.execute('SELECT count(*) AS count FROM routing_capacity_usage')).rows[0]?.count).toBe(1);
    expect((await reopened.capacitySnapshot([], CAPACITY_BUCKET_MS, later + 1)).complete).toBe(false);
  } finally { client.close(); }
});

it('preserves active holds at the scope cap and reclaims expired slots atomically', async () => {
  const { file, history } = await open();
  const client = createClient({ url: pathToFileURL(file).href });
  try {
    await client.execute({ sql: `WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<512)
      INSERT INTO routing_capacity_quota(source,scope,observedAt,resetAt) SELECT ?,printf('account:%064x',i),?,? FROM ids`,
    args: [source, now, now + 100] });
    const active: CapacityScopeKey = `account:${'0'.repeat(63)}1`;
    await expect(history.recordCapacityQuota(source, account, { observedAt: now, resetAt: now + 300 }, now)).rejects.toThrow();
    await history.recordCapacityQuota(source, active, { observedAt: now, resetAt: now + 200 }, now);
    const wanted = [{ source, scopeKey: active }, { source, scopeKey: account }];
    const full = await history.capacitySnapshot(wanted, CAPACITY_BUCKET_MS, now);
    expect(full.quota.get(source)).toEqual(new Map([[active, { observedAt: now, resetAt: now + 200 }]]));
    await history.recordCapacityQuota(source, account, { observedAt: now + 100, resetAt: now + 300 }, now + 100);
    expect((await client.execute('SELECT count(*) AS count FROM routing_capacity_quota')).rows[0]?.count).toBe(2);
    expect((await history.capacitySnapshot(wanted, CAPACITY_BUCKET_MS, now + 100)).quota.get(source)?.size).toBe(2);
  } finally { client.close(); }
});

it('interoperates with an older daemon using the original route-specific quota rows', async () => {
  const { path, file, history } = await open();
  const endpoint = 'https://example.com/v1/chat/completions', token = 'private-fixture-token';
  const legacy = 'account:' + createHmac('sha256', token)
    .update(JSON.stringify(['grunt-provider-capacity-v1', path, source, endpoint, 'model'])).digest('hex');
  const env = { GRUNT_SHARED_QUOTA_ALIASES: '1' };
  const key = configuredQuotaKey(path, source, endpoint, 'model', token, env)!;
  const alias = configuredQuotaKey(path, otherSource, endpoint, 'model', token, env)!;
  const changed = configuredQuotaKey(path, source, endpoint, 'model', token + '-rotated', env)!;
  const client = createClient({ url: pathToFileURL(file).href });
  try {
    await client.execute({ sql: 'INSERT INTO routing_capacity_quota(source,scope,observedAt,resetAt) VALUES (?,?,?,?)',
      args: [source, legacy, now, now + 2000] });
    expect((await history.capacityQuota(source, key, now))?.resetAt).toBe(now + 2000);
    expect(await history.capacityQuota(source, changed, now)).toBeUndefined();
    expect(await history.capacityQuota(otherSource, alias, now)).toBeUndefined();
    await history.recordCapacityQuota(source, key, { observedAt: now, resetAt: now + 1000 }, now);
    const snapshot = await history.capacitySnapshot([{ source, scopeKey: key }], CAPACITY_BUCKET_MS, now);
    expect(snapshot.quota.get(source)?.get(key)?.resetAt).toBe(now + 2000);
    expect(await history.capacityQuota(source, key, now + 2000)).toBeUndefined();
    await history.recordCapacityQuota(source, key, { observedAt: now, resetAt: now + 3000 }, now);
    expect((await history.capacityQuota(otherSource, alias, now))?.resetAt).toBe(now + 3000);
    expect((await client.execute({ sql: 'SELECT resetAt FROM routing_capacity_quota WHERE source=? AND scope=?',
      args: [source, legacy] })).rows[0]?.resetAt).toBe(now + 3000);
    expect(await history.capacityQuota(source, changed, now)).toBeUndefined();
    await history.recordCapacityUsage(source, { at: now, outcome: 'passed', scopeKey: key }, now);
    const totals = await history.capacitySnapshot([{ source, scopeKey: key }, { source: otherSource, scopeKey: alias }], CAPACITY_BUCKET_MS, now);
    expect(totals.providers.get(source)?.attempts).toBe(1);
    expect(totals.scopedUsage.get(source)?.get(key)?.attempts).toBe(1);
    expect(totals.scopedUsage.has(otherSource)).toBe(false);
  } finally { client.close(); }
});
