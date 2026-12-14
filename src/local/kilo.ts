import { bundledRuntimeRegistry, type Registry } from '../registry.js';
import { dispatchGate, MIN_SERVED_CONTEXT, noteLiveOffers, noteServedContext } from '../model-gate.js';
import { coalesceParallelToolCalls, compileToolSchemas, validateReturnedToolCalls, validateToolConversation } from './tool-schema.js';
import type { ValidateFunction } from 'ajv';
import { dataSharingAccepted } from './data-sharing.js';
import { attachCredentialFingerprint, clearDeadKeys, hasDeadKeySync, isAuthRejectionText, isDeadGrantSync, isKeyAuthRejection, recordDeadKey } from './dead-key.js';
import { isAccountRefusalText } from './provider-refusal.js';
import { credentialFingerprint } from './vault.js';
import { providerGrantDirectory, readPrivateProviderGrant, validateProviderGrant } from './provider-grant.js';
import { abortable, createActivityTimeout } from './http-transport.js';
import { catalogModelOrder, modelNotFound } from './model-catalog.js';
import { httpRetryDelay } from './quota-timing.js';
import { readPromotionalStream } from './promotional-api.js';
import { noModelRefusal, clampMaxTokens, completionEnding, effectiveReasoningEffort, endingOf, extractCachedInputTokens, extractCatalogTokenLimits, extractReasoningText, messageText, stripReasoningHistory, withEnding, lengthLimited, truncatedCompletion, SourceError, rateLimit } from './source-contract.js';
import { emitStreamReasoning, emitStreamText, hasEmittedStreamText, recordVerifiedCredential, resetUncommittedStreamReply } from './attempt-context.js';
import { AccountBanError, hasAccountBanSignal, hasPromptPolicySignal, observeAvailabilityFailure, PromptPolicyRefusal } from './provider-error.js';
import { currentDiagnosticContext, diagnosticFetch, observeAttemptDispatch, recordAttemptFailure } from './diagnostic-types.js';
import type { SafeDiagnosticMetadata } from './diagnostic-types.js';
import type { Completion, ModelRequest, ModelTokenLimits, Source, ToolCall } from './source-contract.js';
import type { DeclarativeAdapter } from '../registry.js';

const KILO_PARTICLE_MODEL = 'particle-ai/particle-1:free';
export const KILO_BEAM = 'reflection/beam-free';
export const KILO_CATALOG_CACHE_MS = 60000;
export const KILO_TEXT_MAX_BYTES = 2 * 1024 * 1024;
// Image-bearing payloads carry base64 screenshots/photos; keep them bounded without clipping realistic screenshots.
export const KILO_IMAGE_MAX_BYTES = 16 * 1024 * 1024;

export const KILO_ORIGIN = 'https://ai-gateway.kilo.ai/api/v1';
const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const minPositive = (a?: number, b?: number) => a === undefined ? b : b === undefined ? a : Math.min(a, b);
function kiloTokenLimits(row: Record<string, unknown> | undefined): ModelTokenLimits | undefined {
  if (!row) return undefined;
  const modelLimits = extractCatalogTokenLimits(row);
  const providerLimits = extractCatalogTokenLimits(object(row.top_provider));
  const contextWindow = minPositive(modelLimits?.contextWindow, providerLimits?.contextWindow);
  const maxOutputTokens = minPositive(modelLimits?.maxOutputTokens, providerLimits?.maxOutputTokens);
  if (contextWindow === undefined && maxOutputTokens === undefined) return undefined;
  return {
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens })
  };
}
function requestFailure(message: string, failureReason: 'request_body' | 'request_tools' | 'request_tool_schema' | 'request_size') {
  // No transport or HTTP status: these checks reject locally before dispatch.
  return new SourceError('refused', message, undefined, undefined, { failureReason });
}
function responseFailure(response: Response, endpointLabel: 'models' | 'chat.completions', code: 'upstream' | 'refused',
  message: string, failureReason: NonNullable<SafeDiagnosticMetadata['failureReason']>) {
  return new SourceError(code, message, undefined, undefined, { transport: 'http', endpointLabel, httpStatus: response.status, failureReason });
}
async function json(response: Response, signal: AbortSignal, limit: number, endpointLabel: 'models' | 'chat.completions') {
  const oversized = () => responseFailure(response, endpointLabel, 'upstream', 'Kilo response exceeded the supported size', 'response_body');
  if (!response.body || Number(response.headers.get('content-length')) > limit) { void response.body?.cancel().catch(() => {}); throw oversized(); }
  const reader = response.body.getReader(), chunks: Uint8Array[] = []; let bytes = 0;
  const readFailure = endpointLabel === 'models' ? 'Kilo free model metadata is unavailable' : 'Kilo request failed';
  try {
    for (;;) {
      const part = await abortable(reader.read(), signal); signal.throwIfAborted(); if (part.done) break;
      bytes += part.value.byteLength; if (bytes > limit) throw oversized(); chunks.push(part.value);
    }
  } catch (error) {
    if (error instanceof SourceError || signal.aborted) throw error;
    throw responseFailure(response, endpointLabel, 'upstream', readFailure, 'response_body');
  } finally { void reader.cancel().catch(() => {}); }
  try { return object(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
  catch { throw responseFailure(response, endpointLabel, 'upstream', readFailure, 'response_json'); }
}
function status(response: Response) {
  if (response.ok) return;
  const retry = httpRetryDelay(response.headers, response.status);
  void response.body?.cancel().catch(() => {});
  // 401 means Kilo rejected the saved sign-in token, not the request.
  const error = new SourceError(response.status === 429 ? 'quota' : response.status === 401 ? 'logged_out' : [402, 403].includes(response.status) ? 'refused' : 'upstream',
    `Kilo returned HTTP ${response.status}`, response.status === 429 || response.status >= 500 ? retry : undefined, undefined,
    { httpStatus: response.status, transport: 'http' });
  if (response.status === 401) error.failureCause = 'auth_invalid';
  if (response.status === 429 && retry === undefined) rateLimit(error);
  throw error;
}
async function readBoundedErrorText(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < 4096) {
      const part = await reader.read();
      if (part.done) break;
      chunks.push(part.value.subarray(0, 4096 - size));
      size += part.value.byteLength;
    }
  } catch { return ''; } finally { void reader.cancel().catch(() => {}); }
  return Buffer.concat(chunks).toString('utf8');
}
async function checkStatus(response: Response) {
  if (response.ok) return;
  if (response.status === 403) {
    const text = await readBoundedErrorText(response);
    if (hasAccountBanSignal(text, response.status)) throw new AccountBanError({ httpStatus: 403, transport: 'http' });
    if (!isAccountRefusalText(text) && isAuthRejectionText(text)) {
      const error = new SourceError('logged_out', 'Kilo returned HTTP 403', undefined, undefined, { httpStatus: 403, transport: 'http' });
      error.failureCause = 'auth_invalid';
      throw error;
    }
    const error = new SourceError('refused', 'Kilo returned HTTP 403', undefined, undefined, { httpStatus: 403, transport: 'http' });
    if (isAccountRefusalText(text)) error.failureCause = 'banned';
    throw error;
  }
  status(response);
}
export interface KiloCatalog {
  models: string[];
  imageModels: string[];
  toolChoiceModels: string[];
  reasoningModels: string[];
  modelLimits: Record<string, ModelTokenLimits>;
}
/** Nonbillable public metadata only. No account, API key, or paid fallback is used.
 * Returns the verified free models this route may use, in try order, together with
 * the subset of verified `$0` `:free` models declaring `'image'` input modality.
 * Reflection Beam's own route keeps its single text-only model.
 * Router aliases such as kilo-auto/free are never used because their completions
 * cannot be verified as one exact model. */
export async function verifyKiloCatalog(options: { fetcher?: typeof fetch; signal?: AbortSignal; models?: readonly string[]; registry?: () => Registry; pinned?: DeclarativeAdapter } = {}): Promise<KiloCatalog> {
  const pinned = options.pinned;
  const name = pinned?.id ?? 'kilo';
  const url = pinned ? `${pinned.declarative.baseUrl}${pinned.declarative.modelsEndpoint}` : `${KILO_ORIGIN}/models`;
  const signal = AbortSignal.any([...(options.signal ? [options.signal] : []), AbortSignal.timeout(5000)]);
  try {
    signal.throwIfAborted();
    const response = await abortable(diagnosticFetch(options.fetcher ?? fetch, name, 'models')(url, { redirect: 'error', signal }), signal); status(response);
    const body = await json(response, signal, 4 * 1024 * 1024, 'models'), rows = Array.isArray(body.data) ? body.data.map(object) : [];
    const zero = (pricing: Record<string, unknown>, key: string) => (typeof pricing[key] === 'string' || typeof pricing[key] === 'number') && String(pricing[key]).trim() !== '' && Number(pricing[key]) === 0;
    const costs = ['request', 'image', 'web_search', 'internal_reasoning', 'input_cache_read', 'input_cache_write'];
    const isFreeEntry = (model: Record<string, unknown>) => {
      const pricing = object(model.pricing), parameters = model.supported_parameters;
      return model.isFree === true && zero(pricing, 'prompt') && zero(pricing, 'completion') && !costs.some(key => key in pricing && !zero(pricing, key))
        && Array.isArray(parameters) && ['tools', 'max_tokens'].every(key => parameters.includes(key));
    };
    const verified = (model: Record<string, unknown>) => isFreeEntry(model)
      && Number.isSafeInteger(model.context_length) && Number(model.context_length) >= MIN_SERVED_CONTEXT;
    const supportsImage = (model: Record<string, unknown>) => {
      const modalities = object(model.architecture).input_modalities;
      return Array.isArray(modalities) && modalities.includes('image');
    };
    const registry = options.registry?.() ?? bundledRuntimeRegistry;
    const route = registry.adapters.find(adapter => adapter.id === name);
    const eligible = (id: unknown): id is string => typeof id === 'string' && (!options.models || options.models.includes(id))
      && (pinned?.model ? id === pinned.model : id.endsWith(':free'));
    const ids = rows.map(row => row.id).filter(eligible), unique = ids.filter(id => ids.indexOf(id) === ids.lastIndexOf(id));
    const rowById = new Map(unique.map(id => [id, rows.find(row => row.id === id)!]));
    // Only record served context for free eligible offers so paid models never leak into status.
    for (const id of unique) {
      const row = rowById.get(id)!;
      if (isFreeEntry(row)) noteServedContext(name, id, Number(row.context_length));
    }
    const offers = unique.filter(id => verified(rowById.get(id)!));
    noteLiveOffers(name, offers);
    const models = route ? catalogModelOrder(route, route.models ? route.models.filter(id => offers.includes(id)) : offers, registry) : [];
    if (!models.length) throw new SourceError('refused', 'No allowlisted Kilo :free model is currently verified free with at least 128K context');
    const imageModels = pinned && !pinned.modalities.includes('image') ? [] : models.filter(id => id.endsWith(':free') && supportsImage(rowById.get(id)!));
    const toolChoiceModels = models.filter(id => {
      const parameters = rowById.get(id)!.supported_parameters;
      return Array.isArray(parameters) && parameters.includes('tool_choice');
    });
    const reasoningModels = models.filter(id => {
      const parameters = rowById.get(id)!.supported_parameters;
      return Array.isArray(parameters) && parameters.includes('reasoning');
    });
    const modelLimits: Record<string, ModelTokenLimits> = {};
    for (const id of models) {
      const limits = kiloTokenLimits(rowById.get(id));
      if (limits) modelLimits[id] = limits;
    }
    return { models, imageModels, toolChoiceModels, reasoningModels, modelLimits };
  } catch (error) {
    if (options.signal?.aborted) throw new SourceError('cancelled', 'Kilo access check cancelled');
    if (signal.aborted) throw new SourceError('timeout', 'Kilo access check timed out');
    if (error instanceof SourceError) throw error;
    throw new SourceError('upstream', 'Kilo free model metadata is unavailable');
  }
}
export async function verifyKiloAccess(options: { fetcher?: typeof fetch; signal?: AbortSignal; models?: readonly string[]; registry?: () => Registry; pinned?: DeclarativeAdapter; imageInput?: boolean } = {}): Promise<string[]> {
  const catalog = await verifyKiloCatalog(options);
  if (options.imageInput) {
    if (!catalog.imageModels.length) {
      throw new SourceError('refused', 'No Kilo :free model currently supports image input with at least 128K context');
    }
    return catalog.imageModels;
  }
  return catalog.models;
}
/** Cheap authenticated check of a Kilo API key before saving it. */
export async function verifyKiloGrant(
  grant: { base_url: string; token: string },
  options: { fetcher?: typeof fetch; signal?: AbortSignal } = {}
): Promise<void> {
  const signal = AbortSignal.any([...(options.signal ? [options.signal] : []), AbortSignal.timeout(10000)]);
  const url = `${grant.base_url.replace(/\/$/, '')}/api/profile`;
  try {
    signal.throwIfAborted();
    const response = await abortable(diagnosticFetch(options.fetcher ?? fetch, 'kilo', 'models')(url, {
      method: 'GET',
      redirect: 'error',
      signal,
      headers: { Authorization: `Bearer ${grant.token}`, Accept: 'application/json' }
    }), signal);
    await checkStatus(response);
    const body = await json(response, signal, 512 * 1024, 'models');
    if (body.success === false) {
      throw new SourceError('logged_out', 'Kilo rejected the API key', undefined, undefined, { httpStatus: 401, transport: 'http' });
    }
  } catch (error) {
    if (options.signal?.aborted) throw new SourceError('cancelled', 'Kilo key verification cancelled');
    if (signal.aborted) throw new SourceError('timeout', 'Kilo key verification timed out');
    if (error instanceof SourceError) throw error;
    throw new SourceError('upstream', 'Kilo key verification failed');
  }
}
function validContentPart(value: unknown): boolean {
  const part = object(value);
  if (part.type === 'text') return typeof part.text === 'string';
  if (part.type === 'image_url') {
    const ref = object(part.image_url);
    return typeof ref.url === 'string' && ref.url.length > 0
      && (ref.detail === undefined || ['auto', 'low', 'high'].includes(String(ref.detail)));
  }
  return false;
}
function hasImageParts(messages: readonly ModelRequest['messages'][number][]): boolean {
  return messages.some(message => Array.isArray(message.content) && message.content.some(part => part.type === 'image_url'));
}
function conversation(request: ModelRequest) {
  for (const message of request.messages) {
    if (typeof message.content !== 'string' && (!Array.isArray(message.content) || !message.content.length || !message.content.every(validContentPart))) {
      throw requestFailure('Kilo rejected invalid message content', 'request_body');
    }
  }
  let messages: ModelRequest['messages'];
  try {
    messages = coalesceParallelToolCalls(stripReasoningHistory(request.messages)).map(message => ({ ...message }));
    // Some upstream sources reuse call IDs across completed turns. Preserve each
    // exact pair on this request's native wire without accepting ambiguous IDs.
    const reserved = new Set(messages.flatMap(message => [...(message.tool_calls?.map(call => call.id) ?? []), ...(message.tool_call_id ? [message.tool_call_id] : [])]));
    const seen = new Set<string>(), pending = new Map<string, string>(); let serial = 0;
    for (const message of messages) {
      if (message.role === 'tool') {
        const original = message.tool_call_id;
        if (original && pending.has(original)) { message.tool_call_id = pending.get(original)!; pending.delete(original); }
      } else if (message.tool_calls?.length) {
        message.tool_calls = message.tool_calls.map(call => {
          const original = call.id;
          if (pending.has(original)) throw new Error('Ambiguous pending tool call ID');
          let id = original;
          if (seen.has(original)) { do { id = `grunt_call_${++serial}`; } while (reserved.has(id)); reserved.add(id); }
          seen.add(original); pending.set(original, id);
          return { ...call, id };
        });
      }
    }
    validateToolConversation({ ...request, messages: messages.map(message => ({ ...message, content: messageText(message.content) })) });
  } catch { throw requestFailure('Kilo rejected invalid function tools or an uncorrelated tool conversation', 'request_tools'); }
  return { messages, validators: compileToolSchemas(request.tools, 'Kilo rejected a function tool schema') };
}
export class Kilo implements Source {
  readonly inferenceOnly = true;
  readonly reportsOutput = true;
  readonly reportsProgress = true;
  readonly id: string; readonly supportsFunctionTools = true;
  // The model that answered last is tried first.
  private preferred: string | undefined;
  // In-memory only: the saved token Kilo answered with HTTP 401, so it is not resent.
  private rejectedToken: string | undefined;
  private cachedModels: { catalog: KiloCatalog; modelsKey: string; at: number } | undefined;
  private shutdown = new AbortController(); private pending = new Set<Promise<unknown>>();
  constructor(private options: { directory?: string; fetcher?: typeof fetch; timeout?: number; anonymous?: () => boolean; models?: readonly string[] | (() => readonly string[]); registry?: () => Registry; pinned?: DeclarativeAdapter; now?: () => number } = {}) {
    this.id = options.pinned?.id ?? 'kilo';
  }
  private get now() { return (this.options.now ?? Date.now)(); }
  private get directory() { return this.options.directory ?? providerGrantDirectory(); }
  private async verify(signal: AbortSignal): Promise<KiloCatalog> {
    // The catalog check grades every listed model with the context the fresh
    // catalog publishes, so a model that just reached the floor is admitted on
    // this read; each dispatch then applies its model gate.
    const { models, ...options } = this.options;
    const configured = typeof models === 'function' ? models() : models;
    const registry = this.options.registry?.() ?? bundledRuntimeRegistry;
    const route = registry.adapters.find(adapter => adapter.id === this.id);
    const modelsKey = JSON.stringify([configured, route?.models, route?.model, registry.modelScores]);
    const now = this.now;
    if (this.cachedModels?.modelsKey === modelsKey && now >= this.cachedModels.at && now - this.cachedModels.at < KILO_CATALOG_CACHE_MS) {
      return this.cachedModels.catalog;
    }
    this.cachedModels = undefined;
    const catalog = await dispatchGate.exit(() => verifyKiloCatalog({ ...options, ...(configured ? { models: configured } : {}), signal }));
    this.cachedModels = { catalog, modelsKey, at: this.now };
    return catalog;
  }
  private async approved() { return dataSharingAccepted(this.id); }
  private async grant() {
    try { return validateProviderGrant(await readPrivateProviderGrant('kilo', this.directory)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new SourceError('refused', 'Kilo vault grant is invalid'); }
  }
  signInRejected() { return this.rejectedToken !== undefined; }
  hasConfiguredAccess() {
    if (this.options.pinned || this.options.anonymous?.() || this.signInRejected()) return Promise.resolve(false);
    return this.grant().then(grant => Boolean(grant && !isDeadGrantSync(this.directory, this.id, grant)), () => false);
  }
  private async track<T>(task: Promise<T>) { this.pending.add(task); try { return await task; } finally { this.pending.delete(task); } }
  async available() {
    return this.track((async () => { try {
      if (this.shutdown.signal.aborted) return false;
      if (!await this.approved()) {
        const consent = new SourceError('refused', 'Kilo data sharing is not approved; rerun usegrunt setup');
        consent.failureCause = 'unconfigured';
        observeAvailabilityFailure(consent);
        return false;
      }
      await this.verify(this.shutdown.signal);
      // A different saved key gets a fresh chance; the old rejection no longer applies.
      const saved = await this.grant().catch(() => undefined);
      if (saved && isDeadGrantSync(this.directory, this.id, saved)) this.rejectedToken = saved.token;
      else if (this.rejectedToken !== undefined && saved?.token !== this.rejectedToken) this.rejectedToken = undefined;
      return !this.shutdown.signal.aborted;
    } catch (error) { observeAvailabilityFailure(error); return false; } })());
  }
  async healthCheck() { return this.available(); }
  complete(request: ModelRequest, caller: AbortSignal, output?: () => void): Promise<Completion> { return this.track(this.retryBadCalls(request, caller, output)); }
  // An upstream model can sample a function call that fails the tool schema.
  // Ask once more before reporting the failure, so one bad sample does not
  // end a coding-tool turn.
  private async retryBadCalls(request: ModelRequest, caller: AbortSignal, output?: () => void): Promise<Completion> {
    try { return await this.once(request, caller, output); }
    catch (error) {
      if (!(error instanceof SourceError) || error.diagnostics?.failureReason !== 'response_tools' || caller.aborted || this.shutdown.signal.aborted || hasEmittedStreamText()) throw error;
      return this.once(request, caller, output);
    }
  }
  private async once(request: ModelRequest, caller: AbortSignal, output?: () => void): Promise<Completion> {
    const timeout = this.options.timeout;
    const deadline = createActivityTimeout(caller, this.shutdown.signal, typeof timeout === 'number' && Number.isFinite(timeout) && timeout > 0 ? Math.min(180000, Math.ceil(timeout)) : 180000);
    const signal = deadline.signal;
    const touchProgress = () => { deadline.touch(); output?.(); };
    try {
      signal.throwIfAborted();
      const wantsImage = request.imageInput === true || hasImageParts(request.messages);
      const pinned = this.options.pinned;
      if (pinned && !pinned.modalities.includes('image') && wantsImage) throw requestFailure('This Kilo route supports text inputs', 'request_body');
      if (request.maxTokens !== undefined && (!Number.isSafeInteger(request.maxTokens) || request.maxTokens < 1)) throw requestFailure('Kilo requires a positive integer output-token budget', 'request_body');
      const { messages, validators } = conversation(request);
      if (!await this.approved()) throw new SourceError('refused', 'Kilo data sharing is not approved; rerun usegrunt setup');
      signal.throwIfAborted();
      const maxBytes = wantsImage ? KILO_IMAGE_MAX_BYTES : KILO_TEXT_MAX_BYTES;
      const reasoningEffort = effectiveReasoningEffort(request);
      const wire = (model: string, supportsChoice = false, supportsReasoning = false, maxTokens = request.maxTokens) => {
        const expected = supportsChoice && request.expectedFunctionCall;
        const toolChoice = expected ? expected.name ? { type: 'function', function: { name: expected.name } } : 'required' : undefined;
        const reasoning = supportsReasoning && reasoningEffort !== undefined
          ? reasoningEffort === 'none' ? { enabled: false } : { effort: reasoningEffort }
          : undefined;
        const body = JSON.stringify({ model, messages, ...(request.tools.length ? { tools: request.tools } : {}),
          tool_choice: toolChoice, ...(reasoning ? { reasoning } : {}), stream: true, stream_options: { include_usage: true }, max_tokens: maxTokens });
        if (Buffer.byteLength(body) > maxBytes) throw requestFailure('Kilo prompt exceeds the supported input size', 'request_size');
        return { body, constrained: toolChoice !== undefined };
      };
      wire(''); // Refuse an oversized prompt before any network call.
      let catalog = await this.verify(signal);
      signal.throwIfAborted();
      const models = wantsImage ? catalog.imageModels : catalog.models;
      if (wantsImage && !models.length) {
        throw requestFailure('No Kilo :free model currently supports image input with at least 128K context', 'request_body');
      }
      let grant = pinned || this.options.anonymous?.() ? undefined : await this.grant();
      // Kilo already rejected this saved token; use the anonymous free route while background signup replaces it.
      if (grant && (grant.token === this.rejectedToken || isDeadGrantSync(this.directory, this.id, grant))) {
        this.rejectedToken = grant.token;
        grant = undefined;
      }
      else if (grant) this.rejectedToken = undefined;
      const anonymousEndpoint = pinned ? `${pinned.declarative.baseUrl}${pinned.declarative.apiPath}` : `${KILO_ORIGIN}/chat/completions`;
      let endpoint = grant ? `${grant.base_url}/api/gateway/chat/completions` : anonymousEndpoint;
      const ordered = (current: KiloCatalog) => {
        const rawLive = wantsImage ? current.imageModels : current.models;
        const live = catalogModelOrder(this.id, rawLive, this.options.registry?.());
        if (!live.length) throw noModelRefusal('No admitted Kilo model is available for inference');
        const candidates = !pinned && request.expectedFunctionCall
          ? (() => {
            const constrained = live.filter(id => current.toolChoiceModels.includes(id));
            return constrained.length ? [...constrained, ...live.filter(id => !constrained.includes(id))] : live;
          })()
          : live;
        const preferred = this.preferred ?? pinned?.model ?? KILO_PARTICLE_MODEL;
        const first = candidates.includes(preferred) ? preferred : undefined;
        if (!pinned && request.expectedFunctionCall && first && !current.toolChoiceModels.includes(first)
          && candidates.some(id => current.toolChoiceModels.includes(id))) {
          return candidates;
        }
        return first ? [first, ...candidates.filter(id => id !== first)] : candidates;
      };
      let order = ordered(catalog);
      let refreshed = false;
      let last: SourceError | undefined;
      for (let index = 0; index < order.length; index++) {
        const model = order[index]!;
        if (!catalogModelOrder(this.id, [model], this.options.registry?.()).length) {
          if (index + 1 === order.length) throw noModelRefusal('No remaining Kilo model is admitted');
          continue;
        }
        const modelLimit = clampMaxTokens({ messages, tools: request.tools, maxTokens: request.maxTokens }, catalog.modelLimits[model]);
        try {
          const completion = await this.ask(model, wire(model, catalog.toolChoiceModels.includes(model), catalog.reasoningModels.includes(model), modelLimit), endpoint, grant, request, messages, validators, modelLimit, signal, touchProgress);
          if (grant && currentDiagnosticContext()?.kind !== 'setup' && hasDeadKeySync(this.directory, this.id)) {
            await clearDeadKeys(this.directory, this.id).catch(() => {});
          }
          this.preferred = model; return completion;
        } catch (error) {
          // During setup verification of an account key, fail directly rather than
          // silently falling back to the anonymous endpoint.
          if (grant && isKeyAuthRejection(error) && currentDiagnosticContext()?.kind === 'setup') {
            throw error;
          }
          // A revoked or expired saved token gets an auth rejection (401/403 on auth).
          // If a replacement key was already installed while this request was in flight,
          // retry with the replacement without marking it dead.
          if (grant && isKeyAuthRejection(error) && !signal.aborted && !hasEmittedStreamText()) {
            const rejected = grant;
            const current = await this.grant().catch(() => undefined);
            if (current && credentialFingerprint(current) !== credentialFingerprint(rejected)) {
              this.rejectedToken = undefined;
              grant = current;
              endpoint = `${current.base_url}/api/gateway/chat/completions`;
              index--;
              continue;
            }
            this.rejectedToken = rejected.token; grant = undefined; endpoint = anonymousEndpoint; index--;
            await recordDeadKey(this.directory, this.id, {
              grant: rejected,
              ...(error instanceof SourceError && error.diagnostics?.httpStatus !== undefined ? { httpStatus: error.diagnostics.httpStatus } : {}),
              reason: error instanceof Error ? error.message : 'Kilo rejected saved key'
            }).catch(() => {});
            recordAttemptFailure(this.id, error instanceof SourceError ? error.diagnostics : undefined, true);
            continue;
          }
          if (modelNotFound(error) && !signal.aborted && !hasEmittedStreamText()) {
            if (this.cachedModels?.catalog === catalog) this.cachedModels = undefined;
            if (refreshed) throw error;
            refreshed = true;
            catalog = await this.verify(signal);
            const tried = new Set(order.slice(0, index + 1));
            order = ordered(catalog).filter(id => !tried.has(id));
            if (!order.length) throw error;
            index = -1;
            continue;
          }
          if (error instanceof SourceError && (error.diagnostics?.failureReason === 'completion_model' || error.diagnostics?.failureReason === 'completion_billing')) {
            this.cachedModels = undefined;
          }
          // A quota reply can apply to the gateway's entire free tier. End
          // this attempt so the router can honor it across the rotation.
          const reported = error instanceof SourceError && (error.diagnostics?.failureReason === 'completion_model'
            || error.code === 'upstream' && ((error.diagnostics?.httpStatus ?? 0) >= 500
              || error.diagnostics?.httpStatus === 200 && (error.diagnostics?.failureReason === 'response_body' || error.diagnostics?.failureReason === 'stream_format')));
          if (!reported || signal.aborted || hasEmittedStreamText()) throw error;
          last = error;
        }
      }
      throw last!;
    } catch (error) {
      if (caller.aborted || this.shutdown.signal.aborted) throw new SourceError('cancelled', 'Kilo request cancelled');
      if (signal.aborted) throw new SourceError('timeout', 'Kilo request timed out');
      if (error instanceof SourceError) throw error;
      throw new SourceError('upstream', 'Kilo request failed');
    } finally {
      deadline.clear();
    }
  }
  private async ask(model: string, { body, constrained }: { body: string; constrained: boolean }, endpoint: string, grant: { base_url: string; token: string } | undefined, request: ModelRequest, messages: ModelRequest['messages'],
    validators: Map<string, ValidateFunction>, limit: number | undefined, signal: AbortSignal, output?: () => void): Promise<Completion> {
    resetUncommittedStreamReply();
    observeAttemptDispatch({ model, constrained, account: grant ? 'vaulted' : 'anonymous', ...(limit === undefined ? {} : { maxOutputTokens: limit }) });
    if (grant) recordVerifiedCredential(this.id, credentialFingerprint(grant));
    const response = await abortable(diagnosticFetch(this.options.fetcher ?? fetch, this.id, 'chat.completions', true)(endpoint, { method: 'POST', redirect: 'error', signal,
      headers: { 'Content-Type': 'application/json', ...(grant ? { Authorization: `Bearer ${grant.token}` } : {}) }, body }), signal);
    try { await checkStatus(response); } catch (error) {
      if (grant && error instanceof Error) attachCredentialFingerprint(error, grant);
      throw error;
    }
    const fail = (code: 'upstream' | 'refused', message: string, reason: NonNullable<SafeDiagnosticMetadata['failureReason']>) =>
      responseFailure(response, 'chat.completions', code, message, reason);
    const policyRefusal = () => new PromptPolicyRefusal('Kilo refused the prompt', {
      transport: 'http', endpointLabel: 'chat.completions', httpStatus: response.status, failureReason: 'refusal'
    });
    const unusable = (message: string, reason: 'response_content' | 'response_empty' | 'length') => {
      // Keep the existing attempt code for older collectors. The opt-in trace
      // detail can distinguish an empty reply from an invalid content field.
      const failure = fail('upstream', message, reason === 'response_empty' ? 'response_content' : reason);
      recordAttemptFailure(this.id, { ...failure.diagnostics, failureReason: reason }, true);
      return failure;
    };
    const validateUsage = (usage: Record<string, unknown>, container: Record<string, unknown> = {}) => {
      const details = object(usage.cost_details);
      const unverifiedUsage = 'Kilo returned unverified free usage or exceeded the output budget';
      if (usage.cost !== 0 || ['total_cost', 'credits_charged'].some(key => key in usage && usage[key] !== 0)
        || ['upstream_inference_cost', 'upstream_inference_prompt_cost', 'upstream_inference_completions_cost'].some(key => details[key] !== 0)
        || ['cost', 'total_cost', 'credits_charged'].some(key => key in container && container[key] !== 0)) {
        throw fail('refused', unverifiedUsage, 'completion_billing');
      }
      if (!Number.isSafeInteger(usage.prompt_tokens) || Number(usage.prompt_tokens) < 1 || !Number.isSafeInteger(usage.completion_tokens)
        || Number(usage.completion_tokens) < 1 || limit !== undefined && Number(usage.completion_tokens) > limit) throw fail('refused', unverifiedUsage, 'completion_usage');
    };
    const validateToolCalls = (rawCalls: unknown): ToolCall[] => validateReturnedToolCalls(rawCalls, validators, {
      historyMessages: [request.messages, messages],
      onInvalidArguments: () => { throw fail('upstream', 'Kilo returned invalid function arguments', 'response_tools'); },
      onInvalidCalls: () => { throw fail('upstream', 'Kilo returned invalid function calls', 'response_tools'); }
    });
    if (response.headers.get('content-type')?.includes('text/event-stream')) {
      let streamUsage: Record<string, unknown> = {};
      let streamFailure: SafeDiagnosticMetadata['failureReason'];
      let streamCause: SafeDiagnosticMetadata['streamCause'];
      let reply: Completion;
      const checkBillingContainer = (container: Record<string, unknown>) => {
        const unverifiedUsage = 'Kilo returned unverified free usage or exceeded the output budget';
        if (['cost', 'total_cost', 'credits_charged'].some(key => key in container && container[key] !== 0)) {
          throw fail('refused', unverifiedUsage, 'completion_billing');
        }
        if (container.usage !== undefined && container.usage !== null) {
          const chunkUsage = object(container.usage), details = object(chunkUsage.cost_details);
          if (('cost' in chunkUsage && chunkUsage.cost !== 0)
            || ['total_cost', 'credits_charged'].some(key => key in chunkUsage && chunkUsage[key] !== 0)
            || ['upstream_inference_cost', 'upstream_inference_prompt_cost', 'upstream_inference_completions_cost'].some(key => key in details && details[key] !== 0)) {
            throw fail('refused', unverifiedUsage, 'completion_billing');
          }
        }
      };
      try {
        reply = await readPromotionalStream(response, model, signal, {
          strictToolArgs: false,
          allowAnyFinishReason: true,
          chunk: checkBillingContainer,
          ...(output ? { progress: output } : {}),
          ...(request.stream ? { text: delta => emitStreamText(delta), reasoning: delta => emitStreamReasoning(delta) } : {}),
          result: u => { streamUsage = u; },
          failure: (reason, cause) => { streamFailure ??= reason; streamCause ??= cause; },
          cleanup: () => {}
        });
      } catch (error) {
        if (signal.aborted) throw error;
        if (error instanceof PromptPolicyRefusal) throw policyRefusal();
        if (error instanceof SourceError) {
          if (error.diagnostics?.failureReason) throw error;
          if (error.code === 'refused') throw fail('refused', 'Kilo refused the request', 'refusal');
          throw error;
        }
        if (streamFailure === 'completion_model') throw fail('refused', 'Kilo returned an unverified model', 'completion_model');
        const streamError = fail('upstream', 'Kilo request failed', streamFailure ?? 'response_body');
        if (streamCause && streamError.diagnostics) streamError.diagnostics.streamCause = streamCause;
        throw streamError;
      }
      validateUsage(streamUsage);
      const ended = endingOf(reply);
      const finish = ended?.providerFinish ?? ended?.finish;
      if (reply.finishReason === 'length') {
        if (request.expectedFunctionCall) throw fail('upstream', 'Kilo stopped at the output limit without a required tool call', 'response_tools');
        if (request.model !== this.id && !reply.text.trim()) throw unusable('Kilo stopped at the output limit without usable output', 'length');
        return truncatedCompletion(reply.text, streamUsage, finish ?? 'length', { servedModel: model, free: true, ...(reply.reasoning ? { reasoning: reply.reasoning } : {}) });
      }
      const calls = validateToolCalls(reply.calls);
      if (!calls.length && (finish === 'tool_calls' || finish === 'function_call')) {
        throw fail('upstream', 'Kilo ended in a tool call but returned none', 'response_tools');
      }
      if (request.expectedFunctionCall) {
        if (!calls.length || request.expectedFunctionCall.name && !calls.some(call => call.function.name === request.expectedFunctionCall!.name)) {
          throw fail('upstream', 'Kilo ignored required tool choice', 'response_tools');
        }
      }
      if (!reply.text.trim() && !calls.length) throw unusable('Kilo returned an empty completion', 'response_empty');
      const inputTokens = streamUsage.prompt_tokens as number, outputTokens = streamUsage.completion_tokens as number;
      const cachedInputTokens = extractCachedInputTokens(streamUsage, inputTokens);
      return withEnding({ servedModel: model, free: true, text: reply.text, ...(reply.reasoning ? { reasoning: reply.reasoning } : {}), ...(calls.length ? { calls } : {}), inputTokens, ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }), outputTokens },
        completionEnding(finish, streamUsage, calls.length > 0));
    }
    const result = await json(response, signal, 2 * 1024 * 1024, 'chat.completions'), usage = object(result.usage);
    if (result.error !== undefined && result.error !== null) {
      if (hasPromptPolicySignal(result.error)) throw policyRefusal();
      const errObj = object(result.error);
      if (errObj.code === 429 || errObj.code === '429') {
        throw rateLimit(new SourceError('quota', 'Kilo returned an upstream rate limit error in HTTP 200 response', httpRetryDelay(response.headers, 429), undefined,
          { transport: 'http', endpointLabel: 'chat.completions', httpStatus: 200, failureReason: 'response_body' }));
      }
      throw fail('upstream', 'Kilo returned an upstream error in HTTP 200 response', 'response_body');
    }
    if (result.model !== model) throw fail('refused', 'Kilo returned an unverified model', 'completion_model');
    validateUsage(usage, result);
    if (!Array.isArray(result.choices) || result.choices.length !== 1) throw fail('upstream', 'Kilo returned an empty completion', 'response_choices');
    const choice = object(result.choices[0]), message = object(choice.message);
    if (message.refusal || choice.finish_reason === 'content_filter') throw policyRefusal();
    if (!(message.content === undefined || message.content === null || typeof message.content === 'string')) throw unusable('Kilo returned invalid completion content', 'response_content');
    const text = typeof message.content === 'string' ? message.content : '';
    const reasoning = extractReasoningText(message);
    if (lengthLimited(choice.finish_reason)) {
      if (request.expectedFunctionCall) throw fail('upstream', 'Kilo stopped at the output limit without a required tool call', 'response_tools');
      if (request.model !== this.id && !text.trim()) throw unusable('Kilo stopped at the output limit without usable output', 'length');
      return truncatedCompletion(text, usage, choice.finish_reason, { servedModel: model, free: true, ...(reasoning ? { reasoning } : {}) });
    }
    const calls = validateToolCalls(message.tool_calls);
    // A reply that ends in a tool call (or carries a legacy function_call) but has no parsed call is an invalid sample,
    // not a finished text answer. The text is not parsed or changed.
    if (!calls.length && (choice.finish_reason === 'tool_calls' || choice.finish_reason === 'function_call' || message.function_call !== undefined && message.function_call !== null)) {
      throw fail('upstream', 'Kilo ended in a tool call but returned none', 'response_tools');
    }
    if (request.expectedFunctionCall) {
      if (!calls.length || request.expectedFunctionCall.name && !calls.some(call => call.function.name === request.expectedFunctionCall!.name)) {
        throw fail('upstream', 'Kilo ignored required tool choice', 'response_tools');
      }
    }
    if (!text.trim() && !calls.length) throw unusable('Kilo returned an empty completion', 'response_empty');
    const inputTokens = usage.prompt_tokens as number, outputTokens = usage.completion_tokens as number;
    const cachedInputTokens = extractCachedInputTokens(usage, inputTokens);
    return withEnding({ servedModel: model, free: true, text, ...(reasoning ? { reasoning } : {}), ...(calls.length ? { calls } : {}), inputTokens, ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }), outputTokens },
      completionEnding(choice.finish_reason, usage, calls.length > 0));
  }
  async close() { this.cachedModels = undefined; this.shutdown.abort(); await Promise.allSettled([...this.pending]); }
}
