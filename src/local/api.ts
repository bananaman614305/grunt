import { textOnlyImageHistory } from './image-input.js';
import { publicRepositoryLookup } from './public-repository.js';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { housekeeping, taskTurns } from './harness.js';
import { PoolExhaustedError, RequestError, SourceError, answeredBy, answeredModel, completionResponseBytes, estimatedInputTokens, estimatedRequestBytes, messageText, needsFunctionTools, observeRequestInput } from './source-contract.js';
import type { Completion, ModelRequest } from './source-contract.js';
import { decodeModelSettings, object, wireCodec } from './api-codecs.js';
import type { InferenceEndpoint, retryDisposition } from './api-codecs.js';
import { currentStreamReplyId, takeBufferedStreamReasoning, withVerifiedCredentialCapture } from './attempt-context.js';
import { AccountParkingError } from './provider-error.js';
import type { Sources } from './source.js';
import type { StreamTextObserver } from './attempt-context.js';
import { currentDiagnosticContext, withDiagnosticContext } from './diagnostic-types.js';
import type { DiagnosticContext } from './diagnostic-types.js';
import { OBSERVATION_PATH, observationLimit, observeDaemon } from './observe.js';
import type { ObservationRuntime } from './observe.js';

export { encode, events } from './api-codecs.js';

type Obj = Record<string, unknown>;
// Retry times for pool exhaustion when the router has no future reset to report.
const EXHAUSTED_RETRY_AFTER_SECONDS = 60;
const TRANSIENT_RETRY_AFTER_SECONDS = 1;
// A source that refused, is not installed or is not signed in is a setup problem, not an outage.
// 424 keeps it out of 5xx retry loops while the body code names the cause.
const sourceConfigurationCodes = new Set<string>(['refused', 'logged_out', 'not_installed']);
const SESSION_ID_MAX = 256;
const SESSION_ID_CONTROL = /[\u0000-\u001f\u007f]/;
const SESSION_HEADERS = [
  'x-grunt-session-id',
  'x-claude-code-session-id',
  'x-opencode-session-id',
  'x-opencode-session',
  'x-session-id',
  'session-id',
  'session_id',
  'x-session-affinity',
  'thread-id'
] as const;
function cleanSessionId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > SESSION_ID_MAX || SESSION_ID_CONTROL.test(trimmed)) return undefined;
  return trimmed;
}
function claudeMetadataSessionId(userId: unknown): string | undefined {
  if (typeof userId !== 'string') return undefined;
  const trimmed = userId.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('{')) {
    try { return cleanSessionId(object(JSON.parse(trimmed)).session_id); }
    catch { return undefined; }
  }
  const match = /_session_([^\s]+)$/.exec(trimmed);
  return match ? cleanSessionId(match[1]) : undefined;
}
function conversationSessionId(value: unknown): string | undefined {
  if (typeof value === 'string') return cleanSessionId(value);
  return cleanSessionId(object(value).id);
}
function bodySessionId(body: Obj): string | undefined {
  const metadata = object(body.metadata);
  const clientMetadata = object(body.client_metadata);
  return cleanSessionId(body.session_id)
    ?? cleanSessionId(body.prompt_cache_key)
    ?? conversationSessionId(body.conversation)
    ?? cleanSessionId(metadata.session_id)
    ?? claudeMetadataSessionId(metadata.user_id)
    ?? cleanSessionId(clientMetadata.session_id)
    ?? cleanSessionId(body.previous_response_id);
}
function headerSessionId(c: Context): string | undefined {
  for (const name of SESSION_HEADERS) {
    const value = cleanSessionId(c.req.header(name));
    if (value) return value;
  }
  return undefined;
}
function scratchCwd(seed: string): string {
  return join(process.env.XDG_STATE_HOME || join(homedir(), '.local/state'), 'grunt/scratch', createHash('sha256').update(seed).digest('hex').slice(0, 24));
}
function workingDirectory(context: string) {
  const matches = [...context.matchAll(/(?:<cwd>\s*([^<\n]+)\s*<\/cwd>|(?:Working directory|Current working directory|Primary working directory|cwd):\s*([^\n<]+))/gi)];
  const absolute = matches.filter(m => isAbsolute((m[1] ?? m[2] ?? '').trim()));
  const inferred = absolute.find(m => /^Primary working directory:/i.test(m[0])) ?? absolute[0];
  return (inferred?.[1] ?? inferred?.[2])?.trim();
}

// Codex appends UserPromptSubmit output as a developer message after the user's turn.
function takeCodexDirectoryMarker(request: ModelRequest): string | undefined {
  const prefix = 'grunt-codex-cwd=';
  let marker: string | undefined;
  request.messages = request.messages.filter(message => {
    if (message.role === 'user') marker = undefined;
    if (message.role !== 'developer' || typeof message.content !== 'string' || !message.content.startsWith(prefix)) return true;
    marker = marker === undefined ? message.content.slice(prefix.length) : '';
    return false;
  });
  return marker;
}

export function decode(original: Obj, api: string, fallback?: string, options: { omitImages?: boolean } = {}): ModelRequest & {
  cwdSource: 'request' | 'fallback' | 'scratch';
  responseNamespaces?: ReadonlyMap<string, { namespace: string; name: string }>;
} {
  // Only the messages are rewritten. The task key (userMessages) still comes from the original turns, so stickiness is the same
  // with or without the note.
  const codec = wireCodec(api);
  const body = options.omitImages ? codec.withoutImages(original) : original;
  const decoded = codec.decodeBody(body, original);
  const { messages, userMessages } = decoded;
  const context = messages.filter(m => ['system', 'developer'].includes(m.role) || /<environment_context>|# Environment/.test(messageText(m.content))).map(m => messageText(m.content)).join('\n');
  const namedCwd = typeof body.cwd === 'string' ? body.cwd : workingDirectory(context);
  const sessionId = bodySessionId(original);
  const cwdSource = namedCwd !== undefined ? 'request' : fallback !== undefined ? 'fallback' : 'scratch';
  const cwd = namedCwd ?? fallback ?? scratchCwd(sessionId ? `session:${sessionId}` : (userMessages[0] ?? ''));
  if (!isAbsolute(cwd)) throw new Error('Working directory must be an absolute path');
  const settings = decodeModelSettings(body, original, decoded);
  codec.validateToolChoice?.(body);
  return { ...decoded, ...settings, cwd, cwdSource, ...(sessionId ? { sessionId } : {}) };
}
const removedWorkers = (c: Context) => {
  c.header('Cache-Control', 'no-store');
  return c.json({ ok: false, code: 'unavailable', error: { type: 'removed', message: 'Grunt subworkers were removed. Use your coding harness\'s own subagents; update or stop the installed grunt_delegate/grunt_spawn tools.' } }, 410);
};
const inferenceEndpoints = new Map<string, InferenceEndpoint>([
  ['/v1/chat/completions', 'chat'], ['/v1/messages', 'messages'], ['/v1/responses', 'responses']
]);
const callerAgents = [['claude-code', /\bclaude-cli\b|\bclaude-code\b/i], ['codex', /\bcodex(?:[-_][\w-]+)?\b/i],
  ['opencode', /\bopencode\b/i], ['beeline', /\bbeeline\b/i], ['pi', /\bpi-coding-agent\b/i]] as const;

export function createLocalApp(sources: Sources, options: { cwd?: string; port?: number; log?: (cwd: string) => void; observation?: () => ObservationRuntime } = {}) {
  const app = new Hono<{ Variables: { streamFinished?: Promise<boolean>; inferenceBody: { body: Obj } | { error: unknown } } }>();
  const startedAt = Date.now();
  // Maps Responses API response IDs (resp_...) back to their root session, conversation anchor,
  // and scratch directory so multi-turn previous_response_id chains stay pinned under daemon defaults.
  const responseSessions = new Map<string, { sessionId?: string; conversationAnchor?: string; scratchCwd?: string }>();
  const publicRepository = publicRepositoryLookup();
  const rememberResponseSession = (respId: string, request: ModelRequest & { cwdSource?: 'request' | 'fallback' | 'scratch' }) => {
    const anchor = request.conversationAnchor ?? taskTurns(request)[0];
    responseSessions.set(respId, {
      ...(request.sessionId ? { sessionId: request.sessionId } : {}),
      ...(anchor !== undefined ? { conversationAnchor: anchor } : {}),
      ...(request.cwdSource === 'scratch' ? { scratchCwd: request.cwd } : {})
    });
    if (responseSessions.size > 1024) {
      const oldest = responseSessions.keys().next().value;
      if (oldest !== undefined) responseSessions.delete(oldest);
    }
  };
  app.use('*', async (c, next) => {
    const port = options.port ?? 8788;
    const host = c.req.header('host') ?? new URL(c.req.url).host;
    if (![ `127.0.0.1:${port}`, `localhost:${port}` ].includes(host) || c.req.raw.headers.has('origin')) return c.json({ error: { message: 'Forbidden local request' } }, 403);
    const endpoint = c.req.method === 'POST' ? inferenceEndpoints.get(c.req.path) : undefined;
    const tracked = endpoint !== undefined;
    const store = sources.diagnosticStore(), requestId = randomUUID(), started = Date.now(), startedMono = performance.now();
    const context: DiagnosticContext = { requestId, kind: 'user', actor: 'client', requestRecorded: true, ...(store ? { sink: store } : {}) };
    const json = c.req.header('content-type')?.split(';')[0]?.trim().toLowerCase() === 'application/json';
    if (tracked) {
      c.header('X-Grunt-Request-Id', requestId);
      const caller = c.req.header('x-grunt-caller')?.toLowerCase()
        ?? callerAgents.find(([, pattern]) => pattern.test(c.req.header('user-agent') ?? ''))?.[0];
      const parsed = json ? await c.req.json().then(body => ({ body: object(body) }), (error: unknown) => ({ error })) : undefined;
      if (parsed) c.set('inferenceBody', parsed);
      const composition = store && parsed && 'body' in parsed ? wireCodec(endpoint).measureComposition(parsed.body) : undefined;
      store?.record({ version: 1, id: randomUUID(), at: started, requestId, kind: 'user', actor: 'client', type: 'request.start', endpoint,
        ...(caller === undefined ? {} : { caller }), ...(composition ? { requestComposition: composition } : {}) });
    }
    let status: number | undefined;
    const run = async () => {
      try {
        if (c.req.method === 'POST' && !json) { status = 415; return c.json({ error: { message: 'Content-Type must be application/json' } }, 415); }
        await next();
      } catch (error) { status = 500; throw error; }
      finally {
        const finish = (cancelled: boolean) => {
          const httpStatus = status ?? c.res.status, source = c.res.headers.get('X-Grunt-Source'), model = c.res.headers.get('X-Grunt-Model');
          store?.record({ version: 1, id: randomUUID(), at: Date.now(), requestId, kind: context.kind, type: 'request.finish', httpStatus,
            durationMs: Math.max(0, performance.now() - startedMono), outcome: (cancelled || c.req.raw.signal.aborted) ? 'cancelled' : httpStatus >= 400 || context.errorCode ? 'failed' : 'passed',
            ...(source ? { source } : {}), ...(model ? { model } : {}), ...(context.local ? { reason: 'local' } : {}), ...(context.errorCode ? { errorCode: context.errorCode } : {}),
            ...(context.scoredPoolDepth === undefined ? {} : { scoredPoolDepth: context.scoredPoolDepth }),
            ...(context.sessionExhaustionMs === undefined ? {} : { sessionExhaustionMs: context.sessionExhaustionMs }),
            ...(context.responseBytes === undefined ? {} : { responseBytes: context.responseBytes }),
            ...(context.incomplete ? { failureReason: 'length' } : context.localLimit ? { failureReason: context.localLimit } : {}) });
        };
        if (tracked) {
          const pending = c.get('streamFinished');
          if (pending) void pending.then(finish);
          else finish(false);
        }
      }
    };
    return tracked ? withDiagnosticContext(context, run) : run();
  });
  app.get('/v1/status', c => {
    c.header('Cache-Control', 'no-store');
    return c.json(sources.status());
  });
  // SDKs may discard the envelope. Retain only retry constraints, never prompt text or provider messages.
  const failures = new Map<string, {
    at: number;
    retry?: ReturnType<typeof retryDisposition>;
    context: Pick<ModelRequest, 'publicContext' | 'imageInput' | 'requireImage'>;
    textOnly?: { tokens: number; bytes: number };
    toolsRequired: boolean;
  }>();
  app.post('/v1/retry-status', async c => {
    c.header('Cache-Control', 'no-store');
    const input = await c.req.json().then(object, () => null);
    if (!input) return c.json({ error: 'Invalid retry query' }, 400);
    const now = Date.now();
    const session = cleanSessionId(input.sessionId) ?? cleanSessionId(c.req.header('x-grunt-session-id'));
    const entry = session ? failures.get(session) : undefined;
    // Expire the SDK error lookup independently of a long-running wait. Keep the
    // verified input constraints until success, a newer failure or bounded eviction.
    if (entry && now - entry.at >= 15 * 60_000) delete entry.retry;
    if (session && entry) {
      failures.delete(session);
      failures.set(session, entry);
    }
    const lastFailure = entry?.retry;
    const refused = new Set(Array.isArray(input.refusedRoutes) ? input.refusedRoutes : []);
    for (const id of lastFailure?.request_refused_routes ?? []) refused.add(id);
    const minBytes = typeof input.minPromptBytes === 'number' ? input.minPromptBytes : 0;
    const requestBytes = Math.max(typeof input.requestBytes === 'number' ? input.requestBytes : 0, lastFailure?.request_bytes ?? 0);
    const tokens = typeof input.minPromptTokens === 'number' ? input.minPromptTokens : 0;
    const tools = typeof input.toolsRequired === 'boolean' ? input.toolsRequired : entry?.toolsRequired ?? true;
    let retryAt = Infinity;
    const context = entry?.context ?? (c.req.header('x-grunt-context') === 'public' ? { publicContext: true as const } : {});
    const ready = sources.status(true, context).sources.some(row => {
      // Only the original wire estimate changes when dispatch strips historical images.
      const textOnly = entry?.textOnly && sources.usesTextOnlyInput(row.id) ? entry.textOnly : undefined;
      if (refused.has(row.id)
        || (row.inputCeiling?.tokens ?? row.maxInputTokens ?? Infinity) < Math.max(tokens, textOnly?.tokens ?? 0)
        || row.maxRequestBytes !== undefined && row.maxRequestBytes < Math.max(minBytes, textOnly?.bytes ?? requestBytes)) return false;
      if (tools ? row.toolRoutable : row.routable) return true;
      for (const time of [row.retryAt, tools ? row.toolRetryAt : undefined]) {
        if (time !== undefined && time > now) retryAt = Math.min(retryAt, time);
      }
      return false;
    });
    return c.json({ ready, lastFailure, ...(!ready && Number.isFinite(retryAt) ? { retryAt, retryAfterMs: retryAt - now } : {}) });
  });
  app.get(OBSERVATION_PATH, async c => {
    c.header('Cache-Control', 'no-store');
    let limit: number;
    try { limit = observationLimit(c.req.query('limit')); }
    catch { return c.json({ error: 'Observation limit must be a nonnegative integer' }, 400); }
    return c.json(await observeDaemon(sources, limit, options.observation?.() ?? { port: options.port ?? 8788, startedAt }));
  });
  // Grunt subworkers were removed. Older installed Pi extensions and MCP servers get a clear
  // error shaped like their old failure response (code 'unavailable') instead of a bare 404.
  app.all('/v1/workers/*', removedWorkers);
  app.all('/v1/workers', removedWorkers);
  app.get('/v1/diagnostics/events', async c => {
    c.header('Cache-Control', 'no-store'); const store = sources.diagnosticStore();
    if (!store) return c.json({ error: 'Diagnostics are not enabled' }, 503);
    try {
      const after = c.req.query('after'), source = c.req.query('source'), requestId = c.req.query('requestId'), limit = c.req.query('limit');
      return c.json(await store.list({ ...(after === undefined ? {} : { after }), ...(source === undefined ? {} : { source }), ...(requestId === undefined ? {} : { requestId }),
        ...(limit === undefined ? {} : { limit: Number(limit) }), includeDetails: c.req.query('details') === '1' }));
    } catch { return c.json({ error: 'Invalid diagnostic filter' }, 400); }
  });
  app.get('/v1/diagnostics/summary', async c => {
    c.header('Cache-Control', 'no-store'); const store = sources.diagnosticStore();
    if (!store) return c.json({ error: 'Diagnostics are not enabled' }, 503);
    try { const since = c.req.query('since'); return c.json(await store.summary(since === undefined ? {} : { since: Number(since) })); }
    catch { return c.json({ error: 'Invalid diagnostic time' }, 400); }
  });
  app.get('/v1/diagnostics/metrics', async c => {
    c.header('Cache-Control', 'no-store'); const store = sources.diagnosticStore();
    if (!store) return c.json({ error: 'Diagnostics are not enabled' }, 503);
    try {
      const since = c.req.query('since'), until = c.req.query('until');
      const result = await store.metrics({ ...(since === undefined ? {} : { since: Number(since) }), ...(until === undefined ? {} : { until: Number(until) }) });
      return c.json({ ...result, adapters: sources.auditAdapters() }, result.coverage.available ? 200 : 503);
    } catch { return c.json({ error: 'Invalid diagnostic metrics window' }, 400); }
  });
  app.get('/v1/diagnostics/traces/:id', async c => {
    c.header('Cache-Control', 'no-store'); const store = sources.diagnosticStore();
    if (!store) return c.json({ error: 'Diagnostics are not enabled' }, 503);
    try { return c.json(await store.trace(c.req.param('id'))); }
    catch { return c.json({ error: 'Invalid diagnostic identifier' }, 400); }
  });
  app.get('/v1/models', async c => c.json({ object: 'list', data: (await sources.models()).map(id => ({ id, object: 'model', created: 0, owned_by: 'grunt' })) }));
  for (const [path, api] of inferenceEndpoints) {
    const codec = wireCodec(api);
    app.post(path, async c => {
      let request: ReturnType<typeof decode>;
      let includeUsage = false;
      let previousResponseId: string | undefined;
      try {
        const parsed = c.get('inferenceBody');
        if ('error' in parsed) throw parsed.error;
        const { body } = parsed;
        previousResponseId = cleanSessionId(codec.previousResponseId?.(body));
        request = decode(body, api, options.cwd);
        // Keep the text note for image references that carry no forwardable data or URL.
        if (!request.imageInput && codec.bodyHasImage(body)) {
          request = decode(body, api, options.cwd, { omitImages: true });
        }
        const contextHeader = c.req.header('x-grunt-context');
        // Only client metadata may identify the repository for public routing.
        const cwdHeader = c.req.header('x-grunt-cwd');
        const codexMetadata = codec.allowsCodexCwdMarker && c.req.header('x-grunt-cwd-source') === 'codex-hook';
        const marker = codexMetadata ? takeCodexDirectoryMarker(request) : undefined;
        const clientCwd = cwdHeader ?? (typeof body.cwd === 'string' ? body.cwd : request.cwdSource === 'fallback' ? options.cwd
          : workingDirectory(request.messages.filter(m => ['system', 'developer'].includes(m.role)).map(m => messageText(m.content)).join('\n')));
        const matchesCwd = codexMetadata
          ? (marker !== undefined || cwdHeader !== undefined)
            && (marker === undefined || marker === Buffer.from(request.cwd).toString('base64url'))
            && (cwdHeader === undefined || cwdHeader === request.cwd)
          : clientCwd === request.cwd;
        if (contextHeader === 'public' || (contextHeader === undefined && matchesCwd && await publicRepository(request.cwd))) {
          request.publicContext = true;
        }
        includeUsage = codec.includeUsage?.(body) ?? false;
      }
      catch (e) { return c.json(codec.invalidRequestBody(e), 400); }
      if (codec.allowsSetupProbe && request.model === 'grunt' && !request.stream && c.req.header('X-Grunt-Setup-Probe') === '1') {
        request.setupProbe = { invalidReply: false };
      }
      observeRequestInput(request);
      if (c.req.header('x-grunt-require-image') === '1') request.requireImage = true;
      const fromHeader = headerSessionId(c);
      if (fromHeader) {
        request.sessionId = fromHeader;
        if (codec.allowsPiSession && cleanSessionId(c.req.header('x-grunt-session-id')) === fromHeader) request.piSession = true;
        if (request.cwdSource === 'scratch') request.cwd = scratchCwd(`session:${fromHeader}`);
      } else if (previousResponseId && request.sessionId === previousResponseId) {
        const linked = responseSessions.get(previousResponseId);
        if (linked) {
          if (linked.sessionId) request.sessionId = linked.sessionId;
          else {
            delete request.sessionId;
            request.conversationAnchor = linked.conversationAnchor ?? '';
          }
          if (request.cwdSource === 'scratch' && linked.scratchCwd) request.cwd = linked.scratchCwd;
        }
      }
      const local = request.requireImage || request.expectedFunctionCall || request.setupProbe ? undefined : housekeeping(request);
      if (local !== undefined) { const context = currentDiagnosticContext(); if (context) context.local = true; }
      options.log?.(`${request.cwd}; cwd=${request.cwdSource}; classification=${local === undefined ? 'user' : 'housekeeping'}`);
      const verifiedVersions = new Map<string, string>();
      const verifyingAtStart = new Set(sources.verifying);
      const requestedVerifiedVersion = c.req.header('X-Grunt-Verify-Credential') === '1';
      const captureVerifiedVersion = requestedVerifiedVersion || verifyingAtStart.size > 0;
      const complete = (signal: AbortSignal, onStreamText?: StreamTextObserver): Promise<Completion> => local === undefined
        ? (captureVerifiedVersion
          ? withVerifiedCredentialCapture((sourceId, version) => { verifiedVersions.set(sourceId, version); }, () => sources.complete(request, signal, onStreamText))
          : sources.complete(request, signal, onStreamText))
        : Promise.resolve({ text: local });
      const controller = new AbortController();
      const signal = AbortSignal.any([c.req.raw.signal, controller.signal]);
      const context = currentDiagnosticContext();
      const qualification = c.req.header('X-Grunt-Qualify') === '1' ? sources.qualificationConfig(request.model) : undefined;
      const replyHeaders = (source?: string, model?: string) => {
        if (qualification && source === request.model && sources.qualificationConfig(source) === qualification) {
          c.header('X-Grunt-Adapter-SHA256', qualification);
        }
        if (source) {
          c.header('X-Grunt-Source', source);
          const verifiedVersion = verifiedVersions.get(source);
          if (verifiedVersion && (requestedVerifiedVersion || verifyingAtStart.has(source) || sources.verifying.has(source))) {
            c.header('X-Grunt-Verified-Credential-Version', verifiedVersion);
          }
        }
        if (model) c.header('X-Grunt-Model', model);
        c.header('X-Grunt-Pool-State', sources.poolState());
        if (sources.preparing.size) c.header('X-Grunt-Preparing', [...sources.preparing].join(','));
      };
      const sendStream = (write: Parameters<typeof streamSSE>[1]) => {
        let finish!: (cancelled: boolean) => void;
        c.set('streamFinished', new Promise<boolean>(resolve => { finish = resolve; }));
        return streamSSE(c, async stream => {
          const abort = () => stream.abort();
          stream.onAbort(() => { controller.abort(); finish(true); });
          c.req.raw.signal.addEventListener('abort', abort, { once: true });
          try {
            if (signal.aborted) abort();
            else await write(stream);
          } catch (error) {
            if (context) context.errorCode = 'upstream';
            throw error;
          } finally {
            c.req.raw.signal.removeEventListener('abort', abort);
            finish(signal.aborted);
          }
        });
      };
      const session = cleanSessionId(c.req.header('x-grunt-session-id'));
      const failure = (e: unknown) => {
        const err = e instanceof SourceError ? e : new SourceError('upstream', 'grunt source failed');
        if (context) context.errorCode = signal.aborted ? 'cancelled' : err.code;
        const reason = err.diagnostics?.failureReason;
        if (context && !signal.aborted && err.code === 'quota' && (reason === 'local_pacing' || reason === 'local_busy')) context.localLimit = reason;
        return err;
      };
      const bufferedReply = (completion: Completion) => {
        signal.throwIfAborted();
        if (context) context.responseBytes = completionResponseBytes(completion);
        replyHeaders(answeredBy.get(completion), answeredModel.get(completion));
        const { value, responseId } = codec.encode(completion, request.model, request.responseNamespaces);
        if (session) failures.delete(session);
        if (responseId) rememberResponseSession(responseId, request);
        if (!request.stream) return c.json(value);
        return sendStream(async stream => {
          for (const event of codec.events(value, { includeUsage })) await stream.writeSSE(event);
        });
      };
      try {
        if (request.cwdSource === 'scratch') await mkdir(request.cwd, { recursive: true });
        if (request.stream && local === undefined) {
          const bufferPreamble = needsFunctionTools(request);
          const preambles = new Map<symbol, string>();
          const defaultPreambleKey = Symbol('preamble');
          const queue: { kind: 'text' | 'reasoning'; text: string }[] = [];
          let wake: (() => void) | undefined;
          let startedSource: string | undefined;
          let startedModel: string | undefined;
          let streamStarted = false;
          let done = false;
          let completionResult: Completion | undefined;
          let completionError: unknown;
          let resolveReady!: () => void;
          const ready = new Promise<void>(resolve => { resolveReady = resolve; });
          const notify = () => { wake?.(); wake = undefined; };
          const onText: StreamTextObserver = (sourceId, delta, kind = 'text') => {
            if (!delta || signal.aborted) return false;
            if (kind === 'reasoning') {
              if (!streamStarted) return false;
              queue.push({ kind: 'reasoning', text: delta });
              notify();
              return true;
            }
            if (!streamStarted && bufferPreamble) {
              const replyId = currentStreamReplyId() ?? defaultPreambleKey;
              const preamble = (preambles.get(replyId) ?? '') + delta;
              preambles.set(replyId, preamble);
              // Required/named tool turns stay buffered until completion validates the tool call;
              // ordinary auto tool turns buffer short preambles (<= 256 bytes) before committing.
              if (request.expectedFunctionCall !== undefined || Buffer.byteLength(preamble) <= 256) return false;
              delta = preamble;
              preambles.clear();
            }
            if (!streamStarted) {
              preambles.clear();
              const bufferedReasoning = takeBufferedStreamReasoning();
              if (bufferedReasoning) queue.push({ kind: 'reasoning', text: bufferedReasoning });
            }
            queue.push({ kind: 'text', text: delta });
            if (!streamStarted) {
              streamStarted = true;
              startedSource = sourceId;
              const attemptModel = currentDiagnosticContext()?.attemptModel;
              startedModel = attemptModel?.served ?? attemptModel?.dispatched;
              resolveReady();
            } else notify();
            return true;
          };
          void complete(signal, onText).then(
            result => { completionResult = result; done = true; resolveReady(); notify(); },
            error => { completionError = error; done = true; resolveReady(); notify(); }
          );
          await ready;
          if (!streamStarted) {
            if (completionError !== undefined) throw completionError;
            return bufferedReply(completionResult!);
          }
          replyHeaders(startedSource, startedModel);
          return sendStream(async stream => {
            stream.onAbort(notify);
            const nextChunk = async (): Promise<{ kind: 'text' | 'reasoning'; text: string } | undefined> => {
              while (!queue.length && !done && !signal.aborted) {
                await new Promise<void>(resolve => { wake = resolve; });
              }
              const item = queue.shift();
              if (context && item?.kind === 'text') context.responseBytes = (context.responseBytes ?? 0) + Buffer.byteLength(item.text);
              return item;
            };
            const live = codec.openLiveStream(request.model, request.responseNamespaces, includeUsage);
            if (live.responseId) rememberResponseSession(live.responseId, request);
            for (const event of live.start) await stream.writeSSE(event);
            for (let item = await nextChunk(); item !== undefined; item = await nextChunk()) {
              for (const event of live.delta(item.kind, item.text)) await stream.writeSSE(event);
            }
            if (signal.aborted) return;
            if (completionError !== undefined || !completionResult) {
              await stream.writeSSE(live.fail(failure(completionError)));
              return;
            }
            if (session) failures.delete(session);
            if (context) context.responseBytes = completionResponseBytes(completionResult, live.includesFinalText ? undefined : context.responseBytes);
            for (const event of live.finish(completionResult)) await stream.writeSSE(event);
          });
        }
        return bufferedReply(await complete(signal));
      } catch (e) {
        if (request.setupProbe?.invalidReply && !signal.aborted && codec.invalidSetupBody) {
          return c.json(codec.invalidSetupBody, 502);
        }
        const err = failure(e);
        const exhausted = err instanceof PoolExhaustedError && err.terminal;
        const body = codec.errorBody(err, request);
        if (session && !signal.aborted) {
          failures.delete(session);
          const text = textOnlyImageHistory(request);
          failures.set(session, {
            at: Date.now(), retry: body.error.retry, toolsRequired: needsFunctionTools(request),
            context: {
              ...(request.publicContext ? { publicContext: true } : {}),
              ...(request.imageInput ? { imageInput: true } : {}),
              ...(!text ? { requireImage: true } : {})
            },
            ...(text && text !== request ? { textOnly: { tokens: estimatedInputTokens(text), bytes: estimatedRequestBytes(text) } } : {})
          });
          if (failures.size > 1024) failures.delete(failures.keys().next().value!);
        }
        if (sources.preparing.size) c.header('X-Grunt-Preparing', [...sources.preparing].join(','));
        const poolState = err instanceof PoolExhaustedError ? err.poolState : sources.poolState();
        c.header('X-Grunt-Pool-State', poolState);
        if (err instanceof AccountParkingError) return c.json(body, 403);
        // An empty or benched pool is a wait, not a payment demand: benches are short and clients such as
        // Claude Code and Codex stop on 402, so answer 429 with a retry time.
        if (exhausted || err instanceof PoolExhaustedError && err.code === 'quota') {
          const fallback = exhausted ? EXHAUSTED_RETRY_AFTER_SECONDS : TRANSIENT_RETRY_AFTER_SECONDS;
          c.header('Retry-After', String(Math.max(1, Math.ceil(err.retryAfter ?? fallback))));
          return c.json(body, 429);
        }
        if (err.retryAfter !== undefined) c.header('Retry-After', String(Math.max(1, Math.ceil(err.retryAfter))));
        return c.json(body, err instanceof RequestError ? 400 : err.code === 'quota' ? 429 : err.code === 'timeout' ? 504
          : sourceConfigurationCodes.has(err.code) ? 424 : 503);
      }
    });
  }
  return app;
}
