import { bundledRegistry, type Registry } from '../registry.js';
import { modelKey, noteLiveOffers, noteServedContext } from '../model-gate.js';
import { configRoot } from '../brand.js';
import { createHash } from 'node:crypto';
import { NUMES_DEEPSEEK_FLASH_CONSENT, dataSharingAccepted } from './data-sharing.js';
import { diagnosticFetch } from './diagnostic-types.js';
import { FreeApi, FREE_API_PROVIDERS, readFreeApiGrant } from './free-api.js';
import type { FreeApiGrant } from './free-api.js';
import { extractCatalogTokenLimits, SourceError } from './source-contract.js';
import type { ModelRequest, ModelTokenLimits, Source } from './source-contract.js';
import { MetadataFlights } from './metadata-flight.js';
import { catalogModelOrder } from './model-catalog.js';
import { classifyHttpFailure, observeAvailabilityFailure } from './provider-error.js';

const { prefix } = FREE_API_PROVIDERS.numes;
export const NUMES_DEEPSEEK_FLASH_MODEL = 'deepseek/deepseek-v4.1-flash:free';
const zeroPrice = { prompt: 0, completion: 0 };
const preferredFreeEndpoint = 'amazee-ai-5149fc8341b341f3a6ebe026ae44f7c7/token-factory-df2d2988c4514d66a143237f387d4e64';
const chatEndpoint = `${prefix}/chat/completions`;
const DEEPSEEK_BACKOFF_MS = 15 * 60_000;
const matchesModel = (value: unknown, selected: string) => value === selected || value === selected.replace(/:free$/, '');
interface Offer {
  id?: string; context_length?: number; pricing?: Record<string, unknown>; supported_parameters?: unknown;
  [key: string]: unknown;
}
interface Endpoint extends Offer {
  tag?: string; billing_currency?: string; max_prompt_tokens?: number;
}
interface Key {
  disabled?: boolean; is_management_key?: boolean; limit?: number; limit_remaining?: number;
  billing_currency?: string; limit_reset?: string | null;
}
const deepSeekKey = (key: Key) => key.billing_currency === 'USD' && key.limit_reset === null;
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
function numesCatalogLimits(row: Offer | undefined): ModelTokenLimits | undefined {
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
const freeOffer = (entry: Offer) => Number(entry.context_length) >= 200_000
  && entry.pricing?.prompt === '0' && entry.pricing.completion === '0'
  && Object.values(entry.pricing).every(rate => rate === '0')
  && Array.isArray(entry.supported_parameters) && entry.supported_parameters.includes('tools');

interface NumesOptions {
  registry?: () => Registry;
  directory?: string;
  fetcher?: typeof fetch;
  loadGrant?: () => Promise<FreeApiGrant>;
  deepSeekFlash?: boolean;
}

export class Numes implements Source {
  readonly inferenceOnly = true;
  readonly reportsOutput = true;
  readonly reportsProgress = true;
  readonly id = 'numes';
  readonly supportsFunctionTools = true;
  private directory: string;
  private client: FreeApi;
  private fetcher: typeof fetch;
  private deepSeekRetryAt = 0;
  private metadata = new MetadataFlights();
  private readonly selectedModels = new WeakMap<Response, string>();

  constructor(private options: NumesOptions = {}) {
    this.directory = options.directory ?? configRoot();
    this.fetcher = options.fetcher ?? fetch;
    this.client = new FreeApi(this.id, {
      allowStream: true,
      emitClientStream: false,
      verifyModel: (value, response) => {
        const selected = this.selectedModels.get(response);
        return selected !== undefined && matchesModel(value, selected);
      },
      verifyUsage: usage => usage.cost === 0,
      loadGrant: () => this.grant(),
      fetcher: (input, init) => this.checkedCompletion(input, init)
    });
  }

  private approved() {
    const policy = this.options.deepSeekFlash ? NUMES_DEEPSEEK_FLASH_CONSENT : this.id;
    return Promise.resolve(dataSharingAccepted(policy));
  }
  private grant() { return this.options.loadGrant?.() ?? readFreeApiGrant(this.id, this.directory); }
  hasConfiguredAccess() { return this.grant().then(() => true, () => false); }
  private metadataKey(base: string, headers: Headers, path: string) {
    return createHash('sha256').update(JSON.stringify([base, headers.get('Authorization'), path])).digest('hex');
  }

  private async deepSeekAvailable(base: string, headers: Headers, selected: string, signal?: AbortSignal | null) {
    if (Date.now() < this.deepSeekRetryAt
      || !dataSharingAccepted(NUMES_DEEPSEEK_FLASH_CONSENT)) return undefined;
    return this.deepSeekOffer(base, headers, selected, signal).catch(() => undefined);
  }

  private usableKey(base: string, headers: Headers, caller?: AbortSignal | null) {
    return this.metadata.run(this.metadataKey(base, headers, 'key'), signal => this.readUsableKey(base, headers, signal), caller);
  }
  private async readUsableKey(base: string, headers: Headers, signal: AbortSignal) {
    const response = await diagnosticFetch(this.fetcher, this.id, 'account')(`${base}${prefix}/key`, {
      headers, redirect: 'error', signal: AbortSignal.any([AbortSignal.timeout(5000), ...(signal ? [signal] : [])])
    });
    if (!response.ok) {
      await response.body?.cancel();
      observeAvailabilityFailure(classifyHttpFailure({ source: 'Numes', status: response.status, endpointLabel: 'account', httpMethod: 'GET' }));
      return undefined;
    }
    const { data } = await response.json() as { data?: Key };
    // Owner, 22 Nov: an uncapped key is fine. Every request still pins zero
    // prices and is rejected unless Numes reports a zero cost.
    if (data?.disabled === false && data.is_management_key === false
      && ((data.limit === 0 && data.limit_remaining === 0) || (data.limit === null && data.limit_remaining === null))) return data;
    return undefined;
  }

  private deepSeekOffer(base: string, headers: Headers, selected: string, caller?: AbortSignal | null) {
    return this.metadata.run(this.metadataKey(base, headers, selected), signal => this.readDeepSeekOffer(base, headers, selected, signal), caller);
  }
  private async readDeepSeekOffer(base: string, headers: Headers, selected: string, signal: AbortSignal): Promise<Endpoint | undefined> {
    if (!/^[a-z0-9][a-z0-9._:-]*(?:\/[a-z0-9][a-z0-9._:-]*)?$/i.test(selected)) return undefined;
    const response = await diagnosticFetch(this.fetcher, this.id, 'models')(`${base}${prefix}/models/${selected}/endpoints`, {
      headers, redirect: 'error', signal: AbortSignal.any([AbortSignal.timeout(5000), ...(signal ? [signal] : [])])
    });
    const captured = Date.parse(response.headers.get('X-Catalogue-Supply-Captured-At') ?? '');
    const age = Date.now() - captured;
    if (!response.ok || response.headers.get('X-Catalogue-Stale') === 'true' || !Number.isFinite(age) || age < -5000 || age > 60000) {
      await response.body?.cancel();
      return undefined;
    }
    const { data } = await response.json() as { data?: { id?: string; endpoints?: Endpoint[] } };
    if (data?.id !== selected || !Array.isArray(data.endpoints)) return undefined;
    return data.endpoints.find(endpoint =>
      endpoint.tag === preferredFreeEndpoint && endpoint.billing_currency === 'USD' && Number(endpoint.max_prompt_tokens) >= 200_000
      && freeOffer(endpoint) && Array.isArray(endpoint.supported_parameters) && endpoint.supported_parameters.includes('max_tokens'));
  }

  private offers(base: string, headers: Headers, caller?: AbortSignal | null) {
    return this.metadata.run(this.metadataKey(base, headers, 'models'), async signal => {
      const response = await diagnosticFetch(this.fetcher, this.id, 'models')(`${base}${prefix}/models`, {
        headers, redirect: 'error', signal
      });
      if (!response.ok) {
        await response.body?.cancel();
        observeAvailabilityFailure(classifyHttpFailure({ source: 'Numes', status: response.status, endpointLabel: 'models', httpMethod: 'GET' }));
        return undefined;
      }
      const { data } = await response.json() as { data?: Offer[] };
      return Array.isArray(data) ? data : [];
    }, caller);
  }

  private async selectModel(base: string, headers: Headers, key: Key, signal?: AbortSignal | null): Promise<{ model: string; deepSeek: boolean; limits?: ModelTokenLimits } | undefined> {
    const registry = this.options.registry?.();
    if (this.options.deepSeekFlash) {
      if (!deepSeekKey(key) || catalogModelOrder(this.id, [NUMES_DEEPSEEK_FLASH_MODEL], registry).length === 0) return undefined;
      const endpoint = await this.deepSeekOffer(base, headers, NUMES_DEEPSEEK_FLASH_MODEL, signal);
      if (!endpoint) return undefined;
      const limits = numesCatalogLimits(endpoint);
      return { model: NUMES_DEEPSEEK_FLASH_MODEL, deepSeek: true, ...(limits ? { limits } : {}) };
    }
    const data = await this.offers(base, headers, signal);
    if (!data) return;
    const rowById = new Map<string, Offer>();
    const live = data.flatMap(row => {
      if (typeof row.id !== 'string' || !freeOffer(row)) return [];
      if (!rowById.has(row.id)) rowById.set(row.id, row);
      noteServedContext(this.id, row.id, Number(row.context_length));
      return [row.id];
    });
    noteLiveOffers(this.id, live);
    const resolvedRegistry = registry ?? bundledRegistry;
    const ordered = catalogModelOrder(this.id, live, resolvedRegistry);
    for (const candidate of ordered) {
      const rowLimits = numesCatalogLimits(rowById.get(candidate));
      if (modelKey(candidate) === modelKey(NUMES_DEEPSEEK_FLASH_MODEL)) {
        const endpoint = deepSeekKey(key) ? await this.deepSeekAvailable(base, headers, candidate, signal) : undefined;
        if (endpoint) {
          const endpointLimits = numesCatalogLimits(endpoint);
          const limits = mergeTokenLimits(rowLimits, endpointLimits);
          return { model: candidate, deepSeek: true, ...(limits ? { limits } : {}) };
        }
        continue;
      }
      return { model: candidate, deepSeek: false, ...(rowLimits ? { limits: rowLimits } : {}) };
    }
  }

  async available(signal?: AbortSignal) {
    if (signal?.aborted) return false;
    if (!await this.approved()) return false;
    try {
      signal?.throwIfAborted();
      const grant = await this.grant();
      const base = grant.base_url;
      const headers = new Headers({ Authorization: `Bearer ${grant.token}` });
      const key = await this.usableKey(base, headers, signal);
      if (!key) return false;
      return Boolean(await this.selectModel(base, headers, key, signal));
    } catch (error) {
      observeAvailabilityFailure(error instanceof SourceError ? error : new SourceError(
        error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'upstream',
        'Numes verification failed'
      ));
      return false;
    }
  }

  private async checkedCompletion(input: RequestInfo | URL, init?: RequestInit) {
    const url = String(input);
    if (!url.endsWith(chatEndpoint) || typeof init?.body !== 'string') return new Response(null, { status: 403 });
    init.signal?.throwIfAborted();
    const body = JSON.parse(init.body) as Record<string, unknown>;
    const selectedModel = typeof body.model === 'string' ? body.model : '';
    const deepSeekFlash = modelKey(selectedModel) === modelKey(NUMES_DEEPSEEK_FLASH_MODEL);
    const routing = deepSeekFlash ? { only: [preferredFreeEndpoint], allow_fallbacks: false } : { order: [preferredFreeEndpoint] };
    const response = await this.fetcher(url, {
      ...init,
      body: JSON.stringify({ ...body, model: selectedModel, provider: { max_price: zeroPrice, require_parameters: true, ...routing } })
    });
    if (!response.ok) {
      if (response.status !== 429 && deepSeekFlash && !this.options.deepSeekFlash) this.deepSeekRetryAt = Date.now() + DEEPSEEK_BACKOFF_MS;
      return response;
    }
    if (!response.headers.get('content-type')?.includes('text/event-stream')) {
      const result = await response.clone().json() as { model?: string; usage?: { cost?: number } };
      if (!matchesModel(result.model, selectedModel) || result.usage?.cost !== 0) {
        await response.body?.cancel();
        return new Response(null, { status: 502 });
      }
    }
    this.selectedModels.set(response, selectedModel);
    return response;
  }

  async complete(request: ModelRequest, signal: AbortSignal, output?: () => void) {
    signal.throwIfAborted();
    if (!await this.approved()) throw new SourceError('refused', 'Numes data sharing needs approval before routing');
    if (request.tools.some(tool => tool.type !== 'function')) throw new SourceError('upstream', 'Free API probe requires function tools');
    let grant: FreeApiGrant;
    try { grant = await this.grant(); }
    catch {
      const missing = new SourceError('logged_out', `${this.id} access is not configured`);
      missing.failureCause = 'unconfigured';
      throw missing;
    }
    const base = grant.base_url.replace(/\/$/, '');
    const headers = new Headers({ Authorization: `Bearer ${grant.token}` });
    let selected: { model: string; deepSeek: boolean; limits?: ModelTokenLimits } | undefined;
    try {
      const key = await this.usableKey(base, headers, signal);
      if (!key || (this.options.deepSeekFlash && !deepSeekKey(key))) {
        throw new SourceError('refused', 'Numes key is not eligible for free routing');
      }
      selected = await this.selectModel(base, headers, key, signal);
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof SourceError) throw error;
      throw new SourceError(
        error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'upstream',
        'Numes verification failed'
      );
    }
    if (!selected) {
      if (this.options.deepSeekFlash) throw new SourceError('upstream', 'Numes DeepSeek endpoint is unavailable');
      throw new SourceError('refused', 'Numes has no admitted free model');
    }
    signal.throwIfAborted();
    return this.client.completeWithGrant({ ...request, model: this.id }, signal, { ...grant, base_url: base }, output, selected.limits, selected.model);
  }

  async close() { this.metadata.close(); await this.client.close(); }
}
