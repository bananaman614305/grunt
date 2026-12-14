import { dispatchGate, effectiveModelScore, MIN_SERVED_CONTEXT, noteServedContext, servedContextReading } from '../model-gate.js';
import { adapterModels, admittedModels, bundledModels, bundledRuntimeRegistry, type Adapter, type DeclarativeAdapter, type DeclarativeCompatibleApi, type Registry } from '../registry.js';
import { hasNonZeroMonetaryField, isZeroPriceValue, MONETARY_KEY_PATTERN, PRICING_METADATA_KEYS } from './http-completion.js';
import { extractCatalogTokenLimits, type ModelTokenLimits, SourceError } from './source-contract.js';

// Official API metadata maps deepseek-flash to DeepSeek-V4.1-Flash:
// https://api-docs.deepseek.com/api/list-models/ . Other aliases below are the
// explicit V4.1 IDs used by these providers, not loose family-name matches.
const deepSeekV41Aliases = new Set(['deepseek-flash', 'deepseek-v4.1-flash', 'deepseek-v4.1-flash-1017',
  'deepseek-v4.1-flash-free', 'deepseek-v4.1-flash:free', 'free/deepseek-v4.1-flash']);
export function isDeepSeekV41Model(value: unknown): boolean {
  return typeof value === 'string' && deepSeekV41Aliases.has(value.toLowerCase().replace(/^deepseek(?:-ai)?\//, ''));
}

const PRICING_PRIMARY_KEYS = new Set(['prompt', 'completion', 'input', 'output', 'request', 'token', 'input_token', 'output_token']);
const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

export class ModelNotFound extends SourceError {
  constructor(source: string, readonly model?: string) { super('upstream', `${source} model is no longer offered`); }
}

export function modelNotFound(error: unknown) {
  return error instanceof ModelNotFound
    || error instanceof SourceError && error.replay !== 'unsafe' && error.diagnostics?.httpStatus === 404;
}

export function catalogModelOrder(
  source: string | Adapter,
  live: readonly string[],
  registry: Registry = bundledRuntimeRegistry,
  contexts?: Readonly<Record<string, number>>
) {
  const adapter = typeof source === 'string' ? registry.adapters.find(entry => entry.id === source) : source;
  if (!adapter) return [];
  const automatic = dispatchGate.getStore() !== undefined;
  const records = registry.modelScores ?? bundledModels;
  const pool = adapter.model || adapter.models ? new Set(adapterModels(adapter)) : undefined;
  const eligible = live.flatMap(model => {
    if (pool && !pool.has(model)) return [];
    const probeContext = contexts && typeof contexts[model] === 'number' ? contexts[model] : undefined;
    const reading = probeContext === undefined ? servedContextReading(adapter.id, model) : undefined;
    const score = effectiveModelScore(adapter.id, model, records, probeContext ?? (reading?.stale ? undefined : reading?.tokens), reading?.stale);
    if (score < 0 || automatic && score <= 0) return [];
    return [{ model, score }];
  });
  if (!pool) eligible.sort((a, b) => b.score - a.score);
  return eligible.map(entry => entry.model);
}

export function preferredLiveModel(
  source: string | Adapter,
  preferred: readonly string[] | undefined,
  live: readonly string[],
  registry: Registry = bundledRuntimeRegistry,
  contexts?: Readonly<Record<string, number>>
) {
  const adapter = typeof source === 'string' ? registry.adapters.find(entry => entry.id === source) : source;
  if (!adapter) return undefined;
  if (!adapter.model && !adapter.models) {
    return catalogModelOrder(adapter, preferred ? live.filter(model => preferred.includes(model)) : live, registry, contexts)[0];
  }
  const admitted = contexts ? catalogModelOrder(adapter, live, registry, contexts) : admittedModels(adapter, registry);
  const target = preferred ?? adapterModels(adapter);
  const liveSet = new Set(live);
  const admittedSet = new Set(admitted);
  return target.find(model => admittedSet.has(model) && liveSet.has(model));
}

const minPositive = (a?: number, b?: number) => a === undefined ? b : b === undefined ? a : Math.min(a, b);
function mergeTokenLimits(a?: ModelTokenLimits, b?: ModelTokenLimits): ModelTokenLimits | undefined {
  const contextWindow = minPositive(a?.contextWindow, b?.contextWindow);
  const maxOutputTokens = minPositive(a?.maxOutputTokens, b?.maxOutputTokens);
  if (contextWindow === undefined && maxOutputTokens === undefined) return undefined;
  return {
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens })
  };
}
export function catalogTokenLimits(row: Record<string, unknown> | undefined): ModelTokenLimits | undefined {
  if (!row) return undefined;
  const topProvider = row.top_provider && typeof row.top_provider === 'object' && !Array.isArray(row.top_provider)
    ? row.top_provider as Record<string, unknown>
    : undefined;
  const rowLimits = extractCatalogTokenLimits(row);
  const providerLimits = extractCatalogTokenLimits(topProvider);
  const documentedOutput = extractCatalogTokenLimits({
    max_output_tokens: row.maximum_output_length,
    max_completion_tokens: topProvider?.maximum_output_length
  });
  return mergeTokenLimits(mergeTokenLimits(rowLimits, providerLimits), documentedOutput);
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

export function servedModelCheck(config: DeclarativeCompatibleApi): ((model: unknown) => boolean) | undefined {
  const aliases = config.servedModelAliases;
  if (aliases) return model => typeof model === 'string' && aliases.includes(model.toLowerCase());
  return config.modelAttestation === 'deepseek-v4.1' ? isDeepSeekV41Model : undefined;
}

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
