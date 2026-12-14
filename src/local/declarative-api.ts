import { lookup as dnsLookup } from 'node:dns/promises';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { isDeepStrictEqual } from 'node:util';
import ipaddr from 'ipaddr.js';
import { configRoot, gruntEnv } from '../brand.js';
import {
  DAY_PATTERN,
  ID_PATTERN,
  SQUIRE_EGRESS_HOST,
  admittedModels,
  bundledModels,
  bundledRegistry,
  disabledAdapters,
  hasStaleContextRecheck,
  isDeclarativeAdapter,
  isPublicDnsHostname,
  knownAdapters,
  migratedAdapters,
  resolveRegistryMigrations,
  safeApiPath,
  safePublicHttpsOrigin
} from '../registry.js';
import type { Adapter, DeclarativeAdapter, DeclarativeAllowanceWindow, DeclarativeDailyQuota, DeclarativeMetadataCheck, Registry } from '../registry.js';
import { dispatchGate, effectiveModelScore, MIN_SERVED_CONTEXT, modelKey, noteLiveOffers, noteServedContext } from '../model-gate.js';
import { declarativeDataSharingPolicy, dataSharingAccepted } from './data-sharing.js';
import { diagnosticFetch, extractNetworkCode, observeAttemptDispatch, observeServedModel, recordTransport } from './diagnostic-types.js';
import type { SafeDiagnosticMetadata } from './diagnostic-types.js';
import type { FreeApiGrant } from './free-api.js';
import { FreeApi } from './free-api.js';
import { servedModelCheck, verifiedModelFetch } from './deepseek-response.js';
import { ModelNotFound, modelNotFound, preferredLiveModel } from './model-catalog.js';
import { MetadataFlights } from './metadata-flight.js';
import { millionSeekFunctionTools, millionSeekHistory, millionSeekReply } from './millionseek-tools.js';
import { SQUIRE_CONNECT_COMMAND } from './dependency-hints.js';
import { readPromotionalStream } from './promotional-api.js';
import { createActivityTimeout, readBoundedJson } from './http-transport.js';
import {
  declarativeGrantAllowed,
  firstWorkingGrant,
  accountIdentifier,
  readAccountGrant,
  readDeclarativeProviderGrant,
  readGrantReceipt,
  resolveSquireGrant,
  validateProviderGrant,
  validateGrantReceipt,
  writeDeclarativeProviderGrant
} from './provider-grant.js';
import { httpRetryDelay, quotaBodyDelay, readQuotaError, upstreamBusyDelay } from './quota-timing.js';
import { dailyQuotaErrorDelay, type ObservedQuota } from './quota-policy.js';
import { coalesceParallelToolCalls, compileToolSchemas, validateReturnedToolCalls, validateToolConversation } from './tool-schema.js';
import { credentialFingerprint, isVaultProvider, providerDirectOrigins, readVaultGrant, validateDirectOrigin, writeVaultEntry } from './vault.js';
import { attachCredentialFingerprint, clearDeadKeys, isDeadReference, recordDeadKey } from './dead-key.js';
import type { SquireSetupClient } from './setup-squire.js';
import { SetupRefusal } from './setup-failure.js';
import { AccountParkingError, classifyCompletionQuotaNotice, classifyHttpFailure, completionQuotaError, hasAccountBanSignal, hasAccountNoCreditSignal, hasPromptPolicySignal, hasProviderConsentRequirement, observeAvailabilityFailure, PromptPolicyRefusal, withAvailabilityFailureCapture } from './provider-error.js';
import { noModelRefusal, CatalogSizeRefusal, SourceError, claimsToolCallFinish, clampMaxTokens, completionEnding, effectiveReasoningEffort, estimatedInputTokens, extractCachedInputTokens, extractCatalogTokenLimits, extractReasoningText, lengthLimited, rateLimit, requestRefusal, stripReasoningHistory, truncatedCompletion, upstreamReasoningParams, upstreamToolSelection, withEnding } from './source-contract.js';
import { guardToolCalls } from './tool-validation.js';
import { emitStreamReasoning, emitStreamText, hasEmittedStreamText, resetUncommittedStreamReply } from './attempt-context.js';
import type { Completion, ModelRequest, ModelTokenLimits, QuotaWindow, Source, ToolCall } from './source-contract.js';

export const DECLARATIVE_STORE_LABEL = 'Grunt Free';
const MODEL_CATALOG_TTL_MS = 60_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const MODELS_MAX_BYTES = 2 * 1024 * 1024;
const COMPLETION_MAX_BYTES = 4 * 1024 * 1024;
const MONETARY_KEY_PATTERN = /(?:^|[_-])(?:cost|price|pricing|fee|fees|rate|rates|charge|charged|charges|usd|cents|billed|billing|credit|credits|multiplier|per_1m|per_1k|per_token|per_million)(?:$|[_-])/i;
const NON_MONETARY_RATE_KEYS = new Set(['win_rate']);
const PRICING_METADATA_KEYS = new Set(['unit', 'currency']);
const PRICING_PRIMARY_KEYS = new Set(['prompt', 'completion', 'input', 'output', 'request', 'token', 'input_token', 'output_token']);
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

type FailureReason = NonNullable<SafeDiagnosticMetadata['failureReason']>;
const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

export function isPublicResolvedAddress(address: string): boolean {
  if (!isIP(address)) return false;
  try { return ipaddr.process(address).range() === 'unicast'; } catch { return false; }
}

// Connection-time DNS lookup and pinned-IP HTTPS transport used by default so
// DNS rebinding or private A/AAAA records can never reach internal targets.
export const declarativeTransport = {
  lookup: dnsLookup,
  request: httpsRequest
};

export function createPublicHttpsFetcher(options: {
  lookup?: typeof dnsLookup;
  request?: typeof httpsRequest;
  beforeConnect?: () => void;
} = {}): typeof fetch {
  return async (input, init) => {
    const signal = init?.signal ?? undefined;
    signal?.throwIfAborted();
    const rawUrl = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
    let url: URL;
    try { url = new URL(rawUrl); } catch { throw new SourceError('refused', 'Invalid declarative request URL'); }
    const host = url.hostname.toLowerCase();
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash
      || (!isPublicDnsHostname(host) && host !== SQUIRE_EGRESS_HOST)) {
      throw new SourceError('refused', 'Declarative request target must be a public HTTPS host');
    }
    const resolveHost = options.lookup ?? declarativeTransport.lookup;
    const addresses = await resolveHost(host, { all: true, verbatim: true });
    signal?.throwIfAborted();
    if (!addresses.length || addresses.some(record => !isPublicResolvedAddress(record.address))) {
      throw new SourceError('refused', 'Resolved host address is not a public IP');
    }
    // Recheck registry state and expiry synchronously after DNS resolves,
    // immediately before opening the HTTPS socket.
    options.beforeConnect?.();
    const pinned = addresses[0]!;
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => { headers[key] = value; });
    headers.host = url.host;
    let bodyBuffer: Buffer | undefined;
    if (typeof init?.body === 'string') bodyBuffer = Buffer.from(init.body, 'utf8');
    else if (init?.body instanceof Uint8Array) bodyBuffer = Buffer.from(init.body);
    else if (init?.body instanceof ArrayBuffer) bodyBuffer = Buffer.from(init.body);
    if (bodyBuffer !== undefined && !('content-length' in headers)) {
      headers['content-length'] = String(bodyBuffer.length);
    }

    const makeRequest = options.request ?? declarativeTransport.request;
    return await new Promise<Response>((resolve, reject) => {
      let settled = false;
      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        reject(error);
      };
      const req = makeRequest({
        hostname: pinned.address,
        port: 443,
        path: url.pathname + url.search,
        method: init?.method ?? 'GET',
        servername: host,
        family: isIP(pinned.address),
        headers,
        ...(signal ? { signal } : {})
      }, res => {
        const status = res.statusCode ?? 500;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.destroy();
          req.destroy();
          fail(new SourceError('refused', 'Unexpected redirect from declarative endpoint'));
          return;
        }
        const responseHeaders = new Headers();
        for (const [key, value] of Object.entries(res.headers)) {
          if (value === undefined) continue;
          if (Array.isArray(value)) for (const item of value) responseHeaders.append(key, item);
          else responseHeaders.set(key, value);
        }
        if (NULL_BODY_STATUSES.has(status)) {
          res.resume();
          if (!settled) { settled = true; resolve(new Response(null, { status, headers: responseHeaders })); }
          return;
        }
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            let closed = false;
            const onData = (chunk: Buffer | string) => {
              if (closed) return;
              const bytes = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
              try { controller.enqueue(bytes); } catch { closed = true; res.destroy(); }
            };
            const onEnd = () => {
              if (closed) return;
              closed = true;
              try { controller.close(); } catch { /* Already closed. */ }
            };
            const onError = (error: Error) => {
              if (closed) return;
              closed = true;
              try { controller.error(error); } catch { /* Already closed. */ }
            };
            res.on('data', onData);
            res.once('end', onEnd);
            res.once('error', onError);
            res.once('aborted', () => onError(new Error('Upstream response aborted')));
          },
          cancel() {
            res.destroy();
            req.destroy();
          }
        });
        if (!settled) {
          settled = true;
          resolve(new Response(stream, { status, headers: responseHeaders }));
        }
      });
      req.once('error', fail);
      if (bodyBuffer !== undefined) req.end(bodyBuffer);
      else req.end();
    });
  };
}

export function isZeroPriceValue(value: unknown): boolean {
  return value === 0 || typeof value === 'string' && /^0(?:\.0+)?$/.test(value.trim());
}

export function declarativeRetired(adapter: Pick<Adapter, 'status' | 'expires'> & { id?: string }, now = Date.now()): boolean {
  return adapter.status === 'inactive' || adapter.status === 'expiring'
    || (adapter.expires === undefined ? !adapter.id || !migratedAdapters.has(adapter.id)
      : !DAY_PATTERN.test(adapter.expires) || !Number.isFinite(Date.parse(adapter.expires)) || now >= Date.parse(adapter.expires) + DAY_MS);
}

// Recursively reject any nonzero monetary field in catalog offers, completions,
// or stream events, even when accompanied by a `free` / `is_free` flag.
export function hasNonZeroMonetaryField(value: unknown, insideMonetary = false, depth = 0): boolean {
  if (depth > 8) return true;
  if (value === undefined || value === null) return false;
  if (Array.isArray(value)) {
    return value.some(item => hasNonZeroMonetaryField(item, insideMonetary, depth + 1));
  }
  if (typeof value !== 'object') {
    return insideMonetary && !isZeroPriceValue(value);
  }
  for (const [key, fieldValue] of Object.entries(value as Record<string, unknown>)) {
    if (fieldValue === undefined || fieldValue === null) continue;
    const monetary = insideMonetary || !NON_MONETARY_RATE_KEYS.has(key.toLowerCase()) && MONETARY_KEY_PATTERN.test(key);
    if (typeof fieldValue === 'object') {
      if (hasNonZeroMonetaryField(fieldValue, monetary, depth + 1)) return true;
      continue;
    }
    if (monetary) {
      if (PRICING_METADATA_KEYS.has(key) && typeof fieldValue === 'string') continue;
      if (!isZeroPriceValue(fieldValue)) return true;
    }
  }
  return false;
}

// Refuse any response usage/body/stream payload that reports a non-zero monetary cost.
export function isUsageZeroCost(record: Record<string, unknown>): boolean {
  return !hasNonZeroMonetaryField(record);
}

// A model list row that publishes a context size below the shared floor cannot
// route, whatever the model's card says. Rows that publish none fall back to the registry.
export function servesEnoughContext(offer: Record<string, unknown>, route?: string): boolean {
  const served = extractCatalogTokenLimits(offer)?.contextWindow;
  if (route && typeof offer.id === 'string') noteServedContext(route, offer.id, served);
  return served === undefined || served >= MIN_SERVED_CONTEXT;
}
export function isCompatibleCatalogOffer(
  adapter: DeclarativeAdapter,
  row: Record<string, unknown>,
  now = Date.now(),
  noteRoute?: string
): boolean {
  const config = adapter.declarative.compatibleApi;
  if (!config || typeof row.id !== 'string') return false;
  const verify = !adapter.model && !adapter.models ? undefined : servedModelCheck(config);
  if (verify && !verify(row.id)) return false;
  if (row.is_free === false || row.free === false) return false;
  const accountCovered = config.billingChecks?.length && adapter.declarative.zeroPriceCheck === 'none'
    ? servedModelCheck(config) : undefined;
  const freeOk = accountCovered
    ? accountCovered(row.id) || isCatalogOfferZeroPrice(row, adapter.declarative.minContextLength, now)
    : adapter.declarative.zeroPriceCheck === 'none' && !hasNonZeroMonetaryField(row)
      || isCatalogOfferZeroPrice(row, adapter.declarative.minContextLength, now);
  if (!freeOk) return false;
  return servesEnoughContext(row, noteRoute);
}

// Verify a single /models catalog entry carries positive zero-price proof and no paid pricing fields.
export function isCatalogOfferZeroPrice(offer: Record<string, unknown>, minContextLength?: number, now = Date.now(), nestedFreeFlag = false): boolean {
  if (offer.is_free !== undefined && offer.is_free !== true) return false;
  if (offer.free !== undefined && offer.free !== true) return false;
  const { free: freePricing, ...otherPricing } = object(offer.pricing);
  const catalogFreeFlag = nestedFreeFlag && freePricing === true;
  if (hasNonZeroMonetaryField(catalogFreeFlag ? { ...offer, pricing: otherPricing } : offer)) return false;
  if (typeof offer.expiration_date === 'string') {
    const parsed = Date.parse(offer.expiration_date);
    if (!Number.isFinite(parsed) || now >= parsed) return false;
  }
  const capabilities = object(offer.capabilities);
  if (capabilities.tool_calling === false) return false;
  if (minContextLength !== undefined) {
    const value = offer.context_length ?? offer.context_window;
    const context = catalogFreeFlag && typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
    if (!count(context) || context < minContextLength) return false;
  }

  let positiveProof = offer.is_free === true || offer.free === true
    || (offer.price !== undefined && isZeroPriceValue(offer.price))
    || (offer.cost !== undefined && isZeroPriceValue(offer.cost))
    || (offer.model_price !== undefined && isZeroPriceValue(offer.model_price)) || catalogFreeFlag;

  if (offer.pricing !== undefined) {
    if (offer.pricing === null || typeof offer.pricing !== 'object' || Array.isArray(offer.pricing)) return false;
    const pricing = catalogFreeFlag ? otherPricing : offer.pricing as Record<string, unknown>;
    let seenZeroPriceField = false;
    for (const [key, value] of Object.entries(pricing)) {
      if (value === undefined || value === null) continue;
      if (PRICING_METADATA_KEYS.has(key) && typeof value === 'string') continue;
      if (typeof value === 'object') continue;
      if (!isZeroPriceValue(value)) return false;
      if (PRICING_PRIMARY_KEYS.has(key) || MONETARY_KEY_PATTERN.test(key) || typeof value === 'number' || typeof value === 'string') {
        seenZeroPriceField = true;
      }
    }
    if (seenZeroPriceField) positiveProof = true;
  }
  return positiveProof;
}

function metadataValue(body: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((value, key) => {
    const parent = object(value);
    return Object.hasOwn(parent, key) ? parent[key] : undefined;
  }, body);
}

function matchesMetadata(check: DeclarativeMetadataCheck, body: unknown, headers: Headers, now: number): boolean {
  if (check.freshness) {
    const value = metadataValue(body, check.freshness.path);
    if (typeof value !== 'string' || !(Math.abs(now - Date.parse(value)) <= check.freshness.maxAgeMs)) return false;
  }
  return Object.entries(check.equals ?? {}).every(([path, expected]) => metadataValue(body, path) === expected)
    && Object.entries(check.equalsIfPresent ?? {}).every(([path, expected]) => {
      const value = metadataValue(body, path);
      return value === undefined || value === expected;
    })
    && Object.entries(check.includes ?? {}).every(([path, expected]) => {
      const value = metadataValue(body, path);
      return Array.isArray(value) && value.includes(expected);
    })
    && Object.entries(check.includesIfPresent ?? {}).every(([path, expected]) => {
      const value = metadataValue(body, path);
      return value === undefined || Array.isArray(value) && value.includes(expected);
    })
    && (check.zero ?? []).every(path => isZeroPriceValue(metadataValue(body, path)))
    && Object.entries(check.minInteger ?? {}).every(([path, minimum]) => {
      const value = metadataValue(body, path);
      return count(value) && value >= minimum;
    })
    && Object.entries(check.headers ?? {}).every(([name, value]) => headers.get(name) === value);
}

function declarativeFingerprint(adapter: DeclarativeAdapter) {
  return {
    id: adapter.id,
    kind: adapter.kind,
    modalities: adapter.modalities,
    install: adapter.install,
    model: adapter.model,
    models: adapter.models,
    signup: adapter.signup,
    status: adapter.status,
    expires: adapter.expires,
    declarative: adapter.declarative
  };
}

function sameDeclarativeEntry(a: DeclarativeAdapter, b: DeclarativeAdapter): boolean {
  return isDeepStrictEqual(declarativeFingerprint(a), declarativeFingerprint(b));
}

export function matchesDeclarativeModel(returned: unknown, expected: string, headers?: Headers): boolean {
  if (typeof returned !== 'string' || !returned) return false;
  if (returned === expected) return true;
  // Gateways like OrcaRouter echo the upstream vendor's bare model ID in JSON
  // while attesting the exact routed free model with zero fallback via header.
  const routeHeader = headers?.get('x-orca-route');
  if (routeHeader) {
    const parts = routeHeader.split(';').map(part => part.trim());
    const routed = parts.find(part => part.startsWith('model='))?.slice('model='.length);
    const fallback = parts.find(part => part.startsWith('fallback='))?.slice('fallback='.length);
    if (routed === expected && fallback === '0') {
      const bare = expected.replace(/^[^/]+\//, '').replace(/(?::free|-free)$/i, '');
      if (bare && returned === bare) return true;
    }
  }
  return false;
}

// Exact extra Squire vault allowed_hosts verified during live provider trials
// when a provider's signup host is a subdomain (not the apex) or key creation
// occurs on a second verified provider host. Never infer shared parent domains.
const VERIFIED_DECLARATIVE_VAULT_HOSTS: Readonly<Record<string, {
  apiHost: string;
  signupHost: string;
  extra: readonly string[];
}>> = {
  anyapi: { apiHost: 'api.anyapi.ai', signupHost: 'dash.anyapi.ai', extra: ['*.anyapi.ai'] },
  exaone: { apiHost: 'api.exaone.ai', signupHost: 'id.exaone.ai', extra: ['docs.exaone.ai', '*.exaone.ai'] },
  orcarouter: { apiHost: 'api.orcarouter.ai', signupHost: 'www.orcarouter.ai', extra: ['*.orcarouter.ai'] }
};

export function isDeclarativeAllowedHost(adapterId: string, host: string, apiHost: string, signupHost: string): boolean {
  const normalized = host.toLowerCase();
  const normalizedApi = apiHost.toLowerCase();
  const normalizedSignup = signupHost.toLowerCase();
  if (normalized === normalizedApi || normalized === normalizedSignup || normalized === `*.${normalizedSignup}`) {
    return true;
  }
  const verified = Object.hasOwn(VERIFIED_DECLARATIVE_VAULT_HOSTS, adapterId)
    ? VERIFIED_DECLARATIVE_VAULT_HOSTS[adapterId]
    : undefined;
  return !!verified
    && verified.apiHost === normalizedApi
    && verified.signupHost === normalizedSignup
    && verified.extra.includes(normalized);
}

export function declarativeSquireStore(adapter: DeclarativeAdapter) {
  if (adapter.declarative.anonymousGateway || adapter.declarative.compatibleApi?.accountPath) return undefined;
  const origin = safePublicHttpsOrigin(adapter.declarative.baseUrl);
  if (!origin) return undefined;
  const setup = adapter.declarative.compatibleApi?.setup;
  return {
    service: adapter.declarative.vaultService ?? adapter.id,
    label: setup?.label ?? DECLARATIVE_STORE_LABEL,
    api_hosts: setup?.hosts ?? [new URL(origin).hostname],
    auth_shape: 'bearer' as const
  };
}

function validCalls(value: unknown, checkArguments = true): value is ToolCall[] {
  if (!Array.isArray(value) || value.length > 128) return false;
  const ids = new Set<string>();
  return value.every(item => {
    const call = object(item), fn = object(call.function);
    if (typeof call.id !== 'string' || !call.id || ids.has(call.id) || call.type !== 'function'
      || typeof fn.name !== 'string' || !fn.name || typeof fn.arguments !== 'string') return false;
    ids.add(call.id);
    if (!checkArguments) return true;
    try {
      const parsed: unknown = JSON.parse(fn.arguments);
      return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed);
    } catch { return false; }
  });
}

function buildCompletion(text: string, calls: ToolCall[], usage: Record<string, unknown>, model: string | undefined, finish?: unknown, reasoning?: string): Completion {
  const inputTokens = count(usage.prompt_tokens) ? usage.prompt_tokens : undefined;
  const outputTokens = count(usage.completion_tokens) ? usage.completion_tokens : undefined;
  const cachedInputTokens = extractCachedInputTokens(usage, inputTokens);
  return withEnding({
    ...(model ? { servedModel: model, free: true } : {}),
    text,
    ...(reasoning ? { reasoning } : {}),
    ...(calls.length ? { calls } : {}),
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens })
  }, completionEnding(finish, usage, calls.length > 0));
}

export interface DeclarativeApiOptions {
  directory?: string;
  registry?: () => Registry;
  adapter?: () => DeclarativeAdapter | undefined;
  fetcher?: typeof fetch;
  lookup?: typeof dnsLookup;
  httpsRequest?: typeof httpsRequest;
  now?: () => number;
  loadGrant?: () => Promise<FreeApiGrant>;
  timeout?: number;
  maxReasoningOnlyMs?: number;
}

interface DailyAllowance extends QuotaWindow {
  limit: number;
  used: number;
  remaining: number;
}

function dailyAllowance(config: DeclarativeDailyQuota, body: unknown, headers: Headers, now: number): DailyAllowance | undefined {
  const fromHeaders = config.from === 'modelsHeaders';
  const resetAt = new Date(now).setUTCHours(24, 0, 0, 0);
  const startedAt = resetAt - DAY_MS;
  if (fromHeaders ? Date.parse(headers.get(config.reset) ?? '') !== resetAt
    : metadataValue(body, config.reset) !== new Date(startedAt).toISOString().slice(0, 10)) return;
  const read = (path: string) => {
    if (!fromHeaders) return metadataValue(body, path);
    const value = headers.get(path);
    return value !== null && /^\d+$/.test(value) ? Number(value) : undefined;
  };
  const limit = read(config.limit), used = read(config.used), remaining = read(config.remaining);
  if (!count(limit) || !count(used) || !count(remaining) || used > limit || remaining !== limit - used
    || (fromHeaders ? limit < config.tokens : limit !== config.tokens)) return;
  return { startedAt, resetAt, limit, used, remaining };
}

interface PreflightEvidence {
  adapter: DeclarativeAdapter;
  grant: FreeApiGrant;
  candidates?: { model: string; limits?: ModelTokenLimits }[];
  fixedModel?: string;
  accountLimits?: ModelTokenLimits;
  catalogBody?: Record<string, unknown>;
  allowance?: DailyAllowance;
  offerDeadline?: number;
  checkedAvailability: boolean;
}

interface VerifiedAccess {
  adapter: DeclarativeAdapter;
  model: string;
  grant: FreeApiGrant;
  limits?: ModelTokenLimits;
  catalogInputCeiling?: number;
  allowance?: DailyAllowance;
  offerDeadline?: number;
}

function inputCeiling(contextWindow?: number) {
  if (contextWindow !== undefined) return contextWindow - Math.min(4096, Math.floor(contextWindow / 4));
}

interface AccountAllowance {
  enabled: boolean;
  exhausted: boolean;
  window?: QuotaWindow;
}

function accountAllowance(config: DeclarativeAllowanceWindow, value: Record<string, unknown>, now: number): AccountAllowance {
  const timestamp = (input: unknown) => typeof input === 'string'
    && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(input) ? Date.parse(input) : NaN;
  const startedAt = timestamp(value[config.start]);
  const resetAt = config.reset.map(key => timestamp(value[key])).find(Number.isFinite);
  const window = resetAt !== undefined && resetAt > startedAt && startedAt > 0 && startedAt <= now
    && resetAt >= now - config.staleSeconds * 1000 && resetAt - startedAt <= 31 * DAY_MS ? { startedAt, resetAt } : undefined;
  return { enabled: value[config.enabled] === true, exhausted: value[config.exhausted] === true, ...(window ? { window } : {}) };
}

export function bundledDeclarativeEntry(id: string): DeclarativeAdapter | undefined {
  const adapter = resolveRegistryMigrations(bundledRegistry).adapters.find(entry => entry.id === id);
  return isDeclarativeAdapter(adapter) ? adapter : undefined;
}

// Generic OpenAI-compatible free-API source driven solely by validated registry
// data. Enforces HTTPS origin pinning, connection-time public IP resolution,
// Squire grant host checks, data-sharing receipts, optional live /models
// zero-price verification, TOCTOU entry pinning, exact pinned model attestation,
// zero-cost checks across completions and every SSE event, native function
// tools, and enforcement of promotion deadlines.
export class DeclarativeApi implements Source {
  readonly inferenceOnly = true;
  readonly supportsFunctionTools = true;
  private readonly shutdown = new AbortController();
  private readonly metadata = new MetadataFlights();
  private quota?: DailyAllowance;
  private observed?: ObservedQuota;
  private cached: { key: string; at: number; evidence: PreflightEvidence } | undefined;
  private catalog: { key: string; until: number; metadata: { body: Record<string, unknown>; headers: Headers } } | undefined;
  private catalogCeiling: { adapter: DeclarativeAdapter; tokens: number; until: number } | undefined;
  private accountAllowance: { key: string; value: AccountAllowance } | undefined;
  private allowanceKey: string | undefined;
  private compatibleClient: { key: string; client: FreeApi; active: number } | undefined;
  private readonly retiringClients = new Set<FreeApi>();

  constructor(readonly id: string, private options: DeclarativeApiOptions = {}) {
    if (!ID_PATTERN.test(id) || knownAdapters.has(id) && !migratedAdapters.has(id) || disabledAdapters.has(id)) {
      throw new Error(`Invalid declarative adapter id: ${id}`);
    }
  }

  get reportsProgress(): boolean {
    const config = this.entry()?.declarative;
    return config?.stream === true || config?.compatibleApi?.reportStream === true;
  }
  get reportsOutput(): boolean { return this.reportsProgress; }
  get availabilityTimeoutMs() { return this.entry()?.declarative.compatibleApi?.liveHealthProbe ? 30000 : undefined; }
  get slowUpstream() { return this.entry()?.declarative.streamTiming?.slowUpstream; }
  get maxRequestBytes() { return this.entry()?.declarative.maxRequestBytes; }
  get maxInputTokens() {
    const ceiling = this.catalogCeiling;
    if (!ceiling || ceiling.until <= this.now) return;
    const current = this.entry();
    if (current && sameDeclarativeEntry(ceiling.adapter, current)) return ceiling.tokens;
  }

  private observeCatalogCeiling(adapter: DeclarativeAdapter, tokens: number | undefined, metadata?: Record<string, unknown>) {
    // Expire this ceiling with the metadata so a route skipped for size can be checked again.
    const catalog = this.catalog;
    const until = catalog && catalog.metadata.body === metadata ? catalog.until : this.now + MODEL_CATALOG_TTL_MS;
    this.catalogCeiling = tokens === undefined ? undefined : { adapter, tokens, until };
  }

  quotaWindow(): QuotaWindow | undefined {
    const window = this.accountAllowance?.value.window;
    if (window && window.resetAt > this.now) return window;
    return this.quota && { startedAt: this.quota.startedAt, resetAt: this.quota.resetAt };
  }
  quotaObserved(): ObservedQuota | undefined { return this.observed && { ...this.observed }; }

  private observeDailyQuota(config: DeclarativeDailyQuota, body: unknown, headers: Headers) {
    const now = this.now;
    const allowance = dailyAllowance(config, body, headers, now);
    if (allowance) {
      this.quota = allowance;
      this.observed = { unit: 'tokens', limit: allowance.limit, used: allowance.used, remaining: allowance.remaining,
        observedAt: now, source: config.from === 'account' ? 'provider_api' : 'provider_header' };
    }
    return allowance;
  }

  private exhausted(allowance: DailyAllowance) {
    return new SourceError('quota', `${this.id} free allowance is insufficient`, Math.max(1, Math.ceil((allowance.resetAt - this.now) / 1000)));
  }

  acceptsRequest(request: ModelRequest): boolean {
    return !this.entry()?.declarative.publicContextOnly
      || request.publicContext === true && !request.handoffPrompt && !request.imageInput;
  }

  private get now(): number {
    return (this.options.now ?? Date.now)();
  }

  private transport(beforeConnect?: () => void): typeof fetch {
    return this.options.fetcher ?? createPublicHttpsFetcher({
      ...(this.options.lookup ? { lookup: this.options.lookup } : {}),
      ...(this.options.httpsRequest ? { request: this.options.httpsRequest } : {}),
      ...(beforeConnect ? { beforeConnect } : {})
    });
  }

  private assertActiveEntry(expected: DeclarativeAdapter, model?: string): void {
    const current = this.entry();
    const matches = () => current && model && (current.model
      ? admittedModels(current, this.options.registry?.()).includes(model)
      : preferredLiveModel(current, undefined, [model], this.options.registry?.()) === model);
    if (!current || declarativeRetired(current, this.now) || !sameDeclarativeEntry(expected, current)
      || model !== undefined && !dispatchGate.exit(matches)) {
      throw new SourceError('refused', `${this.id} declarative free offer expired or changed before connection`);
    }
    if (model !== undefined && !matches()) throw noModelRefusal(`${this.id} has no admitted live model`);
  }

  private entry(): DeclarativeAdapter | undefined {
    const { adapter, registry } = this.options;
    const candidate = adapter ? adapter() : registry ? resolveRegistryMigrations(registry()).adapters.find(entry => entry.id === this.id) : bundledDeclarativeEntry(this.id);
    if (!isDeclarativeAdapter(candidate) || candidate.id !== this.id) return undefined;
    const scores = registry?.().modelScores ?? bundledModels;
    // Context is checked against the provider's own catalog when a model is selected.
    if (candidate.model && effectiveModelScore(this.id, candidate.model, scores, MIN_SERVED_CONTEXT) < 0) return undefined;
    if (!safePublicHttpsOrigin(candidate.declarative.baseUrl) || !safeApiPath(candidate.declarative.apiPath)) return undefined;
    if (candidate.declarative.zeroPriceCheck === 'models_catalog' && !safeApiPath(candidate.declarative.modelsEndpoint)) return undefined;
    return structuredClone(candidate);
  }

  private async approved(adapter: DeclarativeAdapter) {
    return adapter.declarative.compatibleApi?.noConsent === true
      || dataSharingAccepted(this.id, [declarativeDataSharingPolicy(adapter)]);
  }

  private async compatibleGrant(adapter: DeclarativeAdapter) {
    if (!isVaultProvider(this.id)) throw new Error('Invalid compatible provider');
    const directory = this.options.directory ?? configRoot();
    const { receipt, accountPath } = adapter.declarative.compatibleApi!;
    const supplied = this.options.loadGrant ? await this.options.loadGrant() : undefined;
    if (receipt) return supplied ? validateGrantReceipt(this.id, receipt, supplied) : readGrantReceipt(this.id, receipt, directory);
    if (accountPath) {
      const raw = supplied ?? await readAccountGrant(this.id, accountPath.field, directory);
      const grant = validateProviderGrant(raw);
      const account = accountIdentifier(object(raw)[accountPath.field]);
      return { ...grant, base_url: `${grant.base_url}${accountPath.prefix}/${account}${accountPath.suffix}` };
    }
    return validateProviderGrant(supplied ?? await readDeclarativeProviderGrant(this.id, directory));
  }

  private async grant() {
    return validateProviderGrant(await (this.options.loadGrant?.() ?? readDeclarativeProviderGrant(this.id, this.options.directory ?? configRoot())));
  }

  async hasConfiguredAccess() {
    const adapter = this.entry();
    if (!adapter) return false;
    try {
      if (adapter.declarative.compatibleApi) await this.compatibleGrant(adapter);
      else await this.grant();
      return true;
    } catch { return false; }
  }

  private async readCompatibleMetadata(grant: FreeApiGrant, path: string, endpoint: 'account' | 'models', caller?: AbortSignal) {
    const signal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(5000), ...(caller ? [caller] : [])]);
    const response = await diagnosticFetch(this.options.fetcher ?? fetch, this.id, endpoint)(`${grant.base_url}${path}`, {
      headers: { Authorization: `Bearer ${grant.token}` }, redirect: 'error', signal
    });
    if (!response.ok) { await response.body?.cancel(); return {}; }
    return readBoundedJson(response, signal, MODELS_MAX_BYTES);
  }

  private compatibleAllowance(config: DeclarativeAllowanceWindow, grant: FreeApiGrant, caller?: AbortSignal) {
    const key = credentialFingerprint(grant);
    this.allowanceKey = key;
    if (this.accountAllowance?.key !== key) this.accountAllowance = undefined;
    return this.metadata.run(key, async signal => {
      const body = await this.readCompatibleMetadata(grant, config.path, 'account', signal);
      const value = accountAllowance(config, body, this.now);
      if (this.allowanceKey === key) this.accountAllowance = { key, value };
      return value;
    }, caller);
  }

  // An account allowance read is metadata. Without a real refusal it only reports the window reset for status.
  // With one, only the provider's own retry hint can bench the route: an allowance window can be days long
  // while the provider keeps answering.
  private allowanceExhausted(config: DeclarativeAllowanceWindow, allowance: AccountAllowance, original?: SourceError) {
    const remaining = allowance.window ? Math.ceil((allowance.window.resetAt - this.now) / 1000) : undefined;
    const retry = original?.retryAfter ?? (remaining !== undefined && remaining <= 0 ? config.staleSeconds : remaining);
    return new SourceError('quota', `${this.id} reports that its free allowance is exhausted`,
      retry, original?.output, original?.diagnostics);
  }

  private readModelCatalog(adapter: DeclarativeAdapter, grant: FreeApiGrant, read: (signal: AbortSignal) => Promise<{ body: Record<string, unknown>; headers: Headers }>,
    caller?: AbortSignal, refresh = false) {
    const key = JSON.stringify([credentialFingerprint(grant), declarativeFingerprint(adapter)]);
    if (refresh && this.catalog?.key === key) this.catalog = undefined;
    if (this.catalog?.key === key && this.catalog.until > this.now) return Promise.resolve(this.catalog.metadata);
    return this.metadata.run(`catalog:${key}`, async signal => {
      const metadata = await read(signal);
      if (Array.isArray(metadata.body.data)) this.catalog = { key, until: this.now + MODEL_CATALOG_TTL_MS, metadata };
      return metadata;
    }, caller, undefined, () => this.metadataTimeout('models'));
  }

  private async compatibleModel(adapter: DeclarativeAdapter, grant: FreeApiGrant, signal?: AbortSignal, rejected?: string): Promise<{ model: string; limits?: ModelTokenLimits } | undefined> {
    const config = adapter.declarative.compatibleApi!;
    const path = config.catalogAvailabilityPath;
    if (!path) {
      if (!adapter.model) return;
      if (dispatchGate.getStore() && !admittedModels(adapter, this.options.registry?.()).includes(adapter.model)) {
        throw noModelRefusal(`${this.id} has no admitted live model`);
      }
      return { model: adapter.model };
    }
    const { body } = await this.readModelCatalog(adapter, grant, async shared => ({
      body: await this.readCompatibleMetadata(grant, path, 'models', shared), headers: new Headers()
    }), signal, rejected !== undefined || hasStaleContextRecheck(adapter, this.options.registry?.()));
    const { data } = body;
    if (!Array.isArray(data)) return;
    const verifiedRows = data.map(object).filter(row => isCompatibleCatalogOffer(adapter, row, this.now, this.id));
    noteLiveOffers(this.id, verifiedRows.map(row => String(row.id)));
    const liveRows = rejected ? verifiedRows.filter(row => row.id !== rejected) : verifiedRows;
    const selected = preferredLiveModel(adapter, undefined, liveRows.map(row => String(row.id)), this.options.registry?.());
    if (!selected) throw noModelRefusal(`${this.id} has no admitted live model`);
    const limits = extractCatalogTokenLimits(liveRows.find(row => String(row.id) === selected));
    this.assertActiveEntry(adapter);
    this.observeCatalogCeiling(adapter, inputCeiling(limits?.contextWindow), body);
    return { model: selected, ...(limits ? { limits } : {}) };
  }

  private async compatibleAvailable(adapter: DeclarativeAdapter, signal?: AbortSignal) {
    if (!await this.approved(adapter)) {
      this.allowanceKey = undefined;
      this.accountAllowance = undefined;
      return false;
    }
    const config = adapter.declarative.compatibleApi!;
    const grant = await this.compatibleGrant(adapter);
    signal?.throwIfAborted();
    if (!await this.compatibleModel(adapter, grant, signal)) return false;
    if (!config.allowance) return true;
    const allowance = await this.compatibleAllowance(config.allowance, grant, signal);
    if (allowance.enabled && allowance.exhausted) throw this.allowanceExhausted(config.allowance, allowance);
    return allowance.enabled;
  }

  private async completeCompatible(adapter: DeclarativeAdapter, request: ModelRequest, signal: AbortSignal, output?: () => void, rejected?: string) {
    const config = adapter.declarative.compatibleApi!;
    if (!await this.approved(adapter)) {
      this.allowanceKey = undefined;
      this.accountAllowance = undefined;
      throw new SourceError('refused', `${this.id} data sharing is not approved; rerun usegrunt setup`);
    }
    const grant = await this.compatibleGrant(adapter).catch(() => undefined);
    signal.throwIfAborted();
    if (this.shutdown.signal.aborted) throw new SourceError('cancelled', `${this.id} source closed`);
    if (!grant) {
      const missing = new SourceError('logged_out', `${this.id} access is not configured. Run: usegrunt add ${this.id}`);
      missing.failureCause = 'unconfigured';
      throw missing;
    }
    this.assertActiveEntry(adapter);
    // A cached allowance read never stops a request; the provider decides.
    const selected = await this.compatibleModel(adapter, grant, signal, rejected);
    if (!selected) throw new SourceError('refused', `${this.id} currently offers no verified free model`);
    const { model, limits } = selected;
    this.assertActiveEntry(adapter, model);
    const ceiling = inputCeiling(limits?.contextWindow);
    if (request.model === 'grunt' && ceiling !== undefined && estimatedInputTokens(request) > ceiling) {
      throw new CatalogSizeRefusal(`${this.id} request exceeds its model context limit`);
    }
    const legacyVerify = servedModelCheck(config);
    const verify = !adapter.model && !adapter.models
      ? (value: unknown) => typeof value === 'string' && modelKey(value) === modelKey(model)
        || Boolean(legacyVerify?.(model) && legacyVerify?.(value))
      : legacyVerify;
    const clientKey = JSON.stringify([declarativeFingerprint(adapter), model]);
    if (this.compatibleClient && this.compatibleClient.key !== clientKey) {
      const previous = this.compatibleClient;
      this.compatibleClient = undefined;
      if (previous.active === 0) void previous.client.close().catch(() => {});
      else this.retiringClients.add(previous.client);
    }
    const entry = this.compatibleClient ??= {
      key: clientKey,
      active: 0,
      client: new FreeApi(this.id, {
        endpoint: { model, path: adapter.declarative.apiPath },
        allowStream: adapter.declarative.stream === true,
        preserveFinish: config.preserveFinish === true,
        // Workers AI Gemma may ignore a named choice object. Its required
        // mode can enforce the same choice with just the selected function.
        namedToolChoiceAsRequired: this.id === 'cloudflare',
        ...(adapter.declarative.reasoning ? { reasoning: adapter.declarative.reasoning } : {}),
        ...((this.options.timeout ?? adapter.declarative.timeoutMs) !== undefined ? { timeout: this.options.timeout ?? adapter.declarative.timeoutMs } : {}),
        ...(verify ? { fetcher: verifiedModelFetch(verify, this.options.fetcher), verifyModel: verify }
          : { ...(this.options.fetcher ? { fetcher: this.options.fetcher } : {}), verifyModel: value => value === model })
      })
    };
    entry.active += 1;
    try {
      // The compatible client reports parsed SSE progress even for registry
      // entries that only set stream. JSON replies never invoke the callback.
      return await entry.client.completeWithGrant({ ...request, model: this.id }, signal, grant, output, limits);
    } catch (error) {
      if (config.catalogAvailabilityPath && modelNotFound(error) && !signal.aborted) throw new ModelNotFound(this.id, model);
      if (!config.allowance || !(error instanceof SourceError) || error.code !== 'quota' || signal.aborted) throw error;
      const allowance = await this.compatibleAllowance(config.allowance, grant, signal).catch(() => undefined);
      signal.throwIfAborted();
      if (allowance?.enabled && allowance.exhausted) throw this.allowanceExhausted(config.allowance, allowance, error);
      throw error;
    } finally {
      entry.active -= 1;
      if (entry.active === 0 && this.retiringClients.delete(entry.client)) {
        void entry.client.close().catch(() => {});
      }
    }
  }

  private isContextLimitError(status: number, body: Record<string, unknown>): boolean {
    if (status === 413) return true;
    if (status !== 400) return false;
    for (const scope of [body, object(body.error)]) {
      const code = typeof scope.code === 'string' ? scope.code : '';
      const type = typeof scope.type === 'string' ? scope.type : '';
      const message = typeof scope.message === 'string' ? scope.message : '';
      const metadata = object(scope.metadata);
      const reason = typeof metadata.reason === 'string' ? metadata.reason : '';
      if (reason === 'err_free_prompt_cap') return true;
      if (/^(?:context_length_exceeded|prompt_too_long|request_too_large|max_tokens_exceeded)$/i.test(code)
        || /^(?:context_length_exceeded|prompt_too_long|request_too_large)$/i.test(type)) return true;
      if (/\b(?:maximum context length|context[_ ]length[_ ]exceeded|context window|prompt is too long|too many (?:input )?tokens|exceeds? (?:the )?(?:max(?:imum)? )?(?:context|input|token|prompt)|input(?: length| tokens)? (?:exceed|too long)|max(?:imum)? (?:input )?tokens? (?:is|of|limit))\b/i.test(message)) {
        return true;
      }
    }
    return false;
  }

  private async responseFailure(response: Response, endpoint: 'account' | 'models' | 'chat.completions', adapter: DeclarativeAdapter, model?: string, grant?: FreeApiGrant): Promise<never> {
    const body = await readQuotaError(response);
    if (endpoint === 'chat.completions' && hasPromptPolicySignal(body)) {
      throw new PromptPolicyRefusal(`${this.id} refused the prompt`, {
        httpStatus: response.status, transport: 'http', httpMethod: 'POST', endpointLabel: endpoint, failureReason: 'refusal'
      });
    }
    if (model && adapter.declarative.modelsEndpoint && (response.status === 404 || body.code === 'model_not_found' || object(body.error).code === 'model_not_found')) {
      throw new ModelNotFound(this.id, model);
    }
    if (endpoint === 'chat.completions' && this.isContextLimitError(response.status, body)) {
      throw new SourceError('refused', `${this.id} rejected prompt exceeding its context limit`, undefined, undefined, {
        httpStatus: response.status,
        transport: 'http',
        httpMethod: 'POST',
        endpointLabel: endpoint,
        // A 413 rejects the body bytes; only a context-length error measures tokens.
        failureReason: response.status === 413 ? 'request_size' : 'request_context'
      });
    }
    const now = this.now;
    if (endpoint === 'chat.completions' && response.status === 503) {
      const delay = upstreamBusyDelay(response.headers, body, now);
      if (delay !== undefined) {
        throw rateLimit(new SourceError('quota', `${this.id} upstream is busy`, delay, undefined,
          { httpStatus: response.status, transport: 'http', httpMethod: 'POST', endpointLabel: endpoint }));
      }
    }
    const details = object(body.error);
    const retry = httpRetryDelay(response.headers, response.status, now)
      ?? ([402, 429].includes(response.status)
        ? quotaBodyDelay(body, now) ?? dailyQuotaErrorDelay(this.id, details.code ?? body.code, details.type ?? body.type, now)
        : undefined);
    const failure = classifyHttpFailure({
      source: this.id,
      status: response.status,
      accountBanned: hasAccountBanSignal(body, response.status),
      accountNoCredit: hasAccountNoCreditSignal(body, response.status),
      consentRequired: hasProviderConsentRequirement(body),
      ...(retry === undefined ? {} : { retryAfter: retry }),
      httpMethod: endpoint === 'chat.completions' ? 'POST' : 'GET',
      endpointLabel: endpoint
    });
    throw grant ? attachCredentialFingerprint(failure, grant) : failure;
  }

  private metadataTimeout(endpoint: 'account' | 'models'): SourceError {
    const failure = new SourceError('timeout', `${this.id} ${endpoint} check timed out`, undefined, undefined, {
      transport: 'http',
      httpMethod: 'GET',
      endpointLabel: endpoint,
      failureReason: 'deadline'
    });
    failure.replay = 'safe';
    failure.failureCause = 'transient';
    return failure;
  }

  private async verifiedAccess(caller?: AbortSignal, availability = false, rejected?: string): Promise<VerifiedAccess | undefined> {
    const adapter = this.entry();
    if (!adapter || declarativeRetired(adapter, this.now)) return undefined;
    const policy = declarativeDataSharingPolicy(adapter);
    if (!dataSharingAccepted(this.id, [policy])) return undefined;
    const grant = await this.grant();
    const config = adapter.declarative;
    const directOrigins = migratedAdapters.has(this.id) && isVaultProvider(this.id) ? providerDirectOrigins(this.id) : [];
    if (!declarativeGrantAllowed(grant, config.baseUrl) && !directOrigins.includes(grant.base_url)) return undefined;
    if (config.directKeyPrefix && new URL(grant.base_url).hostname !== SQUIRE_EGRESS_HOST
      && (!grant.token.startsWith(config.directKeyPrefix) || !/^[A-Za-z0-9_-]+$/.test(grant.token.slice(config.directKeyPrefix.length)))) return undefined;

    const staleContext = hasStaleContextRecheck(adapter, this.options.registry?.());
    if (!config.dailyQuota) {
      const evidence = await this.checkMetadata(adapter, grant, availability, caller, rejected !== undefined || staleContext);
      return evidence && this.selectVerifiedAccess(evidence, rejected);
    }
    const now = this.now;
    const key = JSON.stringify([credentialFingerprint(grant), declarativeFingerprint(adapter)]);
    const cached = this.cached;
    if (!rejected && !staleContext && cached?.key === key && config.preflightCacheMs && now >= cached.at && now - cached.at < config.preflightCacheMs
      && now < (cached.evidence.allowance?.resetAt ?? Infinity)
      && (!availability || !config.account?.availabilityOnly || cached.evidence.checkedAvailability)) {
      return this.selectVerifiedAccess(cached.evidence, rejected);
    }
    const flightKey = JSON.stringify([key, availability && Boolean(config.account?.availabilityOnly), rejected !== undefined || staleContext]);
    caller?.throwIfAborted();
    if (this.shutdown.signal.aborted) throw new SourceError('cancelled', `${this.id} source closed`);
    let pendingEndpoint: 'account' | 'models' = config.dailyQuota.from !== 'account' && config.account
      ? 'account'
      : config.modelsEndpoint ? 'models' : 'account';
    let evidence: PreflightEvidence | undefined;
    try {
      evidence = await this.metadata.run(
        flightKey,
        signal => this.checkMetadata(adapter, grant, availability, signal, rejected !== undefined || staleContext, endpoint => { pendingEndpoint = endpoint; }),
        caller,
        config.dailyQuota.from === 'modelsHeaders' ? 10000 : 5000,
        () => this.metadataTimeout(pendingEndpoint)
      );
    } catch (error) {
      caller?.throwIfAborted();
      if (this.shutdown.signal.aborted) throw new SourceError('cancelled', `${this.id} source closed`);
      throw error;
    }
    if (evidence && config.preflightCacheMs) this.cached = { key, at: this.now, evidence };
    return evidence && this.selectVerifiedAccess(evidence, rejected);
  }

  private selectVerifiedAccess(evidence: PreflightEvidence, rejected?: string): VerifiedAccess | undefined {
    const { adapter, grant, allowance, offerDeadline, accountLimits, catalogBody } = evidence;
    // Recheck expiry, retirement, and entry identity on every dispatch so a
    // cached preflight can never dispatch an expired or replaced entry.
    const latest = this.entry();
    if (!latest || declarativeRetired(latest, this.now) || this.now >= (offerDeadline ?? Infinity) || !sameDeclarativeEntry(adapter, latest)) return undefined;
    if (allowance?.remaining === 0) throw this.exhausted(allowance);

    let model: string;
    let catalogLimits: ModelTokenLimits | undefined;
    if (evidence.candidates !== undefined) {
      const available = rejected ? evidence.candidates.filter(entry => entry.model !== rejected) : evidence.candidates;
      const selected = preferredLiveModel(adapter, undefined, available.map(entry => entry.model), this.options.registry?.());
      if (!selected) throw noModelRefusal(`${this.id} has no admitted live model`);
      model = selected;
      catalogLimits = available.find(entry => entry.model === selected)?.limits;
    } else {
      if (!evidence.fixedModel) return undefined;
      model = evidence.fixedModel;
      if (dispatchGate.getStore() && !admittedModels(adapter, this.options.registry?.()).includes(model)) {
        throw noModelRefusal(`${this.id} has no admitted live model`);
      }
    }

    const catalogInputCeiling = inputCeiling(catalogLimits?.contextWindow);
    this.observeCatalogCeiling(adapter, catalogInputCeiling, catalogBody);
    const contextWindow = catalogLimits?.contextWindow ?? accountLimits?.contextWindow;
    const maxOutputTokens = catalogLimits?.maxOutputTokens ?? accountLimits?.maxOutputTokens;
    const limits: ModelTokenLimits | undefined = contextWindow !== undefined || maxOutputTokens !== undefined
      ? {
          ...(contextWindow === undefined ? {} : { contextWindow }),
          ...(maxOutputTokens === undefined ? {} : { maxOutputTokens })
        }
      : undefined;
    return { adapter, model, grant, ...(limits ? { limits } : {}), ...(catalogInputCeiling === undefined ? {} : { catalogInputCeiling }),
      ...(allowance ? { allowance } : {}), ...(offerDeadline !== undefined ? { offerDeadline } : {}) };
  }

  private async checkMetadata(adapter: DeclarativeAdapter, grant: FreeApiGrant, availability: boolean, caller?: AbortSignal, refreshCatalog = false, onEndpoint?: (endpoint: 'account' | 'models') => void): Promise<PreflightEvidence | undefined> {
    const config = adapter.declarative;
    const quota = config.dailyQuota;
    let allowance: DailyAllowance | undefined;
    let fixedModel = adapter.model;
    let candidates: { model: string; limits?: ModelTokenLimits }[] | undefined;
    let accountLimits: ModelTokenLimits | undefined;
    let catalogBody: Record<string, unknown> | undefined;
    const read = async (path: string, endpoint: 'account' | 'models', maxBytes?: number, requestSignal = caller) => {
      if (!safeApiPath(path)) throw new SourceError('refused', 'Invalid declarative metadata path');
      onEndpoint?.(endpoint);
      const timeout = AbortSignal.timeout(5000);
      const signal = AbortSignal.any([this.shutdown.signal, timeout, ...(requestSignal ? [requestSignal] : [])]);
      try {
        const response = await diagnosticFetch(this.transport(() => this.assertActiveEntry(adapter)), this.id, endpoint)(`${grant.base_url}${path}`, {
          method: 'GET',
          redirect: 'error',
          signal,
          headers: { Authorization: `Bearer ${grant.token}`, 'User-Agent': 'grunt' }
        });
        if (!response.ok) return await this.responseFailure(response, endpoint, adapter, undefined, grant);
        if (maxBytes === undefined) await response.body?.cancel();
        return { headers: response.headers, body: maxBytes === undefined ? {} : await readBoundedJson(response, signal, maxBytes) };
      } catch (error) {
        caller?.throwIfAborted();
        if (this.shutdown.signal.aborted) throw new SourceError('cancelled', `${this.id} source closed`);
        if (timeout.aborted || (error instanceof Error && error.name === 'TimeoutError') || (error instanceof SourceError && error.code === 'timeout')) {
          throw this.metadataTimeout(endpoint);
        }
        requestSignal?.throwIfAborted();
        throw error;
      }
    };
    const checkAccount = async () => {
      const check = config.account;
      if (!check || !availability && check.availabilityOnly) return true;
      const needsBody = check.equals || check.equalsIfPresent || check.includes || check.includesIfPresent || check.zero || check.minInteger || check.freshness || quota?.from === 'account';
      const account = await read(check.path, 'account', needsBody ? check.maxBytes ?? MODELS_MAX_BYTES : undefined);
      if (!matchesMetadata(check, account.body, account.headers, this.now)) return false;
      if (needsBody) accountLimits = extractCatalogTokenLimits(object(account.body.model));
      if (quota?.from === 'account') allowance = this.observeDailyQuota(quota, account.body, account.headers);
      return true;
    };
    const publicOffer = config.freeOfferGate ? (onEndpoint?.('account'), await this.checkPublicOffer(adapter, caller)) : undefined;
    if (config.freeOfferGate && !publicOffer) return undefined;
    const offerDeadline = publicOffer?.deadline;
    if (publicOffer) fixedModel = publicOffer.model;
    if (quota?.from !== 'account' && !await checkAccount()) return undefined;
    const path = config.modelsEndpoint;
    if (path) {
      let catalogResult: { body: Record<string, unknown>; headers: Headers };
      if (quota || config.catalog?.freshness) {
        catalogResult = await read(path, 'models', MODELS_MAX_BYTES);
      } else {
        onEndpoint?.('models');
        try {
          catalogResult = await this.readModelCatalog(adapter, grant, signal => read(path, 'models', MODELS_MAX_BYTES, signal), caller, refreshCatalog);
        } catch (error) {
          caller?.throwIfAborted();
          if (this.shutdown.signal.aborted) throw new SourceError('cancelled', `${this.id} source closed`);
          if (error instanceof SourceError && error.code === 'timeout' && !error.diagnostics) {
            throw this.metadataTimeout('models');
          }
          throw error;
        }
      }
      const { body: catalog, headers } = catalogResult;
      if (!Array.isArray(catalog.data)) return undefined;
      catalogBody = catalog;
      const rows = catalog.data.map(object);
      const counts = new Map<unknown, number>();
      for (const { id } of rows) counts.set(id, (counts.get(id) ?? 0) + 1);
      const offers = rows.filter(row => {
        const id = row.id;
        if (typeof id !== 'string' || !id.trim() || counts.get(id) !== 1) return false;
        // Provider-specific offer gates and consent can bind a route to an exact alias.
        if (publicOffer && id !== publicOffer.model) return false;
        if (config.catalog && !matchesMetadata(config.catalog, row, headers, this.now)) return false;
        let freeOk: boolean;
        if (quota?.from === 'modelsHeaders') {
          const { quota_multiplier: _multiplier, ...priceFields } = row;
          if (typeof row.price_label === 'string' && /^\d+(?:\.\d+)?x\s+price$/i.test(row.price_label.trim())) {
            delete priceFields.price_label;
          }
          freeOk = !hasNonZeroMonetaryField(priceFields);
        } else {
          freeOk = (config.zeroPriceCheck === 'none' && row.is_free !== false && row.free !== false && !hasNonZeroMonetaryField(row))
            || isCatalogOfferZeroPrice(row, config.minContextLength, this.now, config.catalog?.equals?.['pricing.free'] === true);
        }
        if (!freeOk) return false;
        return servesEnoughContext(row, this.id);
      });
      candidates = offers.map(offer => {
        const limits = extractCatalogTokenLimits(offer);
        return { model: String(offer.id), ...(limits ? { limits } : {}) };
      });
      noteLiveOffers(this.id, candidates.map(entry => entry.model));
      if (!candidates.length) throw noModelRefusal(`${this.id} has no admitted live model`);
      if (quota?.from === 'modelsHeaders') allowance = this.observeDailyQuota(quota, catalog, headers);
    }
    if (quota?.from === 'account' && !await checkAccount()) return undefined;

    // Recheck expiry, retirement, and entry identity after preflight I/O so a
    // registry update mid-verification can never dispatch an unchecked entry.
    const latest = this.entry();
    if (!latest || declarativeRetired(latest, this.now) || this.now >= (offerDeadline ?? Infinity) || !sameDeclarativeEntry(adapter, latest)) return undefined;
    if (quota && !allowance) return undefined;
    if (allowance?.remaining === 0) throw this.exhausted(allowance);
    return {
      adapter,
      grant,
      checkedAvailability: availability,
      ...(candidates !== undefined ? { candidates } : fixedModel ? { fixedModel } : {}),
      ...(accountLimits ? { accountLimits } : {}),
      ...(catalogBody ? { catalogBody } : {}),
      ...(allowance ? { allowance } : {}),
      ...(offerDeadline !== undefined ? { offerDeadline } : {})
    };
  }

  private async checkPublicOffer(adapter: DeclarativeAdapter, caller?: AbortSignal) {
    const gate = adapter.declarative.freeOfferGate!;
    const timeout = AbortSignal.timeout(5000);
    const signal = AbortSignal.any([this.shutdown.signal, timeout, ...(caller ? [caller] : [])]);
    let response: Response;
    let body: Record<string, unknown>;
    try {
      response = await diagnosticFetch(this.transport(() => this.assertActiveEntry(adapter)), this.id, 'account')(gate.url, { redirect: 'error', signal });
      if (!response.ok) { await response.body?.cancel(); return; }
      body = await readBoundedJson(response, signal, MODELS_MAX_BYTES);
    } catch (error) {
      caller?.throwIfAborted();
      if (this.shutdown.signal.aborted) throw new SourceError('cancelled', `${this.id} source closed`);
      if (timeout.aborted || (error instanceof Error && error.name === 'TimeoutError')) {
        throw this.metadataTimeout('account');
      }
      throw error;
    }
    const instant = (path: string) => {
      const value = metadataValue(body, path);
      return typeof value === 'string' && /^\d{4}-\d\d-\d\dT/.test(value) ? Date.parse(value) : NaN;
    };
    const now = this.now, checkedAt = instant(gate.checkedAt), deadline = instant(gate.expiresAt);
    const model = metadataValue(body, gate.model);
    if (typeof model !== 'string' || !preferredLiveModel(adapter, undefined, [model], this.options.registry?.()) || metadataValue(body, gate.active) !== true
      || !Number.isFinite(deadline) || deadline <= now || !Number.isFinite(checkedAt) || Math.abs(now - checkedAt) > gate.maxAgeMs) return;
    if (!gate.budgets.every(({ used, cap, integer }) => {
      const consumed = metadataValue(body, used), limit = metadataValue(body, cap);
      return typeof consumed === 'number' && typeof limit === 'number' && Number.isFinite(consumed) && Number.isFinite(limit)
        && consumed >= 0 && consumed < limit && (!integer || count(consumed) && count(limit));
    })) return;
    return { deadline, model };
  }

  async available(signal?: AbortSignal): Promise<boolean> {
    const entry = this.entry();
    try {
      if (entry?.declarative.freeOfferGate && declarativeRetired(entry, this.now)) {
        const expired = new SourceError('refused', `${this.id} free promotion expired`);
        expired.failureCause = 'offer_ended';
        throw expired;
      }
      if (entry?.declarative.compatibleApi) return !declarativeRetired(entry, this.now) && await this.compatibleAvailable(entry, signal);
      return !!(await this.verifiedAccess(signal, true));
    }
    catch (error) {
      if (entry?.declarative.compatibleApi?.liveHealthProbe) signal?.throwIfAborted();
      if (error instanceof SourceError && error.code === 'quota') throw error;
      observeAvailabilityFailure(error);
      return false;
    }
  }

  async healthCheck(caller?: AbortSignal) {
    if (!this.entry()?.declarative.compatibleApi?.liveHealthProbe) return this.available(caller);
    try {
      const signal = AbortSignal.any([...(caller ? [caller] : []), AbortSignal.timeout(30000)]);
      const probe: ModelRequest = { model: this.id, cwd: this.options.directory ?? configRoot(), messages: [{ role: 'user', content: 'Reply with one word: ready' }],
        tools: [], stream: false, maxTokens: 16 };
      const reply = guardToolCalls(await this.complete(probe, signal), probe);
      return reply.text.trim().length > 0 && !reply.calls?.length;
    } catch (error) {
      caller?.throwIfAborted();
      if (error instanceof AccountParkingError || error instanceof SourceError && error.code === 'quota') throw error;
      return false;
    }
  }

  async complete(request: ModelRequest, caller: AbortSignal, progress?: () => void): Promise<Completion> {
    try { return await this.completeOnce(request, caller, progress); }
    catch (error) {
      if (!(error instanceof ModelNotFound) || !error.model || caller.aborted) throw error;
      this.cached = undefined;
      resetUncommittedStreamReply();
      return this.completeOnce(request, caller, progress, error.model);
    }
  }

  private async completeOnce(request: ModelRequest, caller: AbortSignal, progress?: () => void, rejected?: string): Promise<Completion> {
    caller.throwIfAborted();
    if (this.shutdown.signal.aborted) throw new SourceError('cancelled', `${this.id} source closed`);
    if (![this.id, 'grunt'].includes(request.model)) {
      throw new SourceError('refused', `Unsupported declarative model request for ${this.id}`);
    }
    const millionSeek = this.id === 'millionseek';
    if (!millionSeek && request.tools.some(tool => tool.type !== 'function')) {
      throw requestRefusal(`${this.id} supports function tools only`, 'request_tools');
    }
    if (!this.acceptsRequest(request)) throw requestRefusal(`${this.id} requires approved public request context`);

    const initial = this.entry();
    if (!initial) throw new SourceError('refused', `${this.id} is not in the current adapter registry`);
    if (request.imageInput && !initial.modalities.includes('image')) throw requestRefusal(`${this.id} supports text requests only`);
    if (declarativeRetired(initial, this.now)) {
      if (initial.declarative.freeOfferGate) throw new SourceError('refused', `${this.id} vetted free promotion expired; select another free route`);
      throw new SourceError('refused', `${this.id} declarative free offer expired or retired; select another free route`);
    }
    if (initial.declarative.compatibleApi) return this.completeCompatible(initial, request, caller, progress, rejected);
    const policy = declarativeDataSharingPolicy(initial);
    const unverified = initial.declarative.directKeyPrefix ? 'logged_out' : 'refused';
    if (!dataSharingAccepted(this.id, [policy])) {
      throw new SourceError(unverified, `${this.id} data sharing is not approved; rerun usegrunt setup`);
    }

    let validators: ReturnType<typeof compileToolSchemas> | undefined;
    const clientTools = millionSeek ? millionSeekFunctionTools(request.tools) : request.tools;
    if (initial.declarative.verifyToolSchema || millionSeek) {
      try { validateToolConversation({ ...request, tools: clientTools }); } catch { throw requestRefusal(`Invalid ${this.id} tool definitions or conversation`); }
      validators = compileToolSchemas(clientTools, `Invalid ${this.id} function schema`);
    }
    let verified: VerifiedAccess | undefined;
    try {
      verified = await this.verifiedAccess(caller, false, rejected);
    } catch (error) {
      caller.throwIfAborted();
      if (this.shutdown.signal.aborted) throw new SourceError('cancelled', `${this.id} source closed`);
      if (error instanceof SourceError) throw error;
      // No stored key is a missing sign-up, not an unverifiable offer.
      if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
        const missing = new SourceError('logged_out', `${this.id} access is not configured. Run: usegrunt add ${this.id}`);
        missing.failureCause = 'unconfigured';
        throw missing;
      }
    }
    caller.throwIfAborted();
    if (this.shutdown.signal.aborted) throw new SourceError('cancelled', `${this.id} source closed`);
    const latest = this.entry();
    if (!latest || declarativeRetired(latest, this.now)) {
      throw new SourceError('refused', `${this.id} declarative free offer expired or retired; select another free route`);
    }
    if (!verified || !sameDeclarativeEntry(verified.adapter, latest)) {
      throw new SourceError(unverified, `${this.id} declarative free offer could not be verified`);
    }

    const { adapter: current, model: selected, grant, limits, catalogInputCeiling, allowance, offerDeadline } = verified;
    const config = current.declarative;
    const model = migratedAdapters.has(this.id) ? undefined : selected;
    // EXAONE's tool continuations use prior reasoning and its catalog's
    // low/high/max effort vocabulary. A single tool plus required expresses a
    // named choice even when the upstream ignores the named choice object.
    const exaoneTools = this.id === 'exaone' && (request.tools.length > 0
      || request.messages.some(message => message.role === 'tool' || Boolean(message.tool_calls?.length)));
    // MillionSeek can ignore a named choice whose name is absent from its
    // OpenCode catalog. Send the selected client schema alone in required mode.
    const millionSeekNamed = millionSeek && request.expectedFunctionCall?.name !== undefined
      && clientTools.some(tool => object(tool.function).name === request.expectedFunctionCall?.name);
    const { tools: availableTools, toolChoice } = upstreamToolSelection(millionSeek ? { ...request, tools: clientTools } : request,
      exaoneTools || millionSeekNamed);
    // A named choice permits only that tool. Keep the native tool_choice and
    // omit the other definitions for gateways that otherwise choose among them.
    const tools = typeof toolChoice === 'object'
      ? availableTools.filter(tool => object(tool.function).name === toolChoice.function.name)
      : availableTools;
    // DeepSeek uses prior reasoning to continue tool turns when tools are present.
    const millionSeekToolHistory = millionSeek && (tools.length > 0 || request.messages.some(message => message.role === 'tool'));
    const clientHistory = coalesceParallelToolCalls(config.reasoning?.history || exaoneTools || millionSeekToolHistory
      ? request.messages : stripReasoningHistory(request.messages));
    const messages = millionSeek ? millionSeekHistory(clientHistory, request) : clientHistory;
    if (request.model === 'grunt' && catalogInputCeiling !== undefined && estimatedInputTokens({ messages, tools: request.tools }) > catalogInputCeiling) {
      throw new CatalogSizeRefusal(`${this.id} request exceeds its model context limit`);
    }
    const maxTokens = clampMaxTokens({ messages, tools, maxTokens: request.maxTokens }, limits);
    const checkedCalls = (calls: ToolCall[]) => {
      if (!validators) return;
      validateReturnedToolCalls(calls, validators, {
        historyMessages: [messages],
        onInvalidCalls: () => { throw new Error('Invalid tools'); }
      });
    };
    const checkedReply = (reply: Completion) => {
      const result = millionSeek ? millionSeekReply(reply, request, validators!) : reply;
      if (result.finishReason !== 'length') checkedCalls(result.calls ?? []);
      return result;
    };
    const assertZero = (record: Record<string, unknown>) => {
      if (!isUsageZeroCost(record)) throw new SourceError(config.verifyTokenUsage ? 'upstream' : 'refused',
        `${this.id} reported a non-zero usage cost`);
    };
    const checkedUsage = (usage: Record<string, unknown>) => {
      assertZero(usage);
      if (config.verifyTokenUsage && (!count(usage.prompt_tokens) || !usage.prompt_tokens || !count(usage.completion_tokens)
        || maxTokens !== undefined && usage.completion_tokens > maxTokens)) throw new Error('Invalid completion usage');
    };
    const effort = effectiveReasoningEffort(request);
    const payload = JSON.stringify({
      model: selected,
      messages,
      tools: tools.length ? tools : undefined,
      ...(toolChoice ? { tool_choice: toolChoice } : {}),
      stream: Boolean(config.stream),
      ...(config.stream ? { stream_options: { include_usage: true } } : {}),
      max_tokens: maxTokens,
      ...upstreamReasoningParams(config.reasoning, effort),
      ...(exaoneTools ? {
        reasoning_effort: effort === 'max' || effort === 'xhigh' ? 'max' : effort === 'high' || effort === 'medium' ? 'high' : 'low',
        chat_template_kwargs: { preserve_thinking: true },
        parallel_tool_calls: false
      } : {})
    });
    if (config.maxRequestBytes && Buffer.byteLength(payload) > config.maxRequestBytes) throw requestRefusal(`${this.id} request exceeds its body limit`, 'request_size');
    if (allowance && config.dailyQuota?.boundedRequest) {
      const bound = Buffer.byteLength(JSON.stringify({ messages, tools: request.tools })) + 4096 + (maxTokens ?? 0);
      if (allowance.remaining < bound) throw this.exhausted(allowance);
    }
    const deadline = createActivityTimeout(caller, this.shutdown.signal, this.options.timeout ?? config.timeoutMs ?? 180000);
    const signal = deadline.signal;
    let completionFailure: FailureReason | undefined;
    let completionStreamCause: SafeDiagnosticMetadata['streamCause'];
    let streamingResponse = false;
    try {
      observeAttemptDispatch({ model: selected, account: 'vaulted', maxOutputTokens: maxTokens });
      const beforeConnect = () => {
        this.assertActiveEntry(current, selected);
        if (this.now >= Math.min(allowance?.resetAt ?? Infinity, offerDeadline ?? Infinity)) {
          throw new SourceError('refused', `${this.id} allowance changed before dispatch`);
        }
      };
      beforeConnect();
      const response = await diagnosticFetch(this.transport(beforeConnect), this.id, 'chat.completions', Boolean(config.stream))(`${grant.base_url}${current.declarative.apiPath}`, {
        method: 'POST',
        redirect: 'error',
        signal,
        headers: {
          Authorization: `Bearer ${grant.token}`,
          'Content-Type': 'application/json',
          'User-Agent': 'grunt',
          ...(config.streamFallback && config.stream ? { Accept: 'text/event-stream, application/json' } : {})
        },
        body: payload
      });
      if (!response.ok) return await this.responseFailure(response, 'chat.completions', current, selected, grant);
      if (config.rejectResponseHeaders?.some(name => response.headers.has(name))) {
        await response.body?.cancel();
        throw new SourceError('refused', `${this.id} reported a model failover`);
      }
      if (config.dailyQuota?.from === 'modelsHeaders' && !this.observeDailyQuota(config.dailyQuota, {}, response.headers)) {
        await response.body?.cancel();
        throw new Error('Unverified free quota');
      }

      const isStream = response.headers.get('content-type')?.toLowerCase().includes('text/event-stream');
      const verifyModel = (value: unknown) => matchesDeclarativeModel(value, selected, model ? response.headers : undefined);
      if (config.streamFallback ? isStream : config.stream) {
        streamingResponse = true;
        deadline.touch();
        const result = await readPromotionalStream(response, selected, signal, {
          progress: () => { deadline.touch(); progress?.(); },
          ...(request.stream && this.reportsOutput && !millionSeek ? { text: emitStreamText, reasoning: emitStreamReasoning } : {}),
          ...(config.relaxedStreamFinish ? { allowAnyFinishReason: true, strictToolArgs: false } : {}),
          ...(millionSeek ? { strictToolArgs: false, allowEmptyFinishReason: true, allowPostDoneMetadata: true } : {}),
          ...(this.options.maxReasoningOnlyMs !== undefined ? { maxReasoningOnlyMs: this.options.maxReasoningOnlyMs } : {}),
          verifyModel,
          quotaDelay: err => dailyQuotaErrorDelay(this.id, err.code, err.type, this.now),
          failure: (reason, streamCause) => { completionFailure = reason; completionStreamCause = streamCause; },
          cleanup: () => {
            recordTransport({
              source: this.id, outcome: 'failed', transport: 'http', httpMethod: 'POST',
              endpointLabel: 'chat.completions', httpStatus: response.status, failureReason: 'stream_cleanup'
            });
          },
          event: assertZero,
          result: usage => {
            if (Object.keys(usage).length) checkedUsage(usage);
          }
        });
        if (model) { result.servedModel = model; result.free = true; }
        return checkedReply(result);
      }

      const body = await readBoundedJson(response, signal, COMPLETION_MAX_BYTES);
      if (body.error && hasPromptPolicySignal(body.error)) throw new PromptPolicyRefusal(`${this.id} refused the prompt`);
      if (!verifyModel(body.model)) {
        throw new SourceError('upstream', `${this.id} returned unexpected model`);
      }
      observeServedModel(body.model);
      const usage = object(body.usage);
      assertZero(body);
      checkedUsage(usage);
      if (!Array.isArray(body.choices) || !body.choices.length) throw new Error('Missing choices');
      if (config.strictJsonFinish && body.choices.length !== 1) throw new Error('Unexpected choice count');
      const choice = object(body.choices[0]), message = object(choice.message);
      if (message.refusal || choice.finish_reason === 'content_filter') throw new PromptPolicyRefusal(`${this.id} refused the prompt`);
      if (classifyCompletionQuotaNotice(message.content) === 'quota') throw completionQuotaError(response.status);
      const reasoning = extractReasoningText(message);
      if (lengthLimited(choice.finish_reason)) {
        return truncatedCompletion(message.content, usage, choice.finish_reason, {
          ...(model ? { servedModel: model, free: true } : {}),
          ...(reasoning ? { reasoning } : {})
        });
      }
      if (config.strictJsonFinish && !['stop', 'tool_calls'].includes(String(choice.finish_reason))) {
        throw new Error('Unexpected completion finish');
      }
      const rawCalls = message.tool_calls ?? undefined;
      if (rawCalls !== undefined && !validCalls(rawCalls, !millionSeek)) {
        throw new Error('Invalid completion');
      }
      const valid = rawCalls ?? [];
      if ((typeof message.content !== 'string' || !message.content) && !valid.length && !claimsToolCallFinish(choice.finish_reason)) {
        throw new Error('Empty completion');
      }
      return checkedReply(buildCompletion(typeof message.content === 'string' ? message.content : '', valid, usage, model, choice.finish_reason, reasoning));
    } catch (error) {
      this.cached = undefined;
      caller.throwIfAborted();
      if (this.shutdown.signal.aborted) throw new SourceError('cancelled', `${this.id} source closed`);
      if (signal.aborted) {
        throw new SourceError('timeout', `${this.id} ${streamingResponse ? 'stream' : 'response'} timed out`, undefined, undefined, {
          transport: 'http', httpMethod: 'POST', endpointLabel: 'chat.completions',
          ...(streamingResponse ? { httpStatus: 200 } : {}),
          failureReason: 'deadline'
        });
      }
      if (error instanceof SourceError) throw error;
      const reason = completionFailure;
      const streamCause = completionStreamCause;
      const networkCode = extractNetworkCode(error);
      const description = streamCause === 'error_event' ? 'an upstream stream error' : 'an invalid completion';
      const failure = new SourceError('upstream', `${this.id} returned ${description}`, undefined, undefined, reason || streamCause || networkCode ? {
        ...(reason ? { failureReason: reason } : {}),
        ...(streamCause ? { streamCause } : {}),
        ...(networkCode ? { networkCode } : {}),
        ...(streamingResponse && streamCause === 'error_event' ? { httpStatus: 200 } : {}),
        transport: 'http',
        httpMethod: 'POST',
        endpointLabel: 'chat.completions'
      } : undefined);
      if (streamCause === 'error_event') {
        failure.failureCause = 'transient';
        if (!hasEmittedStreamText()) failure.replay = 'safe';
      }
      throw failure;
    } finally {
      deadline.clear();
    }
  }

  async close(): Promise<void> {
    this.shutdown.abort();
    this.metadata.close();
    this.catalog = undefined;
    const clients = [...this.retiringClients, ...(this.compatibleClient ? [this.compatibleClient.client] : [])];
    this.retiringClients.clear();
    this.compatibleClient = undefined;
    await Promise.all(clients.map(client => client.close()));
  }
}

type DeclarativeSetupSquire = SquireSetupClient;

export async function setupAccountPath(adapter: DeclarativeAdapter, { directory, signal, notify, env = process.env, fetcher = fetch }: {
  directory: string; signal?: AbortSignal; env?: NodeJS.ProcessEnv; fetcher?: typeof fetch; notify(line: string): void;
}) {
  const { id, model } = adapter;
  const config = adapter.declarative.compatibleApi?.accountPath;
  if (!config || !isVaultProvider(id)) throw new Error(`${id} account path is not configured`);
  const name = adapter.declarative.name ?? id;
  if (!dataSharingAccepted(id, [declarativeDataSharingPolicy(adapter)])) {
    throw new Error(`${name} requires its current data-sharing approval`);
  }
  const source = new DeclarativeApi(id, { directory, adapter: () => adapter });
  if (await source.available(signal)) { notify(`${name}: saved access reused`); return 'reused' as const; }
  const key = await readVaultGrant(id, directory, env);
  if (!key) throw new Error(`${name} needs its API token: run usegrunt vault set ${id}`);
  const read = async (path: string) => {
    try {
      const timeout = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(30000)]);
      const response = await fetcher(`${key.base_url}${path}`, { headers: { Authorization: `Bearer ${key.token}` }, redirect: 'error', signal: timeout });
      if (response.status !== 200) { await response.body?.cancel(); return {}; }
      return await readBoundedJson(response, timeout, MODELS_MAX_BYTES);
    } catch { signal?.throwIfAborted(); return {}; }
  };
  const setting = `${id.toUpperCase().replaceAll('-', '_')}_${config.field.toUpperCase()}`;
  const configured = gruntEnv(setting, env)?.trim().toLowerCase();
  const ids = new Set<string>();
  if (configured) {
    try { ids.add(accountIdentifier(configured)); }
    catch { throw new Error(`GRUNT_${setting} is not a valid ${id} account ID`); }
  } else {
    const { result } = await read(config.discoveryPath);
    for (const account of Array.isArray(result) ? result : []) {
      try { ids.add(accountIdentifier(object(account).id)); } catch { /* Ignore invalid entries. */ }
    }
  }
  const query = new URLSearchParams({ [config.catalogQuery]: config.catalogSearch });
  for (const account of ids) {
    signal?.throwIfAborted();
    const response = await read(`${config.prefix}/${account}${config.suffix}${config.catalogPath}?${query}`);
    if (response.success !== true || !Array.isArray(response.result) || !response.result.some(row => object(row).name === model)) continue;
    signal?.throwIfAborted();
    await writeDeclarativeProviderGrant(id, { [config.field]: account }, directory);
    notify(`${name}: connected through the local Grunt vault`);
    return;
  }
  throw new Error(`The API token in the local Grunt vault cannot reach ${name} on a listed account; set GRUNT_${setting} if the token lists none`);
}

export async function setupDeclarativeApi(adapter: DeclarativeAdapter, options: {
  directory: string;
  registry?: () => Registry;
  squire: DeclarativeSetupSquire;
  notify(line: string): void;
  connect?: () => Promise<void>;
  signal?: AbortSignal;
  background: boolean;
  fetcher?: typeof fetch;
  now?: () => number;
}): Promise<'reused' | void> {
  const { directory, squire, notify, signal } = options;
  const now = (options.now ?? Date.now)();
  if (declarativeRetired(adapter, now)) {
    throw new SetupRefusal('free promotion expired', `${adapter.id}'s free promotion has expired or been retired; use another free route`);
  }
  const policy = declarativeDataSharingPolicy(adapter);
  if (!dataSharingAccepted(adapter.id, [policy])) {
    throw new Error(`${adapter.id} requires current data-sharing approval. Run: usegrunt add ${adapter.id}`);
  }
  const store = declarativeSquireStore(adapter);
  if (!store) throw new Error(`${adapter.id} has an invalid API endpoint`);
  const apiHost = store.api_hosts[0]!;
  const signupHost = new URL(adapter.signup).hostname;
  const { legacyCredential, requirePrimaryHost, reuseAccountKey, setupInstructions, setupKeyName, vaultHosts } = adapter.declarative;
  const allowedHost = (host: string) => isDeclarativeAllowedHost(adapter.id, host, apiHost, signupHost)
    || vaultHosts?.some(allowed => host === allowed || allowed.startsWith('*.') && host.endsWith(allowed.slice(1)));
  const probeSource = (loadGrant?: () => Promise<FreeApiGrant>) => new DeclarativeApi(adapter.id, {
    directory,
    adapter: () => adapter,
    ...(options.registry ? { registry: options.registry } : {}),
    ...(options.fetcher ? { fetcher: options.fetcher } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(loadGrant ? { loadGrant } : {})
  });

  signal?.throwIfAborted();
  if (await probeSource().available(signal).catch(error => {
    signal?.throwIfAborted();
    if (error instanceof SourceError && error.code === 'quota') return true;
    throw error;
  })) {
    notify(`${adapter.id}: declarative free route reused`);
    return 'reused';
  }

  signal?.throwIfAborted();
  await options.connect?.();
  signal?.throwIfAborted();
  const select = async (includeDeadReferences = false) => {
    const stagedGrant = squire.stagedGrant?.(adapter.id) ?? squire.stagedGrant?.(store.service);
    const filterDead = async <T extends { reference?: string }>(items: T[]) => {
      if (includeDeadReferences) return items;
      const alive: T[] = [];
      for (const item of items) {
        if (item.reference && await isDeadReference(directory, adapter.id, item.reference, { stagedGrant })) continue;
        alive.push(item);
      }
      return alive;
    };
    if (!squire.call) {
      if (migratedAdapters.has(adapter.id)) throw new Error(`${adapter.id} requires scoped vault lookup`);
      const list = await squire.credentials.list();
      return filterDead(list.filter(item => item.service?.trim().toLowerCase() === store.service
        && item.auth_strategy !== 'username_password'
        && item.field_names.some(field => /^(?:value|api_?key|token|key)$/i.test(field))));
    }
    const service = legacyCredential && legacyCredential.service !== store.service ? [store.service, legacyCredential.service] : store.service;
    const result = await squire.call('list_credentials', { service, fields: 'summary' });
    if (!Array.isArray(result.credentials)) throw new SetupRefusal('Provider credential lookup incomplete', `${adapter.id} vault lookup incomplete`);
    const dedicated = (result.credentials as { service?: string; label?: string; reference?: string; allowed_hosts?: string[]; field_names?: string[]; auth_strategy?: string | null }[])
      .filter(item => item && (item.service === store.service && (item.label === store.label || store.service !== adapter.id)
        || legacyCredential && item.service === legacyCredential.service && item.label === legacyCredential.label));
    const matched = dedicated.filter(item => typeof item.reference === 'string' && item.reference.startsWith('vault://')
        && Array.isArray(item.allowed_hosts)
        && (requirePrimaryHost ? item.allowed_hosts[0] === apiHost : item.allowed_hosts.includes(apiHost)
          || migratedAdapters.has(adapter.id) && isVaultProvider(adapter.id)
            && providerDirectOrigins(adapter.id).some(origin => item.allowed_hosts!.includes(new URL(origin).hostname)))
        && item.allowed_hosts.every(host => typeof host === 'string' && allowedHost(host))
        && (item.auth_strategy === undefined || item.auth_strategy === null || item.auth_strategy === 'api_key')
        && Array.isArray(item.field_names) && item.field_names.length === 1
        && /^(?:value|api_?key|token|key)$/i.test(item.field_names[0]!));
    if (requirePrimaryHost && matched.length !== dedicated.length) {
      throw new Error(`${adapter.id} needs a single API key with ${apiHost} as its first host`);
    }
    return filterDead(matched);
  };

  const capture = async (recover: boolean) => {
    if (options.background && !migratedAdapters.has(adapter.id)) throw new Error(`${adapter.id} has no saved free API key. Run: usegrunt add ${adapter.id}`);
    if (!squire.signup) throw new Error(`${adapter.id} requires browser-capable Trusty Squire. Run: ${SQUIRE_CONNECT_COMMAND}`);
    signal?.throwIfAborted();
    const account = store.service === adapter.id ? 'account' : `${store.service} account`;
    const identity = recover ? 'Recover the key for the existing account only. Stop on account refusal, SMS or payment.'
      : 'If no account exists, create one ordinary personal free account.';
    const key = recover
      ? 'Request a replacement for the connected account email. Open the single-use recovery email and press “Make my new key”. Capture the newly issued key.'
      : reuseAccountKey
      ? 'Use the account’s existing key. Create one only if the account has none.'
      : `Reuse or create one key named ${setupKeyName ?? store.label}.`;
    await squire.signup(
      store.service,
      recover ? new URL('/recover', adapter.signup).href : adapter.signup,
      `Reuse this user's ${account} and connected identity. ${identity} Use Squire's configured verification tools. Pause for the user only if Squire cannot finish a required verification step. Never skip or forge verification. Do not add a card, pay, top up, activate a paid plan, or create a second account. ${key} Capture the API key directly into Squire service ${store.service}, label ${store.label}, auth_shape bearer, api_hosts ["${apiHost}"]. Never disclose its value.${adapter.model ? ` If key restrictions are offered, restrict it to ${adapter.model}.` : ''}${setupInstructions ? ` ${setupInstructions}` : ''}`,
      ...(setupKeyName ? [{ ...(adapter.model ? { model: adapter.model } : {}), key_name: setupKeyName }] as const : [])
    );
  };

  let matches = await select();
  const hadSavedKeys = matches.length > 0;
  const verify = async () => {
    if (!matches.length) throw new SetupRefusal('No usable API key was captured',
      `${adapter.id} requires one unambiguous ${store.label} API key. Run: usegrunt add ${adapter.id}`);
    let unauthorized = 0;
    let deferred: (FreeApiGrant & { storedInVault: boolean }) | undefined;
    const grant = await firstWorkingGrant(
      matches.map(item => item.reference!),
      async reference => migratedAdapters.has(adapter.id)
        ? resolveSquireGrant(adapter.id, reference, squire, { directory, background: options.background, ...(signal ? { signal } : {}) })
        : { ...await squire.credentials.grant(reference), storedInVault: false },
      candidate => withAvailabilityFailureCapture(async slot => {
        const available = await probeSource(async () => candidate).available(signal).catch(error => {
          signal?.throwIfAborted();
          if (!(error instanceof SourceError) || error.code !== 'quota') throw error;
          slot.error = error;
          return false;
        });
        if (slot.error?.diagnostics?.httpStatus === 401) unauthorized++;
        // Keep validated grants through an inconclusive provider response. Every
        // request still checks that the route offers a free model.
        if (slot.error?.code === 'quota' || slot.error?.code === 'timeout') deferred ??= candidate;
        return available;
      }),
      signal
    );
    return { grant: grant ?? deferred, keysRejected: unauthorized === matches.length };
  };
  let capturedStaged = false;
  const captureAndVerify = async (recover: boolean) => {
    const run = async () => {
      await capture(recover);
      matches = await select(true);
      const outcome = await verify();
      if (outcome.grant) {
        const staged = squire.stagedGrant?.(adapter.id) ?? squire.stagedGrant?.(store.service);
        capturedStaged = staged !== undefined && staged.token === outcome.grant.token;
      }
      return outcome;
    };
    return squire.withStagedCapture ? squire.withStagedCapture(adapter.id, run) : run();
  };
  let { grant, keysRejected } = hadSavedKeys ? await verify() : await captureAndVerify(false);
  if (!grant && keysRejected && hadSavedKeys) {
    for (const dead of matches) {
      if (dead.reference) await recordDeadKey(directory, adapter.id, { reference: dead.reference, httpStatus: 401 }).catch(() => {});
    }
    if (!options.background || migratedAdapters.has(adapter.id)) {
      ({ grant, keysRejected } = await captureAndVerify(adapter.id === 'millionseek' && !options.background));
    }
  }
  if (!grant) {
    const reason = keysRejected ? 'returned HTTP 401 for every saved key' : 'free catalog/grant could not be verified';
    throw new SetupRefusal(keysRejected ? 'Saved API keys rejected (HTTP 401)' : 'Free model catalog or API key could not be verified',
      `${adapter.id} ${reason}. Run: usegrunt add ${adapter.id}`);
  }
  signal?.throwIfAborted();
  await clearDeadKeys(directory, adapter.id).catch(() => {});
  const directVault = grant.storedInVault || (capturedStaged && isVaultProvider(adapter.id));
  if (directVault && isVaultProvider(adapter.id)) {
    if (!grant.storedInVault) {
      await writeVaultEntry(adapter.id, { api_key: grant.token, origin: validateDirectOrigin(adapter.id, grant.base_url), source: 'squire' }, directory);
    }
    await rm(join(directory, `${adapter.id}.json`), { force: true });
    notify(`${adapter.id}: declarative free route connected through local Grunt vault`);
    return;
  }
  await writeDeclarativeProviderGrant(adapter.id, { base_url: grant.base_url, token: grant.token }, directory);
  notify(`${adapter.id}: declarative free route connected`);
}
