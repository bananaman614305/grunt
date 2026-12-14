import { diagnosticFetch } from './diagnostic-types.js';
import { isDeepSeekV41Model } from './model-catalog.js';
import { buildOpenAiChatBody, executeOpenAiHttpCompletion, isZeroPriceValue, openAiHttpFailure } from './http-completion.js';
import { createActivityTimeout, readBoundedJson } from './http-transport.js';
import { sellerQuota } from './quota-policy.js';
import type { SellerQuota } from './quota-policy.js';
import { quotaRetryAfter, quotaSeconds, readQuotaError } from './quota-timing.js';
import { clampMaxTokens, endingOf, extractCatalogTokenLimits, SourceError, stripReasoningHistory, upstreamToolSelection, withEnding } from './source-contract.js';
import type { ModelRequest, ModelTokenLimits, Source } from './source-contract.js';
import { asRecord } from './plain-object.js';
import { compileToolSchemas, validateReturnedToolCalls } from './tool-schema.js';
const record = (value: unknown): Record<string, unknown> => asRecord(value) ?? {};

export const ANTSEED_BUYER_PEER = 'e4c4129c86752a2a8d092ddb0eb1c27cc4933c7b';
export const ANTSEED_BUYER_PORT = '8381';
const model = 'deepseek/deepseek-v4.1-flash-free';
export class AntseedVikey implements Source {
  readonly inferenceOnly = true;
  readonly id = 'antseed-vikey';
  readonly supportsFunctionTools = true;
  private readonly shutdown = new AbortController();
  private readonly url: string;
  private advertisedQuota: SellerQuota | undefined;
  private advertisedLimits: ModelTokenLimits | undefined;
  constructor(private options: { port?: string; fetcher?: typeof fetch } = {}) {
    const port = options.port ?? ANTSEED_BUYER_PORT;
    if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) throw new Error('Invalid Vikey buyer port');
    this.url = `http://127.0.0.1:${Number(port)}/v1`;
  }
  private async freeOffer(signal: AbortSignal) {
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
    const res = await diagnosticFetch(this.options.fetcher ?? fetch, this.id, 'models')(`${this.url}/models`, { signal: requestSignal, redirect: 'error' });
    if (!res.ok) { this.advertisedQuota = undefined; this.advertisedLimits = undefined; await res.body?.cancel(); return false; }
    const data = (await readBoundedJson(res, requestSignal, 1024 * 1024)).data;
    if (!Array.isArray(data)) return false;
    const entry = record(data.find(row => record(row).id === model));
    const peer = Array.isArray(entry.peers) ? entry.peers.map(record).find(peer => peer.peerId === ANTSEED_BUYER_PEER && peer.serviceId === model && peer.type === 'text'
      && peer.inputUsdPerMillion === 0 && peer.cachedInputUsdPerMillion === 0 && peer.outputUsdPerMillion === 0) : undefined;
    const base = record(record(peer?.freeTier).base);
    this.advertisedQuota = sellerQuota({ windowSeconds: typeof base.windowMs === 'number' ? base.windowMs / 1000 : undefined, perAddress: base.maxRequestsPerAddress, perIp: base.maxRequestsPerIp });
    this.advertisedLimits = extractCatalogTokenLimits(entry);
    return !!peer;
  }
  sellerQuota() { return this.advertisedQuota; }
  async available() {
    try { return await this.freeOffer(this.shutdown.signal); } catch { this.advertisedQuota = undefined; this.advertisedLimits = undefined; return false; }
  }
  async complete(request: ModelRequest, caller: AbortSignal) {
    const deadline = createActivityTimeout(caller, this.shutdown.signal, 180000);
    const signal = deadline.signal;
    const fetcher = this.options.fetcher ?? fetch;
    try {
      signal.throwIfAborted();
      if (request.imageInput || request.tools.some(tool => tool.type !== 'function')) throw new SourceError('refused', 'Antseed Vikey requires text and function tools');
      if (!await this.freeOffer(signal)) throw new SourceError('not_installed', 'The pinned Antseed Vikey free offer is unavailable');
      const messages = stripReasoningHistory(request.messages);
      const { tools, toolChoice } = upstreamToolSelection(request);
      const maxTokens = clampMaxTokens({ messages, tools, maxTokens: request.maxTokens }, this.advertisedLimits);
      return await executeOpenAiHttpCompletion({
        source: this.id,
        url: `${this.url}/chat/completions`,
        fetcher,
        headers: { 'Content-Type': 'application/json' },
        body: buildOpenAiChatBody({
          model: `${ANTSEED_BUYER_PEER}@${model}`,
          messages,
          tools,
          toolChoice,
          stream: false,
          maxTokens
        }),
        stream: false,
        readsStream: () => false,
        dispatch: { model, account: 'managed', maxOutputTokens: maxTokens },
        closedMessage: 'Antseed Vikey request cancelled',
        errors: 'route',
        failure: async response => {
          if (response.status === 429) {
            const body = await readQuotaError(response), allowance = record(body.free_tier);
            const retry = body.code === 'free_tier_exhausted' && allowance.peerId === ANTSEED_BUYER_PEER
              && ['address', 'ip', 'stake'].includes(String(allowance.limitedBy)) ? quotaSeconds(allowance.retryAfterSeconds) : undefined;
            const delay = Math.max(retry ?? 0, quotaRetryAfter(response.headers.get('Retry-After')) ?? 0);
            return new SourceError('quota', 'Antseed Vikey returned HTTP 429', delay || undefined, undefined, { httpStatus: 429, transport: 'http' });
          }
          return openAiHttpFailure(response, this.id, { paymentAsRefusal: true });
        },
        acceptResponse: async response => {
          const prices = ['input', 'cached-input', 'output'].map(kind => response.headers.get(`x-antseed-${kind}-usd-per-million`));
          if (response.headers.get('x-antseed-peer-id') !== ANTSEED_BUYER_PEER || response.headers.get('x-antseed-unit-priced') !== '0'
            || prices.some(price => price === null || !isZeroPriceValue(price))) {
            await response.body?.cancel();
            throw new SourceError('refused', 'Antseed Vikey did not attest the pinned $0 offer');
          }
        },
        decode: {
          verifyModel: isDeepSeekV41Model,
          singleChoice: true,
          requireMessage: true,
          classifyQuotaNotice: false,
          toolCalls: 'strict',
          finish: reply => {
            if (!reply.calls?.length) return reply;
            const validators = compileToolSchemas(tools, `${this.id} returned an invalid native tool schema`);
            const calls = validateReturnedToolCalls(reply.calls, validators, {
              historyMessages: [request.messages],
              onInvalidCalls: () => { throw new SourceError('upstream', `${this.id} returned an invalid native tool call`); },
              onInvalidArguments: () => { throw new SourceError('upstream', `${this.id} returned malformed tool-call JSON`); }
            });
            const ended = endingOf(reply);
            const next = { ...reply, calls };
            return ended ? withEnding(next, { ...ended, toolCalls: calls.length > 0 }) : next;
          }
        }
      }, caller, this.shutdown.signal, undefined, deadline);
    } catch (error) {
      if (caller.aborted || this.shutdown.signal.aborted) throw new SourceError('cancelled', 'Antseed Vikey request cancelled');
      if (signal.aborted || error instanceof DOMException && error.name === 'TimeoutError') throw new SourceError('timeout', 'Antseed Vikey request timed out');
      if (error instanceof SourceError) throw error;
      throw new SourceError('upstream', 'Antseed Vikey request failed');
    } finally {
      deadline.clear();
    }
  }
  async close() { this.shutdown.abort(); }
}
