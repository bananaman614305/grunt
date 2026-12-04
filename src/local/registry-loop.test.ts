import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CAPTCHA_BACKOFF_SCHEDULE_MS,
  classifyEviction,
  nextCaptchaBackoffMs,
  scan,
  screenCandidate
} from '../../scripts/registry-drift-check.mjs';
import { TIER_TOTALS, bundledRegistry, publishedRegistry, validateRegistry } from '../registry.js';
import type { Registry } from '../registry.js';

const DAY_MS = 24 * 3_600_000;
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
  return structuredClone(publishedRegistry(bundledRegistry, Date.parse('2026-12-03T00:00:00.000Z')));
}

function healthyAdapterCatalog(target: { model?: string; models?: string[] }) {
  const models = target.models ?? (target.model ? [target.model] : []);
  return { status: 'ok', http: 200, models, free: [] };
}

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
      mutatedCandidate: false,
      captchaBackoff: {
        attempts: 1,
        lastSeenAt: '2026-12-03T00:00:00.000Z',
        nextRetryAt: '2026-12-04T00:00:00.000Z'
      }
    });
    expect(hit1.blockedGate).toBeUndefined();

    // Still inside the 24h cooldown window: remains deferred.
    const duringCooldown = screenCandidate(candidate, { captchaBackoff: hit1.captchaBackoff }, undefined, t0 + 12 * 3_600_000);
    expect(duringCooldown.eligible).toBe(false);
    expect(duringCooldown.status).toBe('deferred_captcha');

    // Cooldown expired at +24h: candidate becomes eligible again while retaining attempt count.
    const t1 = t0 + DAY_MS;
    const afterFirstCooldown = screenCandidate(candidate, { captchaBackoff: hit1.captchaBackoff }, undefined, t1);
    expect(afterFirstCooldown.eligible).toBe(true);
    expect(afterFirstCooldown.status).toBe('eligible');
    expect(afterFirstCooldown.captchaBackoff?.attempts).toBe(1);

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
    expect(cleared).toEqual({ id: 'captcha-cand', eligible: true, status: 'eligible', mutatedCandidate: false });
  });

  it('parks structural card and phone gates on candidates while keeping transient CAPTCHA purely in sweep state', async () => {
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

    expect(firstSweep.changed).toBe(true);
    expect(validateRegistry(registry)).toEqual(registry);
    expect(registry.candidates.find(c => c.id === 'card-cand')?.blockedGate).toEqual({
      reason: 'card',
      checkedAt: '2026-12-03T10:00:00.000Z',
      notes: 'Stripe card required before API key creation.'
    });
    expect(registry.candidates.find(c => c.id === 'captcha-cand')?.blockedGate).toBeUndefined();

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
    expect(secondSweep.changed).toBe(false);
    expect(probedIds).not.toContain('card-cand');
    expect(probedIds).not.toContain('phone-cand');
    expect(secondSweep.blockedGateCandidates.map((c: { id: string }) => c.id)).toEqual(['card-cand', 'phone-cand']);
    expect(secondSweep.deferredCaptchaCandidates).toEqual([]);
    expect(secondSweep.eligibleCandidates.map((c: { id: string }) => c.id)).toEqual(['captcha-cand', 'open-cand']);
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
  });

  it('immediately evicts confirmed HTTP 402 / billing_ended and paid catalog transitions while preserving 0.8 / 0.2 tier weights', async () => {
    const registry = baseRegistry();
    expect(registry.adapters.some(a => a.id === 'zro' && a.tier === 'stable')).toBe(true);
    expect(registry.adapters.some(a => a.id === 'beatapi' && a.tier === 'experimental')).toBe(true);

    const result = await scan(
      registry,
      {},
      { routes: {} },
      '2026-12-03',
      async (_url: string, target: { id: string; model?: string; models?: string[] }) => {
        if (target.id === 'beatapi') {
          return { status: 'ok', http: 200, models: [target.model!], free: [], paid: [target.model!] };
        }
        const listed = target.models ?? (target.model ? [target.model] : []);
        return { status: 'ok', http: 200, models: listed, free: [] };
      },
      {
        now: '2026-12-03T15:00:00.000Z',
        probes: {
          // /v1/models still lists zro's old model, while live completion probe confirms HTTP 402 billing wall.
          zro: { status: 'billing_ended', http: 402 }
        }
      }
    );

    expect(result.changed).toBe(true);
    expect(result.retirements).toEqual(expect.arrayContaining([
      expect.objectContaining({ route: 'zro', tier: 'stable', speed: 'immediate', http: 402, reason: 'confirmed billing wall or ended free tier' }),
      expect.objectContaining({ route: 'beatapi', tier: 'experimental', speed: 'immediate', reason: 'configured models became paid' })
    ]));
    expect(registry.adapters.some(a => a.id === 'zro' || a.id === 'beatapi')).toBe(false);
    expect(registry.retired).toEqual(expect.arrayContaining(['zro', 'beatapi']));

    const stableSum = registry.adapters.filter(a => a.tier === 'stable').reduce((sum, a) => sum + a.weight, 0);
    const experimentalSum = registry.adapters.filter(a => a.tier === 'experimental').reduce((sum, a) => sum + a.weight, 0);
    expect(stableSum).toBeCloseTo(TIER_TOTALS.stable, 12);
    expect(experimentalSum).toBeCloseTo(TIER_TOTALS.experimental, 12);
    expect(validateRegistry(registry)).toEqual(registry);
    // Adapters retired in this same sweep are not reported as re-entries.
    expect(result.reentries.some((r: { route: string }) => r.route === 'zro' || r.route === 'beatapi')).toBe(false);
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

    expect(result.changed).toBe(false);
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
});

describe('CLI compatibility and structured runner output', () => {
  it('supports both legacy positional arguments and Squire --probes / --signals flags', async () => {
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
      changed: false,
      retirements: [],
      probations: [],
      promotions: [],
      reentries: [],
      deferredCaptchaCandidates: [],
      blockedGateCandidates: []
    });
    expect(legacySummary.eligibleCandidates.map((c: { id: string }) => c.id)).toEqual(
      (initial.candidates ?? []).map(c => c.id)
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
    expect(squireSummary.changed).toBe(true);
    expect(squireSummary.retirements).toEqual([
      expect.objectContaining({ route: 'zro', speed: 'immediate', http: 402 })
    ]);
    expect(squireSummary.reentries).toEqual([
      expect.objectContaining({ route: 'goedel', models: ['deepseek-v4.1-flash-free'] })
    ]);
    expect(squireSummary.deferredCaptchaCandidates).toEqual([
      expect.objectContaining({ id: 'inferbase', captchaBackoff: expect.objectContaining({ attempts: 1 }) })
    ]);
    expect(squireSummary.blockedGateCandidates).toEqual([
      expect.objectContaining({ id: 'kyrune', blockedGate: expect.objectContaining({ reason: 'card' }) })
    ]);

    const updatedRegistry = validateRegistry(JSON.parse(await readFile(registryPath, 'utf8')));
    expect(updatedRegistry.retired).toContain('zro');
    expect(updatedRegistry.candidates?.find(c => c.id === 'kyrune')?.blockedGate?.reason).toBe('card');
    expect(updatedRegistry.candidates?.find(c => c.id === 'inferbase')?.blockedGate).toBeUndefined();

    const findings = JSON.parse(await readFile(reportPath, 'utf8'));
    expect(findings.retirements).toHaveLength(1);
    expect(findings.reentries).toHaveLength(1);
  });
});
