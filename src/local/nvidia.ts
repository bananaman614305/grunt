import { configRoot } from '../brand.js';
import { diagnosticFetch } from './diagnostic-types.js';
import { vaultThenFile, writePrivateProviderGrant, validateProviderGrant as validateGrant, type ProviderGrant } from './provider-grant.js';
import { compatibleHttpCompletion, executeOpenAiHttpCompletion, openAiHttpFailure, COMPLETION_MAX_BYTES } from './http-completion.js';
import { MetadataFlights } from './metadata-flight.js';
import { createActivityTimeout, readBoundedJson } from './http-transport.js';
import { extractCatalogTokenLimits, SourceError } from './source-contract.js';
import type { ModelRequest, ModelTokenLimits, Source } from './source-contract.js';
import { credentialFingerprint } from './vault.js';

export const NVIDIA_DEEPSEEK = 'deepseek-ai/deepseek-v4.1-flash';
export type NvidiaGrant = ProviderGrant;
const configDirectory = () => configRoot();
export async function readNvidiaGrant(directory = configDirectory(), env: NodeJS.ProcessEnv = process.env): Promise<NvidiaGrant> {
  return (await vaultThenFile('nvidia', directory, env)).grant;
}
export async function writeNvidiaGrant(grant: NvidiaGrant, directory = configDirectory()) {
  await writePrivateProviderGrant('nvidia', validateGrant(grant), directory);
}
export class Nvidia implements Source {
  readonly inferenceOnly = true;
  readonly id = 'nvidia';
  readonly supportsFunctionTools = true;
  private catalog: { key: string; expires: number; listed: boolean; limits?: ModelTokenLimits } | undefined;
  private metadata = new MetadataFlights();
  private shutdown = new AbortController();
  constructor(private options: { directory?: string; fetcher?: typeof fetch; timeout?: number; loadGrant?: () => Promise<NvidiaGrant> } = {}) {}
  private get fetcher() { return this.options.fetcher ?? fetch; }
  private async grant() { return validateGrant(await (this.options.loadGrant?.() ?? readNvidiaGrant(this.options.directory))); }
  hasConfiguredAccess() { return this.grant().then(() => true, () => false); }
  private catalogEntry(grant: NvidiaGrant, caller?: AbortSignal): Promise<{ listed: boolean; limits?: ModelTokenLimits }> {
    const key = credentialFingerprint(grant);
    if (this.catalog?.key === key && this.catalog.expires > Date.now()) {
      return Promise.resolve({ listed: this.catalog.listed, ...(this.catalog.limits ? { limits: this.catalog.limits } : {}) });
    }
    return this.metadata.run(key, async signal => {
      const response = await diagnosticFetch(this.fetcher, this.id, 'models')(`${grant.base_url}/v1/models`, {
        headers: { Authorization: `Bearer ${grant.token}` }, redirect: 'error', signal
      });
      if (!response.ok) { await response.body?.cancel(); return { listed: false }; }
      const { data } = await readBoundedJson(response, signal, 2 * 1024 * 1024);
      const match = Array.isArray(data)
        ? data.find((model): model is Record<string, unknown> => Boolean(model && typeof model === 'object' && !Array.isArray(model) && (model as Record<string, unknown>).id === NVIDIA_DEEPSEEK))
        : undefined;
      const listed = Boolean(match);
      const limits = extractCatalogTokenLimits(match);
      this.catalog = { key, expires: Date.now() + 60000, listed, ...(limits ? { limits } : {}) };
      return { listed, ...(limits ? { limits } : {}) };
    }, caller);
  }
  async available(caller?: AbortSignal) {
    try { return (await this.catalogEntry(await this.grant(), caller)).listed; }
    catch { return false; }
  }
  async healthCheck() { return this.available(); }
  async complete(request: ModelRequest, caller: AbortSignal) {
    caller.throwIfAborted();
    let grant: NvidiaGrant;
    try { grant = await this.grant(); }
    catch { throw new SourceError('logged_out', 'NVIDIA access is unavailable; rerun usegrunt setup'); }
    if (request.tools.some(tool => tool.type !== 'function')) throw new SourceError('upstream', 'NVIDIA Chat Completions requires function tools');
    const timeoutMs = this.options.timeout ?? 120000;
    const deadline = createActivityTimeout(caller, this.shutdown.signal, timeoutMs, 'fixed');
    const { signal } = deadline;
    try {
      let limits: ModelTokenLimits | undefined;
      try {
        const catalog = await this.catalogEntry(grant, signal);
        if (!catalog.listed) throw new SourceError('refused', 'NVIDIA no longer lists the vetted free model');
        limits = catalog.limits;
      } catch (error) {
        if (error instanceof SourceError && error.code === 'refused') throw error;
        caller.throwIfAborted();
        if (this.shutdown.signal.aborted) throw new SourceError('cancelled', 'NVIDIA request cancelled during shutdown');
        throw new SourceError(signal.aborted ? 'timeout' : 'upstream', 'NVIDIA endpoint is unavailable');
      }
      // This grant is bound to integrate.api.nvidia.com. There is no local
      // aggregator or secondary provider that could answer or spend paid quota.
      const spec = compatibleHttpCompletion({
        source: this.id, grant, path: '/v1/chat/completions', model: NVIDIA_DEEPSEEK, request, limits,
        allowStream: false, fetcher: this.fetcher, timeoutMs,
        closedMessage: 'NVIDIA request cancelled during shutdown', errors: 'route', jsonLimit: COMPLETION_MAX_BYTES,
        onHttpFailure: status => { if (status === 404) this.catalog = undefined; }
      });
      spec.failure = response => openAiHttpFailure(response, 'NVIDIA', { grant });
      if (spec.dispatch) spec.dispatch.account = 'vaulted';
      return await executeOpenAiHttpCompletion(spec, caller, this.shutdown.signal, undefined, deadline);
    } finally { deadline.clear(); }
  }
  async close() { this.shutdown.abort(); this.metadata.close(); }
}
