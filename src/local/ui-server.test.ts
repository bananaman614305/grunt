import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createClient } from '@libsql/client';
import { DiagnosticsStore } from './diagnostics.js';
import { parseStatus } from './daemon-client.js';
import { observedQuota } from './quota-policy.js';
import { DelegatingSource } from './delegating-source.js';
import { FreePi, FREEPI_CLIENT_MIN, FREEPI_CLIENT_VERSION, FREEPI_MODEL } from './freepi.js';
import { Pollinations, POLLINATIONS_MODEL, POLLINATIONS_ORIGIN } from './pollinations.js';
import { recordDataSharingConsent } from './data-sharing.js';
import { collectUiSnapshot, withSummaries } from './ui-data.js';
import type { UiRequestView, UiSnapshot } from './ui-data.js';
import { createUiApp, detectTailscaleIpv4, isHeadlessEnvironment, startUiServer, uiCommand, validateBindHost } from './ui-server.js';
import { renderStaticSnapshotHtml, renderUiHtml, UI_CLIENT_JS, UI_CSS } from './ui-assets.js';
import { fmtCompactTokens, fmtNum } from './ui-format.js';
import { encodeQrMatrix, renderTerminalQr } from './ui-qr.js';
import { DeclarativeApi } from './declarative-api.js';
import { migratedAdapter } from './fixtures/declarative-transport.js';

const darusAdapter = migratedAdapter('darus');
const DARUS_MODEL = darusAdapter.model;
const millionseekAdapter = migratedAdapter('millionseek');
const MILLIONSEEK_MODEL = millionseekAdapter.model;

const tempDirs: string[] = [];
const closers: (() => Promise<void>)[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(closers.splice(0).map(close => close().catch(() => {})));
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

function mockDaemonFetcher(now: number, overrides: { status?: Record<string, unknown>; observe?: Record<string, unknown>; metrics?: Record<string, unknown> } = {}): typeof fetch {
  const statusPayload = overrides.status ?? {
    version: 1,
    updatedAt: now,
    activeRequests: 1,
    sources: [
      {
        id: 'darus',
        state: 'answering',
        model: 'darus/deepseek-v4.1-flash-1017-FREE',
        active: 1,
        routable: true,
        checkedAgoSeconds: 5,
        supportsFunctionTools: true,
        lastReplyMs: 1420,
        lastSuccessAt: now - 5000,
        quotaObserved: { unit: 'tokens', limit: 10000000, used: 3580000, remaining: 6420000, observedAt: now - 40000, source: 'provider_api' },
        detail: 'Request in progress'
      },
      {
        id: 'goedel',
        state: 'ready',
        model: 'deepseek-v4.1-flash',
        active: 0,
        routable: true,
        checkedAgoSeconds: 120,
        supportsFunctionTools: true,
        lastReplyMs: 1680,
        detail: 'A successful reply was observed'
      },
      {
        id: 'millionseek',
        state: 'limited',
        model: 'deepseek-v4.1-flash-free',
        active: 0,
        routable: false,
        checkedAgoSeconds: 20,
        retryAt: now + 3600000,
        errorCode: 'quota',
        quotaObserved: { unit: 'tokens', limit: 100000000, used: 100000000, remaining: 0, observedAt: now - 20000, source: 'provider_header' },
        detail: 'Free quota or rate limit reached'
      },
      {
        id: 'zro',
        state: 'unavailable',
        active: 0,
        routable: false,
        errorCode: 'logged_out',
        detail: 'sign-in required; run usegrunt setup'
      }
    ]
  };

  const observePayload = overrides.observe ?? {
    version: 1,
    observedAt: now,
    daemon: { version: '0.10.20', uptimeMs: 120000, readiness: 'ready', config: { host: '127.0.0.1', port: 8788 } },
    diagnostics: { historyAvailable: true, health: { enabled: true, available: true, queued: 0, droppedEvents: 0 }, losses: null },
    inFlight: [
      {
        id: 'req-live-1', kind: 'user', actor: 'client', caller: 'claude-code', endpoint: 'messages',
        model: 'grunt', selectedRoute: 'darus', startedAt: now - 2000, endedAt: null, durationMs: 2000,
        state: 'receiving_output', stateSince: now - 1000, stateDurationMs: 1000, queuePosition: 0,
        outcome: null, httpStatus: null, errorCode: null, errorText: null, promptBytes: 12000, responseBytes: 900, maxOutputTokens: 4096,
        tokens: { input: null, output: null, reasoning: null, outputExcludingReasoning: null },
        attempts: [{ id: 'att-1', provider: 'darus', account: 'vaulted', model: 'darus/deepseek-v4.1-flash-1017-FREE', startedAt: now - 2000, firstTokenAt: now - 1000, lastProgressAt: now - 100, endedAt: null, durationMs: null, outcome: null, providerFinishReason: null, finishReason: null, hadToolCalls: null, tokens: { input: null, output: null, reasoning: null, outputExcludingReasoning: null }, maxOutputTokens: 4096, requestedMaxOutputTokens: 4096, responseBytes: null, errorCode: null, errorText: null, failureReason: null, httpStatus: null, retryAfterSeconds: null, replaySafe: null, dispatches: [], transport: [] }],
        routeDecisions: []
      }
    ],
    completed: [],
    routes: []
  };

  const hour = Math.floor(now / 3600000) * 3600000;
  const metricsPayload = overrides.metrics ?? {
    version: 1,
    streamId: '00000000-0000-4000-8000-000000000001',
    window: { since: now - 86400000, until: now, alignedSince: hour - 86400000, alignedUntil: hour + 3600000 },
    coverage: { startedAt: hour - 86400000, retainedFrom: hour - 86400000, deduplicationFloor: 0, droppedLateEvents: 0, overflowEvents: 0, available: true, droppedEvents: 0, persistentDroppedEvents: 0 },
    ingestionHealth: { enabled: true, available: true, queued: 0, droppedEvents: 0 },
    histogram: { upperBoundsMs: [1, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000, 180000, 600000, 3600000], overflowBucket: true, cumulative: false },
    buckets: [
      {
        hour,
        dimensions: { type: 'request.finish', kind: 'user', outcome: 'passed', source: 'darus' },
        count: 5, durationCount: 5, durationSumMs: 7000, durationMaxMs: 2000,
        durationHistogram: [0, 0, 0, 0, 0, 0, 0, 0, 0, 5, 0, 0, 0, 0, 0, 0, 0, 0],
        inputTokens: 0, outputTokens: 0, reasoningTokens: 0, unknownInput: 0, unknownOutput: 0, unknownReasoning: 0
      },
      {
        hour,
        dimensions: { type: 'attempt.finish', kind: 'user', outcome: 'passed', source: 'goedel' },
        count: 4, durationCount: 4, durationSumMs: 6400, durationMaxMs: 1800,
        durationHistogram: [0, 0, 0, 0, 0, 0, 0, 0, 0, 4, 0, 0, 0, 0, 0, 0, 0, 0],
        inputTokens: 182000, outputTokens: 41000, reasoningTokens: 11000, unknownInput: 0, unknownOutput: 0, unknownReasoning: 0
      }
    ],
    limits: { retentionDays: 30, maxRows: 50000, maxSeriesPerHour: 256, maxSeenEventIds: 200000 }
  };

  return async (input: string | URL | Request): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes('/v1/status')) return Response.json(statusPayload);
    if (url.includes('/v1/observe')) return Response.json(observePayload);
    if (url.includes('/v1/diagnostics/metrics')) return Response.json(metricsPayload);
    if (url.includes('/v1/diagnostics/summary')) return Response.json({ streamId: null, window: { since: now - 86400000, until: now }, requests: { total: 5, succeeded: 5, failed: 0, cancelled: 0 }, attempts: { total: 4, succeeded: 4, failed: 0, cancelled: 0, inputTokens: 182000, outputTokens: 41000, reasoningTokens: 11000, unknownInput: 0, unknownOutput: 0, unknownReasoning: 0 }, providers: [], health: { enabled: true, available: true, queued: 0, droppedEvents: 0 } });
    return new Response('Not found', { status: 404 });
  };
}

describe('daemon reasoningTokens and quotaObserved additions', () => {
  it('aggregates reasoningTokens and unknownReasoning in hourly metrics and summary, and upgrades legacy SQLite rows', async () => {
    const dir = await makeTempDir('grunt-rsn-');
    const start = 1795363200000;
    const hour = Math.floor(start / 3600000) * 3600000;
    const store = await DiagnosticsStore.open({ directory: dir, now: () => start + 10000 });
    closers.push(() => store.close());

    // Simulate a pre-upgrade SQLite bucket row (2 historical attempts) missing reasoningTokens and unknownReasoning keys.
    const rawDb = createClient({ url: pathToFileURL(join(dir, 'diagnostics.db')).href });
    const legacyDims = { type: 'attempt.finish', kind: 'user', source: 'darus', outcome: 'passed' };
    const legacyBucket = {
      hour,
      dimensions: legacyDims,
      count: 2,
      durationCount: 0,
      durationSumMs: 0,
      durationMaxMs: 0,
      durationHistogram: Array.from({ length: 18 }, () => 0),
      inputTokens: 100,
      outputTokens: 40,
      unknownInput: 0,
      unknownOutput: 0
    };
    await rawDb.execute({
      sql: 'INSERT INTO diagnostic_metric_hours(hour,series,data) VALUES(?,?,?)',
      args: [hour, JSON.stringify(legacyDims), JSON.stringify(legacyBucket)]
    });
    rawDb.close();

    // Reading legacy attempt bucket preserves its historical count as unknownReasoning.
    const before = await store.metrics({ since: hour, until: start + 10000 });
    const legacyRead = before.buckets.find(b => b.dimensions.type === 'attempt.finish')!;
    expect(legacyRead.reasoningTokens).toBe(0);
    expect(legacyRead.unknownReasoning).toBe(2);

    // Recording new events in the same hour merges cleanly onto the legacy bucket (2 legacy unknown + 1 new unknown = 3).
    store.record({ version: 1, id: randomUUID(), requestId: randomUUID(), at: start + 1000, type: 'attempt.finish', kind: 'user', source: 'darus', outcome: 'passed', inputTokens: 500, outputTokens: 120, reasoningTokens: 45 });
    store.record({ version: 1, id: randomUUID(), requestId: randomUUID(), at: start + 2000, type: 'attempt.finish', kind: 'user', source: 'darus', outcome: 'passed', inputTokens: 300, outputTokens: 80 });
    await store.flush();

    const metrics = await store.metrics({ since: hour, until: start + 10000 });
    const bucket = metrics.buckets.find(b => b.dimensions.type === 'attempt.finish')!;
    expect(bucket.count).toBe(4);
    expect(bucket.inputTokens).toBe(900);
    expect(bucket.outputTokens).toBe(240);
    expect(bucket.reasoningTokens).toBe(45);
    expect(bucket.unknownReasoning).toBe(3);
    expect(JSON.stringify(metrics)).not.toMatch(/finishReason|hadToolCalls/);

    const summary = await store.summary({ since: start });
    expect(summary.attempts.reasoningTokens).toBe(45);
    expect(summary.attempts.unknownReasoning).toBe(1);
    expect(summary.providers[0]?.reasoningTokens).toBe(45);
  });

  it('validates observedQuota strictly and preserves it through parseStatus', () => {
    const valid = observedQuota({ unit: 'tokens', remaining: 500, limit: 1000, used: 500, observedAt: 1795363200000, source: 'provider_header' });
    expect(valid).toEqual({ unit: 'tokens', remaining: 500, limit: 1000, used: 500, observedAt: 1795363200000, source: 'provider_header' });
    expect(observedQuota({ unit: 'bad', remaining: 10, observedAt: 1795363200000, source: 'provider_api' })).toBeUndefined();
    expect(observedQuota({ unit: 'tokens', remaining: -1, observedAt: 1795363200000, source: 'provider_api' })).toBeUndefined();

    const snap = parseStatus({
      version: 1,
      updatedAt: 1795363200000,
      activeRequests: 0,
      sources: [
        { id: 'darus', state: 'ready', active: 0, quotaObserved: valid },
        { id: 'zro', state: 'ready', active: 0, quotaObserved: { unit: 'bogus', remaining: 1 } }
      ]
    });
    expect(snap.sources[0]?.quotaObserved).toEqual(valid);
    expect(snap.sources[1]?.quotaObserved).toBeUndefined();
  });

  it('surfaces already-fetched quotaObserved from Darus, MillionSeek, FreePi, and Pollinations via DelegatingSource', async () => {
    const dir = await makeTempDir('grunt-obs-quota-');
    const now = Date.UTC(2026, 10, 27, 12, 0, 0);
    const day = '2026-11-27';
    const nextReset = Date.UTC(2026, 10, 28, 0, 0, 0);
    await recordDataSharingConsent(dir, ['darus', 'millionseek', 'freepi', 'pollinations']);

    const darus = new DeclarativeApi('darus', { adapter: () => darusAdapter,
      directory: dir,
      now: () => now,
      loadGrant: async () => ({ base_url: 'https://gtw.ai.id', token: 'darus-test-token' }),
      fetcher: async (input) => {
        const u = String(input);
        if (u.endsWith('/v1/models')) return Response.json({ data: [{ id: DARUS_MODEL, free: true, owned_by: 'GatewayAI' }] });
        if (u.endsWith('/v1/tpd')) return Response.json({ status: { eligible: true, protectBalance: true, day, tier: { key: 'FREE', tpd: 10000000, minBalance: 0 }, allowance: 10000000, multiplier: 1, balance: 0, used: 2500000, remaining: 7500000 } });
        return new Response('nope', { status: 404 });
      }
    });
    expect(await darus.available()).toBe(true);
    expect(new DelegatingSource(darus).quotaObserved()).toEqual({ unit: 'tokens', limit: 10000000, used: 2500000, remaining: 7500000, observedAt: now, source: 'provider_api' });

    const ms = new DeclarativeApi('millionseek', { adapter: () => millionseekAdapter,
      directory: dir,
      now: () => now,
      loadGrant: async () => ({ base_url: 'https://100milionseek.top', token: 'ms-test-token' }),
      fetcher: async (input) => {
        const u = String(input);
        if (u.endsWith('/api/status')) return Response.json({ updated_at: new Date(now).toISOString(), base_daily_tokens: 100000000, model: { id: MILLIONSEEK_MODEL, context_length: 198000, max_output_tokens: 65536, tools: true }, allowance: { reset: '00:00 UTC', session_limit: 5, daily_tokens: 100000000 } });
        if (u.endsWith('/v1/models')) return new Response(JSON.stringify({ data: [{ id: MILLIONSEEK_MODEL, owned_by: '100milionseek', context_length: 198000, max_output_tokens: 65536, quota_multiplier: 1 }] }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'x-quota-limit': '100000000', 'x-quota-used': '40000000', 'x-quota-remaining': '60000000', 'x-quota-reset': new Date(nextReset).toISOString() }
        });
        return new Response('nope', { status: 404 });
      }
    });
    expect(await ms.available()).toBe(true);
    expect(ms.quotaObserved()).toEqual({ unit: 'tokens', limit: 100000000, used: 40000000, remaining: 60000000, observedAt: now, source: 'provider_header' });

    const freepi = new FreePi({
      directory: dir,
      now: () => now,
      loadToken: async () => 'freepi-test-token',
      fetcher: async (input) => {
        const u = String(input);
        if (u.endsWith('/client-version')) return Response.json({ latest: FREEPI_CLIENT_VERSION, min: FREEPI_CLIENT_MIN, models: [{ id: FREEPI_MODEL, free: true, stats_id: 'deepseek/deepseek-v4.1-flash-1017' }] });
        if (u.endsWith('/me/stats')) return Response.json({ guest: false, lane: 'standard', refill_at: new Date(nextReset).toISOString(), credit_usd: 0, credit_credits: 0, bonus_credits: 0, bonus_wallet_credits: 0, premium_credits: 0, premium_bought_credits: 0, premium_gifted_credits: 0, allowance_credits: 500, remaining_credits_today: 420, remaining_usd_today: 0.42 });
        return new Response('nope', { status: 404 });
      }
    });
    expect(await freepi.available()).toBe(true);
    expect(freepi.quotaObserved()).toEqual({ unit: 'credits', limit: 500, used: 80, remaining: 420, observedAt: now, source: 'provider_api' });
    expect(freepi.quotaWindow()).toEqual({ startedAt: nextReset - 86400000, resetAt: nextReset });

    const pol = new Pollinations({
      directory: dir,
      loadGrant: async () => ({ version: 1, base_url: POLLINATIONS_ORIGIN, token: 'pk_test_1234567890abcdef', upstream_origin: POLLINATIONS_ORIGIN, model: POLLINATIONS_MODEL, verified_at: new Date().toISOString(), free_account_verified: true, key_zero_budget_verified: true, quest_pollen_only: true }),
      fetcher: async (input) => {
        const u = String(input);
        if (u.endsWith('/account/key')) return Response.json({ valid: true, type: 'secret', pollenBudget: 0, questPollenOnly: true, expiresAt: null, permissions: { models: [POLLINATIONS_MODEL], account: ['usage'] } });
        if (u.endsWith('/account/balance')) return Response.json({ balance: 0, accountBalance: { paid: 0, tier: 0.75 } });
        if (u.includes('/v1/models/')) return Response.json({ id: POLLINATIONS_MODEL, object: 'model', owned_by: 'OSAII', category: 'text', community: true, paid_only: false, pricing: { currency: 'pollen' }, supported_endpoints: ['/v1/chat/completions'] });
        return new Response('nope', { status: 404 });
      }
    });
    expect(await pol.available()).toBe(true);
    expect(pol.quotaObserved()).toMatchObject({ unit: 'credits', remaining: 0.75, source: 'provider_api' });
    await Promise.all([darus.close?.(), ms.close?.(), freepi.close?.(), pol.close()]);
  });
});

describe('UI snapshot aggregation and 3-tier remaining usage', () => {
  it('distinguishes verified, policy-estimated, and unknown remaining usage and aggregates reasoning tokens', async () => {
    const now = 1795830000000;
    const snap = await collectUiSnapshot({ daemonPort: 8788, window: '24h', fetcher: mockDaemonFetcher(now), now: () => now });
    expect(snap.daemonReachable).toBe(true);
    expect(snap.poolState).toBe('working');
    expect(snap.poolReason).toContain('1 active request across 2 routable providers');
    expect(snap.poolReason).toContain('1 route hit quota limits');
    expect(snap.totals.input).toBe(182000);
    expect(snap.totals.output).toBe(41000);
    expect(snap.totals.reasoning).toBe(11000);
    expect(snap.history).toHaveLength(1);
    expect(snap.history[0]?.reasoning).toBe(11000);

    const darus = snap.routes.find(r => r.id === 'darus')!;
    expect(darus.remaining.tier).toBe('verified');
    expect(darus.remaining.remaining).toBe(6420000);

    const goedel = snap.routes.find(r => r.id === 'goedel')!;
    expect(goedel.remaining.tier).toBe('estimate');
    expect(goedel.remaining.limit).toBe(600000);
    expect(goedel.remaining.remaining).toBe(418000);

    const zro = snap.routes.find(r => r.id === 'zro')!;
    expect(zro.remaining.tier).toBe('unknown');
    expect(zro.actionCommand).toBe('usegrunt add zro');

    expect(snap.earliestResetRoute).toBe('MillionSeek');
    expect(snap.earliestResetAt).toBe(now + 3600000);
  });

  it('emits npx usegrunt setup for Squire approval blockers while keeping usegrunt add for provider approvals', async () => {
    const now = 1795830000000;
    const snap = await collectUiSnapshot({
      daemonPort: 8788,
      window: '24h',
      now: () => now,
      fetcher: mockDaemonFetcher(now, {
        status: {
          version: 1,
          updatedAt: now,
          activeRequests: 0,
          sources: [
            {
              id: 'zro',
              state: 'approval',
              active: 0,
              routable: false,
              detail: 'setup incomplete: Squire could not finish; run npx usegrunt setup to reconnect'
            },
            {
              id: 'runcrate',
              state: 'approval',
              active: 0,
              routable: false,
              detail: 'setup incomplete: Trusty Squire sign-in needs you via npx usegrunt setup'
            },
            {
              id: 'perch',
              state: 'approval',
              active: 0,
              routable: false,
              detail: 'setup incomplete: provider requires captcha; run usegrunt add perch'
            }
          ]
        }
      })
    });
    expect(snap.routes.find(r => r.id === 'zro')).toMatchObject({ state: 'approval', actionCommand: 'npx usegrunt setup', comesBackKind: 'manual' });
    expect(snap.routes.find(r => r.id === 'runcrate')).toMatchObject({ state: 'approval', actionCommand: 'npx usegrunt setup', comesBackKind: 'manual' });
    expect(snap.routes.find(r => r.id === 'perch')).toMatchObject({ state: 'approval', actionCommand: 'usegrunt add perch', comesBackKind: 'manual' });
  });

  it('derives idle rather than provider_exhausted when routable routes remain and keeps legacy provider_exhausted parsing', async () => {
    const now = 1795830000000;
    const idleSnap = await collectUiSnapshot({
      daemonPort: 8788,
      window: '24h',
      fetcher: mockDaemonFetcher(now, {
        status: {
          version: 1,
          updatedAt: now,
          activeRequests: 0,
          sources: [
            { id: 'goedel', state: 'ready', active: 0, routable: true },
            { id: 'millionseek', state: 'limited', active: 0, routable: false, retryAt: now + 3600000, errorCode: 'quota' }
          ]
        },
        observe: {
          version: 1,
          observedAt: now,
          daemon: { version: '0.10.25', uptimeMs: 120000, readiness: 'ready', config: { host: '127.0.0.1', port: 8788 } },
          diagnostics: { historyAvailable: true, health: { enabled: true, available: true, queued: 0, droppedEvents: 0 }, losses: null },
          inFlight: [],
          completed: [],
          routes: []
        }
      }),
      now: () => now
    });
    expect(idleSnap.poolState).toBe('idle');
    expect(idleSnap.poolReason).toBe('1 routable provider ready; 1 route hit quota limits');

    const legacySnap = await collectUiSnapshot({
      daemonPort: 8788,
      window: '24h',
      fetcher: mockDaemonFetcher(now, {
        status: {
          version: 1,
          updatedAt: now,
          activeRequests: 0,
          poolState: 'provider_exhausted',
          pool: {
            state: 'provider_exhausted',
            detail: '1 route exhausted; 1 other route available.',
            earliestResetAt: now + 3600000,
            exhaustedCount: 1,
            readyCount: 1,
            unconfiguredCount: 0,
            errorCount: 0
          },
          sources: [
            { id: 'goedel', state: 'ready', active: 0, routable: true },
            { id: 'millionseek', state: 'limited', active: 0, routable: false, retryAt: now + 3600000, errorCode: 'quota' }
          ]
        },
        observe: {
          version: 1,
          observedAt: now,
          daemon: { version: '0.10.25', uptimeMs: 120000, readiness: 'ready', config: { host: '127.0.0.1', port: 8788 } },
          diagnostics: { historyAvailable: true, health: { enabled: true, available: true, queued: 0, droppedEvents: 0 }, losses: null },
          inFlight: [],
          completed: [],
          routes: []
        }
      }),
      now: () => now
    });
    expect(legacySnap.poolState).toBe('provider_exhausted');
    expect(legacySnap.poolReason).toBe('1 route exhausted; 1 other route available.');
  });

  it('keeps daily policy estimates independent of display window and falls back to unknown when coverage is incomplete', async () => {
    // 10:30 UTC so UTC midnight is 10.5 hours earlier than now (wider than 1h display window).
    const now = Date.UTC(2026, 10, 27, 10, 30, 0);
    const utcDayStart = Date.UTC(2026, 10, 27, 0, 0, 0);
    const earlierHour = Date.UTC(2026, 10, 27, 4, 0, 0);
    const recentHour = Date.UTC(2026, 10, 27, 10, 0, 0);

    const allBuckets = [
      {
        hour: earlierHour,
        dimensions: { type: 'attempt.finish', kind: 'user', outcome: 'passed', source: 'goedel' },
        count: 2, durationCount: 2, durationSumMs: 2000, durationMaxMs: 1100,
        durationHistogram: [0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0],
        inputTokens: 200000, outputTokens: 30000, reasoningTokens: 8000, unknownInput: 0, unknownOutput: 0, unknownReasoning: 0
      },
      {
        hour: recentHour,
        dimensions: { type: 'attempt.finish', kind: 'user', outcome: 'passed', source: 'goedel' },
        count: 1, durationCount: 1, durationSumMs: 1000, durationMaxMs: 1000,
        durationHistogram: [0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0],
        inputTokens: 50000, outputTokens: 12000, reasoningTokens: 4000, unknownInput: 0, unknownOutput: 0, unknownReasoning: 0
      }
    ];

    const windowedFetcher = (coveragePatch: Record<string, unknown> = {}): typeof fetch => async (input) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname === '/v1/status') {
        return Response.json({
          version: 1, updatedAt: now, activeRequests: 0,
          sources: [{ id: 'goedel', state: 'ready', active: 0, routable: true }]
        });
      }
      if (url.pathname === '/v1/observe') {
        return Response.json({
          version: 1, observedAt: now,
          daemon: { version: '0.10.20', uptimeMs: 1000, readiness: 'ready', config: { host: '127.0.0.1', port: 8788 } },
          diagnostics: { historyAvailable: true, health: { enabled: true, available: true, queued: 0, droppedEvents: 0 }, losses: null },
          inFlight: [], completed: [], routes: []
        });
      }
      if (url.pathname === '/v1/diagnostics/metrics') {
        const since = Number(url.searchParams.get('since') ?? 0);
        const alignedSince = Math.floor(since / 3600000) * 3600000;
        return Response.json({
          version: 1, streamId: '00000000-0000-4000-8000-000000000002',
          window: { since, until: now, alignedSince, alignedUntil: recentHour + 3600000 },
          coverage: {
            startedAt: utcDayStart - 3600000,
            retainedFrom: utcDayStart - 3600000,
            deduplicationFloor: 0,
            droppedLateEvents: 0,
            overflowEvents: 0,
            available: true,
            droppedEvents: 0,
            persistentDroppedEvents: 0,
            ...coveragePatch
          },
          ingestionHealth: { enabled: true, available: true, queued: 0, droppedEvents: 0 },
          histogram: { upperBoundsMs: [1, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000, 180000, 600000, 3600000], overflowBucket: true, cumulative: false },
          buckets: allBuckets.filter(b => b.hour >= alignedSince),
          limits: { retentionDays: 30, maxRows: 50000, maxSeriesPerHour: 256, maxSeenEventIds: 200000 }
        });
      }
      if (url.pathname === '/v1/diagnostics/summary') {
        return Response.json({
          streamId: null, window: { since: utcDayStart, until: now },
          requests: { total: 0, succeeded: 0, failed: 0, cancelled: 0 },
          attempts: { total: 0, succeeded: 0, failed: 0, cancelled: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, unknownInput: 0, unknownOutput: 0, unknownReasoning: 0 },
          providers: [], health: { enabled: true, available: true, queued: 0, droppedEvents: 0 }
        });
      }
      return new Response('Not found', { status: 404 });
    };

    const snap1h = await collectUiSnapshot({ daemonPort: 8788, window: '1h', fetcher: windowedFetcher(), now: () => now });
    const snap24h = await collectUiSnapshot({ daemonPort: 8788, window: '24h', fetcher: windowedFetcher(), now: () => now });

    // Display chart/totals follow the selected window (1h shows only recentHour; 24h shows both).
    expect(snap1h.totals.input).toBe(50000);
    expect(snap1h.history).toHaveLength(1);
    expect(snap1h.history[0]?.reasoning).toBe(4000);
    expect(snap24h.totals.input).toBe(250000);
    expect(snap24h.history).toHaveLength(2);
    expect(snap24h.history.map(h => h.reasoning)).toEqual([8000, 4000]);

    // Policy remaining estimate stays identical across 1h and 24h display windows (600,000 - 250,000 = 350,000).
    expect(snap1h.routes[0]?.remaining).toMatchObject({ tier: 'estimate', used: 250000, remaining: 350000, limit: 600000 });
    expect(snap24h.routes[0]?.remaining).toMatchObject({ tier: 'estimate', used: 250000, remaining: 350000, limit: 600000 });

    // Quiet period after window open: diagnostics started before UTC midnight, first event recorded at 04:00 UTC (retainedFrom > utcDayStart).
    const snapQuietMorning = await collectUiSnapshot({
      daemonPort: 8788, window: '1h',
      fetcher: windowedFetcher({ retainedFrom: earlierHour }),
      now: () => now
    });
    expect(snapQuietMorning.routes[0]?.remaining).toMatchObject({ tier: 'estimate', used: 250000, remaining: 350000, limit: 600000 });

    // Incomplete coverage (started after UTC midnight, pruned deduplication floor, or dropped events) falls back to unknown.
    const snapLateStart = await collectUiSnapshot({
      daemonPort: 8788, window: '24h',
      fetcher: windowedFetcher({ startedAt: utcDayStart + 3600000 }),
      now: () => now
    });
    expect(snapLateStart.routes[0]?.remaining.tier).toBe('unknown');

    const snapPrunedFloor = await collectUiSnapshot({
      daemonPort: 8788, window: '24h',
      fetcher: windowedFetcher({ deduplicationFloor: utcDayStart + 3600000 }),
      now: () => now
    });
    expect(snapPrunedFloor.routes[0]?.remaining.tier).toBe('unknown');

    const snapDropped = await collectUiSnapshot({
      daemonPort: 8788, window: '24h',
      fetcher: windowedFetcher({ droppedEvents: 2 }),
      now: () => now
    });
    expect(snapDropped.routes[0]?.remaining.tier).toBe('unknown');
  });

  it('excludes skipped request.finish buckets from request totals, pass rate, median latency, and failovers', async () => {
    const now = 1795830000000;
    const hour = Math.floor(now / 3600000) * 3600000;
    const hist = (index: number, count: number) => Array.from({ length: 18 }, (_, i) => (i === index ? count : 0));
    const snap = await collectUiSnapshot({
      daemonPort: 8788,
      window: '24h',
      fetcher: mockDaemonFetcher(now, {
        metrics: {
          version: 1,
          streamId: '00000000-0000-4000-8000-000000000003',
          window: { since: now - 86400000, until: now, alignedSince: hour - 86400000, alignedUntil: hour + 3600000 },
          coverage: { startedAt: hour - 86400000, retainedFrom: hour - 86400000, deduplicationFloor: 0, droppedLateEvents: 0, overflowEvents: 0, available: true, droppedEvents: 0, persistentDroppedEvents: 0 },
          ingestionHealth: { enabled: true, available: true, queued: 0, droppedEvents: 0 },
          histogram: { upperBoundsMs: [1, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000, 180000, 600000, 3600000], overflowBucket: true, cumulative: false },
          buckets: [
            {
              hour,
              dimensions: { type: 'request.finish', kind: 'user', outcome: 'passed', source: 'darus' },
              count: 10, durationCount: 10, durationSumMs: 42000, durationMaxMs: 5000,
              durationHistogram: hist(10, 10), // <= 5000ms
              inputTokens: 0, outputTokens: 0, reasoningTokens: 0, unknownInput: 0, unknownOutput: 0, unknownReasoning: 0
            },
            {
              hour,
              dimensions: { type: 'request.finish', kind: 'user', outcome: 'failed', source: 'darus' },
              count: 1, durationCount: 1, durationSumMs: 9000, durationMaxMs: 9000,
              durationHistogram: hist(11, 1), // <= 10000ms
              inputTokens: 0, outputTokens: 0, reasoningTokens: 0, unknownInput: 0, unknownOutput: 0, unknownReasoning: 0
            },
            {
              hour,
              dimensions: { type: 'request.finish', kind: 'user', outcome: 'cancelled', source: 'darus' },
              count: 1, durationCount: 1, durationSumMs: 2000, durationMaxMs: 2000,
              durationHistogram: hist(9, 1), // <= 2500ms
              inputTokens: 0, outputTokens: 0, reasoningTokens: 0, unknownInput: 0, unknownOutput: 0, unknownReasoning: 0
            },
            {
              hour,
              dimensions: { type: 'request.finish', kind: 'maintenance', outcome: 'skipped', source: 'darus' },
              count: 20, durationCount: 20, durationSumMs: 20, durationMaxMs: 1,
              durationHistogram: hist(0, 20), // <= 1ms; must not skew p50 latency
              inputTokens: 0, outputTokens: 0, reasoningTokens: 0, unknownInput: 0, unknownOutput: 0, unknownReasoning: 0
            },
            {
              hour,
              dimensions: { type: 'attempt.finish', kind: 'user', outcome: 'passed', source: 'darus' },
              count: 10, durationCount: 10, durationSumMs: 40000, durationMaxMs: 5000,
              durationHistogram: hist(10, 10),
              inputTokens: 1000, outputTokens: 200, reasoningTokens: 0, unknownInput: 0, unknownOutput: 0, unknownReasoning: 0
            },
            {
              hour,
              dimensions: { type: 'attempt.finish', kind: 'user', outcome: 'failed', source: 'goedel' },
              count: 5, durationCount: 5, durationSumMs: 5000, durationMaxMs: 1000,
              durationHistogram: hist(8, 5),
              inputTokens: 0, outputTokens: 0, reasoningTokens: 0, unknownInput: 5, unknownOutput: 5, unknownReasoning: 5
            }
          ],
          limits: { retentionDays: 30, maxRows: 50000, maxSeriesPerHour: 256, maxSeenEventIds: 200000 }
        }
      }),
      now: () => now
    });

    expect(snap.totals.requests).toBe(12);
    expect(snap.totals.requestsPassed).toBe(10);
    expect(snap.totals.requestsFailed).toBe(1);
    expect(snap.totals.requestsCancelled).toBe(1);
    expect(snap.totals.attempts).toBe(15);
    expect(snap.totals.failovers).toBe(3);
    expect(snap.totals.medianLatencyMs).toBe(5000);
  });

  it('reports daemonReachable false without throwing when daemon is offline', async () => {
    const snap = await collectUiSnapshot({
      daemonPort: 8788,
      window: '24h',
      fetcher: async () => { throw new Error('ECONNREFUSED'); }
    });
    expect(snap.daemonReachable).toBe(false);
    expect(snap.routes).toEqual([]);
  });
});

describe('UI server security boundaries, DESIGN.md assets, and headless modes', () => {
  it('enforces Host, method, Origin, Sec-Fetch-Site, and strict CSP with no inline scripts', async () => {
    const now = 1795830000000;
    const { app, closeHubs } = createUiApp({ daemonPort: 8788, uiPort: () => 8789, fetcher: mockDaemonFetcher(now), now: () => now });
    closers.push(async () => closeHubs());

    const ok = await app.request('http://127.0.0.1:8789/', { headers: { Host: '127.0.0.1:8789' } });
    expect(ok.status).toBe(200);
    const csp = ok.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).not.toContain('unsafe-inline');
    expect(ok.headers.get('x-content-type-options')).toBe('nosniff');
    expect(ok.headers.get('cache-control')).toBe('no-store');
    const html = await ok.text();
    expect(html).toContain('<link rel="stylesheet" href="/app.css">');
    expect(html).toContain('<script src="/app.js" defer></script>');
    expect(html).not.toMatch(/<script[^>]*>[^<]+<\/script>/i);

    // DESIGN.md tokens & touch targets & XSS-safe client JS assertions.
    expect(UI_CSS).toContain('#0d121c');
    expect(UI_CSS).toContain('#f2b531');
    expect(UI_CSS).toContain('--touch: 44px');
    expect(UI_CSS).toContain('prefers-reduced-motion');
    expect(UI_CLIENT_JS).not.toContain('innerHTML');
    expect(UI_CLIENT_JS).not.toContain('style:');

    // Host rebinding rejected.
    const badHost = await app.request('http://evil.example:8789/', { headers: { Host: 'evil.example:8789' } });
    expect(badHost.status).toBe(403);

    // Write methods rejected.
    const post = await app.request('http://127.0.0.1:8789/api/snapshot', { method: 'POST', headers: { Host: '127.0.0.1:8789' } });
    expect(post.status).toBe(405);

    // Cross-site and foreign origin rejected.
    const crossSite = await app.request('http://127.0.0.1:8789/api/snapshot', { headers: { Host: '127.0.0.1:8789', 'Sec-Fetch-Site': 'cross-site' } });
    expect(crossSite.status).toBe(403);
    const badOrigin = await app.request('http://127.0.0.1:8789/api/snapshot', { headers: { Host: '127.0.0.1:8789', Origin: 'https://evil.example' } });
    expect(badOrigin.status).toBe(403);

    // Export JSON returns attachment.
    const exp = await app.request('http://127.0.0.1:8789/api/export?window=24h', { headers: { Host: '127.0.0.1:8789' } });
    expect(exp.status).toBe(200);
    expect(exp.headers.get('content-disposition')).toContain('attachment; filename="grunt-status-');
  });

  it('protects non-loopback --bind sessions with a 303 HttpOnly SameSite=Strict cookie exchange', async () => {
    const now = 1795830000000;
    const token = 'test-session-token-12345';
    const { app, closeHubs } = createUiApp({
      daemonPort: 8788,
      uiPort: () => 8789,
      bindHost: '100.84.12.9',
      sessionToken: token,
      fetcher: mockDaemonFetcher(now),
      now: () => now
    });
    closers.push(async () => closeHubs());

    const unauthPage = await app.request('http://100.84.12.9:8789/', { headers: { Host: '100.84.12.9:8789' } });
    expect(unauthPage.status).toBe(401);
    const unauthApi = await app.request('http://100.84.12.9:8789/api/snapshot', { headers: { Host: '100.84.12.9:8789' } });
    expect(unauthApi.status).toBe(401);

    const exchange = await app.request(`http://100.84.12.9:8789/?t=${token}`, { headers: { Host: '100.84.12.9:8789' } });
    expect(exchange.status).toBe(303);
    expect(exchange.headers.get('location')).toBe('/');
    const setCookie = exchange.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain(`grunt_ui_session=${token}`);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Strict');

    const authed = await app.request('http://100.84.12.9:8789/api/snapshot', {
      headers: { Host: '100.84.12.9:8789', Cookie: `grunt_ui_session=${token}` }
    });
    expect(authed.status).toBe(200);
  });

  it('validates bind addresses, detects Tailscale and headless environments, and renders QR matrices', () => {
    expect(validateBindHost('127.0.0.1')).toBe('127.0.0.1');
    expect(validateBindHost('192.168.1.50')).toBe('192.168.1.50');
    expect(validateBindHost('100.84.12.9')).toBe('100.84.12.9');
    expect(() => validateBindHost('0.0.0.0')).toThrow(/wildcard/i);
    expect(() => validateBindHost('::')).toThrow(/wildcard/i);
    expect(() => validateBindHost('8.8.8.8')).toThrow(/non-private/i);

    expect(detectTailscaleIpv4({
      tailscale0: [{ address: '100.84.12.9', netmask: '255.255.255.255', family: 'IPv4', mac: '00:00:00:00:00:00', internal: false, cidr: '100.84.12.9/32' }]
    })).toBe('100.84.12.9');
    expect(detectTailscaleIpv4({})).toBeUndefined();

    expect(isHeadlessEnvironment({ SSH_CONNECTION: '1.2.3.4 1234 5.6.7.8 22' }, 'darwin')).toBe(true);
    expect(isHeadlessEnvironment({}, 'linux')).toBe(true);
    expect(isHeadlessEnvironment({ DISPLAY: ':0' }, 'linux')).toBe(false);

    const matrix = encodeQrMatrix('http://100.84.12.9:8789/?t=abc123');
    expect(matrix.length).toBeGreaterThanOrEqual(21);
    expect(matrix.length).toBe(matrix[0]!.length);
    // Top-left 7x7 finder outer border is dark.
    for (let i = 0; i < 7; i++) {
      expect(matrix[0]![i]).toBe(true);
      expect(matrix[6]![i]).toBe(true);
    }
    const qrText = renderTerminalQr('http://100.84.12.9:8789/?t=abc123');
    expect(qrText.split('\n').length).toBeGreaterThan(10);
  });

  it('streams SSE snapshots and falls back to an ephemeral port when the default port is busy', async () => {
    const now = 1795830000000;
    const first = await startUiServer({ daemonPort: 8788, uiPort: 0, explicitUiPort: false, fetcher: mockDaemonFetcher(now), now: () => now });
    closers.push(() => first.close());

    // Simulate collision on first.port without explicitUiPort -> falls back to another ephemeral port.
    const second = await startUiServer({ daemonPort: 8788, uiPort: first.port, explicitUiPort: false, fetcher: mockDaemonFetcher(now), now: () => now });
    closers.push(() => second.close());
    expect(second.port).not.toBe(first.port);

    // Read first SSE event from live server.
    const ctrl = new AbortController();
    const res = await fetch(`${first.url}/api/stream?window=24h`, { signal: ctrl.signal });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    let chunkText = '';
    while (!chunkText.includes('event: snapshot')) {
      const part = await reader.read();
      if (part.done) break;
      chunkText += Buffer.from(part.value).toString('utf8');
    }
    ctrl.abort();
    await reader.cancel().catch(() => {});
    expect(chunkText).toContain('event: snapshot');
    expect(chunkText).toContain('"darus"');
  });

  it('writes XSS-safe script-free static HTML via --snapshot and prints SSH hint on headless uiCommand', async () => {
    const dir = await makeTempDir('grunt-snap-');
    const outPath = join(dir, 'status.html');
    const now = 1795830000000;
    const lines: string[] = [];

    const xssFetcher = mockDaemonFetcher(now, {
      status: {
        version: 1,
        updatedAt: now,
        activeRequests: 0,
        sources: [{ id: 'darus', state: 'error', active: 0, detail: '<script>alert(1)</script>' }]
      }
    });

    await uiCommand(['--port', '8788', '--snapshot', outPath], { fetcher: xssFetcher, now: () => now, output: l => lines.push(l) });
    const html = await readFile(outPath, 'utf8');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('<span class="state-pill failure">Error</span>');
    expect(lines[0]).toContain('Wrote static Grunt status snapshot');

    // Headless uiCommand prints SSH port-forward instruction and never calls open().
    const openSpy = vi.fn();
    const ac = new AbortController();
    const headlessLines: string[] = [];
    const run = uiCommand(['--port', '8788', '--ui-port', '0'], {
      env: { SSH_TTY: '/dev/pts/0' },
      platform: 'linux',
      fetcher: mockDaemonFetcher(now),
      output: l => {
        headlessLines.push(l);
        if (l.includes('Press Ctrl-C')) ac.abort();
      },
      open: openSpy,
      signal: ac.signal
    });
    await run;
    expect(openSpy).not.toHaveBeenCalled();
    expect(headlessLines.join('\n')).toContain('ssh -N -L');

    // Verify renderStaticSnapshotHtml directly contains zero scripts and does not double-count reasoning tokens.
    const snap = await collectUiSnapshot({ daemonPort: 8788, window: '24h', fetcher: mockDaemonFetcher(now), now: () => now });
    const staticHtml = renderStaticSnapshotHtml(snap);
    expect(staticHtml).not.toContain('<script');
    // 182,000 input + 41,000 output = 223K (NOT 234K with 11K reasoning added twice).
    expect(staticHtml).toContain('223K');
    expect(staticHtml).not.toContain('234K');
    expect(staticHtml).toContain('incl. 11.0K rsn');
  });
});

interface FakeNode {
  tag: string;
  attrs: Record<string, string>;
  children: FakeNode[];
  listeners: Record<string, ((ev: unknown) => void)[]>;
  _text: string;
  className: string;
  readonly classList: {
    add: (...names: string[]) => void;
    remove: (...names: string[]) => void;
    toggle: (name: string, force?: boolean) => boolean;
    contains: (name: string) => boolean;
  };
  textContent: string;
  setAttribute: (k: string, v: string) => void;
  removeAttribute: (k: string) => void;
  getAttribute: (k: string) => string | null;
  appendChild: (child: FakeNode) => FakeNode;
  addEventListener: (type: string, fn: (ev: unknown) => void) => void;
  click: () => void;
  parent?: FakeNode | undefined;
  remove: () => void;
  replaceWith: (other: FakeNode) => void;
  focus: () => void;
}

// Like a browser, detaching the focused element (or an ancestor) moves focus to the body.
const fakeFocus: { active: FakeNode | null; body: FakeNode | null } = { active: null, body: null };
function detachFakeNode(node: FakeNode) {
  for (let n: FakeNode | undefined = fakeFocus.active ?? undefined; n; n = n.parent) {
    if (n === node) { fakeFocus.active = fakeFocus.body; break; }
  }
  if (node.parent) node.parent.children = node.parent.children.filter(c => c !== node);
  node.parent = undefined;
}

function makeFakeNode(tag: string, initialText = ''): FakeNode {
  const node: FakeNode = {
    tag,
    attrs: {},
    children: [],
    listeners: {},
    _text: initialText,
    get className() {
      return this.attrs.class ?? '';
    },
    set className(v: string) {
      this.attrs.class = v;
    },
    classList: {
      add(...names: string[]) {
        const set = new Set((node.attrs.class ?? '').split(/\s+/).filter(Boolean));
        for (const n of names) set.add(n);
        node.attrs.class = [...set].join(' ');
      },
      remove(...names: string[]) {
        const set = new Set((node.attrs.class ?? '').split(/\s+/).filter(Boolean));
        for (const n of names) set.delete(n);
        node.attrs.class = [...set].join(' ');
      },
      toggle(name: string, force?: boolean) {
        const set = new Set((node.attrs.class ?? '').split(/\s+/).filter(Boolean));
        const shouldHave = force !== undefined ? force : !set.has(name);
        if (shouldHave) set.add(name);
        else set.delete(name);
        node.attrs.class = [...set].join(' ');
        return shouldHave;
      },
      contains(name: string) {
        return (node.attrs.class ?? '').split(/\s+/).includes(name);
      }
    },
    get textContent(): string {
      if (this.children.length === 0) return this._text;
      return this.children.map(c => c.textContent).join('');
    },
    set textContent(v: string) {
      for (const child of [...this.children]) detachFakeNode(child);
      this.children = [];
      this._text = String(v ?? '');
    },
    setAttribute(k: string, v: string) {
      this.attrs[k] = String(v);
    },
    removeAttribute(k: string) {
      delete this.attrs[k];
    },
    getAttribute(k: string) {
      return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k]! : null;
    },
    appendChild(child: FakeNode) {
      if (child.parent) detachFakeNode(child);
      this.children.push(child);
      child.parent = node;
      return child;
    },
    remove() {
      if (node.parent) detachFakeNode(node);
    },
    replaceWith(other: FakeNode) {
      const parent = node.parent;
      if (!parent) return;
      if (other.parent) detachFakeNode(other);
      const index = parent.children.indexOf(node);
      detachFakeNode(node);
      parent.children.splice(index, 0, other);
      other.parent = parent;
    },
    focus() {
      fakeFocus.active = node;
    },
    addEventListener(type: string, fn: (ev: unknown) => void) {
      (this.listeners[type] ??= []).push(fn);
    },
    click() {
      for (const fn of this.listeners.click ?? []) fn({});
    }
  };
  return node;
}

async function renderClientDom(snapshot: UiSnapshot, nowMs = snapshot.observedAt) {
  const html = renderUiHtml({ daemonPort: snapshot.daemonPort, bindHost: '127.0.0.1', uiPort: 8789 });
  const byId = new Map<string, FakeNode>();
  for (const match of html.matchAll(/<([a-z0-9-]+)[^>]*\bid="([^"]+)"/gi)) {
    byId.set(match[2]!, makeFakeNode(match[1]!.toLowerCase()));
  }
  fakeFocus.body = makeFakeNode('body');
  fakeFocus.active = fakeFocus.body;
  const doc = {
    get activeElement() { return fakeFocus.active; },
    getElementById: (id: string) => byId.get(id) ?? null,
    createElement: (tag: string) => makeFakeNode(tag.toLowerCase()),
    createElementNS: (_ns: string, tag: string) => makeFakeNode(tag.toLowerCase()),
    createTextNode: (text: string) => makeFakeNode('#text', text),
    addEventListener: () => {}
  };
  let currentSnap = snapshot;
  const mockFetch = async () => ({
    status: 200,
    ok: true,
    json: async () => currentSnap
  });
  const FakeDate = class extends Date {
    constructor(...args: unknown[]) {
      if (args.length === 0) super(nowMs);
      else super(args[0] as number | string);
    }
    static override now() {
      return nowMs;
    }
  };
  let intervalFn: (() => void) | undefined;
  const runner = new Function('document', 'fetch', 'EventSource', 'setInterval', 'Date', UI_CLIENT_JS);
  runner(doc, mockFetch, undefined, (fn: () => void) => { intervalFn = fn; return 0; }, FakeDate);
  // Flush the initial fetchOnce() microtask chain.
  await new Promise(resolve => setTimeout(resolve, 0));
  return {
    activeElement: () => fakeFocus.active,
    el: (id: string) => {
      const node = byId.get(id);
      if (!node) throw new Error(`Missing element #${id}`);
      return node;
    },
    tick: (ms: number) => {
      nowMs += ms;
      intervalFn?.();
    },
    setSnapshot: async (next: UiSnapshot) => {
      currentSnap = next;
      byId.get('refreshBtn')!.click();
      await new Promise(resolve => setTimeout(resolve, 0));
    }
  };
}

describe('dashboard clarity: pool readiness, cooldown reconciliation, cache hit rate, and smart chart selection', () => {
  it('reconciles mixed limited + error cooldowns when routes are ready and switches to Pool resumes in when globally exhausted', async () => {
    const now = Date.UTC(2026, 11, 2, 0, 28, 32);
    const resetAt = now + (38 * 60 + 28) * 1000; // 01:07 UTC
    const snap = await collectUiSnapshot({
      daemonPort: 8788,
      window: '24h',
      now: () => now,
      fetcher: mockDaemonFetcher(now, {
        status: {
          version: 1,
          updatedAt: now,
          activeRequests: 0,
          poolState: 'idle',
          pool: {
            state: 'idle',
            detail: '2 routes ready; 2 routes exhausted; earliest reset in 39m.',
            earliestResetAt: resetAt,
            exhaustedCount: 2,
            readyCount: 2,
            unconfiguredCount: 0,
            errorCount: 1
          },
          sources: [
            { id: 'kilo', state: 'ready', active: 0, routable: true },
            { id: 'runcrate', state: 'ready', active: 0, routable: true },
            { id: 'livekit', state: 'limited', active: 0, routable: false, retryAt: resetAt, errorCode: 'quota' },
            { id: 'opencode', state: 'limited', active: 0, routable: false, retryAt: now + 7200_000, errorCode: 'quota' },
            { id: 'freepi', state: 'error', active: 0, routable: false, retryAt: now + 52 * 60_000, errorCode: 'upstream' }
          ]
        },
        observe: {
          version: 1, observedAt: now,
          daemon: { version: '0.10.37', uptimeMs: 120000, readiness: 'ready', config: { host: '127.0.0.1', port: 8788 } },
          diagnostics: { historyAvailable: true, health: { enabled: true, available: true, queued: 0, droppedEvents: 0 }, losses: null },
          inFlight: [], completed: [], routes: []
        }
      })
    });

    // Additive snapshot fields reconcile limited (2) + errored cooldown (1) = 3 cooling down.
    expect(snap.routableCount).toBe(2);
    expect(snap.coolingDownCount).toBe(3);
    expect(snap.quotaLimitedCount).toBe(2);
    expect(snap.erroredCooldownCount).toBe(1);
    expect(snap.limitedCount).toBe(3);

    const dom = await renderClientDom(snap, now);
    expect(dom.el('sumState').textContent).toBe('Ready');
    expect(dom.el('sumStateSub').textContent).toBe('2 routes ready now · 3 cooling down (2 limited, 1 errored).');
    expect(dom.el('sumCooldownTitle').textContent).toBe('Cooling down');
    expect(dom.el('sumLimited').textContent).toBe('2 ready');
    expect(dom.el('sumLimited').children[0]?.className).toBe('ready-pill');
    expect(dom.el('sumNext').textContent).toBe('3 routes');
    expect(dom.el('sumNext').className).not.toContain('text-fail');
    expect(dom.el('sumNextSub').textContent).toBe('Next back: LiveKit in 38m 28s (01:07 UTC)');
    expect(dom.el('sumNextMeta').textContent).toBe('2 limited, 1 errored');

    // Filter tabs agree on Ready (2) and Cooling down (3), and clicking Cooling down shows exactly those 3 routes.
    const filterTexts = dom.el('filterGroup').children.map(btn => btn.textContent);
    expect(filterTexts).toContain('Ready (2)');
    expect(filterTexts).toContain('Cooling down (3)');
    const coolingBtn = dom.el('filterGroup').children.find(btn => btn.textContent === 'Cooling down (3)')!;
    coolingBtn.click();
    expect(dom.el('routesTbody').children).toHaveLength(3);

    // The 1s timer rewrites countdown text in place instead of rebuilding the tables.
    const rowsBefore = [...dom.el('routesTbody').children];
    const subBefore = dom.el('sumNextSub').children[3];
    dom.tick(1000);
    expect(dom.el('sumNextSub').textContent).toBe('Next back: LiveKit in 38m 27s (01:07 UTC)');
    expect(dom.el('sumNextSub').children[3]).toBe(subBefore);
    expect(dom.el('routesTbody').children).toEqual(rowsBefore);
    dom.el('routesTbody').children.forEach((row, i) => expect(row).toBe(rowsBefore[i]));
    dom.tick(-1000);

    // When a reset passes, only that route's reset cell and the schedule rows that depend on it change.
    const livekitRow = rowsBefore.find(row => row.textContent.includes('LiveKit'))!;
    const resetCell = livekitRow.children.find(td => td.textContent.includes('38m 28s'))!;
    expect(resetCell).toBeDefined();
    const scheduleBefore = [...dom.el('autoScheduleTbody').children];
    expect(scheduleBefore.some(row => row.textContent.includes('LiveKit'))).toBe(true);
    const otherSchedule = scheduleBefore.filter(row => !row.textContent.includes('LiveKit'));
    expect(otherSchedule.length).toBeGreaterThan(0);
    otherSchedule[0]!.focus();
    dom.tick(resetAt - now + 1000);
    expect(dom.activeElement()).toBe(otherSchedule[0]);
    dom.el('routesTbody').children.forEach((row, i) => expect(row).toBe(rowsBefore[i]));
    expect(livekitRow.children).toContain(resetCell);
    expect(resetCell.textContent).not.toMatch(/\d+m \d+s/);
    const scheduleAfter = dom.el('autoScheduleTbody').children;
    expect(scheduleAfter.some(row => row.textContent.includes('LiveKit'))).toBe(false);
    expect(scheduleAfter).toHaveLength(otherSchedule.length);
    scheduleAfter.forEach((row, i) => expect(row).toBe(otherSchedule[i]));
    dom.tick(-(resetAt - now + 1000));

    // Static snapshot HTML matches Card 1 and Card 3.
    const readyStatic = renderStaticSnapshotHtml(snap);
    expect(readyStatic).toContain('2 routes ready now · 3 cooling down (2 limited, 1 errored).');
    expect(readyStatic).toContain('Cooling down');
    expect(readyStatic).toContain('2 ready');
    expect(readyStatic).toContain('3 routes');
    expect(readyStatic).toContain('Next back:');

    // Zero-waiting ready pool shows "0 routes".
    const allReadySnap = await collectUiSnapshot({
      daemonPort: 8788,
      window: '24h',
      now: () => now,
      fetcher: mockDaemonFetcher(now, {
        status: {
          version: 1, updatedAt: now, activeRequests: 0, poolState: 'idle',
          sources: [{ id: 'kilo', state: 'ready', active: 0, routable: true }]
        },
        observe: {
          version: 1, observedAt: now,
          daemon: { version: '0.10.37', uptimeMs: 120000, readiness: 'ready', config: { host: '127.0.0.1', port: 8788 } },
          diagnostics: { historyAvailable: true, health: { enabled: true, available: true, queued: 0, droppedEvents: 0 }, losses: null },
          inFlight: [], completed: [], routes: []
        }
      })
    });
    await dom.setSnapshot(allReadySnap);
    expect(dom.el('sumCooldownTitle').textContent).toBe('Cooling down');
    expect(dom.el('sumLimited').textContent).toBe('1 ready');
    expect(dom.el('sumNext').textContent).toBe('0 routes');
    expect(dom.el('sumNextSub').textContent).toBe('No routes waiting on cooldown');

    // Globally exhausted (routableCount === 0) switches Card 3 to prominent red outage countdown.
    const exhaustedSnap = await collectUiSnapshot({
      daemonPort: 8788,
      window: '24h',
      now: () => now,
      fetcher: mockDaemonFetcher(now, {
        status: {
          version: 1, updatedAt: now, activeRequests: 0, poolState: 'globally_exhausted',
          pool: { state: 'globally_exhausted', detail: 'All routes exhausted', earliestResetAt: resetAt, exhaustedCount: 2, readyCount: 0, unconfiguredCount: 0, errorCount: 1 },
          sources: [
            { id: 'livekit', state: 'limited', active: 0, routable: false, retryAt: resetAt, errorCode: 'quota' },
            { id: 'opencode', state: 'limited', active: 0, routable: false, retryAt: now + 7200_000, errorCode: 'quota' },
            { id: 'freepi', state: 'error', active: 0, routable: false, retryAt: now + 52 * 60_000, errorCode: 'upstream' }
          ]
        },
        observe: {
          version: 1, observedAt: now,
          daemon: { version: '0.10.37', uptimeMs: 120000, readiness: 'ready', config: { host: '127.0.0.1', port: 8788 } },
          diagnostics: { historyAvailable: true, health: { enabled: true, available: true, queued: 0, droppedEvents: 0 }, losses: null },
          inFlight: [], completed: [], routes: []
        }
      })
    });
    await dom.setSnapshot(exhaustedSnap);
    expect(dom.el('sumState').textContent).toBe('Globally exhausted');
    expect(dom.el('sumDot').className).toBe('dot failure');
    expect(dom.el('sumStateSub').textContent).toBe('0 routes ready · 3 cooling down (2 limited, 1 errored) · pool resumes in 38m 28s.');
    expect(dom.el('sumCooldownTitle').textContent).toBe('Pool resumes in');
    expect(dom.el('sumLimited').textContent).toBe('0 ready');
    expect(dom.el('sumLimited').children[0]?.className).toBe('exhaust-pill');
    expect(dom.el('sumNext').textContent).toBe('38m 28s');
    expect(dom.el('sumNext').className).toContain('text-fail');
    expect(dom.el('sumNextSub').textContent).toBe('Earliest route: LiveKit · 01:07 UTC');

    const exhaustedStatic = renderStaticSnapshotHtml(exhaustedSnap);
    expect(exhaustedStatic).toContain('Pool resumes in');
    expect(exhaustedStatic).toContain('0 ready');
    expect(exhaustedStatic).toContain('38m 28s');
    expect(exhaustedStatic).toContain('Earliest route:');

    // Preserves distinct semantics & tones for working, switching, transient_error, provider_exhausted, and stale/offline states.
    await dom.setSnapshot(withSummaries({ ...snap, poolState: 'working', activeRequests: 2 }));
    expect(dom.el('sumState').textContent).toBe('Working');
    expect(dom.el('sumDot').className).toBe('dot activity');
    expect(dom.el('sumStateSub').textContent).toBe('2 active · 2 ready · 3 cooling down (2 limited, 1 errored).');

    await dom.setSnapshot(withSummaries({ ...snap, poolState: 'switching', poolReason: 'Failover in progress across healthy providers' }));
    expect(dom.el('sumState').textContent).toBe('Switching');
    expect(dom.el('sumDot').className).toBe('dot warning');
    expect(dom.el('sumStateSub').textContent).toBe('Failover in progress across healthy providers');

    const transientSnap = withSummaries({ ...snap, poolState: 'transient_error' as const, poolReason: '1 route cooling down from transient errors; 2 still routable' });
    await dom.setSnapshot(transientSnap);
    expect(dom.el('sumState').textContent).toBe('Transient error');
    expect(dom.el('sumDot').className).toBe('dot warning');
    expect(dom.el('sumStateSub').textContent).toBe('2 routes ready now · 3 cooling down (2 limited, 1 errored).');
    const transientStatic = renderStaticSnapshotHtml(transientSnap);
    expect(transientStatic).toContain('Transient error');
    expect(transientStatic).toContain('2 routes ready now · 3 cooling down (2 limited, 1 errored).');

    await dom.setSnapshot(withSummaries({ ...snap, poolState: 'provider_exhausted' }));
    expect(dom.el('sumState').textContent).toBe('Provider exhausted');
    expect(dom.el('sumDot').className).toBe('dot warning');
    expect(dom.el('sumStateSub').textContent).toBe('2 ready · 3 cooling down (2 limited, 1 errored).');

    await dom.setSnapshot(withSummaries({ ...snap, daemonReachable: false, daemonError: 'ECONNREFUSED' }));
    expect(dom.el('sumState').textContent).toBe('Daemon offline');
    expect(dom.el('sumDot').className).toBe('dot failure');
  });

  it('counts reasoning tokens inside output and never adds them on top', async () => {
    const now = Date.UTC(2026, 11, 2, 0, 45, 0);
    const curHour = Math.floor(now / 3600000) * 3600000;
    const hist = Array.from({ length: 18 }, () => 0);
    // 1,000 input + 300 output, of which 200 are reasoning: every total is 1,300, never 1,500.
    const snap = await collectUiSnapshot({
      daemonPort: 8788,
      window: '24h',
      now: () => now,
      fetcher: mockDaemonFetcher(now, {
        status: { version: 1, updatedAt: now, activeRequests: 0, poolState: 'idle', sources: [{ id: 'tokenharbor', state: 'ready', active: 0, routable: true }] },
        observe: {
          version: 1, observedAt: now,
          daemon: { version: '0.10.37', uptimeMs: 120000, readiness: 'ready', config: { host: '127.0.0.1', port: 8788 } },
          diagnostics: { historyAvailable: true, health: { enabled: true, available: true, queued: 0, droppedEvents: 0 }, losses: null },
          inFlight: [], completed: [], routes: []
        },
        metrics: {
          version: 1,
          streamId: '00000000-0000-4000-8000-000000000079',
          window: { since: now - 86400000, until: now, alignedSince: curHour, alignedUntil: curHour + 3600000 },
          coverage: { startedAt: curHour, retainedFrom: curHour, deduplicationFloor: 0, droppedLateEvents: 0, overflowEvents: 0, available: true, droppedEvents: 0, persistentDroppedEvents: 0 },
          ingestionHealth: { enabled: true, available: true, queued: 0, droppedEvents: 0 },
          histogram: { upperBoundsMs: [1, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000, 180000, 600000, 3600000], overflowBucket: true, cumulative: false },
          buckets: [{
            hour: curHour,
            dimensions: { type: 'attempt.finish', kind: 'user', outcome: 'passed', source: 'tokenharbor' },
            count: 1, durationCount: 1, durationSumMs: 500, durationMaxMs: 500, durationHistogram: hist,
            inputTokens: 1000, cachedInputTokens: 0, uncachedInputTokens: 0,
            outputTokens: 300, reasoningTokens: 200, unknownInput: 0, unknownCachedInput: 1, unknownOutput: 0, unknownReasoning: 0
          }],
          limits: { retentionDays: 30, maxRows: 50000, maxSeriesPerHour: 256, maxSeenEventIds: 200000 }
        }
      })
    });
    expect(snap.totals).toMatchObject({ input: 1000, output: 300, reasoning: 200 });
    // A finished request with the same split, so the request table renders one row.
    const finished: UiRequestView = {
      id: 'req_reasoning_0001', live: false, caller: null, endpoint: '/v1/chat/completions', state: 'done', outcome: 'passed',
      selectedRoute: 'tokenharbor', startedAt: now - 1000, endedAt: now, durationMs: 1000, promptBytes: null, responseBytes: null,
      queuePosition: null, errorText: null, tokens: { input: 1000, cachedInput: null, uncachedInput: null, output: 300, reasoning: 200 }, attempts: []
    };
    const shown: UiSnapshot = { ...snap, completed: [finished] };
    const total = fmtNum(1300), doubled = fmtNum(1500), split = fmtCompactTokens(1000, 300, 200, fmtNum);

    const dom = await renderClientDom(shown, now);
    expect(dom.el('sumTok').textContent).toBe(total);
    expect(dom.el('chartReadout').textContent).toContain(`${total} tok (in ${fmtNum(1000)} · out ${fmtNum(300)}, incl. ${fmtNum(200)} rsn)`);
    // Chart bar.
    expect(dom.el('chartBars').children).toHaveLength(1);
    expect(dom.el('chartBars').children[0]!.getAttribute('aria-label')).toMatch(new RegExp(`, ${total} tokens$`));
    // The bar's segments split the 1,300 tokens 1,000 input, 100 non-reasoning output and 200 reasoning.
    const svg = dom.el('chartBars').children[0]!.children[0]!;
    const segments = Object.fromEntries(svg.children.map(rect => [rect.getAttribute('class'), Number(rect.getAttribute('height'))]));
    expect(Object.keys(segments)).toEqual(['fill-in', 'fill-out', 'fill-rsn']);
    expect(segments['fill-in']).toBeCloseTo(100 * 1000 / 1300, 1);
    expect(segments['fill-out']).toBeCloseTo(100 * 100 / 1300, 1);
    expect(segments['fill-rsn']).toBeCloseTo(100 * 200 / 1300, 1);
    // Route row.
    const routeRow = dom.el('routesTbody').children.find(row => row.textContent.includes('tokenharbor') || row.textContent.includes('TokenHarbor'));
    expect(routeRow).toBeDefined();
    expect(routeRow!.textContent).toContain(total + split);
    expect(routeRow!.textContent).not.toContain(doubled);
    // Request row.
    expect(dom.el('requestsTbody').children).toHaveLength(1);
    const requestRow = dom.el('requestsTbody').children[0]!;
    expect(requestRow.textContent).toContain(total + split);
    expect(requestRow.textContent).not.toContain(doubled);
    // Static snapshot.
    const staticHtml = renderStaticSnapshotHtml(shown);
    expect(staticHtml).toContain(total);
    expect(staticHtml).not.toContain(doubled);
  });

  it('leads with cache hit rate pill, guards low samples (<1000 measured tokens), and smart-selects the latest substantive chart hour', async () => {
    const now = Date.UTC(2026, 11, 2, 0, 15, 0);
    const curHour = Math.floor(now / 3600000) * 3600000;
    const prevHour = curHour - 3600_000;
    const earlierHour = curHour - 2 * 3600_000;
    const hist = Array.from({ length: 18 }, () => 0);

    const snap = await collectUiSnapshot({
      daemonPort: 8788,
      window: '24h',
      now: () => now,
      fetcher: mockDaemonFetcher(now, {
        status: {
          version: 1, updatedAt: now, activeRequests: 0, poolState: 'idle',
          sources: [
            { id: 'kilo', state: 'ready', active: 0, routable: true },
            { id: 'runcrate', state: 'ready', active: 0, routable: true },
            { id: 'tokenharbor', state: 'ready', active: 0, routable: true }
          ]
        },
        observe: {
          version: 1, observedAt: now,
          daemon: { version: '0.10.37', uptimeMs: 120000, readiness: 'ready', config: { host: '127.0.0.1', port: 8788 } },
          diagnostics: { historyAvailable: true, health: { enabled: true, available: true, queued: 0, droppedEvents: 0 }, losses: null },
          inFlight: [], completed: [], routes: []
        },
        metrics: {
          version: 1,
          streamId: '00000000-0000-4000-8000-000000000077',
          window: { since: now - 86400000, until: now, alignedSince: earlierHour, alignedUntil: curHour + 3600000 },
          coverage: { startedAt: earlierHour, retainedFrom: earlierHour, deduplicationFloor: 0, droppedLateEvents: 0, overflowEvents: 0, available: true, droppedEvents: 0, persistentDroppedEvents: 0 },
          ingestionHealth: { enabled: true, available: true, queued: 0, droppedEvents: 0 },
          histogram: { upperBoundsMs: [1, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000, 180000, 600000, 3600000], overflowBucket: true, cumulative: false },
          buckets: [
            {
              hour: earlierHour,
              dimensions: { type: 'attempt.finish', kind: 'user', outcome: 'passed', source: 'tokenharbor' },
              count: 100, durationCount: 100, durationSumMs: 100000, durationMaxMs: 2000, durationHistogram: hist,
              inputTokens: 5_000_000, cachedInputTokens: 0, uncachedInputTokens: 0,
              outputTokens: 50_000, reasoningTokens: 0, unknownInput: 0, unknownCachedInput: 100, unknownOutput: 0, unknownReasoning: 100
            },
            {
              hour: prevHour,
              dimensions: { type: 'attempt.finish', kind: 'user', outcome: 'passed', source: 'kilo' },
              count: 34, durationCount: 34, durationSumMs: 34000, durationMaxMs: 2000, durationHistogram: hist,
              inputTokens: 2_060_000, cachedInputTokens: 1_855_000, uncachedInputTokens: 205_000,
              outputTokens: 72_000, reasoningTokens: 28_000, unknownInput: 0, unknownCachedInput: 0, unknownOutput: 0, unknownReasoning: 0
            },
            {
              hour: prevHour,
              dimensions: { type: 'attempt.finish', kind: 'user', outcome: 'passed', source: 'tokenharbor' },
              count: 10, durationCount: 10, durationSumMs: 10000, durationMaxMs: 1500, durationHistogram: hist,
              inputTokens: 500_000, cachedInputTokens: 0, uncachedInputTokens: 0,
              outputTokens: 10_000, reasoningTokens: 0, unknownInput: 0, unknownCachedInput: 10, unknownOutput: 0, unknownReasoning: 10
            },
            {
              hour: curHour,
              dimensions: { type: 'attempt.finish', kind: 'user', outcome: 'passed', source: 'runcrate' },
              count: 4, durationCount: 4, durationSumMs: 4000, durationMaxMs: 1200, durationHistogram: hist,
              inputTokens: 148, cachedInputTokens: 0, uncachedInputTokens: 148,
              outputTokens: 187, reasoningTokens: 120, unknownInput: 0, unknownCachedInput: 0, unknownOutput: 0, unknownReasoning: 0
            }
          ],
          limits: { retentionDays: 30, maxRows: 50000, maxSeriesPerHour: 256, maxSeenEventIds: 200000 }
        }
      })
    });

    const dom = await renderClientDom(snap, now);

    // Card 2 leads with measured cache hit pill, exact grouped cached/measured denominator, and older/unreported note.
    expect(dom.el('sumTokCache').children[0]?.className).toContain('hit-pill');
    expect(dom.el('sumTokCache').children[0]?.textContent).toBe('90.0% cache hit');
    expect(dom.el('sumTokCache').children[1]?.textContent).toBe('1,855,000 / 2,060,148 measured');
    expect(dom.el('sumTokCacheMeta').textContent).toContain('38/148 attempts reported cache');
    expect(dom.el('sumTokCacheMeta').textContent).toContain('5.50M older/unreported');

    // Routes table shows exact grouped hit split on Kilo, Low sample on Runcrate (no 0%), and Cache unreported on TokenHarbor.
    const routeRowTexts = dom.el('routesTbody').children.map(tr => tr.textContent);
    expect(routeRowTexts.find(t => t.includes('Kilo'))).toContain('90% hit1,855,000 / 2,060,000 measured (34/34 att)');
    const runcrateText = routeRowTexts.find(t => t.includes('Runcrate'))!;
    expect(runcrateText).toContain('Low sample');
    expect(runcrateText).toContain('0 / 148 tok measured (4/4 att)');
    expect(runcrateText).not.toContain('0%');
    expect(routeRowTexts.find(t => t.includes('TokenHarbor'))).toContain('Cache unreported (0/110 att)');

    // Static snapshot HTML also renders exact grouped measured counts.
    const mixedStatic = renderStaticSnapshotHtml(snap);
    expect(mixedStatic).toContain('1,855,000 / 2,060,148 measured');
    expect(mixedStatic).toContain('1,855,000 / 2,060,000 measured (34/34 att)');

    // Chart smart-selects prevHour (index 1, substantive mixed-coverage traffic) rather than partial curHour (index 2, 148 measured tokens).
    const bars = dom.el('chartBars').children;
    expect(bars).toHaveLength(3);
    expect(bars[1]?.className).toContain('selected');
    expect(bars[2]?.className).toContain('partial');
    expect(bars[2]?.className).not.toContain('selected');
    expect(dom.el('chartAxis').textContent).toContain('(in progress)');
    expect(dom.el('chartReadout').textContent).toContain('90.0% hit');
    expect(dom.el('chartReadout').textContent).toContain('1,855,000 / 2,060,000 measured (34/44 att)');
    expect(dom.el('chartReadout').textContent).toContain('500K older/unreported');

    // Clicking the partial current UTC hour pins selection and renders Low sample instead of 0%.
    bars[2]!.click();
    expect(dom.el('chartBars').children[2]?.className).toContain('selected');
    expect(dom.el('chartReadout').textContent).toContain('(in progress)');
    expect(dom.el('chartReadout').textContent).toContain('Low sample');
    expect(dom.el('chartReadout').textContent).toContain('0 / 148 tok measured');
    expect(dom.el('chartReadout').textContent).not.toContain('0%');

    // Phone step buttons stay mounted, move the selection, and hand focus over at an endpoint.
    const earlier = dom.el('chartPrev');
    const later = dom.el('chartNext');
    let focused = '';
    Object.assign(earlier, { focus: () => { focused = 'earlier'; } });
    Object.assign(later, { focus: () => { focused = 'later'; } });
    expect(later.getAttribute('disabled')).toBe('');
    earlier.click();
    expect(dom.el('chartBars').children[1]?.className).toContain('selected');
    expect(earlier.getAttribute('disabled')).toBeNull();
    expect(later.getAttribute('disabled')).toBeNull();
    expect(focused).toBe('');
    earlier.click();
    expect(dom.el('chartBars').children[0]?.className).toContain('selected');
    expect(earlier.getAttribute('disabled')).toBe('');
    expect(focused).toBe('later');
    later.click();
    later.click();
    expect(dom.el('chartBars').children[2]?.className).toContain('selected');
    expect(focused).toBe('earlier');

    // Switching time window clears the pinned bar and restores smart default selection.
    const btn7d = dom.el('windowSeg').children.find(b => b.textContent === '7D')!;
    btn7d.click();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(dom.el('chartBars').children[1]?.className).toContain('selected');
    expect(dom.el('chartBars').children[2]?.className).not.toContain('selected');

    // Fallback when cache is unreported across all buckets: skips <1K partial current hour to earlier >=1K total-token hour.
    const unreportedSnap = await collectUiSnapshot({
      daemonPort: 8788,
      window: '24h',
      now: () => now,
      fetcher: mockDaemonFetcher(now, {
        status: { version: 1, updatedAt: now, activeRequests: 0, poolState: 'idle', sources: [{ id: 'tokenharbor', state: 'ready', active: 0, routable: true }] },
        observe: {
          version: 1, observedAt: now,
          daemon: { version: '0.10.37', uptimeMs: 120000, readiness: 'ready', config: { host: '127.0.0.1', port: 8788 } },
          diagnostics: { historyAvailable: true, health: { enabled: true, available: true, queued: 0, droppedEvents: 0 }, losses: null },
          inFlight: [], completed: [], routes: []
        },
        metrics: {
          version: 1,
          streamId: '00000000-0000-4000-8000-000000000078',
          window: { since: now - 86400000, until: now, alignedSince: prevHour, alignedUntil: curHour + 3600000 },
          coverage: { startedAt: prevHour, retainedFrom: prevHour, deduplicationFloor: 0, droppedLateEvents: 0, overflowEvents: 0, available: true, droppedEvents: 0, persistentDroppedEvents: 0 },
          ingestionHealth: { enabled: true, available: true, queued: 0, droppedEvents: 0 },
          histogram: { upperBoundsMs: [1, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000, 180000, 600000, 3600000], overflowBucket: true, cumulative: false },
          buckets: [
            {
              hour: prevHour,
              dimensions: { type: 'attempt.finish', kind: 'user', outcome: 'passed', source: 'tokenharbor' },
              count: 5, durationCount: 5, durationSumMs: 5000, durationMaxMs: 1000, durationHistogram: hist,
              inputTokens: 25_000, cachedInputTokens: 0, uncachedInputTokens: 0,
              outputTokens: 5_000, reasoningTokens: 0, unknownInput: 0, unknownCachedInput: 5, unknownOutput: 0, unknownReasoning: 5
            },
            {
              hour: curHour,
              dimensions: { type: 'attempt.finish', kind: 'user', outcome: 'passed', source: 'tokenharbor' },
              count: 1, durationCount: 1, durationSumMs: 500, durationMaxMs: 500, durationHistogram: hist,
              inputTokens: 120, cachedInputTokens: 0, uncachedInputTokens: 0,
              outputTokens: 80, reasoningTokens: 0, unknownInput: 0, unknownCachedInput: 1, unknownOutput: 0, unknownReasoning: 1
            }
          ],
          limits: { retentionDays: 30, maxRows: 50000, maxSeriesPerHour: 256, maxSeenEventIds: 200000 }
        }
      })
    });
    const domUnrep = await renderClientDom(unreportedSnap, now);
    expect(domUnrep.el('chartBars').children[0]?.className).toContain('selected');
    expect(domUnrep.el('chartBars').children[1]?.className).toContain('partial');

    // Brand-new install with only 1 tiny partial hour never crashes and selects index 0.
    const singleTinySnap = { ...unreportedSnap, history: [unreportedSnap.history[1]!] };
    const domSingle = await renderClientDom(singleTinySnap, now);
    expect(domSingle.el('chartBars').children).toHaveLength(1);
    expect(domSingle.el('chartBars').children[0]?.className).toContain('selected');
    expect(domSingle.el('chartBars').children[0]?.className).toContain('partial');
  });
});

describe('UI snapshot resilience and mobile inspector', () => {
  it.each([{}, { version: 1 }, { version: 1, daemon: null, routes: {}, inFlight: 'none' }])('keeps the snapshot when /v1/observe returns %j', async observe => {
    const now = Date.now();
    const snap = await collectUiSnapshot({ daemonPort: 8788, window: '24h', fetcher: mockDaemonFetcher(now, { observe }), now: () => now });
    expect(snap.daemonReachable).toBe(true);
    expect(snap.daemonVersion).toBeNull();
    expect(snap.daemonUptimeMs).toBeNull();
    expect(snap.inFlight).toEqual([]);
    expect(snap.routes.length).toBeGreaterThan(0);
  });

  it('closes the mobile inspector sheet when the inspected route leaves the snapshot', async () => {
    const now = Date.now();
    const snap = await collectUiSnapshot({ daemonPort: 8788, window: '24h', fetcher: mockDaemonFetcher(now), now: () => now });
    const dom = await renderClientDom(snap, now);
    dom.el('routesTbody').children[0]!.click();
    expect(dom.el('detailPanel').classList.contains('open-mobile')).toBe(true);

    const inspected = dom.el('detailPanel').children[0]!.textContent;
    const remaining = snap.routes.filter(route => !inspected.includes(route.name));
    expect(remaining).toHaveLength(snap.routes.length - 1);
    await dom.setSnapshot({ ...snap, routes: remaining });
    expect(dom.el('detailPanel').classList.contains('open-mobile')).toBe(false);
    expect(dom.el('detailPanel').classList.contains('hidden')).toBe(true);

    // The route coming back does not reopen the dismissed sheet.
    await dom.setSnapshot(snap);
    expect(dom.el('detailPanel').classList.contains('open-mobile')).toBe(false);
  });

  it('shows the same empty-window cache wording in the static snapshot as in the live card', async () => {
    const now = Date.now();
    const snap = await collectUiSnapshot({ daemonPort: 8788, window: '24h', fetcher: mockDaemonFetcher(now), now: () => now });
    const empty = withSummaries({ ...snap, totals: { ...snap.totals, attempts: 0 } });
    expect(empty.cacheSummary.kind).toBe('none');
    expect(renderStaticSnapshotHtml(empty)).toContain('No attempts in window');
    const dom = await renderClientDom(empty, now);
    expect(dom.el('sumTokCacheMeta').textContent).toBe('No attempts in window');
  });

  it('uses cacheSummary.attempts in the live route inspector cache coverage row while keeping Attempts user-scoped', async () => {
    const now = Date.UTC(2026, 11, 15, 0, 30);
    const hour = Date.UTC(2026, 11, 15, 0, 0);
    const baseMetrics = {
      version: 1,
      streamId: '00000000-0000-4000-8000-000000000001',
      window: { since: now - 86400000, until: now, alignedSince: hour - 86400000, alignedUntil: hour + 3600000 },
      coverage: { startedAt: hour - 86400000, retainedFrom: hour - 86400000, deduplicationFloor: 0, droppedLateEvents: 0, overflowEvents: 0, available: true, droppedEvents: 0, persistentDroppedEvents: 0 },
      ingestionHealth: { enabled: true, available: true, queued: 0, droppedEvents: 0 },
      histogram: { upperBoundsMs: [1, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000, 180000, 600000, 3600000], overflowBucket: true, cumulative: false },
      buckets: [{
        hour,
        dimensions: { type: 'attempt.finish', kind: 'maintenance', outcome: 'passed', source: 'darus' },
        count: 1, durationCount: 1, durationSumMs: 20, durationMaxMs: 20,
        durationHistogram: [0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
        inputTokens: 1000, cachedInputTokens: 600, uncachedInputTokens: 400, outputTokens: 20,
        reasoningTokens: 0, unknownInput: 0, unknownCachedInput: 0, unknownOutput: 0, unknownReasoning: 0
      }],
      limits: { retentionDays: 30, maxRows: 50000, maxSeriesPerHour: 256, maxSeenEventIds: 200000 }
    };
    const snap = await collectUiSnapshot({ daemonPort: 8788, window: '24h', fetcher: mockDaemonFetcher(now, { metrics: baseMetrics }), now: () => now });
    const dom = await renderClientDom(snap, now);
    expect(snap.routes[0]?.id).toBe('darus');
    dom.el('routesTbody').children[0]!.click();
    const detailText = dom.el('detailPanel').textContent;
    expect(detailText).toContain('Cache reporting coverage1 / 1 attempts');
    expect(detailText).not.toContain('1 / 0 attempts');
    expect(detailText).toContain('Attempts0');
  });

  it('leaves the cache card out of the static snapshot when diagnostics metrics are unavailable', async () => {
    const now = Date.now();
    const daemon = mockDaemonFetcher(now);
    const fetcher: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/v1/diagnostics/')) throw new Error('ECONNREFUSED');
      return daemon(input, init);
    };
    const snap = await collectUiSnapshot({ daemonPort: 8788, window: '24h', fetcher, now: () => now });
    expect(snap.metricsAvailable).toBe(false);
    const html = renderStaticSnapshotHtml(snap);
    expect(html).not.toContain('No attempts in window');
    expect(html).not.toContain('attempts reported cache');
    const dom = await renderClientDom(snap, now);
    expect(dom.el('sumTokCacheMeta').textContent).toBe('');
  });
});
