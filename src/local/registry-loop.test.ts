import { rawKiloRegistry } from './fixtures/kilo-registry.js';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CAPTCHA_BACKOFF_SCHEDULE_MS,
  classifyEviction,
  nextCaptchaBackoffMs,
  parseCatalogProbe,
  scan,
  screenCandidate
} from '../../scripts/registry-drift-check.mjs';
import { publishedRegistry, validateRegistry } from '../registry.js';
import type { Registry } from '../registry.js';
import { historicalAdapter } from './fixtures/declarative-transport.js';

const DAY_MS = 24 * 3_600_000;
const legacyPublication = JSON.parse(readFileSync(new URL('../../site/v4/registry.json', import.meta.url), 'utf8')) as Registry;
const fixtureOffers: Readonly<Record<string, string>> = {
  'aperture-ai': 'particle-ai/particle-1:free',
  darus: 'gtw/deepseek-deepseek-v4.1-flash-gatewayai-FREE',
  exaone: 'k-exaone',
  nous: 'qwen/qwen4-max:free'
};
const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'grunt-registry-loop-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

function baseRegistry(): Registry {
  return structuredClone(publishedRegistry(rawKiloRegistry, Date.parse('2026-12-03T00:00:00.000Z')));
}

function healthyAdapterCatalog(
  target: { id?: string; install?: string; model?: string; models?: string[]; declarative?: { catalogModel?: string } },
  registry?: Registry
) {
  const migration = target.id && target.install === `builtin:${target.id}`
    ? registry?.declarativeMigrations?.[target.id] ?? registry?.openAiMigrations?.[target.id]
    : undefined;
  const migratedModel = typeof target.declarative?.catalogModel === 'string'
    ? target.declarative.catalogModel
    : typeof migration?.catalog?.equals?.id === 'string' ? migration.catalog.equals.id : undefined;
  const old = legacyPublication.adapters.find(entry => entry.id === target.id);
  const fallback = target.id ? fixtureOffers[target.id] : undefined;
  const model = migratedModel ?? target.model ?? fallback ?? old?.model;
  const models = target.models ?? (model ? [model] : old?.models ?? []);
  return { status: 'ok', http: 200, models, free: [] };
}

it('publishes listed adapters without scout receipts', async () => {
  const dir = await makeTempDir();
  const input = join(dir, 'registry.json'), output = join(dir, 'published.json');
  await writeFile(input, JSON.stringify(baseRegistry()));
  execFileSync(process.execPath, ['--import', 'tsx', 'src/registry-publish.ts', input, '--publish-v10', output]);
  const published = validateRegistry(JSON.parse(await readFile(output, 'utf8')));
  expect(published.adapters.map(adapter => adapter.id)).toEqual(expect.arrayContaining(['opencode', 'perch', 'mistral-vibe']));
  expect(published.retired).not.toContain('opencode');
});

it('prefers openAiMigrations over declarativeMigrations consistently in effectiveAdapter', async () => {
  const registry = {
    ...baseRegistry(),
    adapters: [{
      id: 'dual-route',
      kind: 'model' as const,
      modalities: ['text' as const],
      install: 'builtin:dual-route',
      model: 'legacy-model'
    }],
    candidates: [],
    retired: [],
    openAiMigrations: {
      'dual-route': {
        baseUrl: 'https://openai.example.test',
        modelsEndpoint: '/v1/models',
        catalog: { equals: { id: 'openai-migrated-model' } }
      }
    },
    declarativeMigrations: {
      'dual-route': {
        baseUrl: 'https://declarative.example.test',
        modelsEndpoint: '/v1/models',
        catalog: { equals: { id: 'declarative-migrated-model' } }
      }
    }
  };
  const result = await scan(
    registry,
    {},
    {},
    '2026-12-14',
    async () => ({ status: 'ok', http: 200, models: ['openai-migrated-model'], free: [] })
  );
  expect(result.reports[0]?.endpoint).toBe('https://openai.example.test/v1/models');
  expect(result.reports[0]?.evidence[0]?.expected).toEqual(['openai-migrated-model']);
  expect(result.reports[0]?.evidence[0]?.present).toEqual(['openai-migrated-model']);
});

it('validates declarative.catalogModel instead of the inference alias without false eviction', async () => {
  const bazaarlinkAdapter = {
    id: 'bazaarlink',
    kind: 'model' as const,
    modalities: ['text' as const],
    install: 'declarative:openai' as const,
    signup: 'https://bazaarlink.ai/free',
    model: 'deepseek/deepseek-flash-free',
    expires: '2027-02-12',
    hints: 'Create a standard inference key and press Copy.',
    declarative: {
      baseUrl: 'https://api.bazaarlink.ai',
      apiPath: '/v1/chat/completions',
      modelsEndpoint: '/v1/models',
      catalogModel: 'deepseek/deepseek-flash-free:free',
      requestHeaders: { 'x-free-fallback': 'false' },
      rejectResponseHeaders: ['x-bl-free-fallback'],
      zeroPriceCheck: 'models_catalog' as const,
      stream: true,
      disclosure: 'Prompts go to BazaarLink.',
      policyVersion: '2026-11-01',
      policyUrl: 'https://bazaarlink.ai/en/privacy',
      name: 'BazaarLink'
    }
  };
  const registry: Registry = {
    ...baseRegistry(),
    adapters: [bazaarlinkAdapter],
    candidates: [],
    retired: [],
    modelScores: [
      {
        family: 'DeepSeek Flash (BazaarLink)',
        aliases: ['deepseek/deepseek-flash-free'],
        score: 0,
        routeScores: { bazaarlink: 1 }
      }
    ]
  };

  // Live catalog lists paid inference alias alongside the $0 catalogModel offer.
  const healthyProbe = parseCatalogProbe({
    data: [
      {
        id: 'deepseek/deepseek-flash-free',
        context_length: 1048576,
        pricing: { prompt: '2e-7', completion: '4e-7' }
      },
      {
        id: 'deepseek/deepseek-flash-free:free',
        context_length: 1048576,
        pricing: { prompt: '0', completion: '0' }
      }
    ]
  });
  const healthy = await scan(registry, {}, {}, '2026-12-15', async () => healthyProbe);
  expect(healthy.retirements).toEqual([]);
  expect(healthy.reports[0]?.evidence[0]?.expected).toEqual(['deepseek/deepseek-flash-free:free']);
  expect(healthy.reports[0]?.evidence[0]?.present).toEqual(['deepseek/deepseek-flash-free:free']);
  expect(classifyEviction(bazaarlinkAdapter, healthyProbe, undefined, undefined, '2026-12-15').retire).toBe(false);

  // If declarative.catalogModel itself becomes paid, the route must still retire immediately.
  const paidCatalogProbe = parseCatalogProbe({
    data: [
      {
        id: 'deepseek/deepseek-flash-free',
        context_length: 1048576,
        pricing: { prompt: '2e-7', completion: '4e-7' }
      },
      {
        id: 'deepseek/deepseek-flash-free:free',
        context_length: 1048576,
        pricing: { prompt: '2e-7', completion: '4e-7' }
      }
    ]
  });
  const paidResult = await scan(registry, healthy.state, {}, '2026-12-16', async () => paidCatalogProbe);
  expect(paidResult.retirements).toEqual([
    expect.objectContaining({ route: 'bazaarlink', speed: 'immediate', reason: 'configured models became paid' })
  ]);

  // If declarative.catalogModel disappears from the catalog, the route must retire immediately.
  const missingCatalogProbe = parseCatalogProbe({
    data: [
      {
        id: 'deepseek/deepseek-flash-free',
        context_length: 1048576,
        pricing: { prompt: '2e-7', completion: '4e-7' }
      }
    ]
  });
  const missingResult = await scan(registry, healthy.state, {}, '2026-12-16', async () => missingCatalogProbe);
  expect(missingResult.retirements).toEqual([
    expect.objectContaining({ route: 'bazaarlink', speed: 'immediate', reason: 'previously listed models disappeared' })
  ]);
});

it.each([
  { status: 'ok', models: ['unlisted:free'], retired: true },
  { status: 'ok', models: [], incomplete: true, retired: false },
  { status: 'failed', retired: false },
  // Dynamically scored catalog routes accept any positive-score model (including freepi) and retire only when none qualify.
  { status: 'ok', models: ['z-ai/glm-5.4'], retired: false, route: 'freepi' },
  { status: 'ok', models: ['tencent/hy4-preview-free'], retired: true, route: 'freepi' },
  // A scored catalog route accepts any benchmark-admitted model and retires only when none qualify.
  { status: 'ok', models: ['z-ai/glm-5.4'], retired: false, route: 'runcrate' },
  { status: 'ok', models: ['tencent/hy4-preview-free'], retired: true, route: 'runcrate' },
  { status: 'ok', models: ['z-ai/glm-5.4', 'deepseek-ai/DeepSeek-V4.1-Flash'], retired: false, route: 'runcrate' },
  // The pool model is listed but its published context is below the 128K floor.
  { status: 'ok', models: ['deepseek-ai/DeepSeek-V4.1-Flash'], contexts: { 'deepseek-ai/DeepSeek-V4.1-Flash': 65536 }, retired: true, route: 'runcrate' },
  { status: 'ok', models: ['deepseek-ai/DeepSeek-V4.1-Flash'], contexts: { 'deepseek-ai/DeepSeek-V4.1-Flash': 128000 }, retired: false, route: 'runcrate' },
  // Every historical Darus spelling still counts as a live family offer.
  { status: 'ok', models: ['darus/deepseek-v4.1-flash-1017-FREE'], retired: false, route: 'darus' },
  { status: 'ok', models: ['gtw/deepseek-deepseek-v4.1-flash-gatewayai-FREE'], retired: false, route: 'darus' }
])('reports retirement only on a complete catalog with no model from the route pool (%j)', async ({ route = 'kilo', ...fixture }) => {
  const registry = baseRegistry();
  const before = structuredClone(registry);
  const result = await scan(registry, {}, {}, '2026-12-04', async (_url, target) => target.id === route ? fixture : { status: 'failed' });
  expect(result.retirements.some(item => item.route === route)).toBe(fixture.retired);
  expect(registry).toEqual(before);
});

it('carries probe-supplied catalog context through eligibility while rejecting paid-only catalogs', async () => {
  const registry = {
    ...baseRegistry(),
    modelScores: [
      { family: 'Probe Context Model', score: 90 }
    ]
  };
  const qualifying = await scan(registry, {}, {}, '2026-12-04', async (_url, target) =>
    target.id === 'orcarouter'
      ? { status: 'ok', models: ['acme/probe-context-model:free'], contexts: { 'acme/probe-context-model:free': 200_000 }, paid: [] }
      : { status: 'failed' }
  );
  expect(qualifying.retirements.some(item => item.route === 'orcarouter')).toBe(false);

  const paidOnly = await scan(registry, {}, {}, '2026-12-04', async (_url, target) =>
    target.id === 'orcarouter'
      ? { status: 'ok', models: ['acme/probe-context-model:free'], contexts: { 'acme/probe-context-model:free': 200_000 }, paid: ['acme/probe-context-model:free'] }
      : { status: 'failed' }
  );
  expect(paidOnly.retirements).toEqual(expect.arrayContaining([
    expect.objectContaining({ route: 'orcarouter', speed: 'immediate', reason: 'configured models became paid' })
  ]));

  const belowFloor = await scan(registry, {}, {}, '2026-12-04', async (_url, target) =>
    target.id === 'orcarouter'
      ? { status: 'ok', models: ['acme/probe-context-model:free'], contexts: { 'acme/probe-context-model:free': 64_000 }, paid: [] }
      : { status: 'failed' }
  );
  expect(belowFloor.retirements.some(item => item.route === 'orcarouter')).toBe(true);
});

it.each([true, false])('reports Hermes catalog drift without editing either registry (available %s)', async available => {
  const dir = await makeTempDir();
  const apps = await readFile(new URL('../../registry/v5-apps.json', import.meta.url), 'utf8');
  const base = JSON.stringify(baseRegistry());
  const basePath = join(dir, 'registry.json'), appsPath = join(dir, 'apps.json');
  await writeFile(basePath, base);
  await writeFile(appsPath, apps);
  const hermes = available ? { status: 'ok', models: ['unlisted'] } : { status: 'failed', http: 503 };
  const stdout = execFileSync(process.execPath, ['--import', 'tsx', 'scripts/registry-drift-check.mjs', basePath, '--apps', appsPath,
    '--fixtures', JSON.stringify({ hermes }), '--date', '2026-12-04'], { encoding: 'utf8' });
  const result = JSON.parse(stdout);
  expect(result.retirements.some((item: { route: string }) => item.route === 'hermes')).toBe(available);
  expect(await readFile(basePath, 'utf8')).toBe(base);
  expect(await readFile(appsPath, 'utf8')).toBe(apps);
});

describe('candidate gate screening and CAPTCHA retry backoff', () => {
  it('computes 24h -> 72h -> 7d capped CAPTCHA backoff and re-enables candidates after cooldown without setting blockedGate', async () => {
    expect(CAPTCHA_BACKOFF_SCHEDULE_MS).toEqual([DAY_MS, 3 * DAY_MS, 7 * DAY_MS]);
    expect(nextCaptchaBackoffMs(1)).toBe(DAY_MS);
    expect(nextCaptchaBackoffMs(2)).toBe(3 * DAY_MS);
    expect(nextCaptchaBackoffMs(3)).toBe(7 * DAY_MS);
    expect(nextCaptchaBackoffMs(8)).toBe(7 * DAY_MS);

    const candidate = { id: 'captcha-cand', signup: 'https://cand.example/signup', hints: 'Press Sign up.' };
    expect(() => screenCandidate({ ...candidate, blockedGate: { reason: 'captcha', checkedAt: '2026-12-03' } }))
      .toThrow(/captcha/i);

    const t0 = Date.parse('2026-12-03T00:00:00.000Z');
    const hit1 = screenCandidate(candidate, undefined, { gate: 'captcha' }, t0);
    expect(hit1).toMatchObject({
      id: 'captcha-cand',
      eligible: false,
      status: 'deferred_captcha',
      captchaBackoff: {
        attempts: 1,
        lastSeenAt: '2026-12-03T00:00:00.000Z',
        nextRetryAt: '2026-12-04T00:00:00.000Z'
      }
    });
    expect(hit1.blockedGate).toBeUndefined();

    // Still inside the 24h cooldown window: remains deferred, even if CAPTCHA is replayed.
    const duringCooldown = screenCandidate(candidate, { captchaBackoff: hit1.captchaBackoff }, undefined, t0 + 12 * 3_600_000);
    expect(duringCooldown.eligible).toBe(false);
    expect(duringCooldown.status).toBe('deferred_captcha');
    const replayedDuringCooldown = screenCandidate(candidate, { captchaBackoff: hit1.captchaBackoff }, { gate: 'captcha' }, t0 + 12 * 3_600_000);
    expect(replayedDuringCooldown.eligible).toBe(false);
    expect(replayedDuringCooldown.captchaBackoff).toEqual(hit1.captchaBackoff);

    // Cooldown expired at +24h: candidate becomes eligible again while retaining attempt count,
    // and replaying the historical CAPTCHA timestamp does not increment attempts.
    const t1 = t0 + DAY_MS;
    const afterFirstCooldown = screenCandidate(candidate, { captchaBackoff: hit1.captchaBackoff }, undefined, t1);
    expect(afterFirstCooldown.eligible).toBe(true);
    expect(afterFirstCooldown.status).toBe('eligible');
    expect(afterFirstCooldown.captchaBackoff?.attempts).toBe(1);
    const staleStampReplay = screenCandidate(
      candidate,
      { captchaBackoff: hit1.captchaBackoff },
      { gate: 'captcha', checkedAt: '2026-12-03T00:00:00.000Z' },
      t1
    );
    expect(staleStampReplay.eligible).toBe(true);
    expect(staleStampReplay.captchaBackoff).toEqual(hit1.captchaBackoff);

    // Second CAPTCHA hit escalates cooldown to 72h.
    const hit2 = screenCandidate(candidate, { captchaBackoff: afterFirstCooldown.captchaBackoff }, { status: 'captcha' }, t1);
    expect(hit2.eligible).toBe(false);
    expect(hit2.captchaBackoff).toEqual({
      attempts: 2,
      lastSeenAt: '2026-12-04T00:00:00.000Z',
      nextRetryAt: '2026-12-07T00:00:00.000Z'
    });

    // Third and fourth CAPTCHA hits cap cooldown at 7d.
    const t2 = t1 + 3 * DAY_MS;
    const hit3 = screenCandidate(candidate, { captchaBackoff: hit2.captchaBackoff }, { captcha: true }, t2);
    expect(hit3.captchaBackoff).toEqual({
      attempts: 3,
      lastSeenAt: '2026-12-07T00:00:00.000Z',
      nextRetryAt: '2026-12-14T00:00:00.000Z'
    });
    const t3 = t2 + 7 * DAY_MS;
    const hit4 = screenCandidate(candidate, { captchaBackoff: hit3.captchaBackoff }, { gate: 'captcha' }, t3);
    expect(hit4.captchaBackoff).toEqual({
      attempts: 4,
      lastSeenAt: '2026-12-14T00:00:00.000Z',
      nextRetryAt: '2026-12-21T00:00:00.000Z'
    });

    // Clean signup clears CAPTCHA backoff state completely.
    const cleared = screenCandidate(candidate, { captchaBackoff: hit4.captchaBackoff }, { signupOk: true }, t3 + 7 * DAY_MS);
    expect(cleared).toEqual({ id: 'captcha-cand', eligible: true, status: 'eligible' });
  });

  it('records structural gates and transient CAPTCHA in sweep state', async () => {
    const registry = baseRegistry();
    registry.candidates = [
      { id: 'card-cand', signup: 'https://card.example/signup', hints: 'Sign up.' },
      { id: 'phone-cand', signup: 'https://phone.example/signup', hints: 'Sign up.', blockedGate: { reason: 'phone', checkedAt: '2026-12-01' } },
      { id: 'captcha-cand', signup: 'https://captcha.example/signup', hints: 'Sign up.' },
      { id: 'open-cand', signup: 'https://open.example/signup', hints: 'Sign up.' }
    ];

    const firstSweep = await scan(
      registry,
      {},
      { routes: {} },
      '2026-12-03',
      async (_url: string, target: { id: string; model?: string; models?: string[] }) => healthyAdapterCatalog(target),
      {
        now: '2026-12-03T10:00:00.000Z',
        probes: {
          'card-cand': { gate: 'card', notes: 'Stripe card required before API key creation.' },
          'captcha-cand': { gate: 'captcha' }
        }
      }
    );

    expect(firstSweep.state['card-cand'].blockedGate).toEqual({
      reason: 'card',
      checkedAt: '2026-12-03T10:00:00.000Z',
      notes: 'Stripe card required before API key creation.'
    });
    expect(firstSweep.state['captcha-cand'].blockedGate).toBeUndefined();

    expect(firstSweep.blockedGateCandidates.map((c: { id: string }) => c.id)).toEqual(['card-cand', 'phone-cand']);
    expect(firstSweep.deferredCaptchaCandidates.map((c: { id: string }) => c.id)).toEqual(['captcha-cand']);
    expect(firstSweep.eligibleCandidates.map((c: { id: string }) => c.id)).toEqual(['open-cand']);

    // Next sweep 25h later: card-cand and phone-cand stay skipped; captcha-cand re-enters eligibleCandidates.
    const probedIds: string[] = [];
    const secondSweep = await scan(
      registry,
      firstSweep.state,
      { routes: {} },
      '2026-12-04',
      async (_url: string, target: { id: string; model?: string; models?: string[] }) => {
        probedIds.push(target.id);
        return healthyAdapterCatalog(target);
      },
      { now: '2026-12-04T11:00:00.000Z' }
    );
    expect(probedIds).not.toContain('card-cand');
    expect(probedIds).not.toContain('phone-cand');
    expect(secondSweep.blockedGateCandidates.map((c: { id: string }) => c.id)).toEqual(['card-cand', 'phone-cand']);
    expect(secondSweep.deferredCaptchaCandidates).toEqual([]);
    expect(secondSweep.eligibleCandidates.map((c: { id: string }) => c.id)).toEqual(['captcha-cand', 'open-cand']);

    // Ambiguous responses marked as both card-gated and CAPTCHA-triggered stay transient,
    // and verified signup evidence clears an existing structural blockedGate.
    const thirdSweep = await scan(
      registry,
      secondSweep.state,
      { routes: {} },
      '2026-12-05',
      async (_url: string, target: { id: string; model?: string; models?: string[] }) => healthyAdapterCatalog(target),
      {
        now: '2026-12-05T12:00:00.000Z',
        probes: {
          'open-cand': { gate: 'card', captcha: true },
          'card-cand': { signupOk: true }
        }
      }
    );
    expect(thirdSweep.state['open-cand'].blockedGate).toBeUndefined();
    expect(thirdSweep.state['card-cand'].blockedGate).toBeUndefined();
    expect(thirdSweep.deferredCaptchaCandidates.map((c: { id: string }) => c.id)).toEqual(['open-cand']);
    expect(thirdSweep.blockedGateCandidates.map((c: { id: string }) => c.id)).toEqual(['phone-cand']);
    expect(thirdSweep.eligibleCandidates.map((c: { id: string }) => c.id)).toEqual(['card-cand', 'captcha-cand']);
  });
});

describe('two-speed eviction and retired catalog re-entry', () => {
  it('never retires a live adapter on 1-2 failing installs or a single-machine CAPTCHA, and retires only on >=3 installs over >=3 days plus local reproduction', async () => {
    const adapter = { id: 'live-route', model: 'deepseek-v4.1-flash-free' };
    const healthyCatalog = { status: 'ok', models: ['deepseek-v4.1-flash-free'], free: ['deepseek-v4.1-flash-free'] };

    // 1 or 2 failing installs never reach quorum even over 5 days with a failing local probe.
    for (const installs of [1, 2]) {
      let state;
      for (let day = 1; day <= 5; day++) {
        const res = classifyEviction(
          adapter,
          healthyCatalog,
          state,
          { signupInstalls: installs, signupFailed: 15, signupOk: 0, transientInstalls: installs, ok: 0 },
          `2026-12-0${day}`,
          { status: 'signup_failed', reproduced: true }
        );
        expect(res.retire).toBe(false);
        expect(res.probation).toBeUndefined();
        state = res.state;
      }
    }

    // Single-machine CAPTCHA on squire never triggers retirement even when fleet signup failures hit quorum for 5 days.
    let captchaState;
    for (let day = 1; day <= 5; day++) {
      const res = classifyEviction(
        adapter,
        healthyCatalog,
        captchaState,
        { signupInstalls: 4, signupFailed: 12, signupOk: 0 },
        `2026-12-0${day}`,
        { gate: 'captcha' }
      );
      expect(res.captchaHit).toBe(true);
      expect(res.localProbeReproduced).toBe(false);
      expect(res.retire).toBe(false);
      captchaState = res.state;
    }

    // >=3 installs failing signups over >=3 consecutive days: stays on probation without local probe, retires once reproduced locally.
    let quorumState;
    for (const day of ['2026-12-01', '2026-12-02']) {
      const res = classifyEviction(
        adapter,
        healthyCatalog,
        quorumState,
        { signupInstalls: 3, signupFailed: 9, signupOk: 0 },
        day,
        { status: 'signup_failed', reproduced: true }
      );
      expect(res.retire).toBe(false);
      quorumState = res.state;
    }
    const withoutLocalProbe = classifyEviction(
      adapter,
      healthyCatalog,
      quorumState,
      { signupInstalls: 3, signupFailed: 9, signupOk: 0 },
      '2026-12-03'
    );
    expect(withoutLocalProbe.retire).toBe(false);
    expect(withoutLocalProbe.probation).toContain('signup failures');

    const withLocalProbe = classifyEviction(
      adapter,
      healthyCatalog,
      quorumState,
      { signupInstalls: 3, signupFailed: 9, signupOk: 0 },
      '2026-12-03',
      { status: 'signup_failed', reproduced: true }
    );
    expect(withLocalProbe).toMatchObject({
      retire: true,
      speed: 'quorum',
      reason: 'quorum signup failures reproduced locally'
    });

    // Sustained route failures (>=3 installs over >=3 days) + local failure reproduction also triggers quorum retirement.
    let routeFailureState;
    for (const day of ['2026-12-01', '2026-12-02']) {
      routeFailureState = classifyEviction({
        adapter,
        probe: healthyCatalog,
        previous: routeFailureState,
        fast: { transientInstalls: 4, transientFail: 30, ok: 0 },
        date: day
      }).state;
    }
    const routeQuorum = classifyEviction({
      adapter,
      probe: healthyCatalog,
      previous: routeFailureState,
      fast: { transientInstalls: 4, transientFail: 30, ok: 0 },
      date: '2026-12-03',
      liveProbe: { status: 'failed', http: 502 }
    });
    expect(routeQuorum).toMatchObject({
      retire: true,
      speed: 'quorum',
      reason: 'quorum route failures reproduced locally'
    });

    // Mismatched local failure classes never retire (HTTP 502 is not broken signup; signup_failed is not route failure).
    expect(classifyEviction(
      adapter,
      healthyCatalog,
      quorumState,
      { signupInstalls: 3, signupFailed: 9, signupOk: 0 },
      '2026-12-03',
      { status: 'failed', http: 502 }
    ).retire).toBe(false);
    expect(classifyEviction({
      adapter,
      probe: healthyCatalog,
      previous: routeFailureState,
      fast: { transientInstalls: 4, transientFail: 30, ok: 0 },
      date: '2026-12-03',
      liveProbe: { status: 'signup_failed' }
    }).retire).toBe(false);

    // Replaying one fleet snapshot across successive dates never builds quorum in classifyEviction or scan.
    const singleSnapshot = { signupInstalls: 4, signupFailed: 12, signupOk: 0 };
    let replayState;
    for (const day of ['2026-12-01', '2026-12-02', '2026-12-03']) {
      const res = classifyEviction(adapter, healthyCatalog, replayState, singleSnapshot, day, { status: 'signup_failed' });
      expect(res.retire).toBe(false);
      replayState = res.state;
    }

    const scanRegistry = baseRegistry();
    const staleOverlay = {
      generatedAt: '2026-12-01T04:23:00.000Z',
      routes: { kilo: { fast: { signupInstalls: 4, signupFailed: 12, signupOk: 0 } } }
    };
    let scanHistory = {};
    for (const day of ['2026-12-01', '2026-12-02', '2026-12-03']) {
      const sweep = await scan(
        scanRegistry,
        scanHistory,
        staleOverlay,
        day,
        async (_url: string, target: { model?: string; models?: string[] }) => healthyAdapterCatalog(target),
        { probes: day === '2026-12-03' ? { kilo: { status: 'signup_failed' } } : {} }
      );
      expect(sweep.retirements).toEqual([]);
      scanHistory = sweep.state;
    }

    // Legacy 7-day catalog+fleet fallback never overrides a conflicting explicit local probe (such as CAPTCHA or ok).
    let sevenDayState;
    for (let day = 1; day <= 6; day++) {
      sevenDayState = classifyEviction(
        adapter,
        { status: 'failed', http: 503 },
        sevenDayState,
        { transientInstalls: 3, ok: 0 },
        `2026-12-0${day}`
      ).state;
    }
    expect(classifyEviction(
      adapter,
      { status: 'failed', http: 503 },
      sevenDayState,
      { transientInstalls: 3, ok: 0 },
      '2026-12-07',
      { gate: 'captcha' }
    ).retire).toBe(false);
    expect(classifyEviction(
      adapter,
      { status: 'failed', http: 503 },
      sevenDayState,
      { transientInstalls: 3, ok: 0 },
      '2026-12-07',
      { status: 'ok' }
    ).retire).toBe(false);
    expect(classifyEviction(
      adapter,
      { status: 'failed', http: 503 },
      sevenDayState,
      { transientInstalls: 3, ok: 0 },
      '2026-12-07'
    )).toMatchObject({ retire: true, speed: 'quorum', reason: 'consecutive daily probe and fleet failures' });
  });

  it('reports immediate retirement for confirmed billing walls and paid-only catalogs while keeping routes with another free offer', async () => {
    const registry = baseRegistry();
    const before = structuredClone(registry);
    expect(registry.adapters.some(a => a.id === 'zro')).toBe(true);
    expect(registry.adapters.some(a => a.id === 'beatapi')).toBe(true);

    const result = await scan(
      registry,
      {},
      { routes: {} },
      '2026-12-03',
      async (_url: string, target: { id: string; model?: string; models?: string[] }) => {
        if (target.id === 'beatapi') {
          const { models } = healthyAdapterCatalog(target);
          return { status: 'ok', http: 200, models, free: [], paid: models };
        }
        return healthyAdapterCatalog(target);
      },
      {
        now: '2026-12-03T15:00:00.000Z',
        probes: {
          // /v1/models still lists zro's old model, while live completion probe confirms HTTP 402 billing wall.
          zro: { status: 'billing_ended', http: 402 }
        }
      }
    );

    expect(result.retirements).toEqual(expect.arrayContaining([
      expect.objectContaining({ route: 'zro', speed: 'immediate', http: 402, reason: 'confirmed billing wall or ended free tier' }),
      expect.objectContaining({ route: 'beatapi', speed: 'immediate', reason: 'configured models became paid' })
    ]));
    expect(registry).toEqual(before);
    // A retirement recommendation does not create a reentry lead on the same sweep.
    expect(result.reentries.some((r: { route: string }) => r.route === 'zro' || r.route === 'beatapi')).toBe(false);

    // When a paid alias sits beside another eligible free offer, the catalog route stays active.
    const mixed = await scan(
      registry,
      {},
      { routes: {} },
      '2026-12-03',
      async (_url: string, target: { id: string; model?: string; models?: string[] }) => {
        if (target.id === 'beatapi') {
          const { models } = healthyAdapterCatalog(target);
          return { status: 'ok', http: 200, models: [...models, 'z-ai/glm-5.4-free'], free: ['z-ai/glm-5.4-free'], paid: models };
        }
        return healthyAdapterCatalog(target);
      }
    );
    expect(mixed.retirements.some(item => item.route === 'beatapi')).toBe(false);
  });

  it('skips catalog paid-price eviction for zeroPriceCheck: none adapters while still enforcing 402, expiry, and disappearance', async () => {
    const registry = baseRegistry();
    const runcrate = registry.adapters.find(a => a.id === 'runcrate')!;
    const [runcrateModel] = healthyAdapterCatalog(runcrate).models;
    expect(registry.openAiMigrations?.runcrate?.zeroPriceCheck).toBe('none');

    // Public /v1/models lists paid list pricing for Runcrate, which uses account-level billingChecks (zeroPriceCheck: "none").
    // Runcrate's DeepSeek offer stays covered by its account entitlement, while models_catalog (openference) and
    // zeroPriceCheck: "none" routes without billingChecks (exaone, cheapllm) retire on paid-only catalogs.
    const [openferenceModel] = healthyAdapterCatalog(registry.adapters.find(a => a.id === 'openference')!).models;
    const [exaoneModel] = healthyAdapterCatalog(registry.adapters.find(a => a.id === 'exaone')!).models;
    const cheapllmModel = 'qwen4-35b-a3b';
    const paidCatalogSweep = await scan(
      registry,
      {},
      { routes: {} },
      '2026-12-04',
      async (_url: string, target: { id: string; model?: string; models?: string[] }) => {
        if (target.id === 'runcrate') {
          return { status: 'ok', http: 200, models: [runcrateModel], free: [], paid: [runcrateModel] };
        }
        if (target.id === 'openference') {
          return { status: 'ok', http: 200, models: [openferenceModel], free: [], paid: [openferenceModel] };
        }
        if (target.id === 'exaone') {
          return { status: 'ok', http: 200, models: [exaoneModel], free: [], paid: [exaoneModel] };
        }
        if (target.id === 'cheapllm') {
          return { status: 'ok', http: 200, models: [cheapllmModel], free: [], paid: [cheapllmModel] };
        }
        return healthyAdapterCatalog(target);
      }
    );

    expect(paidCatalogSweep.retirements.map((r: { route: string }) => r.route).sort()).toEqual(['cheapllm', 'exaone', 'openference']);
    expect(registry.adapters.some(a => a.id === 'runcrate')).toBe(true);
    expect(registry.retired).not.toContain('runcrate');

    // Even on Runcrate, an explicitly paid model NOT covered by its DeepSeek account entitlement is retired,
    // and an explicit is_free: false flag on DeepSeek itself is also retired while list-only pricing is preserved.
    const uncoveredRuncratePaid = await scan(
      registry,
      {},
      { routes: {} },
      '2026-12-04',
      async (_url: string, target: { id: string; model?: string; models?: string[] }) =>
        target.id === 'runcrate'
          ? { status: 'ok', http: 200, models: ['z-ai/glm-5.4'], free: [], paid: ['z-ai/glm-5.4'] }
          : healthyAdapterCatalog(target)
    );
    expect(uncoveredRuncratePaid.retirements.map((r: { route: string }) => r.route)).toEqual(['runcrate']);

    const listPricedProbe = parseCatalogProbe({
      data: [{ id: runcrateModel, pricing: { prompt: '0.00014', completion: '0.00028' } }]
    });
    expect(listPricedProbe).toMatchObject({ paid: [runcrateModel], nonFree: [] });
    const listPricedSweep = await scan(
      registry,
      {},
      { routes: {} },
      '2026-12-04',
      async (_url: string, target: { id: string; model?: string; models?: string[] }) =>
        target.id === 'runcrate' ? listPricedProbe : healthyAdapterCatalog(target)
    );
    expect(listPricedSweep.retirements).toEqual([]);

    const pricingFreeFalseProbe = parseCatalogProbe({
      data: [{ id: runcrateModel, is_free: true, pricing: { free: false } }]
    });
    expect(pricingFreeFalseProbe).toMatchObject({ paid: [runcrateModel], nonFree: [] });
    const pricingFreeFalseSweep = await scan(
      registry,
      {},
      { routes: {} },
      '2026-12-04',
      async (_url: string, target: { id: string; model?: string; models?: string[] }) =>
        target.id === 'runcrate' ? pricingFreeFalseProbe : healthyAdapterCatalog(target)
    );
    expect(pricingFreeFalseSweep.retirements).toEqual([]);

    for (const row of [
      { id: runcrateModel, is_free: false, pricing: { prompt: '0.00014', completion: '0.00028' } },
      { id: runcrateModel, free: false }
    ]) {
      const explicitNonFreeProbe = parseCatalogProbe({ data: [row] });
      expect(explicitNonFreeProbe).toMatchObject({ paid: [runcrateModel], nonFree: [runcrateModel] });
      const explicitNonFreeSweep = await scan(
        registry,
        {},
        { routes: {} },
        '2026-12-04',
        async (_url: string, target: { id: string; model?: string; models?: string[] }) =>
          target.id === 'runcrate' ? explicitNonFreeProbe : healthyAdapterCatalog(target)
      );
      expect(explicitNonFreeSweep.retirements).toEqual([
        expect.objectContaining({ route: 'runcrate', speed: 'immediate', reason: 'configured models became paid' })
      ]);
    }

    // Direct classifyEviction with declarative.zeroPriceCheck: "none" also skips allPaidOrGone,
    // yet still honors confirmed 402 billing walls, expiry, and previously listed model disappearance.
    const declarativeNone = { id: 'anyapi', model: 'nvidia/nemotron-3.5-lightning:free', declarative: { zeroPriceCheck: 'none' } };
    const paidDirect = classifyEviction(
      declarativeNone,
      { status: 'ok', http: 200, models: [declarativeNone.model], free: [], paid: [declarativeNone.model] },
      undefined,
      undefined,
      '2026-12-04'
    );
    expect(paidDirect.retire).toBe(false);
    expect(paidDirect.paid).toEqual([]);

    const billing402 = classifyEviction(
      declarativeNone,
      { status: 'ok', http: 200, models: [declarativeNone.model], free: [], paid: [declarativeNone.model] },
      paidDirect.state,
      undefined,
      '2026-12-04',
      { status: 'billing_ended', http: 402 }
    );
    expect(billing402).toMatchObject({ retire: true, speed: 'immediate', reason: 'confirmed billing wall or ended free tier' });

    const disappeared = classifyEviction(
      declarativeNone,
      { status: 'ok', http: 200, models: [], free: [], paid: [] },
      { ...paidDirect.state, catalogDate: '2026-12-03', models: [declarativeNone.model] },
      undefined,
      '2026-12-04'
    );
    expect(disappeared).toMatchObject({ retire: true, speed: 'immediate', reason: 'previously listed models disappeared' });

    const expired = classifyEviction(
      { ...declarativeNone, expires: '2026-12-03' },
      { status: 'ok', http: 200, models: [declarativeNone.model], free: [], paid: [declarativeNone.model] },
      undefined,
      undefined,
      '2026-12-04'
    );
    expect(expired).toMatchObject({ retire: true, speed: 'immediate', reason: 'expired offer' });
  });

  it('probes known endpoints of retired IDs and emits reentry leads without mutating adapters automatically', async () => {
    const registry = baseRegistry();
    expect(registry.retired).toContain('goedel');
    const snapshot = structuredClone(registry);

    const result = await scan(
      registry,
      {
        'retired-custom': { endpoint: 'https://api.retired-custom.example/v1/models' }
      },
      { routes: {} },
      '2026-12-03',
      async (url: string, target: { id: string; retired?: boolean; model?: string; models?: string[] }) => {
        if (target.retired && target.id === 'goedel') {
          expect(url).toBe('https://api.goedelmachines.com/v1/models');
          return {
            status: 'ok',
            http: 200,
            models: ['deepseek/deepseek-v4.1-flash-free'],
            free: ['deepseek/deepseek-v4.1-flash-free']
          };
        }
        return healthyAdapterCatalog(target);
      }
    );

    expect(registry).toEqual(snapshot);
    expect(result.reentries).toEqual([
      {
        route: 'goedel',
        endpoint: 'https://api.goedelmachines.com/v1/models',
        models: ['deepseek/deepseek-v4.1-flash-free'],
        reason: 'zero-price frontier model reappeared'
      }
    ]);
  });

  it('retires staggered multi-model catalog losses and prefers the last verified live endpoint on re-entry', async () => {
    const poolAdapter = { id: 'opencode', models: ['free-alpha', 'free-beta'] };
    const day1 = classifyEviction(
      poolAdapter,
      { status: 'ok', models: ['free-alpha', 'free-beta'], free: ['free-alpha', 'free-beta'] },
      undefined,
      {},
      '2026-12-01'
    );
    expect(day1.retire).toBe(false);

    // Day 2: free-alpha disappears while free-beta stays free.
    const day2 = classifyEviction(
      poolAdapter,
      { status: 'ok', models: ['free-beta'], free: ['free-beta'] },
      { ...day1.state, catalogDate: '2026-12-01', models: ['free-alpha', 'free-beta'] },
      {},
      '2026-12-02'
    );
    expect(day2.retire).toBe(false);
    expect(day2.missing).toEqual(['free-alpha']);

    // Day 3a: free-beta also disappears -> cumulative loss retires immediately.
    const day3Gone = classifyEviction(
      poolAdapter,
      { status: 'ok', models: ['unrelated-model'], free: [] },
      { ...day2.state, catalogDate: '2026-12-02', models: ['free-beta'] },
      {},
      '2026-12-03'
    );
    expect(day3Gone).toMatchObject({
      retire: true,
      speed: 'immediate',
      reason: 'previously listed models disappeared',
      missing: ['free-alpha', 'free-beta']
    });

    // Day 3b: free-beta turns paid after free-alpha disappeared -> retires as paid.
    const day3Paid = classifyEviction(
      poolAdapter,
      { status: 'ok', models: ['free-beta'], paid: ['free-beta'], free: [] },
      { ...day2.state, catalogDate: '2026-12-02', models: ['free-beta'] },
      {},
      '2026-12-03'
    );
    expect(day3Paid).toMatchObject({
      retire: true,
      speed: 'immediate',
      reason: 'configured models became paid'
    });

    // Live endpoint change before retirement: zai has a static publicModels fallback,
    // so re-entry must probe the migrated live endpoint recorded in sweep history instead.
    const registry = baseRegistry();
    const zai = historicalAdapter('zai');
    delete (zai as unknown as Record<string, unknown>).tier;
    registry.retired = registry.retired?.filter(id => id !== zai.id) ?? [];
    registry.adapters.push(zai);
    registry.modelScores!.push({ family: 'Historical Z.ai', score: 0, aliases: [zai.model!] });
    zai.declarative = {
      ...zai.declarative!,
      baseUrl: 'https://v5.z.ai',
      modelsEndpoint: '/api/paas/v5/models'
    };
    zai.expires = '2099-12-31';
    expect(validateRegistry(registry)).toEqual(registry);
    const liveSweep = await scan(
      registry,
      {},
      { routes: {} },
      '2026-12-03',
      async (_url: string, target: { model?: string; models?: string[] }) => healthyAdapterCatalog(target)
    );
    expect(liveSweep.state.zai.verifiedEndpoint).toBe('https://v5.z.ai/api/paas/v5/models');

    const retireSweep = await scan(
      registry,
      liveSweep.state,
      { routes: {} },
      '2026-12-04',
      async (_url: string, target: { model?: string; models?: string[] }) => healthyAdapterCatalog(target),
      { probes: { zai: { status: 'billing_ended', http: 402 } } }
    );
    expect(retireSweep.retirements).toContainEqual(expect.objectContaining({ route: 'zai', speed: 'immediate' }));
    registry.adapters = registry.adapters.filter(adapter => adapter.id !== 'zai');
    registry.retired = [...(registry.retired ?? []), 'zai'];

    const probedRetiredUrls: string[] = [];
    const reentrySweep = await scan(
      registry,
      retireSweep.state,
      { routes: {} },
      '2026-12-05',
      async (url: string, target: { id: string; retired?: boolean; model?: string; models?: string[] }) => {
        if (target.retired && target.id === 'zai') {
          probedRetiredUrls.push(url);
          return {
            status: 'ok',
            http: 200,
            models: ['glm-5-free'],
            free: ['glm-5-free']
          };
        }
        return healthyAdapterCatalog(target);
      }
    );
    expect(probedRetiredUrls).toEqual(['https://v5.z.ai/api/paas/v5/models']);
    expect(reentrySweep.reentries).toContainEqual({
      route: 'zai',
      endpoint: 'https://v5.z.ai/api/paas/v5/models',
      models: ['glm-5-free'],
      reason: 'zero-price frontier model reappeared'
    });
  });
});

describe('CLI compatibility and structured runner output', () => {
  it('keeps a sweep with an unchanged published gate quiet and reports fresh findings through the CLI', async () => {
    const dir = await makeTempDir();
    const registryPath = join(dir, 'adapters.json');
    const historyPath = join(dir, 'history.json');
    const signalsPath = join(dir, 'signals.json');
    const reportPath = join(dir, 'findings.json');
    const fixturesPath = join(dir, 'fixtures.json');

    const initial = baseRegistry();
    for (const adapter of initial.adapters) {
      if (adapter.expires) adapter.expires = '2099-12-31';
    }
    for (const candidate of initial.candidates ?? []) {
      if (candidate.id !== 'axforge') delete candidate.blockedGate;
    }
    await writeFile(registryPath, `${JSON.stringify(initial, null, 2)}\n`);
    await writeFile(signalsPath, JSON.stringify({ generatedAt: '2026-12-03T00:00:00.000Z', routes: {} }));
    await writeFile(fixturesPath, JSON.stringify({}));

    // 1. Legacy 5-positional invocation (matching .github/workflows/registry-drift.yml + fixture).
    const legacyStdout = execFileSync(
      process.execPath,
      ['--import', 'tsx', 'scripts/registry-drift-check.mjs', registryPath, historyPath, signalsPath, reportPath, fixturesPath],
      { encoding: 'utf8' }
    );
    const legacySummary = JSON.parse(legacyStdout);
    expect(legacySummary).toMatchObject({
      retirements: [],
      probations: [],
      promotions: [],
      reentries: [],
      deferredCaptchaCandidates: [],
      blockedGateCandidates: [expect.objectContaining({ id: 'axforge', blockedGate: expect.objectContaining({ reason: 'card' }) })]
    });
    expect(legacySummary.eligibleCandidates.map((c: { id: string }) => c.id)).toEqual(
      (initial.candidates ?? []).filter(c => c.id !== 'axforge').map(c => c.id)
    );
    // Quiet sweep does not create findings.json so registry-drift.yml exits cleanly.
    await expect(stat(reportPath)).rejects.toMatchObject({ code: 'ENOENT' });

    // 2. Squire flag invocation with inline --probes and --signals JSON.
    const squireStdout = execFileSync(
      process.execPath,
      [
        '--import', 'tsx', 'scripts/registry-drift-check.mjs',
        '--registry', registryPath,
        '--history', historyPath,
        '--report', reportPath,
        '--fixtures', fixturesPath,
        '--date', '2026-12-03',
        '--now', '2026-12-03T18:00:00.000Z',
        '--signals', JSON.stringify({ routes: {} }),
        '--probes', JSON.stringify({
          zro: { http: 402, status: 'billing_ended' },
          inferbase: { gate: 'captcha' },
          kyrune: { gate: 'card', notes: 'Card wall on dashboard.' },
          goedel: { status: 'ok', free: ['deepseek-v4.1-flash-free'] }
        })
      ],
      { encoding: 'utf8' }
    );
    const squireSummary = JSON.parse(squireStdout);
    expect(squireSummary.retirements).toEqual([
      expect.objectContaining({ route: 'zro', speed: 'immediate', http: 402 })
    ]);
    expect(squireSummary.reentries).toEqual([
      expect.objectContaining({ route: 'goedel', models: ['deepseek-v4.1-flash-free'] })
    ]);
    expect(squireSummary.deferredCaptchaCandidates).toEqual([
      expect.objectContaining({ id: 'inferbase', captchaBackoff: expect.objectContaining({ attempts: 1 }) })
    ]);
    expect(squireSummary.blockedGateCandidates).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'kyrune', blockedGate: expect.objectContaining({ reason: 'card' }) })
    ]));

    const updatedRegistry = validateRegistry(JSON.parse(await readFile(registryPath, 'utf8')));
    expect(updatedRegistry.adapters.some(adapter => adapter.id === 'zro')).toBe(true);
    expect(updatedRegistry.candidates?.find(c => c.id === 'kyrune')?.blockedGate).toBeUndefined();
    expect(updatedRegistry.candidates?.find(c => c.id === 'inferbase')?.blockedGate).toBeUndefined();

    const findings = JSON.parse(await readFile(reportPath, 'utf8'));
    expect(findings.retirements).toHaveLength(1);
    expect(findings.reentries).toHaveLength(1);
    expect(findings.findings).toContainEqual(expect.objectContaining({ route: 'kyrune', status: 'blocked_gate' }));
    expect(findings.findings).not.toContainEqual(expect.objectContaining({ route: 'axforge' }));

    // 3. Invalid gate metadata (e.g. checkedAt: "bad-date") is rejected before writing registry or sweep history.
    const savedRegistryBytes = await readFile(registryPath, 'utf8');
    const badHistoryPath = join(dir, 'bad-history.json');
    expect(() => execFileSync(
      process.execPath,
      [
        '--import', 'tsx', 'scripts/registry-drift-check.mjs',
        '--registry', registryPath,
        '--history', badHistoryPath,
        '--fixtures', fixturesPath,
        '--date', '2026-12-04',
        '--probes', JSON.stringify({
          kyrune: { gate: 'card', checkedAt: 'bad-date' }
        })
      ],
      { stdio: 'pipe' }
    )).toThrow();
    expect(await readFile(registryPath, 'utf8')).toBe(savedRegistryBytes);
    await expect(stat(badHistoryPath)).rejects.toMatchObject({ code: 'ENOENT' });
  }, 30_000);

  it('keeps a cleared published gate open across sweeps and reports a newer gate', async () => {
    const dir = await makeTempDir();
    const registryPath = join(dir, 'adapters.json'), historyPath = join(dir, 'history.json');
    const registry = baseRegistry();
    const axforge = registry.candidates!.find(candidate => candidate.id === 'axforge')!;
    expect(axforge.blockedGate?.reason).toBe('card');
    const fixtures = Object.fromEntries(registry.adapters.map(adapter => [adapter.id, healthyAdapterCatalog(adapter, registry)]));
    const originalRegistry = JSON.stringify(registry);
    await writeFile(registryPath, originalRegistry);
    const sweep = (date: string, probes = {}) => JSON.parse(execFileSync(process.execPath, [
      '--import', 'tsx', 'scripts/registry-drift-check.mjs', '--registry', registryPath, '--history', historyPath,
      '--report', join(dir, `${date}.json`), '--date', date, '--fixtures', JSON.stringify(fixtures),
      '--probes', JSON.stringify(probes)
    ], { encoding: 'utf8' }));

    const cleared = sweep('2026-12-05', { axforge: { signupOk: true } });
    expect(cleared.eligibleCandidates).toContainEqual(expect.objectContaining({ id: 'axforge' }));
    const following = sweep('2026-12-06');
    expect(following.eligibleCandidates).toContainEqual(expect.objectContaining({ id: 'axforge' }));
    expect(following.blockedGateCandidates).not.toContainEqual(expect.objectContaining({ id: 'axforge' }));
    expect(await readFile(registryPath, 'utf8')).toBe(originalRegistry);
    await expect(stat(join(dir, '2026-12-06.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    const clearedReport = JSON.parse(await readFile(join(dir, '2026-12-05.json'), 'utf8'));
    expect(clearedReport.findings).toContainEqual(expect.objectContaining({ route: 'axforge', gateClearedAt: '2026-12-05T00:00:00.000Z' }));

    axforge.blockedGate = { reason: 'phone', checkedAt: '2026-12-07' };
    await writeFile(registryPath, JSON.stringify(registry));
    const updated = sweep('2026-12-07');
    expect(updated.blockedGateCandidates).toContainEqual(expect.objectContaining({ id: 'axforge', blockedGate: axforge.blockedGate }));
    const updatedReport = JSON.parse(await readFile(join(dir, '2026-12-07.json'), 'utf8'));
    expect(updatedReport.findings).toContainEqual(expect.objectContaining({ route: 'axforge', blockedGate: axforge.blockedGate }));
    sweep('2026-12-08');
    await expect(stat(join(dir, '2026-12-08.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('reports a published gate correction with the same checkedAt date once', async () => {
    const dir = await makeTempDir();
    const registryPath = join(dir, 'adapters.json'), historyPath = join(dir, 'history.json');
    const registry = baseRegistry();
    const axforge = registry.candidates!.find(candidate => candidate.id === 'axforge')!;
    const oldGate = axforge.blockedGate!;
    const fixtures = Object.fromEntries(registry.adapters.map(adapter => [adapter.id, healthyAdapterCatalog(adapter, registry)]));
    const sweep = (date: string, reportPath: string) => JSON.parse(execFileSync(process.execPath, [
      '--import', 'tsx', 'scripts/registry-drift-check.mjs', '--registry', registryPath, '--history', historyPath,
      '--report', reportPath, '--date', date, '--fixtures', JSON.stringify(fixtures)
    ], { encoding: 'utf8' }));

    await writeFile(registryPath, JSON.stringify(registry));
    const initialReport = join(dir, 'initial.json');
    const initial = sweep('2026-12-05', initialReport);
    expect(initial.blockedGateCandidates).toContainEqual(expect.objectContaining({ id: 'axforge', blockedGate: oldGate }));
    await expect(stat(initialReport)).rejects.toMatchObject({ code: 'ENOENT' });

    const correctedGate = { ...oldGate, reason: 'phone' as const, notes: 'Signup requires phone verification.' };
    axforge.blockedGate = correctedGate;
    await writeFile(registryPath, JSON.stringify(registry));
    const correctedReport = join(dir, 'correction.json');
    sweep('2026-12-06', correctedReport);
    const report = JSON.parse(await readFile(correctedReport, 'utf8'));
    expect(report.findings).toEqual([expect.objectContaining({ route: 'axforge', blockedGate: correctedGate })]);

    const followingReport = join(dir, 'following.json');
    const following = sweep('2026-12-07', followingReport);
    expect(following.blockedGateCandidates).toContainEqual(expect.objectContaining({ id: 'axforge', blockedGate: correctedGate }));
    await expect(stat(followingReport)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps a same-date gate observation until the published gate changes', async () => {
    const dir = await makeTempDir();
    const registryPath = join(dir, 'adapters.json'), historyPath = join(dir, 'history.json');
    const registry = baseRegistry();
    const axforge = registry.candidates!.find(candidate => candidate.id === 'axforge')!;
    const publishedGate = axforge.blockedGate!;
    expect(publishedGate.reason).toBe('card');
    const observedGate = { reason: 'phone', checkedAt: publishedGate.checkedAt };
    const fixtures = Object.fromEntries(registry.adapters.map(adapter => [adapter.id, healthyAdapterCatalog(adapter, registry)]));
    const sweep = (date: string, probes = {}) => JSON.parse(execFileSync(process.execPath, [
      '--import', 'tsx', 'scripts/registry-drift-check.mjs', '--registry', registryPath, '--history', historyPath,
      '--report', join(dir, `${date}.json`), '--date', date, '--fixtures', JSON.stringify(fixtures), '--probes', JSON.stringify(probes)
    ], { encoding: 'utf8' }));
    await writeFile(registryPath, JSON.stringify(registry));

    const first = sweep('2026-12-05', { axforge: { blockedGate: observedGate } });
    expect(first.blockedGateCandidates).toContainEqual(expect.objectContaining({ id: 'axforge', blockedGate: observedGate }));
    const following = sweep('2026-12-06');
    expect(following.blockedGateCandidates).toContainEqual(expect.objectContaining({ id: 'axforge', blockedGate: observedGate }));
    await expect(stat(join(dir, '2026-12-06.json'))).rejects.toMatchObject({ code: 'ENOENT' });

    const correctedGate = { ...publishedGate, notes: 'Card requirement confirmed after another signup check.' };
    axforge.blockedGate = correctedGate;
    await writeFile(registryPath, JSON.stringify(registry));
    const corrected = sweep('2026-12-07');
    expect(corrected.blockedGateCandidates).toContainEqual(expect.objectContaining({ id: 'axforge', blockedGate: correctedGate }));
    const report = JSON.parse(await readFile(join(dir, '2026-12-07.json'), 'utf8'));
    expect(report.findings).toEqual([expect.objectContaining({ route: 'axforge', blockedGate: correctedGate })]);
    sweep('2026-12-08');
    await expect(stat(join(dir, '2026-12-08.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('enforces fresh failure buckets, complete model inventories, strict gate-clear proof, and independent 402 eviction through the CLI', async () => {
    const dir = await makeTempDir();
    const registryPath = join(dir, 'adapters.json');
    const historyPath = join(dir, 'history.json');
    const fixturesPath = join(dir, 'fixtures.json');

    const initial = baseRegistry();
    for (const adapter of initial.adapters) {
      if (adapter.expires) adapter.expires = '2099-12-31';
    }
    const kyrune = initial.candidates!.find(c => c.id === 'kyrune')!;
    kyrune.blockedGate = { reason: 'card', checkedAt: '2026-12-01', notes: 'Requires card upfront.' };
    await writeFile(registryPath, `${JSON.stringify(initial, null, 2)}\n`);

    const runCli = (args: string[]) => JSON.parse(execFileSync(
      process.execPath,
      ['--import', 'tsx', 'scripts/registry-drift-check.mjs', '--registry', registryPath, '--history', historyPath, '--fixtures', fixturesPath, ...args],
      { encoding: 'utf8' }
    ));

    // Seed day 1 with a complete catalog for tokenharbor and a fixed failure bucket on kilo + overlapping signup window on runcrate.
    const fixedBucketSec = Math.floor(Date.parse('2026-12-01T11:00:00.000Z') / 1000);
    const tokenharborModel = initial.adapters.find(a => a.id === 'tokenharbor')!.model!;
    const kilo = healthyAdapterCatalog(initial.adapters.find(a => a.id === 'kilo')!);
    await writeFile(fixturesPath, JSON.stringify({
      tokenharbor: { status: 'ok', http: 200, models: [tokenharborModel], free: [tokenharborModel] },
      kilo,
      runcrate: { status: 'ok', http: 200, models: [initial.adapters.find(a => a.id === 'runcrate')!.model!], free: [] }
    }));

    const day1 = runCli([
      '--date', '2026-12-01',
      '--now', '2026-12-01T23:00:00.000Z',
      '--signals', JSON.stringify({
        generatedAt: '2026-12-01T23:00:00.000Z',
        routes: {
          kilo: { fast: { transientInstalls: 4, transientFail: 25, ok: 0, transientBucket: fixedBucketSec } },
          runcrate: { fast: { signupInstalls: 4, signupFailed: 12, signupOk: 0 } }
        }
      }),
      // Catalog-only ok on card-blocked kyrune must NOT lift its structural gate.
      '--probes', JSON.stringify({ kyrune: { status: 'ok', free: ['kyrune-free'] } })
    ]);
    expect(day1.retirements).toEqual([]);
    expect(day1.blockedGateCandidates.map((c: { id: string }) => c.id)).toContain('kyrune');
    expect((JSON.parse(await readFile(historyPath, 'utf8'))).kyrune.blockedGate.reason).toBe('card');

    // Day 2: kilo replays the SAME transientBucket with a newer generatedAt; runcrate uses an overlapping (<24h) generatedAt window;
    // tokenharbor receives a catalog override with ONLY status: "ok" (models omitted -> incomplete inventory, must NOT retire!).
    const day2 = runCli([
      '--date', '2026-12-02',
      '--now', '2026-12-02T12:00:00.000Z',
      '--signals', JSON.stringify({
        generatedAt: '2026-12-02T12:00:00.000Z',
        routes: {
          kilo: { fast: { transientInstalls: 4, transientFail: 25, ok: 0, transientBucket: fixedBucketSec } },
          runcrate: { fast: { signupInstalls: 4, signupFailed: 12, signupOk: 0 } }
        }
      }),
      '--probes', JSON.stringify({
        tokenharbor: { catalog: { status: 'ok' } },
        kyrune: { status: 'ok' }
      })
    ]);
    expect(day2.retirements).toEqual([]);
    expect(day2.blockedGateCandidates.map((c: { id: string }) => c.id)).toContain('kyrune');

    // Day 3: kilo still replays fixedBucketSec + local 502 probe (must NOT retire);
    // livekit's catalog confirms HTTP 402 billing_ended while its signup probe hits CAPTCHA (MUST retire livekit immediately!);
    // tokenharbor now returns an explicit empty models: [] inventory (MUST retire tokenharbor immediately!).
    await writeFile(fixturesPath, JSON.stringify({
      tokenharbor: { status: 'ok', http: 200, models: [], free: [] },
      livekit: { status: 'billing_ended', http: 402 },
      kilo,
      runcrate: { status: 'ok', http: 200, models: [initial.adapters.find(a => a.id === 'runcrate')!.model!], free: [] }
    }));
    const day3 = runCli([
      '--date', '2026-12-03',
      '--now', '2026-12-03T12:00:00.000Z',
      '--signals', JSON.stringify({
        generatedAt: '2026-12-03T12:00:00.000Z',
        routes: {
          kilo: { fast: { transientInstalls: 4, transientFail: 25, ok: 0, transientBucket: fixedBucketSec } },
          runcrate: { fast: { signupInstalls: 4, signupFailed: 12, signupOk: 0 } }
        }
      }),
      '--probes', JSON.stringify({
        kilo: { status: 'failed', http: 502 },
        runcrate: { status: 'signup_failed' },
        livekit: { gate: 'captcha' },
        // Ambiguous billing+CAPTCHA on the same probe object is still disregarded:
        beatapi: { http: 402, gate: 'captcha' }
      })
    ]);

    const retiredIds = day3.retirements.map((r: { route: string }) => r.route).sort();
    expect(retiredIds).toEqual(['livekit', 'tokenharbor']);
    expect(day3.retirements).toEqual(expect.arrayContaining([
      expect.objectContaining({ route: 'livekit', speed: 'immediate', http: 402, reason: 'confirmed billing wall or ended free tier' }),
      expect.objectContaining({ route: 'tokenharbor', speed: 'immediate', reason: 'previously listed models disappeared' })
    ]));
    const finalRegistry = validateRegistry(JSON.parse(await readFile(registryPath, 'utf8')));
    expect(finalRegistry.adapters.some(a => a.id === 'kilo')).toBe(true);
    expect(finalRegistry.adapters.some(a => a.id === 'runcrate')).toBe(true);
    expect(finalRegistry.adapters.some(a => a.id === 'beatapi')).toBe(true);
    expect((JSON.parse(await readFile(historyPath, 'utf8'))).kyrune.blockedGate.reason).toBe('card');
  }, 30_000);

  it('rejects overlapping windows even when failure buckets advance, and preserves streaks across same-day CLI reruns', async () => {
    const dir = await makeTempDir();
    const overlapRegistryPath = join(dir, 'overlap-adapters.json');
    const overlapHistoryPath = join(dir, 'overlap-history.json');
    const rerunRegistryPath = join(dir, 'rerun-adapters.json');
    const rerunHistoryPath = join(dir, 'rerun-history.json');
    const fixturesPath = join(dir, 'fixtures.json');

    const initial = baseRegistry();
    for (const adapter of initial.adapters) {
      if (adapter.expires) adapter.expires = '2099-12-31';
    }
    await writeFile(overlapRegistryPath, `${JSON.stringify(initial, null, 2)}\n`);
    await writeFile(rerunRegistryPath, `${JSON.stringify(initial, null, 2)}\n`);
    await writeFile(fixturesPath, JSON.stringify({
      kilo: healthyAdapterCatalog(initial.adapters.find(a => a.id === 'kilo')!),
      runcrate: { status: 'ok', http: 200, models: [initial.adapters.find(a => a.id === 'runcrate')!.model!], free: [] }
    }));

    const runCliOn = (regPath: string, histPath: string, args: string[]) => JSON.parse(execFileSync(
      process.execPath,
      ['--import', 'tsx', 'scripts/registry-drift-check.mjs', '--registry', regPath, '--history', histPath, '--fixtures', fixturesPath, ...args],
      { encoding: 'utf8' }
    ));

    // 1. Three overlapping 24h windows with strictly advancing transientBucket timestamps must NOT retire kilo.
    const overlapSchedule = [
      { date: '2026-12-01', generatedAt: '2026-12-01T22:00:00.000Z', bucketIso: '2026-12-01T21:00:00.000Z' },
      { date: '2026-12-02', generatedAt: '2026-12-02T10:00:00.000Z', bucketIso: '2026-12-02T09:00:00.000Z' },
      { date: '2026-12-03', generatedAt: '2026-12-03T10:00:00.000Z', bucketIso: '2026-12-03T09:00:00.000Z' }
    ];
    for (const step of overlapSchedule) {
      const out = runCliOn(overlapRegistryPath, overlapHistoryPath, [
        '--date', step.date,
        '--now', step.generatedAt,
        '--signals', JSON.stringify({
          generatedAt: step.generatedAt,
          routes: {
            kilo: {
              fast: {
                transientInstalls: 3,
                transientFail: 12,
                ok: 0,
                transientBucket: Math.floor(Date.parse(step.bucketIso) / 1000)
              }
            }
          }
        }),
        ...(step.date === '2026-12-03' ? ['--probes', JSON.stringify({ kilo: { status: 'failed', http: 502 } })] : [])
      ]);
      expect(out.retirements).toEqual([]);
    }

    // 2. Replaying the identical snapshot on a same-day rerun preserves day 1's accepted streak (counted once)
    // so non-overlapping fresh quorums on days 2 and 3 + matching local failure retire the route on day 3.
    const day1Signals = JSON.stringify({
      generatedAt: '2026-12-01T12:00:00.000Z',
      routes: {
        kilo: {
          fast: {
            transientInstalls: 4,
            transientFail: 20,
            ok: 0,
            transientBucket: Math.floor(Date.parse('2026-12-01T11:00:00.000Z') / 1000)
          }
        },
        runcrate: { fast: { signupInstalls: 4, signupFailed: 12, signupOk: 0 } }
      }
    });
    const d1First = runCliOn(rerunRegistryPath, rerunHistoryPath, ['--date', '2026-12-01', '--signals', day1Signals]);
    expect(d1First.reports.find((r: { route: string }) => r.route === 'kilo')?.failureDays).toBe(1);
    expect(d1First.reports.find((r: { route: string }) => r.route === 'runcrate')?.signupDays).toBe(1);

    const d1Rerun = runCliOn(rerunRegistryPath, rerunHistoryPath, ['--date', '2026-12-01', '--signals', day1Signals]);
    expect(d1Rerun.reports.find((r: { route: string }) => r.route === 'kilo')?.failureDays).toBe(1);
    expect(d1Rerun.reports.find((r: { route: string }) => r.route === 'runcrate')?.signupDays).toBe(1);

    const day2Signals = JSON.stringify({
      generatedAt: '2026-12-02T12:00:00.000Z',
      routes: {
        kilo: {
          fast: {
            transientInstalls: 4,
            transientFail: 18,
            ok: 0,
            transientBucket: Math.floor(Date.parse('2026-12-02T11:00:00.000Z') / 1000)
          }
        },
        runcrate: { fast: { signupInstalls: 3, signupFailed: 9, signupOk: 0 } }
      }
    });
    const d2First = runCliOn(rerunRegistryPath, rerunHistoryPath, ['--date', '2026-12-02', '--signals', day2Signals]);
    const d2Rerun = runCliOn(rerunRegistryPath, rerunHistoryPath, ['--date', '2026-12-02', '--signals', day2Signals]);
    expect(d2First.reports.find((r: { route: string }) => r.route === 'kilo')?.failureDays).toBe(2);
    expect(d2Rerun.reports.find((r: { route: string }) => r.route === 'kilo')?.failureDays).toBe(2);
    expect(d2Rerun.reports.find((r: { route: string }) => r.route === 'runcrate')?.signupDays).toBe(2);

    const day3Out = runCliOn(rerunRegistryPath, rerunHistoryPath, [
      '--date', '2026-12-03',
      '--signals', JSON.stringify({
        generatedAt: '2026-12-03T12:00:00.000Z',
        routes: {
          kilo: {
            fast: {
              transientInstalls: 5,
              transientFail: 22,
              ok: 0,
              transientBucket: Math.floor(Date.parse('2026-12-03T11:00:00.000Z') / 1000)
            }
          },
          runcrate: { fast: { signupInstalls: 4, signupFailed: 11, signupOk: 0 } }
        }
      }),
      '--probes', JSON.stringify({
        kilo: { status: 'failed', http: 502 },
        runcrate: { status: 'signup_failed' }
      })
    ]);
    expect(day3Out.retirements.map((r: { route: string }) => r.route).sort()).toEqual(['kilo', 'runcrate']);
  }, 30_000);

  it('preserves a cleared zero failure streak when a same-day CLI rerun omits fleet input', async () => {
    const dir = await makeTempDir();
    const recoveryRegistryPath = join(dir, 'recovery-adapters.json');
    const recoveryHistoryPath = join(dir, 'recovery-history.json');
    const fixturesPath = join(dir, 'fixtures.json');

    const initial = baseRegistry();
    for (const adapter of initial.adapters) {
      if (adapter.expires) adapter.expires = '2099-12-31';
    }
    await writeFile(recoveryRegistryPath, `${JSON.stringify(initial, null, 2)}\n`);
    await writeFile(fixturesPath, JSON.stringify({
      beatapi: { status: 'failed', http: 503 }
    }));

    const runCliOn = (args: string[]) => JSON.parse(execFileSync(
      process.execPath,
      ['--import', 'tsx', 'scripts/registry-drift-check.mjs', '--registry', recoveryRegistryPath, '--history', recoveryHistoryPath, '--fixtures', fixturesPath, ...args],
      { encoding: 'utf8' }
    ));

    for (let day = 1; day <= 7; day++) {
      const date = `2026-12-0${day}`;
      const sweep = runCliOn([
        '--date', date,
        '--signals', JSON.stringify({
          generatedAt: `${date}T12:00:00.000Z`,
          routes: {
            beatapi: {
              fast: {
                transientInstalls: 4,
                transientFail: 20,
                ok: 0,
                transientBucket: Math.floor(Date.parse(`${date}T11:00:00.000Z`) / 1000)
              }
            }
          }
        }),
        ...(day === 7 ? ['--probes', JSON.stringify({ beatapi: { gate: 'captcha' } })] : [])
      ]);
      expect(sweep.retirements).toEqual([]);
      expect(sweep.reports.find((r: { route: string }) => r.route === 'beatapi')?.deadDays).toBe(day);
    }

    const day8Healthy = runCliOn([
      '--date', '2026-12-08',
      '--signals', JSON.stringify({
        generatedAt: '2026-12-08T12:00:00.000Z',
        routes: {
          beatapi: {
            fast: { transientInstalls: 0, transientFail: 0, ok: 50 }
          }
        }
      })
    ]);
    expect(day8Healthy.retirements).toEqual([]);
    expect(day8Healthy.reports.find((r: { route: string }) => r.route === 'beatapi')).toMatchObject({
      deadDays: 0,
      failureDays: 0
    });

    const day8OmittedFleetRerun = runCliOn([
      '--date', '2026-12-08'
    ]);
    expect(day8OmittedFleetRerun.retirements).toEqual([]);
    expect(day8OmittedFleetRerun.reports.find((r: { route: string }) => r.route === 'beatapi')).toMatchObject({
      deadDays: 0,
      failureDays: 0
    });
    expect(validateRegistry(JSON.parse(await readFile(recoveryRegistryPath, 'utf8'))).adapters.some(a => a.id === 'beatapi')).toBe(true);
  }, 30_000);
});
