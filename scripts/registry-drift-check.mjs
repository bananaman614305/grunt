import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createPublicHttpsFetcher, hasNonZeroMonetaryField, isCatalogOfferZeroPrice } from '../src/local/declarative-api.ts';
import { readBoundedJson } from '../src/local/http-transport.ts';

const publicFetch = createPublicHttpsFetcher({});
const DAY = 86_400_000;
const DAY_PATTERN = /^\d{4}-\d\d-\d\d$/;
const NOTES_MAX = 500;
const TEXT_CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const DISALLOWED_TRANSPORT = /browser[- ]web[- ]chat|desktop[- ]ide[- ]scrap/i;

// Transient CAPTCHA cooldowns: 24h on attempt 1, 72h on attempt 2, capped at 7d on attempt 3+.
export const CAPTCHA_BACKOFF_SCHEDULE_MS = [24 * 3_600_000, 72 * 3_600_000, 7 * 24 * 3_600_000];

const publicModels = {
  opencode: 'https://opencode.ai/zen/v1/models', kilo: 'https://ai-gateway.kilo.ai/api/v1/models',
  'mistral-vibe': 'https://api.mistral.ai/v1/models', livekit: 'https://agent-gateway.livekit.cloud/v1/models',
  pollinations: 'https://gen.pollinations.ai/v1/models', beatapi: 'https://api.beatapi.io/v1/models',
  nous: 'https://inference-api.nousresearch.com/v1/models', numes: 'https://api.numes.ai/api/v1/models',
  inferbase: 'https://api.inferbase.ai/v1/models', tokenrouter: 'https://api.tokenrouter.com/v1/models',
  kyrune: 'https://kyrune.com/api/v1/models', axforge: 'https://api.axforge.ai/v1/models',
  zro: 'https://zro.moonmath.ai/v1/models', tokenharbor: 'https://tokenharbor.ai/v1/models',
  gemini: 'https://generativelanguage.googleapis.com/v1beta/openai/models',
  zai: 'https://api.z.ai/api/paas/v4/models'
};

function toTimestampMs(now = Date.now()) {
  if (typeof now === 'number' && Number.isFinite(now)) return now;
  if (now instanceof Date) return now.getTime();
  if (typeof now === 'string') {
    const parsed = DAY_PATTERN.test(now) ? Date.parse(`${now}T00:00:00.000Z`) : Date.parse(now);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
}

function sanitizeNotes(value) {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.replace(TEXT_CONTROL_CHARS, '').trim();
  return cleaned ? cleaned.slice(0, NOTES_MAX) : undefined;
}

function isCaptchaProbe(probe) {
  return Boolean(probe && (probe.gate === 'captcha' || probe.status === 'captcha' || probe.captcha === true || probe.reason === 'captcha'));
}

function structuralGateReason(probe) {
  if (!probe || typeof probe !== 'object') return undefined;
  const raw = probe.blockedGate?.reason ?? probe.gate
    ?? (probe.status === 'card_required' ? 'card' : probe.status === 'phone_required' ? 'phone' : undefined);
  if (raw === 'captcha') {
    if (probe.blockedGate?.reason === 'captcha') {
      throw new Error('captcha is a transient gate and must never be stored in blockedGate');
    }
    return undefined;
  }
  return raw === 'card' || raw === 'phone' ? raw : undefined;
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

export function nextCaptchaBackoffMs(attempts) {
  const count = Math.max(1, Math.trunc(Number(attempts) || 1));
  return CAPTCHA_BACKOFF_SCHEDULE_MS[Math.min(count - 1, CAPTCHA_BACKOFF_SCHEDULE_MS.length - 1)];
}

export function screenCandidate(candidate, previous = undefined, liveProbe = undefined, now = Date.now()) {
  if (candidate?.blockedGate !== undefined) {
    if (candidate.blockedGate?.reason === 'captcha') {
      throw new Error('captcha is a transient gate and must never be stored in blockedGate');
    }
    if (candidate.blockedGate?.reason !== 'card' && candidate.blockedGate?.reason !== 'phone') {
      throw new Error('Invalid candidate blockedGate reason');
    }
  }
  if (DISALLOWED_TRANSPORT.test([candidate?.install, candidate?.notes].join(' '))) {
    return { id: candidate.id, eligible: false, status: 'excluded_transport', mutatedCandidate: false };
  }
  if (candidate?.blockedGate) {
    return {
      id: candidate.id,
      eligible: false,
      status: 'blocked_gate',
      reason: candidate.blockedGate.reason,
      blockedGate: candidate.blockedGate,
      mutatedCandidate: false
    };
  }

  const nowMs = toTimestampMs(now);
  const nowIso = new Date(nowMs).toISOString();
  const structuralWall = structuralGateReason(liveProbe);
  if (structuralWall) {
    const notes = sanitizeNotes(liveProbe?.blockedGate?.notes ?? liveProbe?.notes);
    const checkedAt = typeof liveProbe?.blockedGate?.checkedAt === 'string'
      ? liveProbe.blockedGate.checkedAt
      : typeof liveProbe?.checkedAt === 'string' ? liveProbe.checkedAt : nowIso;
    const blockedGate = { reason: structuralWall, checkedAt, ...(notes ? { notes } : {}) };
    return {
      id: candidate.id,
      eligible: false,
      status: 'blocked_gate',
      reason: structuralWall,
      blockedGate,
      mutatedCandidate: true
    };
  }

  if (isCaptchaProbe(liveProbe)) {
    const attempts = (previous?.captchaBackoff?.attempts ?? 0) + 1;
    const backoffMs = nextCaptchaBackoffMs(attempts);
    const captchaBackoff = {
      attempts,
      nextRetryAt: new Date(nowMs + backoffMs).toISOString(),
      lastSeenAt: nowIso
    };
    return {
      id: candidate.id,
      eligible: false,
      status: 'deferred_captcha',
      captchaBackoff,
      mutatedCandidate: false
    };
  }

  if (liveProbe && (liveProbe.gate === 'none' || liveProbe.gate === 'clear' || liveProbe.captcha === false || liveProbe.signupOk === true || liveProbe.qualified === true)) {
    return { id: candidate.id, eligible: true, status: 'eligible', mutatedCandidate: false };
  }

  const savedBackoff = previous?.captchaBackoff;
  if (savedBackoff && typeof savedBackoff.nextRetryAt === 'string') {
    const retryMs = Date.parse(savedBackoff.nextRetryAt);
    if (Number.isFinite(retryMs) && nowMs < retryMs) {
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
  const known = endpoint(registry, { id });
  if (known) return known;
  if (typeof previous?.endpoint === 'string') return previous.endpoint;
  const priorEvidence = Array.isArray(previous?.evidence)
    ? [...previous.evidence].reverse().find(entry => typeof entry?.endpoint === 'string')
    : undefined;
  if (priorEvidence) return priorEvidence.endpoint;
  const migration = registry.openAiMigrations?.[id] ?? registry.declarativeMigrations?.[id];
  if (migration?.baseUrl) return new URL('/v1/models', migration.baseUrl).href;
  return undefined;
}

export function frontierOffer(row) {
  const name = row.id.split('/').at(-1);
  // Only versioned frontier families with explicit generation capabilities qualify.
  const family = /^(?:deepseek[-_.]v[4-9]|claude[-_.](?:opus|sonnet)|gpt-[5-9]|gemini-[3-9]|qwen-?[3-9](?:[.][0-9]+)?-(?:max|next|(?:coder-)?(?:235|397|480)b)|kimi-k[2-9]|glm-[5-9]|hy[3-9])(?:[.:-]|$)/i;
  if (!family.test(name) || /guard|moderat|classifi|embed|rerank|reward|safety|tts|image-gen|transcrib/i.test([row.id, row.name, row.type, row.task].join(' '))) return false;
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
    if (!Array.isArray(body.data) || !body.data.every(m => typeof m?.id === 'string') || body.has_more || body.next || body.next_page_token) return { status: 'incomplete catalog' };
    const expired = body.data.filter(m => m.expiration_date && Date.parse(m.expiration_date) <= Date.now()).map(m => m.id);
    const models = body.data.map(m => m.id);
    const free = body.data.filter(frontierOffer).map(m => m.id);
    const paid = body.data.filter(isCatalogOfferPaid).map(m => m.id);
    return { status: 'ok', http: response.status, models, free, paid, expired };
  } catch (error) { return { status: error.code === 'refused' ? 'unavailable' : 'failed' }; }
}

export function classifyEviction(adapterOrInput, probeArg = {}, previousArg = undefined, fastArg = undefined, dateArg = undefined, liveProbeArg = undefined) {
  const bag = adapterOrInput && typeof adapterOrInput === 'object' && 'adapter' in adapterOrInput && adapterOrInput.adapter
    ? adapterOrInput
    : { adapter: adapterOrInput, probe: probeArg, previous: previousArg, fast: fastArg, date: dateArg, liveProbe: liveProbeArg };
  const adapter = bag.adapter;
  const catalogProbe = bag.probe ?? {};
  const previous = bag.previous;
  const fast = bag.fast;
  const date = bag.date ?? new Date().toISOString().slice(0, 10);
  const liveProbe = bag.liveProbe;

  const yesterday = new Date(Date.parse(date) - DAY).toISOString().slice(0, 10);
  // Older cache entries held streak totals without their dated observations.
  const dated = previous?.date && (previous?.evidence?.length || previous?.signupDays !== undefined || previous?.failureDays !== undefined)
    ? previous
    : previous?.evidence?.length ? previous : undefined;
  const prior = dated?.date === date ? dated.prior ?? {} : dated?.date === yesterday ? dated : {};

  const failures = catalogProbe.status === 'failed' ? (prior.failures ?? 0) + 1 : 0;
  const fleetFailureQuorum = (fast?.transientInstalls ?? 0) >= 3 && !fast?.ok;
  const deadDays = failures && fleetFailureQuorum ? (prior.deadDays ?? 0) + 1 : 0;
  const failureDays = fleetFailureQuorum ? (prior.failureDays ?? prior.deadDays ?? 0) + 1 : 0;

  const signupInstalls = fast?.signupInstalls ?? 0;
  const signupFailures = (fast?.signupFailed ?? 0) + (fast?.authRefused ?? 0);
  const signupOk = fast?.signupOk ?? 0;
  const fleetSignupQuorum = signupInstalls >= 3 && (signupFailures > 0 ? signupFailures > 2 * signupOk : !signupOk);
  const signupDays = fleetSignupQuorum ? (prior.signupDays ?? 0) + 1 : 0;

  const toolDays = (fast?.toolFaultInstalls ?? 0) >= 3 && (fast?.toolFault ?? 0) > (fast?.okTool ?? 0) ? (prior.toolDays ?? 0) + 1 : 0;

  const expected = adapter.models ?? (adapter.model ? [adapter.model] : []);
  const missing = catalogProbe.status === 'ok' && previous?.catalogDate
    ? expected.filter(id => previous?.models?.includes(id) && !catalogProbe.models?.includes(id))
    : [];
  const paid = Array.isArray(catalogProbe.paid) ? expected.filter(id => catalogProbe.paid.includes(id)) : [];

  const expired = Boolean(adapter.expires && date > adapter.expires || expected.length && expected.every(id => catalogProbe.expired?.includes(id)));
  const billingEnded = Boolean(
    catalogProbe.http === 402 || catalogProbe.status === 'billing_ended' || catalogProbe.billingEnded === true
    || liveProbe?.http === 402 || liveProbe?.status === 'billing_ended' || liveProbe?.billingEnded === true
  );
  const allDisappeared = missing.length === expected.length && missing.length > 0;
  const allPaidOrGone = !allDisappeared && expected.length > 0 && paid.length > 0
    && expected.every(id => paid.includes(id) || missing.includes(id));

  const captchaHit = isCaptchaProbe(liveProbe) || isCaptchaProbe(catalogProbe);
  const localProbeReproduced = !captchaHit && Boolean(
    liveProbe && (
      liveProbe.reproduced === true
      || ['failed', 'signup_failed', 'auth_refused', 'dead', 'unavailable', 'broken_signup'].includes(liveProbe.status)
      || (typeof liveProbe.http === 'number' && liveProbe.http >= 400)
    )
  );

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
  } else if (signupDays >= 3 && localProbeReproduced) {
    speed = 'quorum';
    reason = 'quorum signup failures reproduced locally';
  } else if (failureDays >= 3 && localProbeReproduced) {
    speed = 'quorum';
    reason = 'quorum route failures reproduced locally';
  } else if (deadDays >= 7) {
    speed = 'quorum';
    reason = 'consecutive daily probe and fleet failures';
  }

  const probation = reason ? undefined
    : toolDays >= 3 ? 'consecutive days of tool faults at fleet quorum'
    : signupDays >= 2 ? 'consecutive days of signup failures at fleet quorum'
    : failureDays >= 2 ? 'consecutive days of fleet route failures'
    : failures >= 2 ? 'consecutive daily catalog failures'
    : undefined;

  const streaks = { failures, deadDays, failureDays, signupDays, toolDays };
  const state = {
    date,
    prior: {
      failures: prior.failures,
      deadDays: prior.deadDays,
      failureDays: prior.failureDays,
      signupDays: prior.signupDays,
      toolDays: prior.toolDays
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
    captchaHit,
    localProbeReproduced,
    state
  };
}

export function classify(adapter, catalogProbe, previous, fast, date, liveProbe = undefined) {
  const eviction = classifyEviction(adapter, catalogProbe, previous, fast, date, liveProbe);
  const expected = adapter.models ?? (adapter.model ? [adapter.model] : []);
  const promotions = (catalogProbe.free ?? []).filter(id => !expected.includes(id) && !previous?.free?.includes(id));
  const { failures, deadDays, failureDays, signupDays, toolDays } = eviction.streaks;
  const http = liveProbe?.http ?? catalogProbe.http;
  const evidence = [
    ...(previous?.evidence ?? []).filter(day => day.date < date && Date.parse(date) - Date.parse(day.date) < 14 * DAY),
    {
      date,
      endpoint: catalogProbe.endpoint,
      status: catalogProbe.status,
      http,
      fleet: fast ?? null,
      expected,
      present: expected.filter(id => catalogProbe.models?.includes(id)),
      expires: adapter.expires,
      expiredModels: catalogProbe.expired,
      ...(liveProbe ? { liveProbe } : {})
    }
  ];
  return {
    state: {
      date,
      ...(catalogProbe.endpoint ?? previous?.endpoint ? { endpoint: catalogProbe.endpoint ?? previous?.endpoint } : {}),
      evidence,
      catalogDate: catalogProbe.status === 'ok' ? date : previous?.catalogDate,
      prior: eviction.state.prior,
      failures,
      deadDays,
      failureDays,
      signupDays,
      toolDays,
      models: catalogProbe.models ?? previous?.models,
      free: catalogProbe.free ?? previous?.free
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
  const liveProbes = options.probes ?? {};
  const nowMs = options.now !== undefined
    ? toTimestampMs(options.now)
    : DAY_PATTERN.test(date) ? Date.parse(`${date}T00:00:00.000Z`) : toTimestampMs(date);
  const previouslyRetired = [...(registry.retired ?? [])];
  const state = {};
  const reports = [];

  for (const adapter of registry.adapters) {
    const url = endpoint(registry, adapter);
    // Only model-list APIs are eligible. A candidate can document a disallowed
    // transport before it has an install descriptor.
    if (DISALLOWED_TRANSPORT.test([adapter.install, adapter.notes].join(' '))) {
      reports.push({ route: adapter.id, status: 'excluded transport', promotions: [], missing: [] });
      continue;
    }
    const liveProbe = liveProbes[adapter.id];
    const result = liveProbe?.catalog ?? await get(url, adapter);
    const { state: next, report } = classify(adapter, { ...result, endpoint: url }, history[adapter.id], overlay?.routes?.[adapter.id]?.fast, date, liveProbe);
    state[adapter.id] = next;
    reports.push({ ...report, endpoint: url });
  }

  const eligibleCandidates = [];
  const deferredCaptchaCandidates = [];
  const blockedGateCandidates = [];
  let candidatesChanged = false;

  for (const candidate of registry.candidates ?? []) {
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

    const url = endpoint(registry, candidate);
    const result = liveProbe?.catalog ?? await get(url, candidate);
    const expected = candidate.models ?? [];
    const prev = history[candidate.id];
    const promotions = (result.free ?? []).filter(id => !expected.includes(id) && !prev?.free?.includes(id));
    state[candidate.id] = {
      date,
      ...(url ? { endpoint: url } : {}),
      catalogDate: result.status === 'ok' ? date : prev?.catalogDate,
      status: result.status,
      models: result.models ?? prev?.models,
      free: result.free ?? prev?.free,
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
  const kept = registry.adapters.filter(a => !retiredReportById.has(a.id));
  for (const tier of ['stable', 'experimental']) {
    const before = registry.adapters.filter(a => a.tier === tier).reduce((s, a) => s + a.weight, 0);
    const remaining = kept.filter(a => a.tier === tier);
    const after = remaining.reduce((s, a) => s + a.weight, 0);
    if (after && after !== before) for (const a of remaining) a.weight = Math.min(1, a.weight * before / after);
  }
  const retiredAdapters = registry.adapters.filter(a => retiredReportById.has(a.id));
  if (retiredAdapters.length) {
    registry.adapters = kept;
    registry.retired = [...new Set([...(registry.retired ?? []), ...retiredAdapters.map(a => a.id)])];
  }
  const changed = Boolean(retiredAdapters.length || candidatesChanged);
  if (changed) {
    registry.published = new Date(Math.max((Date.parse(registry.published) || 0) + 1, nowMs)).toISOString();
  }

  const reentries = [];
  for (const id of previouslyRetired) {
    const liveProbe = liveProbes[id];
    const url = retiredEndpoint(registry, id, history[id], liveProbe);
    if (!url && !liveProbe) continue;
    const result = liveProbe?.catalog
      ?? (Array.isArray(liveProbe?.free) || Array.isArray(liveProbe?.data) ? liveProbe : await get(url, { id, retired: true }));
    const freeModels = Array.isArray(result?.free)
      ? result.free
      : Array.isArray(result?.data) ? result.data.filter(frontierOffer).map(m => m.id) : [];
    state[id] = {
      ...(history[id] ?? {}),
      date,
      ...(url ? { endpoint: url } : {}),
      retired: true,
      status: result?.status ?? 'unavailable',
      ...(result?.models ? { models: result.models } : {}),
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
  const registry = JSON.parse(await readFile(cli.registryPath, 'utf8'));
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
  const result = await scan(registry, history, signals, date, getter, { probes, now: nowMs });

  if (!cli.dryRun) {
    if (cli.historyPath) await writeFile(cli.historyPath, JSON.stringify(result.state));
    if (result.changed) await writeFile(cli.registryPath, JSON.stringify(registry, null, 2) + '\n');
  }

  const leads = result.reports.filter(r => r.retirement || r.probation || r.reentry || r.promotions.length || r.missing.length);
  if (cli.reportPath && !cli.dryRun && (leads.length || result.changed)) {
    await writeFile(cli.reportPath, JSON.stringify({
      date: result.date,
      findings: leads,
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
