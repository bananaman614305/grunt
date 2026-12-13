import { hasOwnerMode, openPrivateFile } from './private-file.js';
import { configRoot } from '../brand.js';
import { bundledRegistry, findBundledOpenAiRoute } from '../registry.js';
import { constants } from 'node:fs';

import { join } from 'node:path';
import { claimsToolCallFinish, clampMaxTokens, completionEnding, effectiveReasoningEffort, endingOf, extractCachedInputTokens, extractReasoningText, withEnding, lengthLimited, stripReasoningHistory, truncatedCompletion, upstreamReasoningParams, upstreamToolSelection, SourceError } from './source-contract.js';
import { emitStreamReasoning, emitStreamText } from './attempt-context.js';
import type { Completion, ModelRequest, ModelTokenLimits, Source, ToolCall, UpstreamReasoningCapabilities } from './source-contract.js';
import { classifyCompletionQuotaNotice, classifyHttpFailure, completionQuotaError, hasAccountBanSignal, hasAccountNoCreditSignal, hasPromptPolicySignal, hasProviderConsentRequirement, observeAvailabilityFailure, PromptPolicyRefusal } from './provider-error.js';
import { readPromotionalStream } from './promotional-api.js';
import { httpRetryDelay, quotaBodyDelay, quotaObject, readQuotaError } from './quota-timing.js';
import { observeAttemptDispatch, observeServedModel, diagnosticFetch, extractErrorName, extractNetworkCode } from './diagnostic-types.js';
import { createActivityTimeout } from './http-transport.js';
import { isVaultProvider, readVaultGrant } from './vault.js';
import { attachCredentialFingerprint } from './dead-key.js';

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
  amd: { model: 'DeepSeek-V4.1-Flash', prefix: '/radeon/api/v1' },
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
const tokens = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const finishReasons = ['stop', 'length', 'tool_calls', 'content_filter', 'function_call'] as const satisfies readonly Completion['finishReason'][];
const validCalls = (value: unknown): value is ToolCall[] => Array.isArray(value) && value.every(call => call && typeof call.id === 'string'
  && call.type === 'function' && typeof call.function?.name === 'string' && typeof call.function?.arguments === 'string');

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
    const deadline = createActivityTimeout(caller, this.shutdown.signal, this.options.timeout ?? 180000);
    const signal = deadline.signal;
    const wantStream = this.options.allowStream !== false;
    const { model: defaultModel, path } = this.options.endpoint ?? { model: this.spec.model, path: `${this.spec.prefix}/chat/completions` };
    const model = selectedModel ?? defaultModel;
    const effectiveLimits: ModelTokenLimits | undefined =
      limits || this.options.contextWindow !== undefined || this.options.maxOutputTokens !== undefined
        ? {
            ...(this.options.contextWindow !== undefined ? { contextWindow: this.options.contextWindow } : {}),
            ...(this.options.maxOutputTokens !== undefined ? { maxOutputTokens: this.options.maxOutputTokens } : {}),
            ...limits
          }
        : undefined;
    const messages = this.options.reasoning?.history ? request.messages : stripReasoningHistory(request.messages);
    const { tools, toolChoice } = upstreamToolSelection(request, this.options.namedToolChoiceAsRequired);
    const maxTokens = clampMaxTokens({ messages, tools, maxTokens: request.maxTokens }, effectiveLimits);
    let streamingResponse = false;
    try {
      let response: Response;
      try {
        observeAttemptDispatch({ model, account: 'configured', maxOutputTokens: maxTokens });
        response = await diagnosticFetch(this.options.fetcher ?? fetch, this.id, 'chat.completions', wantStream)(`${grant.base_url}${path}`, {
          method: 'POST', redirect: 'error', signal,
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${grant.token}` },
          body: JSON.stringify({ model, messages,
            tools: tools.length ? tools : undefined,
            ...(toolChoice ? { tool_choice: toolChoice } : {}),
            stream: wantStream,
            ...(wantStream ? { stream_options: { include_usage: true } } : {}),
            max_tokens: maxTokens,
            ...upstreamReasoningParams(this.options.reasoning, effectiveReasoningEffort(request)) })
        });
      } catch (error) {
        caller.throwIfAborted();
        if (this.shutdown.signal.aborted) throw new SourceError('cancelled', 'Free API probe closed');
        const networkCode = extractNetworkCode(error), errorName = extractErrorName(error);
        throw new SourceError(signal.aborted ? 'timeout' : 'upstream', `${this.id} endpoint is unavailable`, undefined, undefined, {
          transport: 'http', httpMethod: 'POST', endpointLabel: 'chat.completions',
          ...(networkCode ? { networkCode } : {}), ...(errorName ? { errorName } : {})
        });
      }
      if (!response.ok) {
        let retry = httpRetryDelay(response.headers, response.status);
        let accountBanned = false;
        let accountNoCredit = false;
        let consentRequired = false;
        if (response.status === 429 && this.options.parseQuotaDelay) {
          retry = await this.options.parseQuotaDelay(response, retry);
        } else if (response.status >= 400 && response.status < 500) {
          const body = await readQuotaError(response);
          accountBanned = hasAccountBanSignal(body, response.status);
          accountNoCredit = hasAccountNoCreditSignal(body, response.status);
          consentRequired = hasProviderConsentRequirement(body);
          if (hasPromptPolicySignal(body)) {
            throw new PromptPolicyRefusal(`${this.id} refused the prompt`, {
              httpStatus: response.status, transport: 'http', httpMethod: 'POST', endpointLabel: 'chat.completions', failureReason: 'refusal'
            });
          }
          if (response.status === 402 || response.status === 429) retry ??= quotaBodyDelay(body);
        } else await response.body?.cancel();
        throw attachCredentialFingerprint(classifyHttpFailure({
          source: this.id,
          status: response.status,
          accountBanned,
          accountNoCredit,
          consentRequired,
          ...(retry === undefined ? {} : { retryAfter: retry }),
          httpMethod: 'POST',
          endpointLabel: 'chat.completions'
        }), grant);
      }
      const verifyModel = this.options.verifyModel;
      const verifyUsage = this.options.verifyUsage;
      const preserveFinish = this.options.preserveFinish ?? false;
      const checkUsage = (usage: unknown) => {
        if (verifyUsage && !verifyUsage(quotaObject(usage))) {
          throw new SourceError('upstream', `${this.id} returned unverified usage`, undefined, undefined, {
            failureReason: 'completion_billing', transport: 'http', httpMethod: 'POST', endpointLabel: 'chat.completions'
          });
        }
      };
      try {
        if (response.headers.get('content-type')?.toLowerCase().includes('text/event-stream')) {
          streamingResponse = true;
          deadline.touch();
          const reply = await readPromotionalStream(response, this.options.expectedModel, signal, {
            ...(verifyModel ? { verifyModel: model => verifyModel(model, response) } : {}),
            ...(verifyUsage ? {
              event: chunk => { if (chunk.usage != null) checkUsage(chunk.usage); },
              result: checkUsage
            } : {}),
            strictToolArgs: false,
            allowAnyFinishReason: true,
            progress: () => { deadline.touch(); output?.(); },
            ...(request.stream && this.options.emitClientStream !== false ? { text: delta => emitStreamText(delta), reasoning: delta => emitStreamReasoning(delta) } : {}),
            failure: () => {},
            cleanup: () => {}
          });
          signal.throwIfAborted();
          if (reply.finishReason === 'length') return reply;
          if (reply.calls !== undefined && !validCalls(reply.calls)) throw new SourceError('upstream', `${this.id} returned an invalid completion`);
          const ended = endingOf(reply);
          const rawFinish = preserveFinish ? finishReasons.find(reason => reason === ended?.providerFinish || reason === ended?.finish) : undefined;
          const finishReason = rawFinish === 'stop' && reply.calls?.length ? 'tool_calls' : rawFinish;
          const result: Completion = {
            text: reply.text,
            ...(reply.reasoning ? { reasoning: reply.reasoning } : {}),
            ...(reply.calls?.length ? { calls: reply.calls } : {}),
            ...(finishReason ? { finishReason } : {}),
            ...(reply.inputTokens === undefined ? {} : { inputTokens: reply.inputTokens }),
            ...(reply.cachedInputTokens === undefined ? {} : { cachedInputTokens: reply.cachedInputTokens }),
            ...(reply.outputTokens === undefined ? {} : { outputTokens: reply.outputTokens })
          };
          return ended ? withEnding(result, ended) : result;
        }
        const body = await response.json() as { error?: unknown; model?: unknown; choices?: { finish_reason?: unknown; message?: { content?: unknown; reasoning_content?: unknown; reasoning?: unknown; tool_calls?: unknown; refusal?: unknown } }[]; usage?: { prompt_tokens?: unknown; completion_tokens?: unknown; prompt_tokens_details?: unknown; input_tokens_details?: unknown; prompt_cache_hit_tokens?: unknown; completion_tokens_details?: unknown; output_tokens_details?: unknown } };
        signal.throwIfAborted();
        if (body.error && hasPromptPolicySignal(body.error)) throw new PromptPolicyRefusal(`${this.id} refused the prompt`);
        if (this.options.expectedModel !== undefined && body.model !== this.options.expectedModel) {
          throw new SourceError('upstream', `${this.id} returned a different model`);
        }
        if (verifyModel && !verifyModel(body.model, response)) {
          throw new SourceError('upstream', `${this.id} returned a different model`);
        }
        observeServedModel(body.model);
        checkUsage(body.usage);
        const choice = body.choices?.[0], message = choice?.message;
        const rawFinish = preserveFinish ? finishReasons.find(reason => reason === choice?.finish_reason) : undefined;
        if (message?.refusal || choice?.finish_reason === 'content_filter') throw new PromptPolicyRefusal(`${this.id} refused the request`);
        if (classifyCompletionQuotaNotice(message?.content) === 'quota') throw completionQuotaError(response.status);
        const reasoning = message ? extractReasoningText(message as Record<string, unknown>) : undefined;
        if (lengthLimited(choice?.finish_reason)) return truncatedCompletion(message?.content, body.usage, choice?.finish_reason, reasoning ? { reasoning } : undefined);
        const calls = message?.tool_calls;
        const claimedToolFinish = claimsToolCallFinish(choice?.finish_reason);
        const validOrAbsentCalls = calls === undefined || calls === null || validCalls(calls);
        const hasCalls = validCalls(calls) && calls.length > 0;
        if (!message || !validOrAbsentCalls || (!hasCalls && typeof message.content !== 'string' && !claimedToolFinish)) throw new SourceError('upstream', `${this.id} returned an invalid completion`);
        const finishReason = rawFinish === 'stop' && hasCalls ? 'tool_calls' : rawFinish;
        const inputTokens = tokens(body.usage?.prompt_tokens), outputTokens = tokens(body.usage?.completion_tokens);
        const cachedInputTokens = extractCachedInputTokens(body.usage, inputTokens);
        return withEnding({ text: typeof message.content === 'string' ? message.content : '', ...(reasoning ? { reasoning } : {}), ...(hasCalls ? { calls } : {}),
          ...(finishReason ? { finishReason } : {}),
          ...(inputTokens === undefined ? {} : { inputTokens }),
          ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
          ...(outputTokens === undefined ? {} : { outputTokens }) },
        completionEnding(choice?.finish_reason, body.usage, hasCalls));
      } catch (error) {
        caller.throwIfAborted();
        if (this.shutdown.signal.aborted) throw new SourceError('cancelled', 'Free API probe closed');
        if (signal.aborted) {
          if (streamingResponse) {
            throw new SourceError('timeout', `${this.id} stream timed out`, undefined, undefined, {
              transport: 'http', httpMethod: 'POST', endpointLabel: 'chat.completions', httpStatus: 200, failureReason: 'deadline'
            });
          }
          throw new SourceError('timeout', `${this.id} endpoint is unavailable`);
        }
        if (error instanceof SourceError) throw error;
        throw new SourceError('upstream', `${this.id} returned an invalid completion`);
      }
    } finally {
      deadline.clear();
    }
  }
  async close() { this.shutdown.abort(); }
}
