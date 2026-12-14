import { executeOpenAiHttpCompletion, openAiHttpFailure } from './http-completion.js';
import { providerLiveness } from './provider-liveness.js';
import { bundledRuntimeRegistry, type Registry } from '../registry.js';
import { observeAccountAvailable, diagnosticFetch } from './diagnostic-types.js';
import type { SafeDiagnosticMetadata } from './diagnostic-types.js';
import { dataSharingAccepted } from './data-sharing.js';
import { assertFreshReceipt, createVaultReceiptStore, RECEIPT_MAX_AGE_MS, validatePinnedProviderGrant, type ProviderGrant } from './provider-grant.js';
import { credentialFingerprint } from './vault.js';
import { abortable, readBoundedJson, ResponseTooLarge } from './http-transport.js';
import { httpRetryDelay, quotaBodyDelay, readQuotaError } from './quota-timing.js';
import { catalogModelOrder } from './model-catalog.js';
import { modelKey, noteLiveOffers } from '../model-gate.js';
import { MetadataFlights } from './metadata-flight.js';
import { hasPromptPolicySignal, observeAvailabilityFailure, PromptPolicyRefusal } from './provider-error.js';
import { clampMaxTokens, extractCatalogTokenLimits, stripReasoningHistory, upstreamToolChoice, SourceError, requestRefusal, rateLimit } from './source-contract.js';
import { hasNonZeroMonetaryField, servesEnoughContext } from './declarative-api.js';
import { coalesceParallelToolCalls, compileToolSchemas, validateReturnedToolCalls, validateToolConversation } from './tool-schema.js';
import type { Completion, ModelRequest, ModelTokenLimits, Source } from './source-contract.js';

export const BEATAPI_MODEL = 'deepseek-v4.1-flash-free';
export const BEATAPI_GLM_MODEL = 'glm-5.3-flash-free';
export const BEATAPI_MODELS = [BEATAPI_MODEL, BEATAPI_GLM_MODEL] as const;
const sameOfferFamily = (offered: string, granted: string) => /[-:]free$/i.test(offered) && modelKey(offered) === modelKey(granted);
export const BEATAPI_ORIGIN = 'https://api.beatapi.io';
export const BEATAPI_RECEIPT_MAX_AGE_MS = RECEIPT_MAX_AGE_MS;
const FREE_REQUEST_COOLDOWN_MS = 60_000;
export type BeatAPIAccess = ProviderGrant;
interface VerifiedBeatAPIAccess extends BeatAPIAccess {
  upstream_origin: typeof BEATAPI_ORIGIN; model: typeof BEATAPI_MODEL; verified_at: string;
  free_account_verified: true; lifetime_paid: 0; payment_method_present: false; auto_recharge: false;
  credit_provenance: 'signup' | 'zero'; baseline_balance: number;
}
export type BeatAPIGrant = VerifiedBeatAPIAccess & ({ version: 1 } | { version: 2; models: typeof BEATAPI_MODELS });
const obj = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const rejected = () => new SourceError('logged_out', 'BeatAPI private free-account verification is missing or expired; rerun usegrunt setup');
function requestAborted(caller: AbortSignal) {
  const reason: unknown = caller.reason;
  return reason instanceof SourceError && reason.code === 'timeout' ? reason : new SourceError('cancelled', 'BeatAPI request cancelled');
}
function access(value: unknown): BeatAPIAccess {
  try { return validatePinnedProviderGrant('beatapi', value, { strictEgressLength: true }); }
  catch { throw rejected(); }
}
function validate(value: unknown): BeatAPIGrant {
  const grant = obj(value), auth = access(value);
  if ((grant.version !== 1 && grant.version !== 2) || grant.upstream_origin !== BEATAPI_ORIGIN || grant.model !== BEATAPI_MODEL || grant.free_account_verified !== true
    || grant.lifetime_paid !== 0 || grant.payment_method_present !== false || grant.auto_recharge !== false
    || typeof grant.baseline_balance !== 'number' || !Number.isFinite(grant.baseline_balance) || grant.baseline_balance < 0 || grant.baseline_balance > 2
    || (grant.credit_provenance !== 'zero' && grant.credit_provenance !== 'signup')
    || (grant.credit_provenance === 'zero' ? grant.baseline_balance !== 0 : grant.baseline_balance <= 0)) throw rejected();
  assertFreshReceipt(grant.verified_at, BEATAPI_RECEIPT_MAX_AGE_MS, rejected);
  const verified: VerifiedBeatAPIAccess = { ...auth, upstream_origin: BEATAPI_ORIGIN, model: BEATAPI_MODEL, verified_at: grant.verified_at,
    free_account_verified: true, lifetime_paid: 0, payment_method_present: false, auto_recharge: false,
    credit_provenance: grant.credit_provenance, baseline_balance: grant.baseline_balance };
  if (grant.version === 1) return { ...verified, version: 1 };
  if (!Array.isArray(grant.models) || grant.models.length !== BEATAPI_MODELS.length
      || grant.models[0] !== BEATAPI_MODEL || grant.models[1] !== BEATAPI_GLM_MODEL) throw rejected();
  return { ...verified, version: 2, models: BEATAPI_MODELS };
}
export const {
  path: beatapiGrantPath, resolve: resolveBeatAPIGrant, read: readBeatAPIGrant,
  writeReceipt: writeBeatAPIVaultReceipt, write: writeBeatAPIGrant
} = createVaultReceiptStore('beatapi', validate, rejected);

const beatApiFailure = (response: Response, grant: BeatAPIAccess, endpoint: 'account' | 'models' | 'chat.completions') =>
  openAiHttpFailure(response, 'BeatAPI', {
    grant,
    endpoint,
    paymentAsRefusal: true,
    bareRateLimit: true,
    parseQuotaDelay: async (res, headerRetry) => {
      const quota = await readQuotaError(res);
      return Math.max(headerRetry ?? 0, quotaBodyDelay(quota) ?? 0) || undefined;
    }
  });
export interface BeatAPIUsage { credit_balance: number; credits_settled: 0 }
// Public nonbillable API metadata. The published -free contract sets the price
// to zero even at zero balance; browser cookies are never needed at runtime.
export async function verifyBeatAPIAccess(grant: BeatAPIAccess, options: { fetcher?: typeof fetch; signal?: AbortSignal } = {}): Promise<BeatAPIUsage> {
  const auth = access(grant), signal = AbortSignal.any([...(options.signal ? [options.signal] : []), AbortSignal.timeout(5000)]);
  try {
    const response = await abortable(diagnosticFetch(options.fetcher ?? fetch, 'beatapi', 'account')(`${auth.base_url}/v1/usage`, { headers: { Authorization: `Bearer ${auth.token}` }, redirect: 'error', signal }), signal);
    if (!response.ok) throw await beatApiFailure(response, grant, 'account');
    const usage = obj((await readBoundedJson(response, signal, 131072)).data);
    if (usage.object !== 'usage' || typeof usage.credit_balance !== 'number' || !Number.isFinite(usage.credit_balance) || usage.credit_balance < 0 || usage.credit_balance > 2
      || usage.credits_settled !== 0 || ('lifetime_paid' in usage && usage.lifetime_paid !== 0)
      || ('payment_method_present' in usage && usage.payment_method_present !== false) || ('auto_recharge' in usage && usage.auto_recharge !== false)) {
      throw new SourceError('refused', 'BeatAPI requires an unspent zero-balance or ordinary signup-credit account');
    }
    return { credit_balance: usage.credit_balance, credits_settled: 0 };
  } catch (error) {
    if (options.signal?.aborted) throw new SourceError('cancelled', 'BeatAPI account check cancelled'); if (signal.aborted) throw new SourceError('timeout', 'BeatAPI account check timed out');
    if (error instanceof ResponseTooLarge) throw new SourceError('upstream', 'BeatAPI response exceeded the supported size');
    if (error instanceof SourceError) throw error; throw new SourceError('upstream', 'BeatAPI account check failed');
  }
}
const isBeatAPIFreeOffer = (row: Record<string, unknown>) => typeof row.id === 'string'
  && /[-:]free$/i.test(row.id)
  && row.is_free !== false && row.free !== false
  && !hasNonZeroMonetaryField(row);

const isBeatAPIDispatchableRow = (row: Record<string, unknown>) => isBeatAPIFreeOffer(row)
  && servesEnoughContext(row, 'beatapi');

async function readBeatAPIModelRows(grant: BeatAPIAccess, options: { fetcher?: typeof fetch; signal?: AbortSignal } = {}): Promise<Record<string, unknown>[]> {
  const auth = access(grant), signal = AbortSignal.any([...(options.signal ? [options.signal] : []), AbortSignal.timeout(5000)]);
  try {
    signal.throwIfAborted();
    const response = await abortable(diagnosticFetch(options.fetcher ?? fetch, 'beatapi', 'models')(`${auth.base_url}/v1/models`, {
      headers: { Authorization: `Bearer ${auth.token}` }, redirect: 'error', signal
    }), signal);
    if (!response.ok) throw await beatApiFailure(response, grant, 'models');
    const models = (await readBoundedJson(response, signal, 32768)).data;
    if (!Array.isArray(models)) throw new SourceError('upstream', 'BeatAPI model list is unavailable');
    return models.map(obj);
  } catch (error) {
    if (options.signal?.aborted) throw new SourceError('cancelled', 'BeatAPI model access check cancelled');
    if (signal.aborted) throw new SourceError('timeout', 'BeatAPI model access check timed out');
    if (error instanceof ResponseTooLarge) throw new SourceError('upstream', 'BeatAPI response exceeded the supported size');
    if (error instanceof SourceError) throw error;
    throw new SourceError('upstream', 'BeatAPI model access check failed');
  }
}
async function readBeatAPIFreeCatalog(grant: BeatAPIAccess, options: { fetcher?: typeof fetch; signal?: AbortSignal } = {}): Promise<{ models: string[]; modelLimits: Record<string, ModelTokenLimits> }> {
  const rows = (await readBeatAPIModelRows(grant, options)).filter(isBeatAPIDispatchableRow);
  const models = rows.map(row => String(row.id));
  const modelLimits: Record<string, ModelTokenLimits> = {};
  for (const row of rows) {
    const id = String(row.id);
    const limits = extractCatalogTokenLimits(row);
    if (limits && !modelLimits[id]) modelLimits[id] = limits;
  }
  noteLiveOffers('beatapi', models);
  return { models, modelLimits };
}
// Enforce the same verified free-catalog policy for setup and dispatch while
// keeping provider-side key restrictions: every reachable offer on the key must
// be free, then the context floor and catalog admission filter dispatch candidates.
// Returns false only when the key's eligible dispatch set is DeepSeek-only.
export async function verifyBeatAPIModelAccess(
  grant: BeatAPIAccess,
  options: { fetcher?: typeof fetch; signal?: AbortSignal; registry?: Registry } = {}
): Promise<boolean> {
  const rows = await readBeatAPIModelRows(grant, options);
  if (!rows.length || rows.some(row => !isBeatAPIFreeOffer(row))) {
    throw new SourceError('refused', 'BeatAPI key must allow only the vetted free models');
  }
  const dispatchable = rows.filter(row => servesEnoughContext(row, 'beatapi')).map(row => String(row.id));
  const registry = options.registry ?? bundledRuntimeRegistry;
  const eligible = catalogModelOrder('beatapi', dispatchable, registry);
  if (!eligible.length) {
    throw new SourceError('refused', 'BeatAPI key must allow only the vetted free models');
  }
  if (eligible.length === 1 && sameOfferFamily(eligible[0]!, BEATAPI_MODEL)) return false;
  return true;
}
export class BeatAPI implements Source {
  readonly inferenceOnly = true;
  readonly id = 'beatapi';
  readonly supportsFunctionTools = true;
  // An idle inference check would consume the only free request in the minute.
  readonly metadataOnlyMaintenance = true;
  readonly slowUpstream = { baseSeconds: 180, maxSeconds: 7200 };
  private shutdown = new AbortController(); private pending = new Set<Promise<unknown>>(); private next = 0; private busy = false;
  private metadata = new MetadataFlights();
  private nextModel: 0 | 1 = 0;
  private catalog: { key: string; at: number; models: string[]; modelLimits: Record<string, ModelTokenLimits> } | undefined;
  constructor(private options: { registry?: () => Registry; directory?: string; fetcher?: typeof fetch; timeout?: number; loadGrant?: () => Promise<BeatAPIGrant>; now?: () => number } = {}) {}
  private now() { return (this.options.now ?? Date.now)(); }
  private grant() { return (this.options.loadGrant?.() ?? readBeatAPIGrant(this.options.directory)).then(validate); }
  hasConfiguredAccess() { return this.grant().then(() => true, () => false); }
  private async approved() { return dataSharingAccepted(this.id); }
  private async track<T>(task: Promise<T>) { this.pending.add(task); try { return await task; } finally { this.pending.delete(task); } }
  private preflightUsage(grant: BeatAPIGrant, signal: AbortSignal) {
    const key = credentialFingerprint(grant);
    return this.metadata.run(key, async shared => {
      // The account helper races cancellation to bound callers. Keep the flight
      // occupied until its actual transport settles, even if fetch ignores abort.
      const pending = new Set<Promise<Response>>();
      const fetcher: typeof fetch = (...args) => {
        const response = (this.options.fetcher ?? fetch)(...args); pending.add(response);
        void response.then(() => pending.delete(response), () => pending.delete(response));
        return response;
      };
      try { return await verifyBeatAPIAccess(grant, { fetcher, signal: shared }); }
      finally { await Promise.allSettled([...pending]); }
    }, signal);
  }
  private liveCatalog(grant: BeatAPIGrant, signal: AbortSignal) {
    const key = credentialFingerprint(grant);
    if (this.catalog?.key === key && this.now() - this.catalog.at < 60000) return Promise.resolve({ models: this.catalog.models, modelLimits: this.catalog.modelLimits });
    return this.metadata.run(`models:${key}`, async shared => {
      const catalog = await readBeatAPIFreeCatalog(grant, { ...(this.options.fetcher ? { fetcher: this.options.fetcher } : {}), signal: shared });
      this.catalog = { key, at: this.now(), ...catalog };
      return catalog;
    }, signal);
  }
  async available(caller?: AbortSignal) {
    return this.track((async () => { try {
      const signal = caller ? AbortSignal.any([caller, this.shutdown.signal]) : this.shutdown.signal;
      signal.throwIfAborted();
      // Grunt's own pacing: report it so status and routing do not read it as missing setup.
      if (this.busy || this.now() < this.next) { observeAvailabilityFailure(this.paced()); return false; }
      if (!await this.approved()) return false;
      const grant = await this.grant(), usage = await this.preflightUsage(grant, signal);
      signal.throwIfAborted();
      if (usage.credit_balance !== grant.baseline_balance) return false;
      const registry = this.options.registry?.() ?? bundledRuntimeRegistry;
      const live = catalogModelOrder(this.id, (await this.liveCatalog(grant, signal)).models, registry);
      const adapter = registry.adapters.find(entry => entry.id === this.id);
      if (!adapter?.model && !adapter?.models) {
        if (!live.length) return false;
      } else {
        const vetted: readonly string[] = grant.version === 2 ? grant.models : [BEATAPI_MODEL];
        if (!live.some(model => vetted.some(id => sameOfferFamily(model, id)))) return false;
      }
      try { observeAccountAvailable(this.id); } catch { /* Observation cannot change account eligibility. */ }
      return true;
    } catch (error) { observeAvailabilityFailure(error); return false; } })());
  }
  async healthCheck() { return this.available(); }
  localLimit() {
    const now = this.now();
    if (this.busy) return { reason: 'local_busy' as const, ...(this.next > now ? { retryAt: this.next } : {}) };
    if (now < this.next) return { reason: 'local_pacing' as const, retryAt: this.next };
    return undefined;
  }
  private paced() {
    return new SourceError('quota', 'Grunt paces BeatAPI free requests to one successful request per minute (local limit, not provider quota)',
      Math.max(1, Math.ceil((this.next - this.now()) / 1000)), undefined, { failureReason: this.busy ? 'local_busy' : 'local_pacing' });
  }
  async complete(request: ModelRequest, caller: AbortSignal): Promise<Completion> {
    if (caller.aborted) throw requestAborted(caller);
    if (this.busy || this.now() < this.next) throw this.paced();
    this.busy = true; try { return await this.track(this.once(request, caller)); } finally { this.busy = false; }
  }
  private async once(request: ModelRequest, caller: AbortSignal): Promise<Completion> {
    const liveness = providerLiveness();
    const signal = AbortSignal.any([caller, this.shutdown.signal, ...(liveness ? [] : [AbortSignal.timeout(this.options.timeout ?? 180000)])]);
    let awaitingInferenceResponse = false;
    let streamFailure: SafeDiagnosticMetadata | undefined;
    try {
      signal.throwIfAborted(); if (![this.id, 'grunt'].includes(request.model) || request.imageInput) throw new SourceError('refused', 'BeatAPI requires its pinned free route and cannot accept images');
      if (request.tools.some(tool => tool.type !== 'function')) throw requestRefusal('BeatAPI supports function tools only', 'request_tools');
      const messages = coalesceParallelToolCalls(stripReasoningHistory(request.messages));
      const toolTurn = request.tools.length > 0 || messages.some(message => message.role === 'tool' || message.tool_calls?.length);
      if (toolTurn) validateToolConversation(request);
      const toolChoice = upstreamToolChoice(request);
      const validators = compileToolSchemas(request.tools, 'Invalid BeatAPI function schema');
      if (!await this.approved()) throw new SourceError('refused', 'BeatAPI data sharing is not approved; rerun usegrunt setup');
      const grant = await this.grant(), guards = { ...(this.options.fetcher ? { fetcher: this.options.fetcher } : {}), signal };
      const before = await this.preflightUsage(grant, signal); if (before.credit_balance !== grant.baseline_balance) throw new SourceError('refused', 'BeatAPI account balance changed; rerun usegrunt setup');
      // Use a fresh account read so an overlapping preflight cannot mask a charge.
      const verifyBalance = async () => {
        const after = await verifyBeatAPIAccess(grant, guards);
        if (after.credit_balance !== before.credit_balance) throw new SourceError('refused', 'BeatAPI free request changed the account balance; routing stopped');
      };
      const resolveModel = async (rejected?: string) => {
        const registry = this.options.registry?.() ?? bundledRuntimeRegistry;
        const catalog = await this.liveCatalog(grant, signal);
        const live = catalog.models.filter(id => id !== rejected);
        const eligible = catalogModelOrder(this.id, live, registry);
        if (!eligible.length) return undefined;
        const adapter = registry.adapters.find(entry => entry.id === this.id);
        if (!adapter?.model && !adapter?.models) return { model: eligible[0]!, limits: catalog.modelLimits[eligible[0]!] };
        const candidates: string[] = grant.version === 2 ? [...grant.models] : [BEATAPI_MODEL];
        if (candidates.length === 2 && (toolTurn || this.nextModel === 1)) candidates.reverse();
        for (const candidate of candidates) {
          const selected = eligible.find(id => sameOfferFamily(id, candidate));
          if (selected) return { model: selected, limits: catalog.modelLimits[selected] };
        }
        return undefined;
      };
      let resolved = await resolveModel();
      if (!resolved) throw new SourceError('refused', 'BeatAPI currently offers no vetted free model');
      let model = resolved.model;
      const invalidCalls = (httpStatus?: number) => {
        throw new SourceError('upstream', 'BeatAPI returned unexpected or invalid function calls', undefined, undefined, { ...(httpStatus === undefined ? {} : { httpStatus }), failureReason: 'response_tools' });
      };
      let charged = false;
      let reply!: Completion;
      let responseStatus = 200;
      for (let attempt = 0; attempt < 2; attempt++) {
        const selected = model;
        const maxTokens = clampMaxTokens({ messages, tools: request.tools, maxTokens: request.maxTokens }, resolved.limits);
        let accepted200 = false;
        let responseHeaders: Headers | undefined;
        try {
          reply = await executeOpenAiHttpCompletion({
            source: this.id,
            grant,
            fetcher: this.options.fetcher ?? fetch,
            url: grant.base_url + '/v1/chat/completions',
            headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream', Authorization: `Bearer ${grant.token}` },
            body: JSON.stringify({
              model: selected,
              messages,
              tools: request.tools.length ? request.tools : undefined,
              tool_choice: toolChoice,
              // Native named selection and tool history work in non-thinking mode.
              ...(toolTurn ? { thinking: { type: 'disabled' } } : {}),
              stream: true,
              stream_options: { include_usage: true },
              max_tokens: maxTokens
            }),
            dispatch: { model: selected, account: 'vaulted', maxOutputTokens: maxTokens },
            credentialVersion: false,
            stream: true,
            timeoutMs: this.options.timeout ?? 180000,
            closedMessage: 'BeatAPI request cancelled during shutdown',
            errors: 'route',
            beforeDispatch: () => { awaitingInferenceResponse = true; },
            onHttpFailure: status => {
              awaitingInferenceResponse = false;
              if (status >= 500) this.next = this.now() + FREE_REQUEST_COOLDOWN_MS;
            },
            failure: response => beatApiFailure(response, grant, 'chat.completions'),
            acceptResponse: response => {
              accepted200 = true;
              responseStatus = response.status;
              responseHeaders = response.headers;
              this.next = this.now() + FREE_REQUEST_COOLDOWN_MS;
            },
            readsStream: () => responseHeaders?.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() === 'text/event-stream',
            decode: {
              verifyModel: (returnedModel, response) =>
                response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() === 'text/event-stream'
                  ? returnedModel === selected
                  : true,
              stream: { maxBytes: 2 * 1024 * 1024 },
              jsonLimit: 2 * 1024 * 1024,
              event: chunk => {
                const usage = obj(chunk.usage);
                charged ||= ['cost', 'total_cost', 'credits_charged'].some(key => key in usage && usage[key] !== 0);
                if (Array.isArray(chunk.choices) && chunk.choices.some(choice => obj(obj(choice).delta).function_call != null)) invalidCalls(responseStatus);
              },
              body: body => {
                if (hasPromptPolicySignal(body.error)) throw new PromptPolicyRefusal('BeatAPI refused the prompt');
                const errCode = obj(body.error).code;
                if (errCode === 429 || errCode === '429') {
                  awaitingInferenceResponse = false;
                  const retry = Math.max(httpRetryDelay(responseHeaders!, 429) ?? 0, quotaBodyDelay(body) ?? 0) || undefined;
                  this.next = retry === undefined ? 0 : this.now() + retry * 1000;
                  throw rateLimit(new SourceError('quota', 'BeatAPI returned an upstream rate limit error in HTTP 200 response', retry, undefined, { httpStatus: 200, failureReason: 'response_body' }));
                }
                const message = body.error == null ? 'BeatAPI did not return a completion stream' : 'BeatAPI returned an upstream error in HTTP 200 response';
                throw new SourceError('upstream', message, undefined, undefined, { httpStatus: responseStatus, failureReason: 'response_body' });
              }
            }
          }, caller, this.shutdown.signal);
          break;
        } catch (error) {
          if (error instanceof SourceError && (error.diagnostics?.httpStatus === 404 || error.diagnostics?.httpStatus === 410)) {
            this.catalog = undefined;
            if (attempt === 0) {
              const replacement = await resolveModel(model);
              if (replacement) {
                awaitingInferenceResponse = false;
                resolved = replacement;
                model = replacement.model;
                continue;
              }
            }
          }
          if (error instanceof SourceError && error.diagnostics?.failureReason === 'completion_model') {
            throw new SourceError('upstream', 'BeatAPI returned an unverified free model identity', undefined, undefined, error.diagnostics);
          }
          if (error instanceof SourceError && error.diagnostics?.failureReason) {
            streamFailure = error.diagnostics;
          }
          throw error;
        } finally {
          if (accepted200) {
            signal.throwIfAborted();
            await verifyBalance();
          }
        }
      }
      if (charged) throw new SourceError('refused', 'BeatAPI returned nonzero charges for a free completion', undefined, undefined, { httpStatus: responseStatus, failureReason: 'completion_billing' });
      if (reply.inputTokens === undefined || reply.outputTokens === undefined) {
        throw new SourceError('upstream', 'BeatAPI returned missing or invalid usage', undefined, undefined, { httpStatus: responseStatus, failureReason: 'completion_usage' });
      }
      validateReturnedToolCalls(reply.calls, validators, { historyMessages: [messages], onInvalidCalls: () => invalidCalls(responseStatus) });
      awaitingInferenceResponse = false;
      this.next = this.now() + FREE_REQUEST_COOLDOWN_MS;
      if (!toolTurn) this.nextModel = grant.version === 2 && sameOfferFamily(model, BEATAPI_MODEL) ? 1 : 0;
      return reply;
    } catch (error) {
      // A transport failure can still leave an inference completing upstream.
      if (awaitingInferenceResponse) this.next = this.now() + FREE_REQUEST_COOLDOWN_MS;
      if (caller.aborted) throw requestAborted(caller);
      if (this.shutdown.signal.aborted) throw new SourceError('cancelled', 'BeatAPI request cancelled during shutdown');
      if (signal.aborted) throw new SourceError('timeout', 'BeatAPI request timed out');
      if (error instanceof SourceError) throw error;
      const message = streamFailure?.failureReason === 'completion_model' ? 'BeatAPI returned an unverified free model identity' : 'BeatAPI request failed';
      throw new SourceError('upstream', message, undefined, undefined, streamFailure);
    }
  }
  async close() { this.shutdown.abort(); this.metadata.close(); await Promise.allSettled([...this.pending]); }
}
