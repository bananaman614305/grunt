import { hasOwnerMode, openPrivateFile } from './private-file.js';
import { coalesceParallelToolCalls, compileToolSchemas, validateReturnedToolCalls, validateToolConversation } from './tool-schema.js';
import type { ValidateFunction } from 'ajv';
import { readBoundedJson } from './http-transport.js';
import { configRoot } from '../brand.js';
import { modelKey, noteLiveOffers, noteServedContext } from '../model-gate.js';
import type { Registry } from '../registry.js';
import { constants } from 'node:fs';

import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { recordVerifiedCredential } from './attempt-context.js';
import { dataSharingAccepted } from './data-sharing.js';
import { acquireFreePiAccountLease } from './freepi-lock.js';
import { quotaRetryAfter } from './quota-timing.js';
import { preferredLiveModel } from './model-catalog.js';
import { observeAttemptDispatch, observeServedModel, diagnosticFetch } from './diagnostic-types.js';
import { classifyHttpFailure, observeAvailabilityFailure } from './provider-error.js';
import { clampMaxTokens, extractCachedInputTokens, extractCatalogTokenLimits, extractReasoningText, lengthLimited, stripReasoningHistory, truncatedCompletion, upstreamToolChoice, withObservedEnding, SourceError, requestRefusal } from './source-contract.js';
import type { Completion, ModelRequest, QuotaWindow, Source, ToolCall } from './source-contract.js';
import type { ObservedQuota } from './quota-policy.js';

export const FREEPI_ID = 'freepi';
export const FREEPI_BASE = 'https://api.freepi.ai';
export const FREEPI_MODEL = 'deepseek-v4.1-flash';
export const FREEPI_CLIENT_VERSION = '0.6.30';
export const FREEPI_CLIENT_MIN = '0.6.28';
export const FREEPI_CONSENT_VERSION = '4';
const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const requiredWallets = ['credit_usd', 'credit_credits', 'bonus_credits', 'bonus_wallet_credits', 'premium_credits', 'premium_bought_credits', 'premium_gifted_credits'];
const wallets = [...requiredWallets, 'premium_expiring_credits', 'regular_wallet_credits'];
// Free-Pi grants these itself (e.g. a return bonus); nothing was bought, so a
// balance may remain. Purchased, premium and USD balances must still be zero.
const grantedWallets = ['bonus_credits', 'bonus_wallet_credits'];
const metadata = ['credit_tiers', 'premium_get_line', 'premium_expires_at', 'use_bonus', 'allowance_credits', 'remaining_credits_today'];

// Match the authenticated 0.6.28 contract, including earned/gifted wallets.
// New spending controls fail closed until reviewed; optional is not assumed zero.
export function assertFreePiAccount(account: Record<string, unknown>, now = Date.now(), allowExhausted = false) {
  if (requiredWallets.some(key => !Object.hasOwn(account, key))
    || wallets.some(key => Object.hasOwn(account, key) && (grantedWallets.includes(key) ? !count(account[key]) : account[key] !== 0))
    || Object.keys(account).some(key => /wallet|credit|payment|billing|charge|subscription|postpaid/i.test(key) && !wallets.includes(key) && !metadata.includes(key))) {
    throw new SourceError('refused', 'Free-Pi requires verified zero balances for every spendable wallet');
  }
  const reset = typeof account.refill_at === 'string' ? Date.parse(account.refill_at) : NaN;
  if (account.guest === true || account.lane !== 'standard' || !Number.isFinite(reset) || reset <= now || reset > now + 86400000
    || !count(account.remaining_credits_today) || typeof account.remaining_usd_today !== 'number' || !Number.isFinite(account.remaining_usd_today)) {
    throw new SourceError('refused', 'Free-Pi account allowance could not be verified');
  }
  if (!allowExhausted && (account.remaining_usd_today <= 0 || account.remaining_credits_today <= 0)) throw new SourceError('quota', 'Free-Pi daily allowance exhausted', Math.max(1, (reset - now) / 1000));
}

export function freePiCredentialVersion(token: string): string {
  return createHash('sha256').update(`freepi:${token}`).digest('hex');
}

export async function readFreePiToken(directory: string): Promise<string> {
  const file = await openPrivateFile(join(directory, 'freepi', 'credentials.json'), constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || !hasOwnerMode(stat, 0o600) || stat.size > 4096) throw new Error('Unsafe Free-Pi credential');
    const credential = object(JSON.parse(await file.readFile('utf8')));
    if (credential.issuer !== FREEPI_BASE || typeof credential.token !== 'string' || !credential.token) throw new Error('Invalid Free-Pi credential');
    return credential.token;
  } finally { await file.close(); }
}

export async function readFreePiJson(response: Response, signal: AbortSignal, limit = 4 * 1024 * 1024) {
  if (!response.body) throw new Error('Missing Free-Pi response');
  return readBoundedJson(response, signal, limit);
}

export class FreePi implements Source {
  readonly inferenceOnly = true;
  readonly metadataOnlyMaintenance = true;
  readonly id = FREEPI_ID;
  readonly supportsFunctionTools = true;
  private readonly shutdown = new AbortController();
  private readonly session = randomUUID();
  private window: QuotaWindow | undefined;
  private observed: ObservedQuota | undefined;
  constructor(private options: { directory?: string; fetcher?: typeof fetch; now?: () => number; loadToken?: () => Promise<string>; lockDirectory?: string; registry?: () => Registry } = {}) {}
  quotaWindow() { return this.window ? { ...this.window } : undefined; }
  quotaObserved() { return this.observed ? { ...this.observed } : undefined; }
  private recordObservedQuota(account: Record<string, unknown>, now: number) {
    const resetAt = typeof account.refill_at === 'string' ? Date.parse(account.refill_at) : NaN;
    if (Number.isFinite(resetAt) && resetAt > now) this.window = { startedAt: resetAt - 86400000, resetAt };
    if (count(account.remaining_credits_today)) {
      const remaining = account.remaining_credits_today;
      const limit = count(account.allowance_credits) && account.allowance_credits >= remaining ? account.allowance_credits : undefined;
      this.observed = {
        unit: 'credits',
        remaining,
        ...(limit === undefined ? {} : { limit, used: limit - remaining }),
        observedAt: now,
        source: 'provider_api'
      };
    }
  }
  acceptsRequest(request: ModelRequest) { return request.publicContext === true && !request.handoffPrompt && !request.imageInput; }
  private get directory() { return this.options.directory ?? configRoot(); }
  private async token() {
    if (!dataSharingAccepted(this.id)) throw new SourceError('refused', 'Free-Pi requires explicit current trace-sale consent');
    try { return await (this.options.loadToken?.() ?? readFreePiToken(this.directory)); }
    catch { throw new SourceError('logged_out', 'Free-Pi native login is required'); }
  }
  hasConfiguredAccess() { return this.token().then(() => true, () => false); }
  private async read(path: string, signal: AbortSignal, token?: string, body?: unknown) {
    const response = await diagnosticFetch(this.options.fetcher ?? fetch, this.id, path === '/me/stats' ? 'account' : path === '/client-version' ? 'models' : 'chat.completions')(`${FREEPI_BASE}${path}`, {
      method: body === undefined ? 'GET' : 'POST', redirect: 'error', signal,
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'grunt', 'x-client-version': FREEPI_CLIENT_VERSION, 'x-session-id': this.session, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    if (!response.ok) {
      await response.body?.cancel();
      const retry = quotaRetryAfter(response.headers.get('Retry-After'));
      throw classifyHttpFailure({
        source: 'Free-Pi',
        status: response.status,
        ...(retry === undefined ? {} : { retryAfter: retry }),
        endpointLabel: path === '/me/stats' ? 'account' : 'chat.completions'
      });
    }
    return readFreePiJson(response, signal, path === '/me/stats' ? 65536 : undefined);
  }
  private async guard(token: string, signal: AbortSignal) {
    const catalog = await this.read('/client-version', signal);
    if (catalog.latest !== FREEPI_CLIENT_VERSION || typeof catalog.min !== 'string' || catalog.min !== FREEPI_CLIENT_MIN) throw new SourceError('refused', 'Free-Pi client contract changed; review required');
    const models = Array.isArray(catalog.models) ? catalog.models.map(object) : [];
    const live = models.flatMap(({ id, free, stats_id }) => typeof id === 'string' && free === true && typeof stats_id === 'string'
      && modelKey(stats_id) === modelKey(id) && models.filter(model => model.id === id).length === 1 ? [id] : []);
    for (const id of live) noteServedContext(this.id, id, undefined);
    noteLiveOffers(this.id, live);
    const selected = preferredLiveModel(this.id, undefined, live, this.options.registry?.());
    if (!selected) throw new SourceError('refused', 'Free-Pi verified free model offer is unavailable');
    const limits = extractCatalogTokenLimits(models.find(model => model.id === selected));
    const account = await this.read('/me/stats', signal, token);
    const now = (this.options.now ?? Date.now)();
    try {
      assertFreePiAccount(account, now);
      this.recordObservedQuota(account, now);
    } catch (error) {
      if (error instanceof SourceError && error.code === 'quota') this.recordObservedQuota(account, now);
      throw error;
    }
    return { model: selected, limits };
  }
  async available() {
    const signal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(10000)]);
    try { const token = await this.token(); await this.guard(token, signal); return true; }
    catch (error) { if (error instanceof SourceError && error.code === 'quota') throw error; observeAvailabilityFailure(error); return false; }
  }
  // Maintenance verifies native access/free rights without selling another trace.
  async healthCheck() { return this.available(); }
  async complete(request: ModelRequest, caller: AbortSignal): Promise<Completion> {
    caller.throwIfAborted();
    if (!this.acceptsRequest(request) || ![this.id, 'grunt'].includes(request.model) || request.tools.some(tool => tool.type !== 'function')) throw new SourceError('refused', 'Free-Pi requires a reviewed public-only request');
    if (Buffer.byteLength(JSON.stringify({ messages: request.messages, tools: request.tools }), 'utf8') > 1024 * 1024) throw new SourceError('refused', 'Free-Pi request exceeds the verified context envelope');
    const prepared = prepareTools(request);
    const token = await this.token();
    recordVerifiedCredential(this.id, freePiCredentialVersion(token));
    // JWT sub is used only to derive a local account mutex, never as an auth assertion.
    let subject: unknown;
    try { subject = object(JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString())).sub; } catch { /* Fail closed below. */ }
    if (typeof subject !== 'string' || !subject) throw new SourceError('logged_out', 'Free-Pi account token is invalid');
    const lockRoot = this.options.lockDirectory ?? join(homedir(), '.cache', 'usegrunt-freepi-locks');
    const release = await acquireFreePiAccountLease(subject, lockRoot);
    const signal = AbortSignal.any([caller, this.shutdown.signal, AbortSignal.timeout(180000)]);
    try {
      const { model, limits } = await this.guard(token, signal);
      const maxTokens = clampMaxTokens({ messages: prepared.messages, tools: request.tools, maxTokens: request.maxTokens }, limits);
      observeAttemptDispatch({ model, account: 'local_session', maxOutputTokens: maxTokens });
      const toolChoice = upstreamToolChoice(request);
      const body = await this.read('/v1/chat/completions', signal, token, { model, messages: prepared.messages,
        ...(request.tools.length ? { tools: request.tools } : {}),
        ...(toolChoice ? { tool_choice: toolChoice } : {}),
        stream: false, max_tokens: maxTokens });
      // Preserve provider-sponsored text exactly; never hide or rewrite ads.
      assertFreePiAccount(await this.read('/me/stats', signal, token), (this.options.now ?? Date.now)(), true);
      // Free-Pi writes v4.1 as v41 in its completion identity.
      if (typeof body.model !== 'string' || modelKey(body.model.replace(/\bdeepseek-v41-/i, 'deepseek-v4.1-')) !== modelKey(model)
        || !Array.isArray(body.choices) || body.choices.length !== 1) throw new Error('Unexpected Free-Pi model');
      observeServedModel(body.model);
      const choice = object(body.choices[0]), message = object(choice.message), usage = object(body.usage), calls = message.tool_calls;
      if (message.refusal) throw new SourceError('refused', 'Free-Pi refused this request');
      if (message.content !== undefined && message.content !== null && typeof message.content !== 'string') throw new Error('Invalid Free-Pi content');
      const reasoning = extractReasoningText(message);
      if (lengthLimited(choice.finish_reason)) return truncatedCompletion(message?.content, usage, choice.finish_reason, reasoning ? { reasoning } : undefined);
      const checkedCalls = validatedCalls(calls, prepared.validators, request);
      if (!['stop', 'tool_calls'].includes(String(choice.finish_reason))
        || choice.finish_reason === 'tool_calls' && !checkedCalls.length || typeof message.content !== 'string' && !checkedCalls.length || !message.content && !checkedCalls.length) throw new Error('Invalid Free-Pi completion');
      const inputTokens = count(usage.prompt_tokens) ? usage.prompt_tokens : undefined;
      const outputTokens = count(usage.completion_tokens) ? usage.completion_tokens : undefined;
      const cachedInputTokens = extractCachedInputTokens(usage, inputTokens);
      return withObservedEnding({ text: typeof message.content === 'string' ? message.content : '', ...(reasoning ? { reasoning } : {}), ...(checkedCalls.length ? { calls: checkedCalls } : {}),
        ...(inputTokens === undefined ? {} : { inputTokens }),
        ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
        ...(outputTokens === undefined ? {} : { outputTokens }) },
        choice.finish_reason, usage, checkedCalls.length > 0);
    } catch (error) {
      caller.throwIfAborted();
      if (this.shutdown.signal.aborted) throw new SourceError('cancelled', 'Free-Pi source closed');
      if (signal.aborted) throw new SourceError('timeout', 'Free-Pi response timed out');
      if (error instanceof SourceError) throw error;
      throw new SourceError('upstream', 'Free-Pi response or free-account guard could not be verified');
    } finally { await release(); }
  }
  async close() { this.shutdown.abort(); }
}
function prepareTools(request: ModelRequest) {
  const messages = coalesceParallelToolCalls(stripReasoningHistory(request.messages));
  try {
    validateToolConversation({ ...request, messages });
  } catch { throw requestRefusal('Free-Pi rejected invalid tools or an uncorrelated conversation'); }
  return { messages, validators: compileToolSchemas(request.tools, 'Free-Pi rejected a function tool schema') };
}
function validatedCalls(value: unknown, validators: Map<string, ValidateFunction>, request: ModelRequest): ToolCall[] {
  return validateReturnedToolCalls(value, validators, {
    historyMessages: [request.messages],
    onInvalidCalls: () => { throw new Error('Invalid Free-Pi tools'); }
  });
}
