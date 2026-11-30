import { configRoot } from '../brand.js';
import { SQUIRE_EGRESS_ORIGIN } from '../registry.js';
import { readDataSharingConsent } from './data-sharing.js';
import { diagnosticFetch } from './diagnostic-types.js';
import { FreeApi, FREE_API_PROVIDERS, readFreeApiGrant } from './free-api.js';
import type { FreeApiGrant } from './free-api.js';
import { validateProviderGrant } from './provider-grant.js';
import { quotaRetryAfter } from './quota-timing.js';
import { SourceError } from './source-contract.js';
import type { ModelRequest, Source } from './source-contract.js';

const { model } = FREE_API_PROVIDERS.crowllm;
const REFUSED = 'CrowLLM could not verify the approved zero-price GLM route';
interface Offer {
  model_name?: unknown; quota_type?: unknown; model_ratio?: unknown; model_price?: unknown;
  completion_ratio?: unknown; enable_groups?: unknown; supported_endpoint_types?: unknown;
}

function preflightStatusError(response: Response) {
  if (response.status === 429) return new SourceError('quota', 'CrowLLM quota reached', quotaRetryAfter(response.headers.get('retry-after')), undefined, { httpStatus: 429 });
  if (response.status === 401 || response.status === 403) return new SourceError('logged_out', 'CrowLLM credentials were rejected', undefined, undefined, { httpStatus: response.status });
  return new SourceError('upstream', 'CrowLLM verification endpoint is unavailable', undefined, undefined, { httpStatus: response.status });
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

  private async verifyFreeGrant(signal?: AbortSignal): Promise<FreeApiGrant> {
    if (!(await readDataSharingConsent(this.directory, [this.id])).includes(this.id)) throw new SourceError('refused', REFUSED);
    let grant: FreeApiGrant;
    try { grant = validateProviderGrant(await (this.options.loadGrant?.() ?? readFreeApiGrant(this.id, this.directory))); }
    catch { throw new SourceError('refused', REFUSED); }
    const origin = new URL(grant.base_url).origin;
    if (grant.base_url !== 'https://crowllm.com' && origin !== SQUIRE_EGRESS_ORIGIN) throw new SourceError('refused', REFUSED);
    let checked: Response;
    try {
      checked = await diagnosticFetch(this.options.fetcher ?? fetch, this.id, 'account')(`${grant.base_url}/api/usage/token/`, {
        method: 'GET', redirect: 'error', headers: { Authorization: `Bearer ${grant.token}` },
        signal: AbortSignal.any([AbortSignal.timeout(5000), ...(signal ? [signal] : [])])
      });
    } catch {
      signal?.throwIfAborted();
      throw new SourceError('upstream', 'CrowLLM verification endpoint is unavailable');
    }
    if (!checked.ok) { await checked.body?.cancel(); throw preflightStatusError(checked); }
    let key: { code?: unknown; data?: { object?: unknown; expires_at?: unknown } };
    try { key = await checked.json() as typeof key; }
    catch { throw new SourceError('upstream', 'CrowLLM verification endpoint returned invalid JSON'); }
    if (key.code !== true || key.data?.object !== 'token_usage' || typeof key.data.expires_at !== 'number'
      || !Number.isFinite(key.data.expires_at) || key.data.expires_at !== 0 && key.data.expires_at <= Date.now() / 1000) {
      throw new SourceError('refused', REFUSED);
    }
    let response: Response;
    try {
      response = await diagnosticFetch(this.options.fetcher ?? fetch, this.id, 'models')(`${grant.base_url}/api/pricing`, {
        method: 'GET', redirect: 'error', headers: { Authorization: `Bearer ${grant.token}` },
        signal: AbortSignal.any([AbortSignal.timeout(5000), ...(signal ? [signal] : [])])
      });
    } catch {
      signal?.throwIfAborted();
      throw new SourceError('upstream', 'CrowLLM verification endpoint is unavailable');
    }
    if (!response.ok) { await response.body?.cancel(); throw preflightStatusError(response); }
    let catalog: { success?: unknown; data?: Offer[] };
    try { catalog = await response.json() as typeof catalog; }
    catch { throw new SourceError('upstream', 'CrowLLM pricing endpoint returned invalid JSON'); }
    if (catalog.success !== true || !Array.isArray(catalog.data)) throw new SourceError('refused', REFUSED);
    const matches = catalog.data.filter(offer => offer?.model_name === model);
    const offer = matches.length === 1 ? matches[0] : undefined;
    if (offer?.quota_type === 0 && offer.model_ratio === 0 && offer.model_price === 0
      && typeof offer.completion_ratio === 'number' && Number.isFinite(offer.completion_ratio) && offer.completion_ratio >= 0
      && Array.isArray(offer.enable_groups) && offer.enable_groups.includes('free')
      && Array.isArray(offer.supported_endpoint_types) && offer.supported_endpoint_types.includes('openai')) return grant;
    throw new SourceError('refused', REFUSED);
  }

  async available() {
    try { await this.verifyFreeGrant(); return true; } catch { return false; }
  }

  async complete(request: ModelRequest, signal: AbortSignal, output?: () => void) {
    signal.throwIfAborted();
    const grant = await this.verifyFreeGrant(signal);
    signal.throwIfAborted();
    return this.client.completeWithGrant({ ...request, model: this.id }, signal, grant, output);
  }

  async close() { await this.client.close(); }
}
