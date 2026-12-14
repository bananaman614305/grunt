import { hasOwnerMode, openPrivateFile } from './private-file.js';
import { configRoot } from '../brand.js';
import { diagnosticFetch, observeAttemptDispatch } from './diagnostic-types.js';
import { constants } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { MetadataFlights } from './metadata-flight.js';
import { readBoundedJson } from './http-transport.js';
import { classifyHttpFailure } from './provider-error.js';
import { quotaRetryAfter } from './quota-timing.js';
import { clampMaxTokens, extractCachedInputTokens, extractCatalogTokenLimits, extractReasoningText, lengthLimited, stripReasoningHistory, truncatedCompletion, withObservedEnding, SourceError } from './source-contract.js';
import type { ModelRequest, ModelTokenLimits, Source, ToolCall } from './source-contract.js';
import { readVaultGrant } from './vault.js';

export const NVIDIA_DEEPSEEK = 'deepseek-ai/deepseek-v4.1-flash';
export interface NvidiaGrant { base_url: string; token: string }
const configDirectory = () => configRoot();
function validateGrant(value: unknown): NvidiaGrant {
  const grant = value as Partial<NvidiaGrant> | null;
  if (!grant || typeof grant.base_url !== 'string' || typeof grant.token !== 'string' || !grant.token.trim()) throw new Error('Invalid NVIDIA Squire grant');
  const url = new URL(grant.base_url);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new Error('Invalid NVIDIA Squire endpoint');
  return { base_url: grant.base_url.replace(/\/$/, ''), token: grant.token };
}
export async function readNvidiaGrant(directory = configDirectory(), env: NodeJS.ProcessEnv = process.env): Promise<NvidiaGrant> {
  const vaulted = await readVaultGrant('nvidia', directory, env);
  if (vaulted) return validateGrant({ base_url: vaulted.base_url, token: vaulted.token });
  const file = await openPrivateFile(join(directory, 'nvidia.json'), constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || !hasOwnerMode(stat, 0o600)) throw new Error('Unsafe NVIDIA grant file');
    return validateGrant(JSON.parse(await file.readFile('utf8')));
  } finally { await file.close(); }
}
// Store only the revocable, host-scoped Squire grant, never the NVIDIA API key.
export async function writeNvidiaGrant(grant: NvidiaGrant, directory = configDirectory()) {
  const value = validateGrant(grant), temporary = join(directory, `nvidia.${randomUUID()}.tmp`);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  try {
    await writeFile(temporary, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    await rename(temporary, join(directory, 'nvidia.json'));
  } finally { await rm(temporary, { force: true }); }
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
    const key = createHash('sha256').update(JSON.stringify(grant)).digest('hex');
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
    const signal = AbortSignal.any([caller, this.shutdown.signal, AbortSignal.timeout(this.options.timeout ?? 120000)]);
    let response: Response;
    try {
      const catalog = await this.catalogEntry(grant, signal);
      if (!catalog.listed) throw new SourceError('refused', 'NVIDIA no longer lists the vetted free model');
      const messages = stripReasoningHistory(request.messages);
      const maxTokens = clampMaxTokens({ messages, tools: request.tools, maxTokens: request.maxTokens }, catalog.limits);
      // This grant is bound to integrate.api.nvidia.com. There is no local
      // aggregator or secondary provider that could answer or spend paid quota.
      observeAttemptDispatch({ model: NVIDIA_DEEPSEEK, account: 'vaulted', maxOutputTokens: maxTokens });
      response = await diagnosticFetch(this.fetcher, this.id, 'chat.completions')(`${grant.base_url}/v1/chat/completions`, {
        method: 'POST', redirect: 'error', signal,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${grant.token}` },
        body: JSON.stringify({ model: NVIDIA_DEEPSEEK, messages, tools: request.tools.length ? request.tools : undefined,
          stream: false, max_tokens: maxTokens })
      });
    } catch (error) {
      if (error instanceof SourceError && error.code === 'refused') throw error;
      caller.throwIfAborted();
      if (this.shutdown.signal.aborted) throw new SourceError('cancelled', 'NVIDIA request cancelled during shutdown');
      throw new SourceError(signal.aborted ? 'timeout' : 'upstream', 'NVIDIA endpoint is unavailable');
    }
    if (!response.ok) {
      if (response.status === 404) this.catalog = undefined;
      const retry = quotaRetryAfter(response.headers.get('retry-after'));
      await response.body?.cancel();
      throw classifyHttpFailure({
        source: 'NVIDIA',
        status: response.status,
        ...(retry !== undefined ? { retryAfter: retry } : {})
      });
    }
    try {
      const result = await response.json() as { choices?: { finish_reason?: unknown; message?: { content?: string | null; reasoning_content?: unknown; reasoning?: unknown; tool_calls?: ToolCall[]; refusal?: string } }[]; usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: unknown; input_tokens_details?: unknown; prompt_cache_hit_tokens?: unknown; completion_tokens_details?: unknown; output_tokens_details?: unknown } };
      const message = result.choices?.[0]?.message;
      if (message?.refusal) throw new SourceError('refused', 'NVIDIA refused the request');
      const reasoning = message ? extractReasoningText(message as Record<string, unknown>) : undefined;
      if (lengthLimited(result.choices?.[0]?.finish_reason)) return truncatedCompletion(message?.content, result.usage, result.choices?.[0]?.finish_reason, reasoning ? { reasoning } : undefined);
      if (!message || (typeof message.content !== 'string' && !message.tool_calls?.length)) throw new SourceError('upstream', 'NVIDIA returned an invalid completion');
      const inputTokens = result.usage?.prompt_tokens ?? 0, outputTokens = result.usage?.completion_tokens ?? 0;
      const cachedInputTokens = extractCachedInputTokens(result.usage, result.usage?.prompt_tokens);
      return withObservedEnding({ text: message.content ?? '', ...(reasoning ? { reasoning } : {}), ...(message.tool_calls ? { calls: message.tool_calls } : {}), inputTokens, ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }), outputTokens },
        result.choices?.[0]?.finish_reason, result.usage, !!message.tool_calls?.length);
    } catch (error) {
      caller.throwIfAborted();
      if (error instanceof SourceError) throw error;
      throw new SourceError('upstream', 'NVIDIA returned an invalid completion');
    }
  }
  async close() { this.shutdown.abort(); this.metadata.close(); }
}
