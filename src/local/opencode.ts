import { admittedModels, type Registry } from '../registry.js';
import { hasOwnerMode } from './private-file.js';
import { observeAttemptDispatch, diagnosticFetch } from './diagnostic-types.js';
import { tmpdir } from 'node:os';
import { lstat } from 'node:fs/promises';
import { userTurns } from './harness.js';
import { executable } from './multiplexer.js';
import { JsonToolBridge } from './json-tool-bridge.js';
import { compileToolSchemas } from './tool-schema.js';
import { denyOpenCodeTools, startOpenCodeInference } from './opencode-inference.js';
import { MetadataFlights } from './metadata-flight.js';
import { DEFAULT_OPENCODE_MODELS, ModelNotFound, preferredLiveModel } from './model-catalog.js';
import { readOpenCodeCatalog } from './opencode-catalog.js';
import type { OpenCodeCatalog } from './opencode-catalog.js';
import { quotaRetryAfter } from './quota-timing.js';
import { lengthLimited, needsFunctionTools, preventReplay, replayTimeout, stripReasoningHistory, validCachedInputTokens, withObservedEnding, SourceError } from './source-contract.js';
import type { ModelRequest, Source } from './source-contract.js';

export { DEFAULT_OPENCODE_MODELS };
const REQUEST_TIMEOUT_MS = 180000;
const allowedParts = new Set(['text', 'reasoning', 'step-start', 'step-finish']);
function missingModel(error: { name?: string; data?: { statusCode?: number; code?: string } } | undefined) {
  return error?.data?.statusCode === 404 || error?.data?.code === 'model_not_found'
    || error?.name === 'ModelNotFoundError' || error?.name === 'ProviderModelNotFoundError';
}

interface TokenCounts { total?: number; input?: number; output?: number; reasoning?: number; cache?: { read?: number; write?: number } }
interface ReplyPart { type: string; reason?: string; text?: string; tokens?: TokenCounts }

function callerToolBridge(request: ModelRequest) {
  if (!needsFunctionTools(request) && !request.messages.some(message => message.role === 'tool' || message.tool_calls?.length)) return;
  compileToolSchemas(request.tools, 'OpenCode rejected a function tool schema');
  return new JsonToolBridge(request);
}

function nativeAction() {
  return preventReplay(new SourceError('upstream', 'OpenCode inference attempted a native action'), 'OpenCode native action');
}

function sumTokens(counts: readonly unknown[]): number | undefined {
  let total = 0;
  for (const count of counts) {
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) return undefined;
    total += count;
  }
  return Number.isSafeInteger(total) ? total : undefined;
}

function replyUsage(parts: readonly ReplyPart[], messageTokens?: TokenCounts) {
  const steps = parts.filter(part => part.type === 'step-finish');
  // OpenCode's message summary can repeat just the final step's usage.
  const reports = steps.length ? steps.map(step => step.tokens) : [messageTokens];
  // OpenCode fills missing usage with zeros and omits the total in that case.
  const measured = reports.map(tokens => {
    if (tokens?.total === undefined && tokens?.input === 0 && tokens.output === 0 &&
        tokens.reasoning === 0 && tokens.cache?.read === 0 && tokens.cache.write === 0) return undefined;
    return tokens;
  });
  const inputTokens = sumTokens(measured.map(tokens => sumTokens([tokens?.input, tokens?.cache?.read ?? 0, tokens?.cache?.write ?? 0])));
  const cachedInputTokens = validCachedInputTokens(sumTokens(measured.map(tokens => tokens?.cache?.read)), inputTokens);
  const outputTokens = sumTokens(measured.map(tokens => sumTokens([tokens?.output, tokens?.reasoning ?? 0])));
  const reasoningTokens = sumTokens(measured.map(tokens => tokens?.reasoning));
  return { reasoningTokens, usage: { ...(inputTokens === undefined ? {} : { inputTokens }), ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }), ...(outputTokens === undefined ? {} : { outputTokens }) } };
}

function plainPrompt(request: ModelRequest) {
  const latest = request.handoffPrompt ?? userTurns(request).at(-1);
  if (!latest) throw new SourceError('upstream', 'No user text in this request');
  if (request.handoffPrompt || request.messages.length === 1) return latest;
  return 'Continue the conversation below. Preserve the message roles and answer the latest user message.\n' +
    JSON.stringify(stripReasoningHistory(request.messages));
}

export class OpenCode implements Source {
  readonly id = 'opencode';
  readonly supportsFunctionTools = true;
  readonly jsonToolBridge = true;
  readonly availabilityTimeoutMs = 15000;
  private catalog: OpenCodeCatalog | undefined;
  private rejectedModels = new Set<string>();
  private catalogReads = new MetadataFlights(15000);
  private quotaUntil = 0;
  private pending = new Set<Promise<unknown>>();
  private shutdown = new AbortController();
  constructor(private options: { registry?: () => Registry; url?: string; fetcher?: typeof fetch; catalogFetcher?: typeof fetch; model?: string | (() => string); models?: readonly string[] | (() => readonly string[]); timeout?: number; configFile?: string } = {}) {
    if (options.url) {
      const url = new URL(options.url);
      if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname) || url.username || url.password || url.search || url.hash) {
        throw new Error('A numeric HTTP loopback URL is required');
      }
    }
  }
  private get fetcher() { return diagnosticFetch(this.options.fetcher ?? fetch, 'opencode', 'local.opencode'); }
  private preferredModels() {
    const scalar = typeof this.options.model === 'function' ? this.options.model() : this.options.model;
    const configured = typeof this.options.models === 'function' ? this.options.models() : this.options.models;
    const admitted = admittedModels(this.id, this.options.registry?.());
    return (scalar === undefined ? configured ?? admitted : [scalar]).filter(id => admitted.includes(id));
  }
  private selectedModel(catalog: OpenCodeCatalog) {
    return preferredLiveModel(this.id, this.preferredModels(), Object.keys(catalog.models).filter(id => !this.rejectedModels.has(id)), this.options.registry?.());
  }
  private async liveModels(signal?: AbortSignal, stale?: OpenCodeCatalog) {
    if (stale && this.catalog === stale) this.catalog = undefined;
    if (this.catalog && this.selectedModel(this.catalog)) return this.catalog;
    return this.catalogReads.run('models', async shared => {
      const catalog = await readOpenCodeCatalog(shared, this.options.catalogFetcher);
      shared.throwIfAborted();
      // A catalog that still lists a rejected model may be stale. Seeing it
      // disappear lets a later re-listing count as new evidence.
      for (const model of this.rejectedModels) {
        if (!Object.hasOwn(catalog.models, model)) this.rejectedModels.delete(model);
      }
      this.catalog = catalog;
      return catalog;
    }, signal);
  }
  async available(signal?: AbortSignal) {
    if (this.options.url && !this.options.catalogFetcher) return true;
    try {
      if (!this.options.url) await executable('opencode');
      return Boolean(this.selectedModel(await this.liveModels(signal)));
    } catch { return false; }
  }
  async healthCheck(caller?: AbortSignal) {
    try {
      const deadline = AbortSignal.timeout(30000);
      const signal = caller ? AbortSignal.any([caller, deadline]) : deadline;
      const result = await this.complete({ model: this.id, messages: [{ role: 'user', content: 'Reply OK.' }], tools: [], cwd: tmpdir(), stream: false }, signal);
      return Boolean(result.text);
    } catch { return false; }
  }
  private async configFile() {
    if (this.options.configFile) {
      try {
        const stat = await lstat(this.options.configFile);
        if (!stat.isFile() || stat.isSymbolicLink() || !hasOwnerMode(stat, 0o600)) throw new Error('Invalid private config');
        return this.options.configFile;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new SourceError('logged_out', 'OpenCode private configuration is unavailable; rerun usegrunt setup');
      }
    }
    return process.env.OPENCODE_CONFIG;
  }
  hasConfiguredAccess() { return this.configFile().then(Boolean, () => false); }
  async complete(request: ModelRequest, caller: AbortSignal) {
    const signal = AbortSignal.any([caller, this.shutdown.signal, AbortSignal.timeout(this.options.timeout ?? REQUEST_TIMEOUT_MS)]);
    signal.throwIfAborted();
    if (Date.now() < this.quotaUntil) throw new SourceError('quota', 'OpenCode free usage limit reached', Math.ceil((this.quotaUntil - Date.now()) / 1000));
    const bridge = callerToolBridge(request);
    const task = this.completeOnce(request, caller, signal, bridge);
    this.pending.add(task);
    try { return await task; }
    catch (error) {
      if (error instanceof SourceError && error.code === 'quota') {
        this.quotaUntil = Math.max(this.quotaUntil, Date.now() + (error.retryAfter ?? 60) * 1000);
      }
      throw error;
    }
    finally { this.pending.delete(task); }
  }
  private async completeOnce(request: ModelRequest, caller: AbortSignal, signal: AbortSignal, bridge?: JsonToolBridge) {
    // Adapter tests can supply a loopback worker without an OpenCode installation.
    if (this.options.url && !this.options.catalogFetcher) {
      const model = this.preferredModels()[0];
      if (!model) throw new SourceError('refused', 'OpenCode model pool is empty');
      return this.completeModel(request, caller, model, signal, bridge);
    }
    const catalog = await this.liveModels(signal);
    const model = this.selectedModel(catalog);
    if (!model) throw new SourceError('refused', 'OpenCode currently offers no allowlisted free models');
    try { return await this.completeModel(request, caller, model, signal, bridge, catalog); }
    catch (error) {
      if (!(error instanceof ModelNotFound)) throw error;
      this.rejectedModels.add(model);
      if (signal.aborted) throw error;
      const refreshed = await this.liveModels(signal, catalog);
      const replacement = this.selectedModel(refreshed);
      if (!replacement) throw new SourceError('refused', 'OpenCode currently offers no allowlisted free models');
      try { return await this.completeModel(request, caller, replacement, signal, bridge, refreshed); }
      catch (retryError) {
        if (retryError instanceof ModelNotFound) {
          this.rejectedModels.add(replacement);
          if (this.catalog === refreshed) this.catalog = undefined;
        }
        throw retryError;
      }
    }
  }
  private async completeModel(request: ModelRequest, caller: AbortSignal, modelID: string, signal: AbortSignal, bridge?: JsonToolBridge, catalog?: OpenCodeCatalog) {
    const expected = request.expectedFunctionCall;
    const choice = !expected ? '' : expected.name
      ? `Return a calls envelope. Every call must be to ${JSON.stringify(expected.name)}.\n`
      : 'Return a calls envelope with at least one available tool call.\n';
    const prompt = bridge ? choice + bridge.prompt(false, 'native OpenCode tools') : plainPrompt(request);
    const events = new AbortController();
    const turnSignal = AbortSignal.any([signal, events.signal]);
    let worker: Awaited<ReturnType<typeof startOpenCodeInference>> | undefined;
    let base: string | undefined, session: string | undefined;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let watching: Promise<never> | undefined;
    let dispatched = false;
    const headers = new Headers({ 'Content-Type': 'application/json' });
    const check = (res: Response) => {
      if (res.ok) return;
      const retry = quotaRetryAfter(res.headers.get('Retry-After'));
      throw new SourceError(res.status === 403 ? 'refused' : res.status === 401 ? 'logged_out' : res.status === 429 ? 'quota' : 'upstream', `OpenCode returned HTTP ${res.status}`, retry, undefined,
        { httpStatus: res.status, transport: 'http', endpointLabel: 'local.opencode' });
    };
    const call = async (path: string, body: unknown) => {
      const res = await this.fetcher(`${base}${path}`, { method: 'POST', headers, redirect: 'error', signal: turnSignal, body: JSON.stringify(body) });
      check(res);
      return await res.json();
    };
    try {
      if (this.options.url) base = this.options.url.replace(/\/$/, '');
      else {
        worker = await startOpenCodeInference(await this.configFile(), request.maxTokens, signal, modelID, catalog);
        headers.set('x-opencode-directory', worker.cwd);
        headers.set('Authorization', 'Basic ' + Buffer.from(`opencode:${worker.password}`).toString('base64'));
        // OpenCode can reuse port 4096 across worker generations. Never pool
        // sockets that were opened against a different, terminated worker.
        headers.set('Connection', 'close');
        base = worker.base;
      }
      signal.throwIfAborted();
      const created = await call('/session', { title: 'grunt', permission: denyOpenCodeTools });
      if (typeof created.id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(created.id)) throw new SourceError('upstream', 'OpenCode returned an invalid session');
      session = created.id;
      const stream = await this.fetcher(`${base}/event`, { headers, redirect: 'error', signal: turnSignal });
      check(stream);
      if (!stream.headers.get('content-type')?.includes('text/event-stream') || !stream.body) {
        throw new SourceError('upstream', 'OpenCode permission event stream unavailable');
      }
      reader = stream.body.getReader();
      watching = watchEvents(reader, created.id);
      turnSignal.throwIfAborted();
      dispatched = true;
      observeAttemptDispatch({ model: modelID, account: 'local_session' });
      const reply = await Promise.race([watching, call(`/session/${session}/message`, {
        agent: 'grunt', model: { providerID: 'opencode', modelID }, parts: [{ type: 'text', text: prompt }]
      })]);
      const parts: ReplyPart[] = reply.parts ?? [];
      if (parts.some(part => !allowedParts.has(part.type))) throw nativeAction();
      const text = parts.filter(p => p.type === 'text' && typeof p.text === 'string').map(p => p.text).join('\n');
      const error = reply.info?.error;
      if (error) {
        if (missingModel(error)) throw new ModelNotFound('OpenCode');
        const upstream = worker?.failure();
        if (upstream) throw upstream;
        if (error.name === 'ProviderAuthError' || error.data?.statusCode === 401) throw new SourceError('logged_out', 'OpenCode free model requires sign-in. Run: usegrunt add opencode');
        if (error.data?.statusCode === 429) throw new SourceError('quota', 'OpenCode free model quota exhausted',
          quotaRetryAfter(error.data.responseHeaders?.['retry-after'] ?? null), bridge ? undefined : text);
        throw new SourceError('refused', 'OpenCode provider refused the request');
      }
      const finish = reply.info?.finish ?? parts.findLast(part => part.type === 'step-finish')?.reason;
      const { usage, reasoningTokens } = replyUsage(parts, reply.info?.tokens);
      const truncated = lengthLimited(finish) || request.maxTokens !== undefined && (usage.outputTokens ?? 0) > request.maxTokens;
      const details = { completion_tokens_details: { reasoning_tokens: reasoningTokens } };
      if (truncated) return withObservedEnding({ text: bridge ? '' : text, finishReason: 'length' as const, ...usage }, finish, details, false);
      if (!bridge) {
        if (!text) throw new SourceError('upstream', 'OpenCode returned no assistant text');
        return withObservedEnding({ text, ...usage }, finish, details, false);
      }
      if (finish !== 'stop') throw new SourceError('upstream', 'OpenCode inference did not return a complete response');
      const completion = bridge.parse(text);
      if (expected && (!completion.calls?.length || expected.name && completion.calls.some(call => call.function.name !== expected.name))) {
        throw new SourceError('upstream', 'OpenCode returned a tool envelope that did not satisfy tool choice');
      }
      if (!completion.text.trim() && !completion.calls?.length) throw new SourceError('upstream', 'OpenCode returned an empty tool envelope');
      return withObservedEnding({ ...completion, ...usage }, finish, details, !!completion.calls?.length);
    } catch (error) {
      // The supplied worker is used by the transport fixtures. Owned workers
      // are stopped below, including any sleeping retry.
      if (!worker && session && base) await this.fetcher(`${base}/session/${session}/abort`, { method: 'POST', headers, redirect: 'error', signal: AbortSignal.timeout(2000) }).catch(() => {});
      if (signal.aborted) {
        caller.throwIfAborted();
        if (this.shutdown.signal.aborted) throw new SourceError('cancelled', 'OpenCode request cancelled during shutdown');
        throw replayTimeout('OpenCode request timed out', !dispatched);
      }
      if (error instanceof ModelNotFound || error instanceof SourceError && error.replay === 'unsafe') throw error;
      const upstream = worker?.failure();
      if (upstream?.diagnostics?.httpStatus === 404) throw new ModelNotFound('OpenCode');
      if (upstream) throw upstream;
      if (error instanceof SourceError) throw error;
      throw new SourceError('upstream', 'OpenCode inference request failed');
    } finally {
      events.abort();
      await reader?.cancel().catch(() => {});
      await watching?.catch(() => {});
      await worker?.close().catch(() => { throw preventReplay(undefined, 'OpenCode inference worker could not be cleaned up'); });
    }
  }
  async close() {
    this.shutdown.abort();
    await Promise.allSettled(this.pending);
  }
}

async function watchEvents(reader: ReadableStreamDefaultReader<Uint8Array>, session: string): Promise<never> {
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) throw new SourceError('upstream', 'OpenCode permission event stream closed');
    buffer += decoder.decode(chunk.value, { stream: true });
    let boundary: RegExpExecArray | null;
    while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
      const frame = buffer.slice(0, boundary.index);
      buffer = buffer.slice(boundary.index + boundary[0].length);
      const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
      if (!data) continue;
      const event = JSON.parse(data);
      const part = event.type === 'message.part.updated' ? event.properties?.part : undefined;
      if (part?.type === 'tool' && part.sessionID === session) throw nativeAction();
      const status = event.type === 'session.status' && event.properties?.sessionID === session ? event.properties.status : undefined;
      if (status?.type === 'retry') {
        if (status.action?.reason === 'free_tier_limit' || status.action?.reason === 'account_rate_limit') {
          const retry = typeof status.next === 'number' && Number.isFinite(status.next) ? Math.max(1, Math.ceil((status.next - Date.now()) / 1000)) : undefined;
          throw new SourceError('quota', 'OpenCode free usage limit reached', retry);
        }
        throw new SourceError('upstream', 'OpenCode upstream failed before retry');
      }
      if (event.type === 'session.error' && event.properties?.sessionID === session && missingModel(event.properties.error)) {
        throw new ModelNotFound('OpenCode');
      }
      if (event.type === 'permission.asked' && event.properties?.sessionID === session) throw nativeAction();
    }
  }
}
