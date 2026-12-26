import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import { DeclarativeApi } from './declarative-api.js';
import { DelegatingSource } from './delegating-source.js';
import { configuredQuotaKey, sharedQuotaRetryAt } from './provider-capacity-scope.js';
import { allowanceKey } from './routing-history.js';
import { SourceError, withCapacityDispatch } from './source-contract.js';
import type { ModelRequest } from './source-contract.js';

const env = { GRUNT_SHARED_QUOTA_ALIASES: '1' };
const now = Date.parse('2026-12-01T10:00:00Z');
const request: ModelRequest = { model: 'tokenharbor', messages: [{ role: 'user', content: 'Fixture' }], tools: [], cwd: '/tmp', stream: false };
const direct = { base_url: 'https://tokenharbor.ai', token: 'fixture-private-key-1234' };
const directory = await mkdtemp(join(tmpdir(), 'grunt-capacity-proof-'));
afterAll(async () => { await rm(directory, { recursive: true, force: true }); });

it('derives distinct opaque identities for different credential, model, endpoint, or install', () => {
  const endpoint = direct.base_url + '/v1/chat/completions';
  const original = configuredQuotaKey(directory, 'route', endpoint, 'model', direct.token, {});
  expect(original).toMatch(/^account:[\da-f]{64}$/);
  expect(configuredQuotaKey(directory, 'alias', endpoint, 'model', direct.token, {})).not.toBe(original);
  expect(configuredQuotaKey(directory, 'route', endpoint, 'model', direct.token, { GRUNT_SHARED_QUOTA_ALIASES: 'true' })).toBe(original);
  const key = configuredQuotaKey(directory, 'route', endpoint, 'model', direct.token, env);
  expect(key).toMatch(/^allowance:[\da-f]{64}:[\da-f]{64}$/);
  const alias = configuredQuotaKey(directory, 'alias', endpoint, 'model', direct.token, env);
  expect(allowanceKey(alias!)).toBe(allowanceKey(key!));
  expect(key).not.toContain(direct.token);
  expect(key).not.toContain(direct.base_url);
  expect(allowanceKey(configuredQuotaKey(directory + '-other', 'route', endpoint, 'model', direct.token, env)!)).not.toBe(allowanceKey(key!));
  expect(allowanceKey(configuredQuotaKey(directory, 'route', endpoint + '/other', 'model', direct.token, env)!)).not.toBe(allowanceKey(key!));
  expect(allowanceKey(configuredQuotaKey(directory, 'route', endpoint, 'other', direct.token, env)!)).not.toBe(allowanceKey(key!));
  expect(allowanceKey(configuredQuotaKey(directory, 'route', endpoint, 'model', direct.token + '-other', env)!)).not.toBe(allowanceKey(key!));
});

it.each([
  { headers: { 'Retry-After': '45' }, body: {}, seconds: 45 },
  { headers: { 'Retry-After': 'Tue, 01 Dec 2026 10:00:45 GMT' }, body: {}, seconds: 45 },
  { headers: { 'Retry-After-Ms': '1200' }, body: {}, seconds: 2 },
  { headers: { 'Retry-After': '45', 'X-RateLimit-Scope': 'account' }, body: {}, seconds: 45 },
  { headers: { 'Retry-After': '0' }, body: {} },
  { headers: { 'Retry-After': 'Tue, 01 Dec 2026 09:59:59 GMT' }, body: {} },
  { headers: { 'Retry-After': '999999999' }, body: {} },
  { headers: { 'Retry-After': '45, 50' }, body: {} },
  { headers: { 'Retry-After': '0', 'Retry-After-Ms': '45000' }, body: {} },
  { headers: { 'RateLimit-Reset': '45' }, body: {} },
  { headers: {}, body: { error: { resets_in_seconds: 45 } } },
  { headers: { 'Retry-After': '45', 'X-RateLimit-Scope': 'ip' }, body: {} },
  { headers: { 'Retry-After': '45' }, body: { error: { scope: 'provider' } } }
])('uses only an explicit, applicable retry hint for a shared deadline ($headers)', ({ headers, body, seconds }) => {
  const safeHeaders = new Headers();
  for (const [name, value] of Object.entries(headers)) if (value !== undefined) safeHeaders.set(name, value);
  expect(sharedQuotaRetryAt(safeHeaders, body, now)).toBe(seconds === undefined ? undefined : now + seconds * 1000);
});

it('uses the credential actually dispatched and keeps verified 429 evidence through allowance classification', async () => {
  let grant = direct;
  const note = vi.fn();
  const check = vi.fn(() => undefined);
  const fetcher = vi.fn<typeof fetch>(async url => {
    if (String(url).endsWith('/free-tier')) return Response.json({
      models_enabled: true, exhausted: true,
      period_started_at: '2026-12-01T00:00:00Z', reset_at: '2026-12-02T00:00:00Z'
    });
    return new Response('private provider reply', { status: 429, headers: { 'Retry-After': '45' } });
  });
  const source = new DelegatingSource(new DeclarativeApi('tokenharbor', { directory, env, loadGrant: async () => grant, now: () => now, fetcher }));
  try {
    const first = await source.sharedQuotaKey?.();
    grant = { ...direct, token: 'rotated-fixture-key-5678' };
    const key = await source.sharedQuotaKey?.();
    expect(key).toMatch(/^allowance:[\da-f]{64}:[\da-f]{64}$/);
    expect(key).not.toBe(first);
    const failure = await withCapacityDispatch(note, () => source.complete(request, AbortSignal.timeout(1000)), check).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SourceError);
    expect(failure).toMatchObject({ code: 'quota', retryAfter: 45, sharedQuota: { key, retryAt: now + 45000 } });
    expect(check).toHaveBeenCalledExactlyOnceWith(key);
    expect(note).toHaveBeenCalledExactlyOnceWith(key);
    expect(fetcher.mock.calls.flatMap(([url, init]) => String(url).endsWith('/chat/completions')
      ? new Headers(init?.headers).get('authorization') : [])).toEqual([`Bearer ${grant.token}`]);
    expect(JSON.stringify(failure)).not.toContain(grant.token);
    expect(JSON.stringify(failure)).not.toContain('private provider reply');
    expect((failure as SourceError).diagnostics).not.toHaveProperty('sharedQuota');
  } finally {
    await source.close();
  }
});

it.each([
  { name: 'allowance metadata', code: 'quota', grant: direct, response: () => new Response(null, { status: 429, headers: { 'Retry-After': '45' } }), availability: true },
  { name: 'body-only 429', code: 'quota', grant: direct, response: () => Response.json({ error: { resets_in_seconds: 65355 } }, { status: 429 }) },
  { name: 'embedded 429', code: 'upstream', grant: direct, response: () => Response.json({ error: { code: 429 } }, { headers: { 'Retry-After': '45' } }) },
  { name: '503 with Retry-After', code: 'upstream', grant: direct, response: () => new Response(null, { status: 503, headers: { 'Retry-After': '45' } }) },
  { name: 'proxy 429', code: 'quota', grant: { ...direct, base_url: 'https://trusty-squire-api.fly.dev/v1/egress/g_fixturePrivateGrant01' }, response: () => new Response(null, { status: 429, headers: { 'Retry-After': '45' } }) }
])('does not derive shared evidence from $name', async ({ code, grant, response, availability }) => {
  const fetcher = vi.fn<typeof fetch>(async url => String(url).endsWith('/free-tier') && !availability
    ? Response.json({ models_enabled: true, exhausted: false }) : response());
  const note = vi.fn();
  const source = new DeclarativeApi('tokenharbor', { directory, loadGrant: async () => grant, now: () => now, fetcher });
  try {
    if (availability) {
      expect(await withCapacityDispatch(note, () => source.available())).toBe(false);
      expect(note).not.toHaveBeenCalled();
      expect(fetcher.mock.calls.every(([url]) => String(url).endsWith('/free-tier'))).toBe(true);
    } else {
      const failure = await withCapacityDispatch(note, () => source.complete(request, AbortSignal.timeout(1000))).catch((error: unknown) => error);
      expect(failure).toMatchObject({ code });
      expect((failure as SourceError).sharedQuota).toBeUndefined();
      if (grant !== direct) {
        expect(await source.sharedQuotaKey?.()).toBeUndefined();
        expect(note).not.toHaveBeenCalled();
      }
    }
  } finally {
    await source.close();
  }
});

it('keeps an inferred allowance deadline local during the health check', async () => {
  const reset = new Date(now + 65355 * 1000).toISOString();
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({
    models_enabled: true, exhausted: true,
    period_started_at: '2026-12-01T00:00:00Z', reset_at: reset
  }));
  const source = new DeclarativeApi('tokenharbor', { directory, loadGrant: async () => direct, now: () => now, fetcher });
  try {
    const note = vi.fn();
    const failure = await withCapacityDispatch(note, () => source.healthCheck()).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: 'quota', retryAfter: 65355 });
    expect((failure as SourceError).sharedQuota).toBeUndefined();
    expect(note).not.toHaveBeenCalled();
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([`${direct.base_url}/api/cli/free-tier`]);
  } finally {
    await source.close();
  }
});

it('honors cancellation while waiting for the actual credential quota check', async () => {
  const fetcher = vi.fn<typeof fetch>();
  const source = new DeclarativeApi('tokenharbor', { directory, loadGrant: async () => direct, now: () => now, fetcher });
  const caller = new AbortController();
  const checkStarted = Promise.withResolvers<string>();
  const checkFinished = Promise.withResolvers<void>();
  const note = vi.fn();
  const cancelled = new Error('Cancel before provider dispatch');
  try {
    const key = await source.sharedQuotaKey?.();
    const pending = withCapacityDispatch(note, () => source.complete(request, caller.signal), key => {
      checkStarted.resolve(key);
      return checkFinished.promise;
    }).catch((error: unknown) => error);
    expect(await checkStarted.promise).toBe(key);
    caller.abort(cancelled);
    expect(await pending).toBe(cancelled);
    checkFinished.resolve();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(note).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  } finally {
    checkFinished.resolve();
    await source.close();
  }
});
