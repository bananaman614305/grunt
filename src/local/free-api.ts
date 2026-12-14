import { hasOwnerMode, openPrivateFile } from './private-file.js';
import { configRoot } from '../brand.js';
import { bundledRegistry, findBundledOpenAiRoute } from '../registry.js';
import { constants } from 'node:fs';

import { join } from 'node:path';
import { SourceError } from './source-contract.js';
import type { ModelRequest, ModelTokenLimits, Source, UpstreamReasoningCapabilities } from './source-contract.js';
import { observeAvailabilityFailure } from './provider-error.js';
import { compatibleHttpCompletion, executeOpenAiHttpCompletion } from './http-completion.js';
import { isVaultProvider, readVaultGrant } from './vault.js';

// Low-level pinned clients. Production wrappers add provider-specific access
// receipts, quota checks and data-sharing consent before enabling a route.
const registryPins: Readonly<Record<string, { model: string; prefix: string }>> =
  Object.fromEntries(bundledRegistry.adapters.flatMap(adapter => {
    const api = bundledRegistry.openAiMigrations?.[adapter.id];
    return findBundledOpenAiRoute(adapter.id) && adapter.model && api
      ? [[adapter.id, { model: adapter.model, prefix: api.apiPath.replace(/\/chat\/completions$/u, '') }]]
      : [];
  }));

const standalonePins = {
  livekit: { model: 'deepseek-ai/deepseek-v4.1-flash', prefix: '/v1' },
  nous: { model: 'qwen/qwen4-max:free', prefix: '/v1' },
  crowllm: { model: 'glm-5.3-flash:free', prefix: '/v1' },
  numes: { model: 'z-ai/glm-5.3-flash:free', prefix: '/api/v1' },
  // The Cloudflare source supplies a base that already names the account.
  cloudflare: { model: '@cf/google/gemma-4-26b-a4b-it', prefix: '/v1' },
  gemini: { model: 'gemini-3.5-flash-lite', prefix: '/v1beta/openai' }
} as const;
export const FREE_API_PROVIDERS = Object.assign({}, registryPins, standalonePins);
export type FreeApiProvider = string;
export interface FreeApiGrant { base_url: string; token: string }
// Official API metadata maps deepseek-flash to DeepSeek-V4.1-Flash:
// https://api-docs.deepseek.com/api/list-models/ . Other aliases below are the
// explicit V4.1 IDs used by these providers, not loose family-name matches.
const deepSeekV41Aliases = new Set(['deepseek-flash', 'deepseek-v4.1-flash', 'deepseek-v4.1-flash-1017',
  'deepseek-v4.1-flash-free', 'deepseek-v4.1-flash:free', 'free/deepseek-v4.1-flash']);
export function isDeepSeekV41Model(value: unknown): boolean {
  return typeof value === 'string' && deepSeekV41Aliases.has(value.toLowerCase().replace(/^deepseek(?:-ai)?\//, ''));
}
const directory = () => configRoot();
function providerName(value: string): FreeApiProvider {
  if (!Object.hasOwn(FREE_API_PROVIDERS, value)) throw new Error('Unsupported free API provider');
  return value;
}
function validateGrant(value: unknown): FreeApiGrant {
  const grant = value as Partial<FreeApiGrant> | null;
  if (!grant || typeof grant.base_url !== 'string' || typeof grant.token !== 'string' || !grant.token.trim()) throw new Error('Invalid free API grant');
  let url: URL;
  try { url = new URL(grant.base_url); } catch { throw new Error('Invalid free API grant endpoint'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new Error('Invalid free API grant endpoint');
  return { base_url: grant.base_url.replace(/\/$/, ''), token: grant.token };
}
export async function readFreeApiGrant(
  provider: FreeApiProvider,
  location = directory(),
  env: NodeJS.ProcessEnv = process.env
): Promise<FreeApiGrant> {
  const name = providerName(provider);
  if (isVaultProvider(name)) {
    const vaulted = await readVaultGrant(name, location, env);
    if (vaulted) return validateGrant({ base_url: vaulted.base_url, token: vaulted.token });
  }
  const file = await openPrivateFile(join(location, `${name}.json`), constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || !hasOwnerMode(stat, 0o600)) throw new Error('Unsafe free API grant file');
    return validateGrant(JSON.parse(await file.readFile('utf8')));
  } finally { await file.close(); }
}

export class FreeApi implements Source {
  readonly inferenceOnly = true;
  get reportsOutput() { return this.options.allowStream !== false; }
  get reportsProgress() { return this.options.allowStream !== false; }
  get maxInputTokens() { return this.options.contextWindow; }
  readonly id: string;
  readonly supportsFunctionTools = true;
  private shutdown = new AbortController();
  constructor(provider: string, private options: {
    directory?: string; fetcher?: typeof fetch; timeout?: number; expectedModel?: string;
    endpoint?: { model: string; path: string };
    contextWindow?: number;
    maxOutputTokens?: number;
    preserveFinish?: boolean;
    parseQuotaDelay?: (response: Response, headerRetry: number | undefined) => Promise<number | undefined>;
    verifyModel?: (model: unknown, response: Response) => boolean;
    verifyUsage?: (usage: Record<string, unknown>) => boolean;
    allowStream?: boolean; emitClientStream?: boolean; loadGrant?: () => Promise<FreeApiGrant>;
    reasoning?: UpstreamReasoningCapabilities;
    namedToolChoiceAsRequired?: boolean;
    extraBody?: Record<string, unknown>;
    credentialVersion?: string | false;
  } = {}) {
    this.id = options.endpoint ? provider : providerName(provider);
  }
  private get spec() { return FREE_API_PROVIDERS[providerName(this.id)]!; }
  private grant() { return (this.options.loadGrant?.() ?? readFreeApiGrant(providerName(this.id), this.options.directory)).then(validateGrant); }
  // Availability here means private access is configured. Only the live probe
  // establishes whether the provider will serve the requested free model.
  async available() { try { await this.grant(); return true; } catch { observeAvailabilityFailure(new SourceError('not_installed', `${this.id} access is not configured`)); return false; } }
  complete(request: ModelRequest, caller: AbortSignal, output?: () => void) {
    return this.completeWithGrant(request, caller, undefined, output);
  }
  async completeWithGrant(request: ModelRequest, caller: AbortSignal, verifiedGrant?: FreeApiGrant, output?: () => void, limits?: ModelTokenLimits, selectedModel?: string) {
    caller.throwIfAborted();
    if (![this.id, 'grunt'].includes(request.model)) throw new SourceError('upstream', 'Free API probe requires an explicit provider');
    if (request.tools.some(tool => tool.type !== 'function')) throw new SourceError('upstream', 'Free API probe requires function tools');
    let grant: FreeApiGrant;
    try { grant = verifiedGrant ?? await this.grant(); }
    catch {
      const missing = new SourceError('logged_out', `${this.id} access is not configured`);
      missing.failureCause = 'unconfigured';
      throw missing;
    }
    const { model: defaultModel, path } = this.options.endpoint ?? { model: this.spec.model, path: `${this.spec.prefix}/chat/completions` };
    const effectiveLimits: ModelTokenLimits | undefined =
      limits || this.options.contextWindow !== undefined || this.options.maxOutputTokens !== undefined
        ? {
            ...(this.options.contextWindow !== undefined ? { contextWindow: this.options.contextWindow } : {}),
            ...(this.options.maxOutputTokens !== undefined ? { maxOutputTokens: this.options.maxOutputTokens } : {}),
            ...limits
          }
        : undefined;
    return executeOpenAiHttpCompletion(compatibleHttpCompletion({
      source: this.id,
      grant,
      path,
      model: selectedModel ?? defaultModel,
      request,
      limits: effectiveLimits,
      reasoning: this.options.reasoning,
      namedToolChoiceAsRequired: this.options.namedToolChoiceAsRequired,
      allowStream: this.options.allowStream !== false,
      fetcher: this.options.fetcher ?? fetch,
      timeoutMs: this.options.timeout ?? 180000,
      closedMessage: 'Free API probe closed',
      errors: 'probe',
      jsonLimit: 'unbounded',
      mismatchMessage: 'returned a different model',
      expectedModel: this.options.expectedModel,
      verifyModel: this.options.verifyModel,
      verifyUsage: this.options.verifyUsage,
      parseQuotaDelay: this.options.parseQuotaDelay,
      preserveFinish: this.options.preserveFinish,
      emitClientStream: this.options.emitClientStream,
      extraBody: this.options.extraBody,
      credentialVersion: this.options.credentialVersion
    }), caller, this.shutdown.signal, output);
  }
  async close() { this.shutdown.abort(); }
}
