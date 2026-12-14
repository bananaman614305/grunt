import { nousQuotaDelay } from './nous.js';
import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { bundledRegistry, localOptInAdapterIds } from '../registry.js';
import type { DeclarativeOpenAiConfig } from '../registry.js';
import { publishedV5Registry } from '../registry-publish.js';
import { calendarQuotaDelay, dailyQuotaErrorDelay, providerQuotaPolicy, quotaPolicyFor } from './quota-policy.js';
import { parseStatus } from './daemon-client.js';
import { httpRetryDelay, quotaRetryAfter, readQuotaError } from './quota-timing.js';

it('covers each default and optional free route with first-party quota documentation', () => {
  const v5 = publishedV5Registry(bundledRegistry, JSON.parse(readFileSync(new URL('../../registry/v5-apps.json', import.meta.url), 'utf8')));
  const ids = [...new Set([...v5.adapters.map(adapter => adapter.id), ...localOptInAdapterIds])];
  for (const id of ids) expect(quotaPolicyFor(id, v5), id).toMatchObject({
    refill: expect.any(String), detail: expect.any(String), documentation: expect.stringMatching(/^https:\/\//)
  });
  // A registry CLI app without a table entry gets the generic default, which a daemon client accepts.
  const freebuff = quotaPolicyFor('freebuff-cli', v5);
  expect(providerQuotaPolicy('freebuff-cli')).toBeUndefined();
  expect(freebuff).toMatchObject({ refill: 'unpublished', documentation: 'https://freebuff.com/' });
  const parsePolicy = (quotaPolicy: unknown) => parseStatus({
    version: 1, updatedAt: 1000, activeRequests: 0, sources: [{ id: 'freebuff-cli', state: 'ready', active: 0, quotaPolicy }]
  }).sources[0]?.quotaPolicy;
  expect(parsePolicy(freebuff)).toEqual(freebuff);
  expect(parsePolicy({ ...freebuff, refill: 'daily' })).toEqual({ ...freebuff, refill: 'daily' });
  expect(parsePolicy({ ...freebuff, limits: [{ amount: -1, unit: 'requests', period: 'day', scope: 'account' }] })).toBeUndefined();
  expect(quotaPolicyFor('unknown-adapter', v5)).toBeUndefined();
  expect(providerQuotaPolicy('unknown-adapter')).toBeUndefined();
  expect(providerQuotaPolicy('constructor')).toBeUndefined();
});

it('computes exact UTC refills only for schedules with a published UTC cutoff', () => {
  const now = Date.parse('2026-11-30T23:59:59.950Z');
  expect(calendarQuotaDelay('perch', now)).toBe(1);
  expect(calendarQuotaDelay('perch', now + 50)).toBe(31 * 86400);
  expect(calendarQuotaDelay('bazaarlink', now)).toBe(1);
  expect(calendarQuotaDelay('bazaarlink', now + 50)).toBe(86400);
  for (const id of ['runcrate', 'zro', 'livekit', 'tokenharbor', 'numes']) expect(calendarQuotaDelay(id, now)).toBeUndefined();
});

it('describes BazaarLink weighted daily units separately from request counts', () => {
  const policy = providerQuotaPolicy('bazaarlink')!;
  expect(policy).toMatchObject({ refill: 'utc-daily', limits: [{ amount: 10, unit: 'requests', period: 'minute', scope: 'account' }] });
  expect(policy.detail).toContain('60 weighted units/day');
  expect(policy.detail).toContain('00:00 UTC');
  expect(policy.detail).toContain('IP');
});

it('documents NaraRouter usage-tier limits without inventing a UTC refill', () => {
  expect(providerQuotaPolicy('nararouter')).toMatchObject({
    refill: 'daily',
    limits: [
      { amount: 50, unit: 'requests', period: 'minute', scope: 'account' }
    ],
    documentation: 'https://router.bynara.id/docs'
  });
  expect(providerQuotaPolicy('nararouter')?.detail).toContain('class');
  expect(providerQuotaPolicy('nararouter')?.detail).toContain('7M');
  expect(providerQuotaPolicy('nararouter')?.detail).toContain('five concurrent');
  expect(calendarQuotaDelay('nararouter', Date.parse('2026-12-14T12:00:00Z'))).toBeUndefined();
});

it('uses bounded structured Nous dates and ignores arbitrary messages and malformed Retry-After values', () => {
  const now = Date.parse('2026-11-19T09:00:00Z');
  expect(nousQuotaDelay(new Headers(), { error: { resets_at: '2026-11-19T04:05:00-05:00' } }, now)).toBe(300);
  expect(nousQuotaDelay(new Headers(), { error: { reset_at: now / 1000 + 45 } }, now)).toBe(45);
  expect(nousQuotaDelay(new Headers(), { error: { message: 'try next month', retry_after: 1e9 } }, now)).toBeUndefined();
  expect(quotaRetryAfter('Thu, 19 Nov 2026 09:03:00 GMT', now)).toBe(180);
  expect(quotaRetryAfter('9999999999', now)).toBeUndefined();
});

it('uses calendar resets only for named daily allowances', () => {
  const now = Date.parse('2026-12-07T18:00:00Z');
  expect(dailyQuotaErrorDelay('millionseek', 'daily_quota_exceeded', null, now, bundledRegistry.declarativeMigrations?.millionseek)?.retryAfter).toBe(6 * 3600);
  expect(dailyQuotaErrorDelay('kenari', null, 'free_quota_daily', now, bundledRegistry.declarativeMigrations?.kenari)?.retryAfter).toBe(6 * 3600);
  const anyapiConfig = { dailyQuotaError: 'free_daily_limit' } as DeclarativeOpenAiConfig;
  expect(dailyQuotaErrorDelay('anyapi', null, 'free_daily_limit', now, anyapiConfig)?.retryAfter).toBe(6 * 3600);
  expect(dailyQuotaErrorDelay('anyapi', null, 'free_daily_limit', now)).toBeUndefined();
  expect(dailyQuotaErrorDelay('anyapi', 'upstream_rate_limit', undefined, now, anyapiConfig)).toBeUndefined();
  expect(dailyQuotaErrorDelay('inferall', 'billing_required', undefined, now)).toBeUndefined();
});

it('honors the HTTP retry header before bucket resets and recognizes common reset formats', () => {
  const now = Date.parse('2026-12-07T18:00:00Z');
  const headers = new Headers({
    'retry-after': '7', 'ratelimit-reset': '60', 'ratelimit-remaining': '0',
    'x-ratelimit-reset-requests': '1m2s', 'x-ratelimit-remaining-requests': '12',
    'x-ratelimit-reset-tokens': String(now / 1000 + 70)
  });
  expect(httpRetryDelay(headers, 429, now)).toBe(7);
  headers.delete('retry-after');
  expect(httpRetryDelay(headers, 429, now)).toBe(70);
  expect(httpRetryDelay(headers, 529, now)).toBeUndefined();
  headers.set('retry-after-ms', '2150');
  expect(httpRetryDelay(headers, 529, now)).toBe(3);
  headers.delete('retry-after-ms');
  headers.delete('x-ratelimit-reset-tokens');
  headers.delete('x-ratelimit-remaining-requests');
  expect(httpRetryDelay(headers, 429, now)).toBe(62);
});

it('abandons a stalled quota response body so it cannot hold up failover', async () => {
  vi.useFakeTimers();
  try {
    const cancel = vi.fn();
    const response = new Response(new ReadableStream({ cancel }), { status: 429 });
    const parsed = readQuotaError(response);
    await vi.advanceTimersByTimeAsync(1000);
    await expect(parsed).resolves.toEqual({});
    expect(cancel).toHaveBeenCalledOnce();
  } finally { vi.useRealTimers(); }
});

it.each([
  [402, '<html>Your account has no available credit balance', '</html>'],
  [429, '{"retry_after":120}', '']
] as const)('reads the bounded prefix of a large HTTP %s error body', async (status, prefix, suffix) => {
  const page = prefix + ' '.repeat(8192) + suffix;
  const response = new Response(page, { status, headers: { 'content-length': String(page.length) } });
  await expect(readQuotaError(response)).resolves.toEqual(status === 402 ? { message: page.slice(0, 8192) } : { retry_after: 120 });
});
