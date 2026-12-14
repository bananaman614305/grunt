import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readBoundedJson } from './http-transport.js';
import { openCodeApp } from './opencode-app.js';
import { readOpenCodeCatalog } from './opencode-catalog.js';
import { quotaRetryAfter } from './quota-timing.js';
import { object, selectedReply } from './selected-chat.js';
import { logSetupDebug } from './setup-debug.js';
import { SignupAntseed } from './signup-antseed.js';
import type { SignupOffer } from './signup-antseed.js';
import { SourceError } from './source-contract.js';
import type { ModelRequest, Source, ToolCall } from './source-contract.js';
import type { Registry } from '../registry.js';

const pollinations: SignupOffer = { endpoint: 'https://text.pollinations.ai/openai', model: 'openai-fast', headers: {} };
const horde: SignupOffer = { endpoint: 'https://oai.aihorde.net/v1/chat/completions', model: 'koboldcpp/Qwen4-35B-A3B', headers: { authorization: 'Bearer 0000000000' } };
const ollama: SignupOffer = { endpoint: 'http://127.0.0.1:11434/v1/chat/completions', model: 'gemma4:e4b', headers: {} };

export type SignupModelChoice = { call: ToolCall; source: string; model: string };

// The signup planner sends public browser controls to free inference. Its
// catalog and dispatch never enter the coding router or its admission state.
export class SignupModels {
  private readonly buyer: SignupAntseed;
  private pollinationsNext = 0;
  private readonly cooldowns = new Map<string, number>();

  constructor(private readonly directory: string, private readonly registry: () => Registry) {
    this.buyer = new SignupAntseed(directory);
  }

  async choose(request: ModelRequest, signal: AbortSignal): Promise<SignupModelChoice> {
    signal.throwIfAborted();
    this.buyer.start();
    const initial = await this.send('pollinations', pollinations, request, signal, 18000);
    if (initial) return initial;
    for (const offer of await this.buyer.offers(signal)) {
      const call = await this.send('antseed', offer, request, signal, 12000);
      if (call) return call;
    }
    const anonymous = await this.send('aihorde', horde, request, signal, 30000);
    if (anonymous) return anonymous;
    const opencode = await this.openCode(request, signal);
    if (opencode) return opencode;
    const local = await this.send('ollama', ollama, request, signal, 90000);
    if (local) return local;
    throw new SourceError('upstream', 'No verified free signup model returned a browser action');
  }

  private async send(source: string, offer: SignupOffer, request: ModelRequest, signal: AbortSignal, timeout: number): Promise<SignupModelChoice | undefined> {
    const now = Date.now();
    const bucket = offer.headers['x-antseed-pin-peer'] ?? offer.endpoint;
    if ((this.cooldowns.get(bucket) ?? 0) > now || (offer === pollinations && now < this.pollinationsNext)) return;
    if (offer === pollinations) this.pollinationsNext = now + 45000;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
    try {
      const response = await fetch(offer.endpoint, {
        method: 'POST', signal: deadline, redirect: 'error', headers: { 'Content-Type': 'application/json', ...offer.headers },
        body: JSON.stringify({ model: offer.model, messages: request.messages, tools: request.tools, stream: false,
          max_tokens: request.maxTokens, temperature: 0 }),
      });
      if (!response.ok) {
        const retry = quotaRetryAfter(response.headers.get('retry-after'));
        if (retry !== undefined) {
          const next = Date.now() + retry * 1000;
          if (offer === pollinations) this.pollinationsNext = next;
          else this.cooldowns.set(bucket, next);
        }
        await response.body?.cancel();
        return;
      }
      if (offer === pollinations) this.pollinationsNext = Date.now() + 45000;
      const content = await readBoundedJson(response, deadline, 128 * 1024);
      const model = object(content).model;
      if (typeof model !== 'string' || !model) return;
      const call = selectedReply('signup', content, request, value => value === model).calls?.[0];
      if (call) return { call, source, model };
    } catch (error) {
      signal.throwIfAborted();
      logSetupDebug(`signup model ${source}`, error);
    }
  }

  private async openCode(request: ModelRequest, signal: AbortSignal) {
    const trySource = async (source: Source, cwd: string) => {
      signal.throwIfAborted();
      try {
        const result = await source.complete({ ...request, cwd }, AbortSignal.any([signal, AbortSignal.timeout(25000)]));
        return result.calls?.find(call => call.function.name === request.expectedFunctionCall?.name);
      } catch (error) {
        signal.throwIfAborted();
        logSetupDebug(`signup model ${source.id}`, error);
      }
    };
    const catalog = await readOpenCodeCatalog(AbortSignal.any([signal, AbortSignal.timeout(6000)]), fetch, 'signup').catch(() => undefined);
    if (!catalog) { signal.throwIfAborted(); return; }
    const workspace = await mkdtemp(join(tmpdir(), 'grunt-signup-'));
    try {
      for (const model of Object.keys(catalog.models)) {
        const source = openCodeApp(this.directory, undefined, this.registry, model);
        try {
          const call = await trySource(source, workspace);
          if (call) return { call, source: source.id, model };
        } finally {
          await source.close();
        }
      }
    } finally { await rm(workspace, { recursive: true, force: true }); }
  }

  close() { return this.buyer.close(); }
}
