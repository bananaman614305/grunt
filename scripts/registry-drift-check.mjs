import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createPublicHttpsFetcher, hasNonZeroMonetaryField, isCatalogOfferZeroPrice } from '../src/local/declarative-api.ts';
import { readBoundedJson } from '../src/local/http-transport.ts';
import { passedInstalledQualification } from './qualify-tool-route.mjs';
import { adapterErrors, bundledModels, candidateErrors, publishedV5Registry, qualificationFingerprint, TIER_TOTALS, validateRegistry } from '../src/registry.ts';

const publicFetch = createPublicHttpsFetcher({});
const DAY = 86_400_000;
const DAY_PATTERN = /^\d{4}-\d\d-\d\d$/;
const DISALLOWED_TRANSPORT = /browser[- ]web[- ]chat|desktop[- ]ide[- ]scrap/i;
const observedSnapshotDate = new WeakMap();

// Transient CAPTCHA cooldowns: 24h on attempt 1, 72h on attempt 2, capped at 7d on attempt 3+.
export const CAPTCHA_BACKOFF_SCHEDULE_MS = [24 * 3_600_000, 72 * 3_600_000, 7 * 24 * 3_600_000];

const publicModels = {
  opencode: 'https://opencode.ai/zen/v1/models', kilo: 'https://ai-gateway.kilo.ai/api/v1/models',
  'mistral-vibe': 'https://api.mistral.ai/v1/models', livekit: 'https://agent-gateway.livekit.cloud/v1/models',
  pollinations: 'https://gen.pollinations.ai/v1/models', beatapi: 'https://api.beatapi.io/v1/models',
  hermes: 'https://inference-api.nousresearch.com/v1/models',
  nous: 'https://inference-api.nousresearch.com/v1/models', numes: 'https://api.numes.ai/api/v1/models',
  inferbase: 'https://api.inferbase.ai/v1/models', tokenrouter: 'https://api.tokenrouter.com/v1/models',
  kyrune: 'https://kyrune.com/api/v1/models', axforge: 'https://api.axforge.ai/v1/models',
  zro: 'https://zro.moonmath.ai/v1/models', tokenharbor: 'https://tokenharbor.ai/v1/models',
  gemini: 'https://generativelanguage.googleapis.com/v1beta/openai/models',
  zai: 'https://api.z.ai/api/paas/v4/models'
};

function parseTimestampMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.getTime();
  if (typeof value === 'string') {
    const parsed = DAY_PATTERN.test(value) ? Date.parse(`${value}T00:00:00.000Z`) : Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return NaN;
}

function toTimestampMs(now = Date.now()) {
  const parsed = parseTimestampMs(now);
  return Number.isFinite(parsed) ? parsed : Date.now();
}

function normalizeBucketMs(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return NaN;
  return value > 1e11 ? value : value * 1000;
}

function assertValidBlockedGate(blockedGate) {
  const errors = candidateErrors({
    id: 'gate-check',
    signup: 'https://example.com/signup',
    hints: 'Sign up.',
    blockedGate
  });
  if (errors.length) {
    throw new Error(`Invalid candidate blockedGate (${errors.map(e => `${e.field}: ${e.rule}`).join('; ')})`);
  }
}

function isCaptchaProbe(probe) {
  if (!probe || typeof probe !== 'object') return false;
  return Boolean(
    probe.gate === 'captcha'
    || probe.status === 'captcha'
    || probe.captcha === true
    || probe.reason === 'captcha'
    || (Array.isArray(probe.gates) && probe.gates.includes('captcha'))
  );
}

function structuralGateReason(probe) {
  if (!probe || typeof probe !== 'object') return undefined;
  if (probe.blockedGate?.reason === 'captcha') {
    throw new Error('captcha is a transient gate and must never be stored in blockedGate');
  }
  // Ambiguous responses that report both a structural wall and a CAPTCHA are treated as transient.
  if (isCaptchaProbe(probe)) return undefined;
  const gateFromList = Array.isArray(probe.gates)
    ? probe.gates.find(item => item === 'card' || item === 'phone')
    : undefined;
  const raw = probe.blockedGate?.reason
    ?? probe.gate
    ?? gateFromList
    ?? (probe.cardRequired === true || probe.status === 'card_required' ? 'card'
      : probe.phoneRequired === true || probe.status === 'phone_required' ? 'phone'
      : undefined);
  return raw === 'card' || raw === 'phone' ? raw : undefined;
}

function isGateClearedProbe(probe) {
  if (!probe || typeof probe !== 'object') return false;
  if (isCaptchaProbe(probe) || structuralGateReason(probe)) return false;
  // Clear structural gates only on explicit signup/qualification success or an explicit gate-clear verdict.
  return Boolean(
    probe.signupOk === true
    || probe.qualified === true
    || probe.gate === 'none'
    || probe.gate === 'clear'
    || probe.gateCleared === true
    || probe.blockedGate === null
    || probe.status === 'signup_ok'
    || probe.status === 'qualified'
  );
}

function hasCompleteCatalog(catalogProbe) {
  if (!catalogProbe || typeof catalogProbe !== 'object' || catalogProbe.status !== 'ok') return false;
  if (
    catalogProbe.incomplete === true
    || catalogProbe.complete === false
    || catalogProbe.has_more
    || catalogProbe.next
    || catalogProbe.nextPageToken
    || catalogProbe.next_page_token
  ) {
    return false;
  }
  return Array.isArray(catalogProbe.models)
    && catalogProbe.models.every(id => typeof id === 'string' && id.length > 0);
}

function confirmsBillingEnded(probeResult) {
  if (!probeResult || typeof probeResult !== 'object') return false;
  // Disregard ambiguous billing evidence attached to a CAPTCHA response itself.
  if (isCaptchaProbe(probeResult)) return false;
  return Boolean(
    probeResult.http === 402
    || probeResult.status === 'billing_ended'
    || probeResult.billingEnded === true
  );
}

function isCatalogOfferPaid(row) {
  if (!row || typeof row !== 'object') return false;
  if (row.is_free === false || row.free === false || row.pricing?.free === false) return true;
  const pricing = row.pricing && typeof row.pricing === 'object' && !Array.isArray(row.pricing) ? row.pricing : undefined;
  const cleaned = pricing?.free === true
    ? { ...row, pricing: Object.fromEntries(Object.entries(pricing).filter(([key]) => key !== 'free')) }
    : row;
  return hasNonZeroMonetaryField(cleaned);
}

function evaluateFleetFreshness(rawFast, rawGeneratedAt, prior, hasPriorStreak, date, requireGeneratedAt) {
  const none = {
    fast: undefined,
    fleetGeneratedAt: undefined,
    allowFailure: false,
    allowSignup: false,
    allowTool: false,
    transientBucketMs: undefined,
    signupBucketMs: undefined,
    toolBucketMs: undefined
  };
  if (!rawFast || typeof rawFast !== 'object') return none;

  const generatedAt = rawGeneratedAt ?? rawFast.generatedAt ?? rawFast.observedAt;
  const dayStartMs = Date.parse(`${date}T00:00:00.000Z`);
  const dayEndMs = dayStartMs + DAY - 1;
  const priorGeneratedMs = typeof prior?.fleetGeneratedAt === 'string' ? parseTimestampMs(prior.fleetGeneratedAt) : NaN;
  const priorWindowEndMs = Number.isFinite(prior?.fleetWindowEndMs) ? prior.fleetWindowEndMs : priorGeneratedMs;

  let generatedMs = NaN;
  if (generatedAt !== undefined) {
    if (typeof generatedAt !== 'string') return none;
    generatedMs = parseTimestampMs(generatedAt);
    if (!Number.isFinite(generatedMs)) return none;
    if (Number.isFinite(dayStartMs) && (generatedMs < dayStartMs || generatedMs > dayEndMs + 5_000)) {
      return none;
    }
    if (Number.isFinite(priorWindowEndMs) && generatedMs <= priorWindowEndMs) {
      return none;
    }
  } else {
    if (requireGeneratedAt) return none;
    if (!hasPriorStreak) {
      observedSnapshotDate.set(rawFast, date);
    } else {
      const firstSeenDate = observedSnapshotDate.get(rawFast);
      if (firstSeenDate !== undefined && firstSeenDate !== date) return none;
      observedSnapshotDate.set(rawFast, date);
    }
  }

  // Aggregate 24h counts can carry failing installs across overlapping windows even when
  // the latest failure timestamp advances, so every aggregate fault class requires a
  // strictly non-overlapping 24h window relative to the previous counted window.
  const nonOverlappingWindow = !Number.isFinite(generatedMs) || !Number.isFinite(priorWindowEndMs)
    || generatedMs - priorWindowEndMs >= DAY;
  if (!nonOverlappingWindow) {
    return none;
  }

  const windowStartMs = Number.isFinite(generatedMs)
    ? generatedMs - DAY
    : Number.isFinite(dayStartMs) ? dayStartMs - DAY : -Infinity;
  const windowEndMs = Number.isFinite(generatedMs)
    ? generatedMs + 5_000
    : Number.isFinite(dayEndMs) ? dayEndMs + 5_000 : Infinity;

  const freshClassEvidence = (bucketField, priorBucketField) => {
    if (Object.hasOwn(rawFast, bucketField) && rawFast[bucketField] !== undefined) {
      const bucketMs = normalizeBucketMs(rawFast[bucketField]);
      if (!Number.isFinite(bucketMs)) return { ok: false, bucketMs: undefined };
      const priorBucketMs = normalizeBucketMs(prior?.[priorBucketField]);
      if (Number.isFinite(priorBucketMs) && bucketMs <= priorBucketMs) {
        return { ok: false, bucketMs: undefined };
      }
      if (Number.isFinite(priorWindowEndMs) && bucketMs <= priorWindowEndMs) {
        return { ok: false, bucketMs: undefined };
      }
      if (bucketMs < windowStartMs || bucketMs > windowEndMs) {
        return { ok: false, bucketMs: undefined };
      }
      return { ok: true, bucketMs };
    }
    return { ok: true, bucketMs: undefined };
  };

  const failureCheck = freshClassEvidence('transientBucket', 'transientBucketMs');
  const signupCheck = freshClassEvidence('signupBucket', 'signupBucketMs');
  const toolCheck = freshClassEvidence('toolBucket', 'toolBucketMs');

  return {
    fast: rawFast,
    fleetGeneratedAt: typeof generatedAt === 'string' ? generatedAt : undefined,
    allowFailure: failureCheck.ok,
    allowSignup: signupCheck.ok,
    allowTool: toolCheck.ok,
    transientBucketMs: failureCheck.bucketMs,
    signupBucketMs: signupCheck.bucketMs,
    toolBucketMs: toolCheck.bucketMs
  };
}

export function nextCaptchaBackoffMs(attempts) {
  const count = Math.max(1, Math.trunc(Number(attempts) || 1));
  return CAPTCHA_BACKOFF_SCHEDULE_MS[Math.min(count - 1, CAPTCHA_BACKOFF_SCHEDULE_MS.length - 1)];
}

export function screenCandidate(candidate, previous = undefined, liveProbe = undefined, now = Date.now()) {
  if (candidate?.blockedGate !== undefined) {
    assertValidBlockedGate(candidate.blockedGate);
  }
  if (liveProbe?.blockedGate?.reason === 'captcha') {
    throw new Error('captcha is a transient gate and must never be stored in blockedGate');
  }
  if (DISALLOWED_TRANSPORT.test([candidate?.install, candidate?.notes].join(' '))) {
    return { id: candidate.id, eligible: false, status: 'excluded_transport', mutatedCandidate: false };
  }

  const nowMs = toTimestampMs(now);
  const nowIso = new Date(nowMs).toISOString();

  // Verified signup/qualification or explicit gate-clear lifts an existing structural gate or active CAPTCHA cooldown.
  if (isGateClearedProbe(liveProbe)) {
    const hadGate = Boolean(candidate?.blockedGate);
    return {
      id: candidate.id,
      eligible: true,
      status: 'eligible',
      ...(hadGate ? { clearedBlockedGate: true } : {}),
      mutatedCandidate: hadGate
    };
  }

  const captchaObserved = isCaptchaProbe(liveProbe);
  const structuralWall = captchaObserved ? undefined : structuralGateReason(liveProbe);

  if (candidate?.blockedGate) {
    if (structuralWall && structuralWall !== candidate.blockedGate.reason) {
      const updatedGate = liveProbe?.blockedGate && typeof liveProbe.blockedGate === 'object'
        ? { ...liveProbe.blockedGate, reason: structuralWall }
        : {
            reason: structuralWall,
            checkedAt: liveProbe?.checkedAt !== undefined ? liveProbe.checkedAt : nowIso,
            ...(liveProbe?.notes !== undefined ? { notes: liveProbe.notes } : {})
          };
      assertValidBlockedGate(updatedGate);
      return {
        id: candidate.id,
        eligible: false,
        status: 'blocked_gate',
        reason: structuralWall,
        blockedGate: updatedGate,
        mutatedCandidate: true
      };
    }
    return {
      id: candidate.id,
      eligible: false,
      status: 'blocked_gate',
      reason: candidate.blockedGate.reason,
      blockedGate: candidate.blockedGate,
      mutatedCandidate: false
    };
  }

  const savedBackoff = previous?.captchaBackoff;
  const retryMs = typeof savedBackoff?.nextRetryAt === 'string' ? Date.parse(savedBackoff.nextRetryAt) : NaN;
  const inActiveCooldown = Number.isFinite(retryMs) && nowMs < retryMs;

  if (captchaObserved) {
    const probeStamp = liveProbe?.lastSeenAt ?? liveProbe?.observedAt ?? liveProbe?.checkedAt;
    if (probeStamp !== undefined) {
      assertValidBlockedGate({ reason: 'card', checkedAt: probeStamp });
    }
    // Replaying or re-observing CAPTCHA during an active cooldown preserves the existing retry window.
    if (inActiveCooldown) {
      return {
        id: candidate.id,
        eligible: false,
        status: 'deferred_captcha',
        captchaBackoff: savedBackoff,
        mutatedCandidate: false
      };
    }
    const probeStampMs = probeStamp !== undefined ? parseTimestampMs(probeStamp) : NaN;
    const lastSeenMs = typeof savedBackoff?.lastSeenAt === 'string' ? parseTimestampMs(savedBackoff.lastSeenAt) : NaN;
    if (Number.isFinite(probeStampMs) && Number.isFinite(lastSeenMs) && probeStampMs <= lastSeenMs) {
      return {
        id: candidate.id,
        eligible: true,
        status: 'eligible',
        captchaBackoff: savedBackoff,
        mutatedCandidate: false
      };
    }
    const attempts = (savedBackoff?.attempts ?? 0) + 1;
    const backoffMs = nextCaptchaBackoffMs(attempts);
    const seenIso = Number.isFinite(probeStampMs) ? new Date(probeStampMs).toISOString() : nowIso;
    const captchaBackoff = {
      attempts,
      nextRetryAt: new Date(nowMs + backoffMs).toISOString(),
      lastSeenAt: seenIso
    };
    return {
      id: candidate.id,
      eligible: false,
      status: 'deferred_captcha',
      captchaBackoff,
      mutatedCandidate: false
    };
  }

  if (structuralWall) {
    const blockedGate = liveProbe?.blockedGate && typeof liveProbe.blockedGate === 'object'
      ? { ...liveProbe.blockedGate, reason: structuralWall }
      : {
          reason: structuralWall,
          checkedAt: liveProbe?.checkedAt !== undefined ? liveProbe.checkedAt : nowIso,
          ...(liveProbe?.notes !== undefined ? { notes: liveProbe.notes } : {})
        };
    assertValidBlockedGate(blockedGate);
    return {
      id: candidate.id,
      eligible: false,
      status: 'blocked_gate',
      reason: structuralWall,
      blockedGate,
      mutatedCandidate: true
    };
  }

  if (savedBackoff && Number.isFinite(retryMs)) {
    if (inActiveCooldown) {
      return {
        id: candidate.id,
        eligible: false,
        status: 'deferred_captcha',
        captchaBackoff: savedBackoff,
        mutatedCandidate: false
      };
    }
    return {
      id: candidate.id,
      eligible: true,
      status: 'eligible',
      captchaBackoff: savedBackoff,
      mutatedCandidate: false
    };
  }

  return { id: candidate.id, eligible: true, status: 'eligible', mutatedCandidate: false };
}

function zeroPriceCheckMode(registry, adapter) {
  const id = typeof adapter === 'string' ? adapter : adapter?.id;
  const api = (typeof adapter === 'object' && adapter ? adapter.declarative : undefined)
    ?? registry?.openAiMigrations?.[id]
    ?? registry?.declarativeMigrations?.[id];
  return api?.zeroPriceCheck;
}

export function endpoint(registry, adapter) {
  const id = typeof adapter === 'string' ? adapter : adapter.id;
  const api = (typeof adapter === 'object' && adapter ? adapter.declarative : undefined)
    ?? registry.openAiMigrations?.[id]
    ?? registry.declarativeMigrations?.[id];
  const path = api?.modelsEndpoint ?? api?.compatibleApi?.catalogAvailabilityPath;
  if (api?.baseUrl && path && !path.includes('{')) return new URL(path, api.baseUrl).href;
  return publicModels[id];
}

function retiredEndpoint(registry, id, previous, liveProbe) {
  if (typeof liveProbe?.endpoint === 'string') return liveProbe.endpoint;
  // Prefer the last verified endpoint recorded while the adapter was live over static defaults.
  if (typeof previous?.verifiedEndpoint === 'string') return previous.verifiedEndpoint;
  const verifiedEvidence = Array.isArray(previous?.evidence)
    ? [...previous.evidence].reverse().find(entry => entry?.status === 'ok' && typeof entry?.endpoint === 'string')
    : undefined;
  if (verifiedEvidence) return verifiedEvidence.endpoint;
  if (typeof previous?.endpoint === 'string') return previous.endpoint;
  const priorEvidence = Array.isArray(previous?.evidence)
    ? [...previous.evidence].reverse().find(entry => typeof entry?.endpoint === 'string')
    : undefined;
  if (priorEvidence) return priorEvidence.endpoint;
  const known = endpoint(registry, { id });
  if (known) return known;
  const migration = registry.openAiMigrations?.[id] ?? registry.declarativeMigrations?.[id];
  if (migration?.baseUrl) return new URL('/v1/models', migration.baseUrl).href;
  return undefined;
}

export function frontierOffer(row) {
  if (!bundledModels.some(family => family.aliases.includes(row.id))) return false;
  const chat = Array.isArray(row.endpoint_capabilities) && row.endpoint_capabilities.includes('chat_completions') || row.capabilities?.tool_calling === true
    || ['text-generation', 'conversational'].includes(row.pipeline_tag)
    || Array.isArray(row.architecture?.output_modalities) && row.architecture.output_modalities.includes('text')
      && Array.isArray(row.supported_parameters) && row.supported_parameters.includes('tools');
  return Boolean(chat && isCatalogOfferZeroPrice(row, undefined, Date.now(), true));
}

async function probe(url) {
  if (!url) return { status: 'unsupported catalog' };
  try {
    const signal = AbortSignal.timeout(8000);
    const response = await publicFetch(url, { redirect: 'error', signal, headers: { Accept: 'application/json' } });
    if (!response.ok) {
      await response.body?.cancel();
      // Google's documented model list requires a bearer key. Its anonymous response can be 404.
      if (url === publicModels.gemini && response.status === 404) return { status: 'auth-gated', http: response.status };
      if (response.status === 402) return { status: 'billing_ended', http: 402 };
      return { status: response.status >= 500 ? 'failed' : [401, 403].includes(response.status) ? 'auth-gated' : response.status === 404 ? 'unsupported catalog' : 'unavailable', http: response.status };
    }
    let body;
    try { body = await readBoundedJson(response, signal, 2 * 1024 * 1024); } catch { return { status: 'incomplete catalog' }; }
    if (!Array.isArray(body.data) || !body.data.every(m => typeof m?.id === 'string') || body.incomplete === true || body.complete === false || body.has_more || body.next || body.next_page_token || body.nextPageToken) return { status: 'incomplete catalog' };
    const expired = body.data.filter(m => m.expiration_date && Date.parse(m.expiration_date) <= Date.now()).map(m => m.id);
    const models = body.data.map(m => m.id);
    const free = body.data.filter(frontierOffer).map(m => m.id);
    const paid = body.data.filter(isCatalogOfferPaid).map(m => m.id);
    return { status: 'ok', http: response.status, models, free, paid, expired };
  } catch (error) { return { status: error.code === 'refused' ? 'unavailable' : 'failed' }; }
}

export function classifyEviction(adapterOrInput, probeArg = {}, previousArg = undefined, fastArg = undefined, dateArg = undefined, liveProbeArg = undefined, optionsArg = {}) {
  const bag = adapterOrInput && typeof adapterOrInput === 'object' && 'adapter' in adapterOrInput && adapterOrInput.adapter
    ? adapterOrInput
    : {
        adapter: adapterOrInput,
        probe: probeArg,
        previous: previousArg,
        fast: fastArg,
        date: dateArg,
        liveProbe: liveProbeArg,
        fleetGeneratedAt: optionsArg?.fleetGeneratedAt,
        requireGeneratedAt: optionsArg?.requireGeneratedAt,
        zeroPriceCheck: optionsArg?.zeroPriceCheck
      };
  const adapter = bag.adapter;
  const catalogProbe = bag.probe ?? {};
  const previous = bag.previous;
  const date = bag.date ?? new Date().toISOString().slice(0, 10);
  const liveProbe = bag.liveProbe;

  const yesterday = new Date(Date.parse(date) - DAY).toISOString().slice(0, 10);
  // Older cache entries held streak totals without their dated observations.
  const dated = previous?.date && (previous?.evidence?.length || previous?.signupDays !== undefined || previous?.failureDays !== undefined)
    ? previous
    : previous?.evidence?.length ? previous : undefined;
  const isSameDayRerun = Boolean(dated && dated.date === date);
  const prior = isSameDayRerun ? dated.prior ?? {} : dated?.date === yesterday ? dated : {};
  // On a same-day rerun, compare against watermarks from before today so replaying today's
  // accepted snapshot preserves the accepted streak and counts today at most once.
  const watermarkSource = isSameDayRerun ? prior : dated ?? previous ?? {};
  const sourceGeneratedMs = typeof watermarkSource.fleetGeneratedAt === 'string'
    ? parseTimestampMs(watermarkSource.fleetGeneratedAt)
    : NaN;
  const priorWatermarks = {
    fleetGeneratedAt: watermarkSource.fleetGeneratedAt,
    fleetWindowEndMs: Number.isFinite(watermarkSource.fleetWindowEndMs)
      ? watermarkSource.fleetWindowEndMs
      : Number.isFinite(sourceGeneratedMs) ? sourceGeneratedMs : undefined,
    transientBucketMs: watermarkSource.transientBucketMs ?? normalizeBucketMs(watermarkSource.transientBucket),
    signupBucketMs: watermarkSource.signupBucketMs,
    toolBucketMs: watermarkSource.toolBucketMs ?? normalizeBucketMs(watermarkSource.toolBucket)
  };

  const fleetEval = evaluateFleetFreshness(
    bag.fast,
    bag.fleetGeneratedAt ?? bag.generatedAt,
    priorWatermarks,
    Boolean(dated && !isSameDayRerun),
    date,
    Boolean(bag.requireGeneratedAt)
  );
  const fast = fleetEval.fast;
  const preserveTodayFleet = isSameDayRerun && bag.fast === undefined && bag.fleetGeneratedAt === undefined;

  const failures = catalogProbe.status === 'failed' ? (prior.failures ?? 0) + 1 : 0;
  const fleetFailureQuorum = Boolean(fleetEval.allowFailure && fast && (fast.transientInstalls ?? 0) >= 3 && !fast.ok);
  const deadDays = preserveTodayFleet
    ? (failures ? (dated.deadDays ?? 0) : 0)
    : failures && fleetFailureQuorum ? (prior.deadDays ?? 0) + 1 : 0;
  const failureDays = preserveTodayFleet
    ? (dated.failureDays ?? 0)
    : fleetFailureQuorum ? (prior.failureDays ?? prior.deadDays ?? 0) + 1 : 0;

  const signupInstalls = fast?.signupInstalls ?? 0;
  const signupFailures = (fast?.signupFailed ?? 0) + (fast?.authRefused ?? 0);
  const signupOk = fast?.signupOk ?? 0;
  const fleetSignupQuorum = Boolean(
    fleetEval.allowSignup
    && fast
    && signupInstalls >= 3
    && (signupFailures > 0 ? signupFailures > 2 * signupOk : !signupOk)
  );
  const signupDays = preserveTodayFleet
    ? (dated.signupDays ?? 0)
    : fleetSignupQuorum ? (prior.signupDays ?? 0) + 1 : 0;

  const toolDays = preserveTodayFleet
    ? (dated.toolDays ?? 0)
    : fleetEval.allowTool && fast && (fast.toolFaultInstalls ?? 0) >= 3 && (fast.toolFault ?? 0) > (fast.okTool ?? 0)
      ? (prior.toolDays ?? 0) + 1
      : 0;

  const completeCatalog = hasCompleteCatalog(catalogProbe);
  const expected = adapter.models ?? (adapter.model ? [adapter.model] : []);
  const priorSeen = new Set([
    ...(Array.isArray(previous?.seenModels) ? previous.seenModels : []),
    ...(previous?.catalogDate && Array.isArray(previous?.models) ? previous.models : [])
  ]);
  const seenModels = completeCatalog
    ? [...new Set([...priorSeen, ...catalogProbe.models])]
    : [...priorSeen];

  const missing = completeCatalog && priorSeen.size > 0
    ? expected.filter(id => priorSeen.has(id) && !catalogProbe.models.includes(id))
    : [];
  const skipCatalogPriceCheck = (bag.zeroPriceCheck ?? adapter?.declarative?.zeroPriceCheck) === 'none';
  const paid = !skipCatalogPriceCheck && completeCatalog && Array.isArray(catalogProbe.paid)
    ? expected.filter(id => catalogProbe.paid.includes(id))
    : [];
  const presentFree = completeCatalog
    ? expected.filter(id => catalogProbe.models.includes(id) && !paid.includes(id))
    : [];

  const catalogCaptcha = isCaptchaProbe(catalogProbe);
  const liveCaptcha = isCaptchaProbe(liveProbe);
  const captchaHit = catalogCaptcha || liveCaptcha;
  const expired = Boolean(adapter.expires && date > adapter.expires || expected.length && expected.every(id => catalogProbe.expired?.includes(id)));

  // Evaluate each probe source independently so a signup CAPTCHA never suppresses an independent HTTP 402 confirmation.
  const billingSource = [catalogProbe, liveProbe, liveProbe?.completion, liveProbe?.inference].find(confirmsBillingEnded);
  const billingEnded = Boolean(billingSource);
  const allPaidOrGone = !skipCatalogPriceCheck && completeCatalog && expected.length > 0 && presentFree.length === 0 && paid.length > 0
    && expected.every(id => paid.includes(id) || !catalogProbe.models.includes(id));
  const allDisappeared = !allPaidOrGone && completeCatalog && expected.length > 0 && presentFree.length === 0 && missing.length > 0;

  const signupSource = liveProbe?.signup && typeof liveProbe.signup === 'object' ? liveProbe.signup : liveProbe;
  const routeSource = liveProbe?.completion && typeof liveProbe.completion === 'object'
    ? liveProbe.completion
    : liveProbe?.inference && typeof liveProbe.inference === 'object' ? liveProbe.inference : liveProbe;

  const signupProbeReproduced = !isCaptchaProbe(signupSource) && Boolean(
    signupSource
    && signupSource.reproduced !== false
    && signupSource.signupOk !== true
    && signupSource.ok !== true
    && signupSource.status !== 'ok'
    && !(typeof signupSource.http === 'number' && (signupSource.http === 429 || signupSource.http >= 500))
    && (
      signupSource.status === 'signup_failed'
      || signupSource.status === 'broken_signup'
      || signupSource.signupFailed === true
      || signupSource.status === 'auth_refused'
    )
  );
  const routeFailureProbeReproduced = !isCaptchaProbe(routeSource) && Boolean(
    routeSource
    && routeSource.reproduced !== false
    && routeSource.ok !== true
    && routeSource.status !== 'ok'
    && routeSource.status !== 'signup_failed'
    && routeSource.status !== 'broken_signup'
    && !routeSource.signupFailed
    && (
      routeSource.status === 'failed'
      || routeSource.status === 'dead'
      || routeSource.status === 'unavailable'
      || routeSource.routeFailed === true
      || (typeof routeSource.http === 'number' && routeSource.http >= 500)
    )
  );
  const localProbeReproduced = signupProbeReproduced || routeFailureProbeReproduced;

  let speed = null;
  let reason;
  if (expired) {
    speed = 'immediate';
    reason = 'expired offer';
  } else if (billingEnded) {
    speed = 'immediate';
    reason = 'confirmed billing wall or ended free tier';
  } else if (allDisappeared) {
    speed = 'immediate';
    reason = 'previously listed models disappeared';
  } else if (allPaidOrGone) {
    speed = 'immediate';
    reason = 'configured models became paid';
  } else if (signupDays >= 3 && signupProbeReproduced) {
    speed = 'quorum';
    reason = 'quorum signup failures reproduced locally';
  } else if (failureDays >= 3 && routeFailureProbeReproduced) {
    speed = 'quorum';
    reason = 'quorum route failures reproduced locally';
  } else if (deadDays >= 7 && liveProbe === undefined) {
    speed = 'quorum';
    reason = 'consecutive daily probe and fleet failures';
  }

  const probation = reason ? undefined
    : toolDays >= 3 ? 'consecutive days of tool faults at fleet quorum'
    : signupDays >= 2 ? 'consecutive days of signup failures at fleet quorum'
    : failureDays >= 2 ? 'consecutive days of fleet route failures'
    : failures >= 2 ? 'consecutive daily catalog failures'
    : undefined;

  const anyCountedFleet = fleetFailureQuorum || fleetSignupQuorum || toolDays > 0;
  const nextFleetGeneratedAt = preserveTodayFleet
    ? (dated.fleetGeneratedAt ?? priorWatermarks.fleetGeneratedAt)
    : anyCountedFleet && fleetEval.fleetGeneratedAt
      ? fleetEval.fleetGeneratedAt
      : priorWatermarks.fleetGeneratedAt;
  const parsedCurrentGeneratedMs = fleetEval.fleetGeneratedAt ? parseTimestampMs(fleetEval.fleetGeneratedAt) : NaN;
  const nextFleetWindowEndMs = preserveTodayFleet
    ? (dated.fleetWindowEndMs ?? priorWatermarks.fleetWindowEndMs)
    : anyCountedFleet && Number.isFinite(parsedCurrentGeneratedMs)
      ? parsedCurrentGeneratedMs
      : priorWatermarks.fleetWindowEndMs;
  const nextTransientBucketMs = preserveTodayFleet
    ? (dated.transientBucketMs ?? priorWatermarks.transientBucketMs)
    : Math.max(
        Number.isFinite(priorWatermarks.transientBucketMs) ? priorWatermarks.transientBucketMs : 0,
        Number.isFinite(fleetEval.transientBucketMs) ? fleetEval.transientBucketMs : 0
      ) || undefined;
  const nextSignupBucketMs = preserveTodayFleet
    ? (dated.signupBucketMs ?? priorWatermarks.signupBucketMs)
    : Math.max(
        Number.isFinite(priorWatermarks.signupBucketMs) ? priorWatermarks.signupBucketMs : 0,
        Number.isFinite(fleetEval.signupBucketMs) ? fleetEval.signupBucketMs : 0
      ) || undefined;
  const nextToolBucketMs = preserveTodayFleet
    ? (dated.toolBucketMs ?? priorWatermarks.toolBucketMs)
    : Math.max(
        Number.isFinite(priorWatermarks.toolBucketMs) ? priorWatermarks.toolBucketMs : 0,
        Number.isFinite(fleetEval.toolBucketMs) ? fleetEval.toolBucketMs : 0
      ) || undefined;

  const streaks = { failures, deadDays, failureDays, signupDays, toolDays };
  const state = {
    date,
    ...(nextFleetGeneratedAt ? { fleetGeneratedAt: nextFleetGeneratedAt } : {}),
    ...(Number.isFinite(nextFleetWindowEndMs) ? { fleetWindowEndMs: nextFleetWindowEndMs } : {}),
    ...(nextTransientBucketMs !== undefined ? { transientBucketMs: nextTransientBucketMs } : {}),
    ...(nextSignupBucketMs !== undefined ? { signupBucketMs: nextSignupBucketMs } : {}),
    ...(nextToolBucketMs !== undefined ? { toolBucketMs: nextToolBucketMs } : {}),
    ...(seenModels.length ? { seenModels } : {}),
    prior: {
      failures: prior.failures,
      deadDays: prior.deadDays,
      failureDays: prior.failureDays,
      signupDays: prior.signupDays,
      toolDays: prior.toolDays,
      ...(priorWatermarks.fleetGeneratedAt ? { fleetGeneratedAt: priorWatermarks.fleetGeneratedAt } : {}),
      ...(Number.isFinite(priorWatermarks.fleetWindowEndMs) ? { fleetWindowEndMs: priorWatermarks.fleetWindowEndMs } : {}),
      ...(Number.isFinite(priorWatermarks.transientBucketMs) ? { transientBucketMs: priorWatermarks.transientBucketMs } : {}),
      ...(Number.isFinite(priorWatermarks.signupBucketMs) ? { signupBucketMs: priorWatermarks.signupBucketMs } : {}),
      ...(Number.isFinite(priorWatermarks.toolBucketMs) ? { toolBucketMs: priorWatermarks.toolBucketMs } : {})
    },
    ...streaks
  };

  return {
    retire: Boolean(reason),
    speed,
    reason,
    probation,
    streaks,
    missing,
    paid,
    seenModels,
    captchaHit,
    billingHttp: billingSource?.http,
    signupProbeReproduced,
    routeFailureProbeReproduced,
    localProbeReproduced,
    state
  };
}

export function classify(adapter, catalogProbe, previous, fast, date, liveProbe = undefined, options = {}) {
  const eviction = classifyEviction(adapter, catalogProbe, previous, fast, date, liveProbe, options);
  const completeCatalog = hasCompleteCatalog(catalogProbe);
  const expected = adapter.models ?? (adapter.model ? [adapter.model] : []);
  const promotions = (catalogProbe.free ?? []).filter(id => !expected.includes(id) && !previous?.free?.includes(id));
  const { failures, deadDays, failureDays, signupDays, toolDays } = eviction.streaks;
  const http = eviction.billingHttp ?? liveProbe?.http ?? catalogProbe.http;
  const verifiedEndpoint = completeCatalog && typeof catalogProbe.endpoint === 'string'
    ? catalogProbe.endpoint
    : previous?.verifiedEndpoint;
  const evidence = [
    ...(previous?.evidence ?? []).filter(day => day.date < date && Date.parse(date) - Date.parse(day.date) < 14 * DAY),
    {
      date,
      endpoint: catalogProbe.endpoint,
      status: catalogProbe.status,
      http,
      fleet: fast ?? null,
      expected,
      present: completeCatalog ? expected.filter(id => catalogProbe.models.includes(id)) : [],
      expires: adapter.expires,
      expiredModels: catalogProbe.expired,
      ...(liveProbe ? { liveProbe } : {})
    }
  ];
  return {
    state: {
      date,
      ...(catalogProbe.endpoint ?? previous?.endpoint ? { endpoint: catalogProbe.endpoint ?? previous?.endpoint } : {}),
      ...(verifiedEndpoint ? { verifiedEndpoint } : {}),
      ...(eviction.state.fleetGeneratedAt ? { fleetGeneratedAt: eviction.state.fleetGeneratedAt } : {}),
      ...(eviction.state.fleetWindowEndMs !== undefined ? { fleetWindowEndMs: eviction.state.fleetWindowEndMs } : {}),
      ...(eviction.state.transientBucketMs !== undefined ? { transientBucketMs: eviction.state.transientBucketMs } : {}),
      ...(eviction.state.signupBucketMs !== undefined ? { signupBucketMs: eviction.state.signupBucketMs } : {}),
      ...(eviction.state.toolBucketMs !== undefined ? { toolBucketMs: eviction.state.toolBucketMs } : {}),
      ...(eviction.seenModels.length ? { seenModels: eviction.seenModels } : {}),
      evidence,
      catalogDate: completeCatalog ? date : previous?.catalogDate,
      prior: eviction.state.prior,
      failures,
      deadDays,
      failureDays,
      signupDays,
      toolDays,
      models: completeCatalog ? catalogProbe.models : previous?.models,
      free: Array.isArray(catalogProbe.free) ? catalogProbe.free : previous?.free
    },
    report: {
      route: adapter.id,
      status: catalogProbe.status,
      http,
      failures,
      deadDays,
      failureDays,
      signupDays,
      toolDays,
      promotions,
      missing: eviction.missing,
      previousCatalogDate: previous?.catalogDate,
      retirement: eviction.reason,
      ...(eviction.speed ? { evictionSpeed: eviction.speed } : {}),
      probation: eviction.probation,
      evidence
    }
  };
}

export async function scan(registry, history = {}, overlay = {}, date = new Date().toISOString().slice(0, 10), get = probe, options = {}) {
  const families = registry.modelFamilies ?? bundledModels;
  const aliases = new Set(families.flatMap(row => row.aliases));
  const liveProbes = options.probes ?? {};
  const nowMs = options.now !== undefined
    ? toTimestampMs(options.now)
    : DAY_PATTERN.test(date) ? Date.parse(`${date}T00:00:00.000Z`) : toTimestampMs(date);
  const previouslyRetired = [...(registry.retired ?? [])];
  const state = {};
  const reports = [];
  const fleetGeneratedAt = overlay?.generatedAt;

  const overlayEntries = options.apps?.adapters ?? [];
  const allAdapters = [...registry.adapters, ...overlayEntries];
  for (const adapter of allAdapters) {
    const url = endpoint(registry, adapter);
    // Only model-list APIs are eligible. A candidate can document a disallowed
    // transport before it has an install descriptor.
    if (DISALLOWED_TRANSPORT.test([adapter.install, adapter.notes].join(' '))) {
      reports.push({ route: adapter.id, status: 'excluded transport', promotions: [], missing: [] });
      continue;
    }
    const liveProbe = liveProbes[adapter.id];
    const result = liveProbe?.catalog ?? await get(url, adapter);
    const routeSignal = overlay?.routes?.[adapter.id];
    const { state: next, report } = classify(
      adapter,
      { ...result, endpoint: url },
      history[adapter.id],
      routeSignal?.fast,
      date,
      liveProbe,
      {
        fleetGeneratedAt: routeSignal?.generatedAt ?? fleetGeneratedAt,
        requireGeneratedAt: true,
        zeroPriceCheck: zeroPriceCheckMode(registry, adapter)
      }
    );
    if (!report.retirement && hasCompleteCatalog(result) && !result.models.some(id => aliases.has(id))) {
      report.retirement = 'complete catalog contains no allowlisted model';
      report.evictionSpeed = 'immediate';
    }
    state[adapter.id] = next;
    reports.push({ ...report, endpoint: url });
  }

  const eligibleCandidates = [];
  const deferredCaptchaCandidates = [];
  const blockedGateCandidates = [];
  const nextCandidates = registry.candidates ? structuredClone(registry.candidates) : undefined;
  const admitted = [];
  const admissions = [];
  let candidatesChanged = false;

  for (const candidate of nextCandidates ?? []) {
    const liveProbe = liveProbes[candidate.id];
    const screened = screenCandidate(candidate, history[candidate.id], liveProbe, nowMs);
    if (screened.status === 'excluded_transport') {
      reports.push({ route: candidate.id, candidate: true, status: 'excluded transport', promotions: [], missing: [] });
      continue;
    }
    if (screened.status === 'blocked_gate') {
      if (screened.mutatedCandidate) {
        candidate.blockedGate = screened.blockedGate;
        candidatesChanged = true;
      }
      const nextState = { ...(history[candidate.id] ?? {}), date, status: 'blocked_gate', blockedGate: screened.blockedGate };
      delete nextState.captchaBackoff;
      state[candidate.id] = nextState;
      blockedGateCandidates.push({ id: candidate.id, signup: candidate.signup, blockedGate: screened.blockedGate });
      reports.push({ route: candidate.id, candidate: true, status: 'blocked_gate', blockedGate: screened.blockedGate, promotions: [], missing: [] });
      continue;
    }
    if (screened.status === 'deferred_captcha') {
      state[candidate.id] = { ...(history[candidate.id] ?? {}), date, status: 'deferred_captcha', captchaBackoff: screened.captchaBackoff };
      deferredCaptchaCandidates.push({ id: candidate.id, signup: candidate.signup, captchaBackoff: screened.captchaBackoff });
      reports.push({ route: candidate.id, candidate: true, status: 'deferred_captcha', captchaBackoff: screened.captchaBackoff, promotions: [], missing: [] });
      continue;
    }

    if (screened.clearedBlockedGate && candidate.blockedGate) {
      delete candidate.blockedGate;
      candidatesChanged = true;
    }

    const receipt = liveProbe?.adapter;
    const url = endpoint(registry, receipt?.id === candidate.id ? receipt : candidate);
    const result = receipt ? await get(url, receipt) : liveProbe?.catalog ?? await get(url, candidate);
    const completeCatalog = hasCompleteCatalog(result);
    const expected = candidate.models ?? [];
    if (receipt?.id === candidate.id && liveProbe.signupOk === true && !candidate.blockedGate
      && !isCaptchaProbe(liveProbe) && !structuralGateReason(liveProbe) && completeCatalog
      && !Object.hasOwn(receipt, 'fit') && !candidateErrors(candidate).length && Array.isArray(liveProbe.qualifications)) {
      const entry = { ...receipt, signup: candidate.signup, hints: candidate.hints, model: expected[0], models: expected, toolQualified: true };
      const fingerprint = qualificationFingerprint(entry);
      if (expected.length && url
        && expected.every(model => aliases.has(model) && result.models.includes(model)
          && liveProbe.qualifications.some(report => passedInstalledQualification(report, candidate.id, model, fingerprint)))
        && !adapterErrors(entry, families).length) {
        admitted.push(entry);
        admissions.push({ adapter: entry, signupOk: true, catalog: { endpoint: url, adapterSha256: fingerprint, models: result.models },
          qualifications: liveProbe.qualifications.filter(report => expected.some(model => passedInstalledQualification(report, candidate.id, model, fingerprint))) });
      }
    }
    const prev = history[candidate.id];
    const promotions = (result.free ?? []).filter(id => !expected.includes(id) && !prev?.free?.includes(id));
    state[candidate.id] = {
      date,
      ...(url ? { endpoint: url } : {}),
      catalogDate: completeCatalog ? date : prev?.catalogDate,
      status: result.status,
      models: completeCatalog ? result.models : prev?.models,
      free: Array.isArray(result.free) ? result.free : prev?.free,
      ...(screened.captchaBackoff ? { captchaBackoff: screened.captchaBackoff } : {})
    };
    eligibleCandidates.push({
      id: candidate.id,
      signup: candidate.signup,
      ...(url ? { endpoint: url } : {}),
      status: result.status,
      promotions,
      ...(screened.captchaBackoff ? { captchaBackoff: screened.captchaBackoff } : {})
    });
    reports.push({ route: candidate.id, candidate: true, status: result.status, http: result.http, endpoint: url, promotions, missing: [] });
  }

  const retiredReportById = new Map(reports.filter(r => !r.candidate && r.retirement).map(r => [r.route, r]));
  const kept = registry.adapters.filter(a => !retiredReportById.has(a.id)).map(a => structuredClone(a));
  kept.push(...admitted);
  for (const tier of ['stable', 'experimental']) {
    const before = registry.adapters.filter(a => a.tier === tier).reduce((s, a) => s + a.weight, 0);
    const remaining = kept.filter(a => a.tier === tier);
    const after = remaining.reduce((s, a) => s + a.weight, 0);
    const target = before || TIER_TOTALS[tier];
    if (after && after !== target) for (const a of remaining) a.weight = Math.min(1, a.weight * target / after);
  }
  const retiredAdapters = allAdapters.filter(a => retiredReportById.has(a.id));
  const changed = Boolean(retiredAdapters.length || candidatesChanged || admitted.length);
  if (changed) {
    const nextPublished = new Date(Math.max((Date.parse(registry.published) || 0) + 1, nowMs)).toISOString();
    const nextRetired = retiredAdapters.length
      ? [...new Set([...(registry.retired ?? []), ...retiredAdapters.map(a => a.id)])]
      : registry.retired;
    const candidatePatch = nextCandidates !== undefined ? { candidates: nextCandidates.filter(candidate => !admitted.some(entry => entry.id === candidate.id)) } : {};
    const retiredPatch = nextRetired !== undefined ? { retired: nextRetired } : {};
    const proposed = {
      ...registry,
      published: nextPublished,
      adapters: kept,
      ...candidatePatch,
      ...retiredPatch
    };
    if (registry.version === 1) {
      validateRegistry(proposed);
    }
    if (options.apps && overlayEntries.some(entry => retiredReportById.has(entry.id))) {
      options.apps.adapters = overlayEntries.filter(entry => !retiredReportById.has(entry.id));
      options.apps.published = nextPublished;
    }
    registry.published = nextPublished;
    registry.adapters = kept;
    if (retiredAdapters.length) {
      registry.retired = nextRetired;
    }
    if ((candidatesChanged || admitted.length) && nextCandidates !== undefined) {
      registry.candidates = proposed.candidates;
    }
  }

  const reentries = [];
  for (const id of previouslyRetired) {
    const liveProbe = liveProbes[id];
    const prev = history[id];
    const url = retiredEndpoint(registry, id, prev, liveProbe);
    if (!url && !liveProbe) continue;
    const result = liveProbe?.catalog
      ?? (Array.isArray(liveProbe?.free) || Array.isArray(liveProbe?.data) ? liveProbe : await get(url, { id, retired: true }));
    const freeModels = Array.isArray(result?.free)
      ? result.free
      : Array.isArray(result?.data) ? result.data.filter(frontierOffer).map(m => m.id) : [];
    const verifiedEndpoint = hasCompleteCatalog(result) && url ? url : prev?.verifiedEndpoint;
    state[id] = {
      ...(prev ?? {}),
      date,
      ...(url ? { endpoint: url } : {}),
      ...(verifiedEndpoint ? { verifiedEndpoint } : {}),
      retired: true,
      status: result?.status ?? 'unavailable',
      ...(Array.isArray(result?.models) ? { models: result.models } : {}),
      ...(freeModels.length ? { free: freeModels } : {})
    };
    if (result?.status === 'ok' && freeModels.length > 0) {
      const entry = {
        route: id,
        ...(url ? { endpoint: url } : {}),
        models: freeModels,
        reason: 'zero-price frontier model reappeared'
      };
      reentries.push(entry);
      reports.push({
        route: id,
        retired: true,
        status: result.status,
        http: result.http,
        ...(url ? { endpoint: url } : {}),
        promotions: [],
        missing: [],
        reentry: entry.reason,
        reentryModels: freeModels
      });
    }
  }

  const retirements = retiredAdapters.map(adapter => {
    const r = retiredReportById.get(adapter.id);
    return {
      route: adapter.id,
      tier: adapter.tier,
      reason: r.retirement,
      speed: r.evictionSpeed,
      ...(r.http !== undefined ? { http: r.http } : {}),
      ...(r.endpoint ? { endpoint: r.endpoint } : {})
    };
  });
  const probations = reports
    .filter(r => !r.candidate && !r.retired && r.probation)
    .map(r => ({
      route: r.route,
      reason: r.probation,
      failures: r.failures,
      deadDays: r.deadDays,
      failureDays: r.failureDays,
      signupDays: r.signupDays,
      toolDays: r.toolDays
    }));
  const promotions = reports
    .filter(r => r.promotions?.length)
    .map(r => ({
      route: r.route,
      candidate: Boolean(r.candidate),
      models: r.promotions,
      ...(r.endpoint ? { endpoint: r.endpoint } : {})
    }));

  return {
    date,
    changed,
    state,
    reports,
    admissions,
    retirements,
    probations,
    promotions,
    reentries,
    eligibleCandidates,
    deferredCaptchaCandidates,
    blockedGateCandidates
  };
}

async function loadJsonOrPath(input, fallback) {
  if (input === undefined) return fallback;
  const trimmed = String(input).trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) return JSON.parse(trimmed);
  return JSON.parse(await readFile(trimmed, 'utf8'));
}

export function parseDriftCliArgs(argv = process.argv.slice(2)) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      registry: { type: 'string' },
      apps: { type: 'string' },
      history: { type: 'string' },
      signals: { type: 'string' },
      report: { type: 'string' },
      probes: { type: 'string' },
      fixtures: { type: 'string' },
      date: { type: 'string' },
      now: { type: 'string' },
      'dry-run': { type: 'boolean' }
    }
  });
  return {
    appsPath: values.apps,
    registryPath: values.registry ?? positionals[0] ?? 'registry/adapters.json',
    historyPath: values.history ?? positionals[1],
    signalsInput: values.signals ?? positionals[2],
    reportPath: values.report ?? positionals[3],
    fixturesInput: values.fixtures ?? positionals[4],
    probesInput: values.probes,
    date: values.date,
    now: values.now,
    dryRun: Boolean(values['dry-run'])
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cli = parseDriftCliArgs();
  const registry = validateRegistry(JSON.parse(await readFile(cli.registryPath, 'utf8')));
  const history = cli.historyPath
    ? await readFile(cli.historyPath, 'utf8').then(JSON.parse, error => { if (error.code === 'ENOENT') return {}; throw error; })
    : {};
  const signals = await loadJsonOrPath(cli.signalsInput, { routes: {} });
  const fixtures = await loadJsonOrPath(cli.fixturesInput, undefined);
  const probes = await loadJsonOrPath(cli.probesInput, {});
  const nowMs = cli.now !== undefined
    ? toTimestampMs(cli.now)
    : cli.date !== undefined ? toTimestampMs(cli.date) : Date.now();
  const date = cli.date ?? new Date(nowMs).toISOString().slice(0, 10);
  const getter = fixtures ? async (_, target) => fixtures[target.id] ?? { status: 'unavailable' } : undefined;
  const apps = cli.appsPath ? JSON.parse(await readFile(cli.appsPath, 'utf8')) : undefined;
  if (apps) publishedV5Registry(registry, apps, nowMs);
  const previousApps = JSON.stringify(apps);
  const result = await scan(registry, history, signals, date, getter, { probes, now: nowMs, apps });
  if (apps) publishedV5Registry(registry, apps, nowMs);

  // Validate the resulting registry before persisting either the registry or sweep history.
  validateRegistry(registry);

  if (!cli.dryRun) {
    if (cli.appsPath && JSON.stringify(apps) !== previousApps) await writeFile(cli.appsPath, JSON.stringify(apps, null, 2) + '\n');
    if (cli.historyPath) await writeFile(cli.historyPath, JSON.stringify(result.state));
    if (result.changed) await writeFile(cli.registryPath, JSON.stringify(registry, null, 2) + '\n');
  }

  const leads = result.reports.filter(r => r.retirement || r.probation || r.reentry || r.promotions.length || r.missing.length);
  if (cli.reportPath && !cli.dryRun && (leads.length || result.changed)) {
    await writeFile(cli.reportPath, JSON.stringify({
      date: result.date,
      findings: leads,
      admissions: result.admissions,
      retirements: result.retirements,
      probations: result.probations,
      promotions: result.promotions,
      reentries: result.reentries,
      blockedGateCandidates: result.blockedGateCandidates
    }, null, 2) + '\n');
  }

  console.log(JSON.stringify({
    date: result.date,
    changed: result.changed,
    retirements: result.retirements,
    probations: result.probations,
    promotions: result.promotions,
    reentries: result.reentries,
    eligibleCandidates: result.eligibleCandidates,
    deferredCaptchaCandidates: result.deferredCaptchaCandidates,
    blockedGateCandidates: result.blockedGateCandidates,
    reports: result.reports
  }));
}
