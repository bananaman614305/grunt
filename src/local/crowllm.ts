import { configRoot } from '../brand.js';
import { SQUIRE_EGRESS_ORIGIN } from '../registry.js';
import { dataSharingAccepted } from './data-sharing.js';
import { diagnosticFetch } from './diagnostic-types.js';
import { FreeApi, FREE_API_PROVIDERS, readFreeApiGrant } from './free-api.js';
import type { FreeApiGrant } from './free-api.js';
import { readBoundedJson } from './http-transport.js';
import { classifyHttpFailure, observeAvailabilityFailure } from './provider-error.js';
import { attachCredentialFingerprint } from './dead-key.js';
import { validateProviderGrant } from './provider-grant.js';
import { quotaRetryAfter } from './quota-timing.js';
import { SourceError } from './source-contract.js';
import type { ModelRequest, Source } from './source-contract.js';

const { model } = FREE_API_PROVIDERS.crowllm;
const REFUSED = 'CrowLLM could not verify the approved zero-price GLM route';
function unconfiguredRefusal() {
  const error = new SourceError('refused', REFUSED);
  error.failureCause = 'unconfigured';
  return error;
}
interface Offer {
  model_name?: unknown; quota_type?: unknown; model_ratio?: unknown; model_price?: unknown;
  completion_ratio?: unknown; enable_groups?: unknown; supported_endpoint_types?: unknown;
}

function preflightStatusError(response: Response, endpointLabel: 'account' | 'models') {
  const retry = response.status === 429 ? quotaRetryAfter(response.headers.get('retry-after')) : undefined;
  return classifyHttpFailure({
    source: 'CrowLLM',
    status: response.status,
    endpointLabel,
    httpMethod: 'GET',
    ...(retry === undefined ? {} : { retryAfter: retry })
  });
}

export class CrowLLM implements Source {
  readonly inferenceOnly = true;
  readonly reportsOutput = true;
  readonly reportsProgress = true;
  readonly id = 'crowllm';
  readonly supportsFunctionTools = true;
  private readonly directory: string;
  private readonly client: FreeApi;

  constructor(private options: { directory?: string; fetcher?: typeof fetch; loadGrant?: () => Promise<FreeApiGrant> } = {}) {
    this.directory = options.directory ?? configRoot();
    this.client = new FreeApi(this.id, { expectedModel: model, ...(options.fetcher ? { fetcher: options.fetcher } : {}) });
  }

  private async fetchPreflightJson<T>(url: string, grant: FreeApiGrant, endpointLabel: 'account' | 'models', signal?: AbortSignal): Promise<T> {
    const timeout = AbortSignal.timeout(5000);
    const combined = signal ? AbortSignal.any([timeout, signal]) : timeout;
    let response: Response;
    try {
      response = await diagnosticFetch(this.options.fetcher ?? fetch, this.id, endpointLabel)(url, {
        method: 'GET', redirect: 'error', headers: { Authorization: `Bearer ${grant.token}` },
        signal: combined
      });
    } catch {
      signal?.throwIfAborted();
      if (timeout.aborted) throw new SourceError('timeout', 'CrowLLM verification timed out', undefined, undefined, { transport: 'http', httpMethod: 'GET', endpointLabel });
      throw new SourceError('upstream', 'CrowLLM verification endpoint is unavailable', undefined, undefined, { transport: 'http', httpMethod: 'GET', endpointLabel });
    }
    if (!response.ok) { await response.body?.cancel(); throw attachCredentialFingerprint(preflightStatusError(response, endpointLabel), grant); }
    try { return await readBoundedJson(response, combined, 1024 * 1024) as T; }
    catch {
      signal?.throwIfAborted();
      if (timeout.aborted) throw new SourceError('timeout', 'CrowLLM verification timed out', undefined, undefined, { transport: 'http', httpMethod: 'GET', endpointLabel });
      throw new SourceError('upstream', 'CrowLLM verification endpoint returned invalid JSON', undefined, undefined, { transport: 'http', httpMethod: 'GET', endpointLabel });
    }
  }

  private async verifyFreeGrant(signal?: AbortSignal): Promise<FreeApiGrant> {
    if (!dataSharingAccepted(this.id)) throw unconfiguredRefusal();
    let grant: FreeApiGrant;
    try { grant = validateProviderGrant(await (this.options.loadGrant?.() ?? readFreeApiGrant(this.id, this.directory))); }
    catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') throw unconfiguredRefusal();
      throw new SourceError('refused', REFUSED);
    }
    const origin = new URL(grant.base_url).origin;
    if (grant.base_url !== 'https://crowllm.com' && origin !== SQUIRE_EGRESS_ORIGIN) throw new SourceError('refused', REFUSED);
    const key = await this.fetchPreflightJson<{ code?: unknown; data?: { object?: unknown; expires_at?: unknown } }>(
      `${grant.base_url}/api/usage/token/`, grant, 'account', signal
    );
    if (key.code !== true || key.data?.object !== 'token_usage' || typeof key.data.expires_at !== 'number'
      || !Number.isFinite(key.data.expires_at) || key.data.expires_at !== 0 && key.data.expires_at <= Date.now() / 1000) {
      throw new SourceError('refused', REFUSED);
    }
    const catalog = await this.fetchPreflightJson<{ success?: unknown; data?: Offer[] }>(
      `${grant.base_url}/api/pricing`, grant, 'models', signal
    );
    if (catalog.success !== true || !Array.isArray(catalog.data)) throw new SourceError('refused', REFUSED);
    const matches = catalog.data.filter(offer => offer?.model_name === model);
    const offer = matches.length === 1 ? matches[0] : undefined;
    if (offer?.quota_type === 0 && offer.model_ratio === 0 && offer.model_price === 0
      && typeof offer.completion_ratio === 'number' && Number.isFinite(offer.completion_ratio) && offer.completion_ratio >= 0
      && Array.isArray(offer.enable_groups) && offer.enable_groups.includes('free')
      && Array.isArray(offer.supported_endpoint_types) && offer.supported_endpoint_types.includes('openai')) return grant;
    throw new SourceError('refused', REFUSED);
  }

  async available(signal?: AbortSignal) {
    try { await this.verifyFreeGrant(signal); return true; }
    catch (error) {
      signal?.throwIfAborted();
      observeAvailabilityFailure(error);
      if (error instanceof SourceError && error.code === 'quota') throw error;
      return false;
    }
  }

  async complete(request: ModelRequest, signal: AbortSignal, output?: () => void) {
    signal.throwIfAborted();
    const grant = await this.verifyFreeGrant(signal);
    signal.throwIfAborted();
    return this.client.completeWithGrant({ ...request, model: this.id }, signal, grant, output);
  }

  async close() { await this.client.close(); }
}
