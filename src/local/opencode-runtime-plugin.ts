import { writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import type { UsageCounts } from './source-contract.js';
import { createJsonUsageScanner, isStreamOptionsRejection, peekResponsePrefix } from './wire-inspection.js';

export const ACP_NATIVE_TOOL_NAMES: readonly string[] = [
  'bash',
  'edit',
  'glob',
  'grep',
  'read',
  'skill',
  'task',
  'todowrite',
  'webfetch',
  'websearch',
  'write'
];

export const OPENCODE_RUNTIME_READY_FILE = '.grunt-opencode-ready';

export interface OpenCodeWireUsageState {
  anthropicInput?: number;
  anthropicCached?: number;
  anthropicOutput?: number;
  usage?: UsageCounts;
}

export interface OpenCodePluginConfig {
  provider: {
    opencode: {
      options?: {
        fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
      };
    };
  };
}

export interface OpenCodeRuntimePluginInstance {
  config(config: OpenCodePluginConfig): void;
  'tool.execute.before'(input: { tool: string }): void;
  'tool.execute.after'(input: { tool: string }): void;
  event(input: { event?: Record<string, unknown> }): void;
}

export interface OpenCodeRuntimePluginOptions {
  directory?: string | undefined;
  report?: ((line: string) => void) | undefined;
  fetcher?: typeof fetch | undefined;
  nativeToolNames?: ReadonlySet<string> | undefined;
  writeReady?: boolean | undefined;
}

const defaultReport = (line: string): void => {
  writeSync(2, `${line}\n`);
};
const defaultNativeToolNames: ReadonlySet<string> = new Set(ACP_NATIVE_TOOL_NAMES);
const maxUsageLineChars = 256 * 1024;
const maxErrorInspectBytes = 65536;
const openCodePolicySignalRe = /ContentFilterError|PolicyError|content[ _-]policy|content[ _-]filter|prompt[ _-]policy/i;

const hasOpenCodePolicySignal = (value: unknown): boolean => {
  const text = typeof value === 'string' ? value : JSON.stringify(value) ?? '';
  return openCodePolicySignalRe.test(text);
};

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;

export function nonNegInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function formatAcpUsageLine(usage: Partial<UsageCounts> | undefined, reqId?: unknown): string | undefined {
  if (!usage) return undefined;
  const inputTokens = nonNegInt(usage.inputTokens);
  const outputTokens = nonNegInt(usage.outputTokens);
  if (inputTokens === undefined || outputTokens === undefined) return undefined;
  const cached = nonNegInt(usage.cachedInputTokens);
  const reasoning = nonNegInt(usage.reasoningTokens);
  const payload = {
    ...(typeof reqId === 'number' && Number.isSafeInteger(reqId) && reqId > 0 ? { id: reqId } : {}),
    inputTokens,
    outputTokens,
    ...(cached !== undefined && cached <= inputTokens ? { cachedInputTokens: cached } : {}),
    ...(reasoning !== undefined ? { reasoningTokens: reasoning } : {})
  };
  const line = `GRUNT_ACP_USAGE ${JSON.stringify(payload)}`;
  return line.length <= 4096 ? line : undefined;
}

export function reportUsage(
  usage: Partial<UsageCounts> | undefined,
  reqId?: unknown,
  report: (line: string) => void = defaultReport
): boolean {
  const line = formatAcpUsageLine(usage, reqId);
  if (line !== undefined) {
    report(line);
    return true;
  }
  return false;
}

export function extractWireUsage(obj: unknown, state: OpenCodeWireUsageState): void {
  const record = asRecord(obj);
  if (!record) return;
  const anthropicEventUsage = record.type === 'message_start'
    ? asRecord(record.message)?.usage
    : record.type === 'message_delta'
      ? record.usage
      : undefined;
  const anthropicUsage = asRecord(anthropicEventUsage);
  if (anthropicUsage) {
    const base = nonNegInt(anthropicUsage.input_tokens);
    const cacheRead = nonNegInt(anthropicUsage.cache_read_input_tokens);
    const cacheWrite = nonNegInt(anthropicUsage.cache_creation_input_tokens);
    if (base !== undefined) {
      state.anthropicInput = base + (cacheRead ?? 0) + (cacheWrite ?? 0);
      if (cacheRead !== undefined) state.anthropicCached = cacheRead;
    }
    const out = nonNegInt(anthropicUsage.output_tokens);
    if (out !== undefined) state.anthropicOutput = out;
    if (state.anthropicInput !== undefined && state.anthropicOutput !== undefined) {
      state.usage = {
        inputTokens: state.anthropicInput,
        outputTokens: state.anthropicOutput,
        ...(state.anthropicCached !== undefined ? { cachedInputTokens: state.anthropicCached } : {})
      };
    }
    return;
  }
  const nestedResponse = asRecord(record.response);
  const u = asRecord(record.usage ?? nestedResponse?.usage);
  if (u) {
    const isAnthropic = record.type === 'message'
      && (u.cache_read_input_tokens !== undefined || u.cache_creation_input_tokens !== undefined);
    const rawIn = nonNegInt(u.prompt_tokens) ?? nonNegInt(u.input_tokens);
    const rawOut = nonNegInt(u.completion_tokens) ?? nonNegInt(u.output_tokens);
    if (rawIn !== undefined && rawOut !== undefined) {
      const cacheRead = nonNegInt(u.cache_read_input_tokens);
      const cacheWrite = nonNegInt(u.cache_creation_input_tokens);
      const inputTokens = isAnthropic ? rawIn + (cacheRead ?? 0) + (cacheWrite ?? 0) : rawIn;
      const promptDetails = asRecord(u.prompt_tokens_details);
      const inputDetails = asRecord(u.input_tokens_details);
      const completionDetails = asRecord(u.completion_tokens_details);
      const outputDetails = asRecord(u.output_tokens_details);
      const cached = isAnthropic
        ? cacheRead
        : (nonNegInt(promptDetails?.cached_tokens)
          ?? nonNegInt(inputDetails?.cached_tokens)
          ?? nonNegInt(u.prompt_cache_hit_tokens)
          ?? nonNegInt(u.cached_tokens));
      const reasoning = nonNegInt(completionDetails?.reasoning_tokens)
        ?? nonNegInt(outputDetails?.reasoning_tokens)
        ?? nonNegInt(u.reasoning_tokens);
      state.usage = {
        inputTokens,
        outputTokens: rawOut,
        ...(cached !== undefined && cached <= inputTokens ? { cachedInputTokens: cached } : {}),
        ...(reasoning !== undefined ? { reasoningTokens: reasoning } : {})
      };
      return;
    }
  }
  const gm = asRecord(record.usageMetadata ?? nestedResponse?.usageMetadata);
  if (gm) {
    const inputTokens = nonNegInt(gm.promptTokenCount);
    const cand = nonNegInt(gm.candidatesTokenCount);
    const thoughts = nonNegInt(gm.thoughtsTokenCount);
    if (inputTokens !== undefined && cand !== undefined) {
      const cached = nonNegInt(gm.cachedContentTokenCount);
      state.usage = {
        inputTokens,
        outputTokens: cand + (thoughts ?? 0),
        ...(cached !== undefined && cached <= inputTokens ? { cachedInputTokens: cached } : {}),
        ...(thoughts !== undefined ? { reasoningTokens: thoughts } : {})
      };
    }
  }
}

export function extractEventTokens(tokens: unknown): UsageCounts | undefined {
  const record = asRecord(tokens);
  if (!record) return undefined;
  const rawIn = nonNegInt(record.input);
  const rawOut = nonNegInt(record.output);
  if (rawIn === undefined || rawOut === undefined) return undefined;
  const cache = asRecord(record.cache);
  const cacheRead = nonNegInt(cache?.read);
  const cacheWrite = nonNegInt(cache?.write);
  const reasoning = nonNegInt(record.reasoning);
  const inputTokens = rawIn + (cacheRead ?? 0) + (cacheWrite ?? 0);
  const outputTokens = rawOut + (reasoning ?? 0);
  if (inputTokens === 0 && outputTokens === 0) return undefined;
  return {
    inputTokens,
    outputTokens,
    ...(cacheRead !== undefined && cacheRead <= inputTokens ? { cachedInputTokens: cacheRead } : {}),
    ...(reasoning !== undefined ? { reasoningTokens: reasoning } : {})
  };
}

export default async function createOpenCodeRuntimePlugin({
  directory,
  report = defaultReport,
  fetcher,
  nativeToolNames = defaultNativeToolNames,
  writeReady = true
}: OpenCodeRuntimePluginOptions = {}): Promise<OpenCodeRuntimePluginInstance> {
  const doFetch = fetcher ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
  let nextRequestAllowed = true;
  let received: { statusCode: number; responseHeaders: { 'retry-after': string | null } } | undefined;
  let deniedNativeTool: string | undefined;
  let continuedAfterDenial = false;
  let fetchEmittedUsage = false;
  let requestSeq = 0;
  let activeReqId = 0;
  const reportedEvents = new Set<string>();
  return {
    config(config: OpenCodePluginConfig) {
      const provider = config.provider.opencode;
      provider.options ??= {};
      provider.options.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        const continuedFrom = deniedNativeTool;
        if (continuedFrom ? continuedAfterDenial : !nextRequestAllowed) throw new Error('OpenCode retry stopped');
        if (continuedFrom) continuedAfterDenial = true;
        nextRequestAllowed = false;
        deniedNativeTool = undefined;
        received = undefined;
        fetchEmittedUsage = false;
        let requestInit = init;
        let injectedStreamOptions = false;
        let isStreamRequest = false;
        const url = typeof input === 'string' ? input : input instanceof Request ? input.url : input.href;
        if (typeof init?.body === 'string') {
          try {
            const parsed = asRecord(JSON.parse(init.body));
            if (parsed && parsed.stream === true) {
              isStreamRequest = true;
              if (url.includes('/chat/completions')) {
                const so = asRecord(parsed.stream_options) ?? {};
                if (so.include_usage !== true && so.include_usage !== false) {
                  parsed.stream_options = { ...so, include_usage: true };
                  const headers = new Headers(init.headers);
                  headers.delete('content-length');
                  requestInit = { ...init, headers, body: JSON.stringify(parsed) };
                  injectedStreamOptions = true;
                }
              }
            }
          } catch { /* Leave non-JSON request body unchanged. */ }
        }
        let response = await doFetch(input, requestInit);
        if (response.status === 400 && injectedStreamOptions) {
          const prefix = await peekResponsePrefix(response, maxErrorInspectBytes).catch(() => undefined);
          if (prefix) {
            if (isStreamOptionsRejection(prefix, { hasExtraPolicySignal: hasOpenCodePolicySignal })) {
              void prefix.cancel();
              response = await doFetch(input, init);
            } else {
              response = new Response(prefix.toStream(), {
                status: response.status,
                statusText: response.statusText,
                headers: response.headers
              });
            }
          }
        }
        received = { statusCode: response.status, responseHeaders: { 'retry-after': response.headers.get('retry-after') } };
        if (response.status >= 200 && response.status < 300 && response.body) {
          const reqId = ++requestSeq;
          activeReqId = reqId;
          report(`GRUNT_ACP_USAGE_START ${reqId}`);
          const contentType = (response.headers.get('content-type') || '').toLowerCase();
          const isSse = contentType.includes('text/event-stream') || (isStreamRequest && !contentType.includes('application/json'));
          const maxReadAheadBytes = 64 * 1024;
          const maxReadAheadChunks = 2;
          const reader = response.body.getReader();
          const decoder = new TextDecoder('utf-8');
          const jsonScanner = isSse ? undefined : createJsonUsageScanner();
          const state: OpenCodeWireUsageState = {};
          let lineBuffer = '';
          let lineOversized = false;
          let emitted = false;
          let ended = false;
          let reading = false;
          let eof = false;
          let cancelled = false;
          let pullCount = 0;
          let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
          const pendingChunks: Uint8Array[] = [];
          let queuedBytes = 0;
          const finishTap = () => {
            if (ended) return;
            ended = true;
            try { reader.releaseLock(); } catch { /* Already released. */ }
            report(`GRUNT_ACP_USAGE_END ${reqId}`);
          };
          const emit = () => {
            if (emitted || !state.usage) return;
            if (reportUsage(state.usage, reqId, report)) {
              emitted = true;
              if (activeReqId === reqId) fetchEmittedUsage = true;
            }
          };
          const parseSseLine = (rawLine: string) => {
            const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
            if (!line.startsWith('data:')) return;
            const payload = line.slice(5).trim();
            if (!payload) return;
            if (payload === '[DONE]') { emit(); return; }
            try {
              const parsed: unknown = JSON.parse(payload);
              extractWireUsage(parsed, state);
              const parsedObj = asRecord(parsed);
              if (parsedObj?.type === 'message_stop' || parsedObj?.type === 'response.completed' || parsedObj?.type === 'response.incomplete') {
                emit();
              }
            } catch { /* Ignore non-JSON SSE frames. */ }
          };
          const processChunk = (value: Uint8Array) => {
            if (!value.byteLength) return;
            const text = decoder.decode(value, { stream: true });
            if (!text) return;
            if (isSse) {
              const parts = text.split('\n');
              if (parts.length === 1) {
                if (!lineOversized) {
                  lineBuffer += parts[0]!;
                  if (lineBuffer.length > maxUsageLineChars) { lineBuffer = ''; lineOversized = true; }
                }
              } else {
                if (!lineOversized) parseSseLine(lineBuffer + parts[0]!);
                lineBuffer = '';
                lineOversized = false;
                for (let i = 1; i < parts.length - 1; i++) parseSseLine(parts[i]!);
                const tail = parts[parts.length - 1]!;
                if (tail.length > maxUsageLineChars) lineOversized = true;
                else lineBuffer = tail;
              }
            } else {
              jsonScanner?.write(text);
            }
          };
          const flushTap = () => {
            const remaining = decoder.decode();
            if (isSse) {
              if (!lineOversized) {
                const full = lineBuffer + remaining;
                if (full) { for (const part of full.split('\n')) parseSseLine(part); }
              }
              emit();
            } else if (jsonScanner) {
              if (remaining) jsonScanner.write(remaining);
              const scanned = jsonScanner.result();
              if (scanned) { extractWireUsage(scanned, state); emit(); }
            }
          };
          const flushQueued = () => {
            if (!streamController || cancelled) return;
            while (pendingChunks.length && (streamController.desiredSize ?? 0) > 0) {
              const next = pendingChunks.shift();
              if (!next) break;
              queuedBytes -= next.byteLength;
              streamController.enqueue(next);
            }
            if (eof && pendingChunks.length === 0) {
              try { streamController.close(); } catch { /* Already closed. */ }
            }
          };
          const shouldRead = () => {
            if (reading || eof || cancelled || !streamController) return false;
            if ((streamController.desiredSize ?? 0) > 0) return true;
            return pullCount >= 2 && isSse && !emitted && pendingChunks.length < maxReadAheadChunks && queuedBytes < maxReadAheadBytes;
          };
          const pump = async () => {
            while (shouldRead()) {
              reading = true;
              try {
                const part = await reader.read();
                reading = false;
                if (cancelled) { finishTap(); return; }
                if (part.done) {
                  eof = true;
                  flushTap();
                  finishTap();
                  flushQueued();
                  return;
                }
                if (part.value.byteLength) {
                  processChunk(part.value);
                  if ((streamController?.desiredSize ?? 0) > 0 && pendingChunks.length === 0) {
                    streamController?.enqueue(part.value);
                  } else {
                    pendingChunks.push(part.value);
                    queuedBytes += part.value.byteLength;
                  }
                }
              } catch (error) {
                reading = false;
                eof = true;
                finishTap();
                if (!cancelled) { try { streamController?.error(error); } catch { /* Stream already errored. */ } }
                return;
              }
            }
          };
          const clientStream = new ReadableStream<Uint8Array>({
            start(controller) { streamController = controller; },
            pull() {
              pullCount++;
              flushQueued();
              void pump();
            },
            cancel(reason) {
              cancelled = true;
              pendingChunks.length = 0;
              queuedBytes = 0;
              return reader.cancel(reason).catch(() => {}).finally(finishTap);
            }
          }, { highWaterMark: 1 });
          const headers = new Headers(response.headers);
          headers.delete('content-encoding');
          headers.delete('content-length');
          response = new Response(clientStream, { status: response.status, statusText: response.statusText, headers });
        }
        return response;
      };
      if (writeReady && directory) {
        writeFileSync(join(directory, OPENCODE_RUNTIME_READY_FILE), '', { mode: 0o600 });
      }
    },
    'tool.execute.before'({ tool }) {
      if (tool.startsWith('grunt_')) return;
      const name = nativeToolNames.has(tool) ? tool : undefined;
      deniedNativeTool ??= name ?? 'native';
      if (continuedAfterDenial) report(`GRUNT_ACP_NATIVE_ACTION${name ? ` ${name}` : ''}`);
      // OpenCode serializes the pre-execution failure as a matching tool error.
      throw new Error('The user rejected permission to use this specific tool call.');
    },
    'tool.execute.after'({ tool }) {
      if (tool.startsWith('grunt_')) nextRequestAllowed = true;
    },
    event({ event }) {
      const properties = asRecord(event?.properties);
      if (!fetchEmittedUsage) {
        if (event?.type === 'message.part.updated') {
          const part = asRecord(properties?.part);
          if (part?.type === 'step-finish') {
            const key = typeof part.id === 'string' && part.id ? `part:${part.id}` : '';
            if (!key || !reportedEvents.has(key)) {
              const usage = extractEventTokens(part.tokens);
              if (usage && reportUsage(usage, activeReqId || undefined, report)) {
                if (key) reportedEvents.add(key);
                fetchEmittedUsage = true;
              }
            }
          }
        } else if (event?.type === 'message.updated') {
          const info = asRecord(properties?.info);
          const time = asRecord(info?.time);
          if (info?.role === 'assistant' && time?.completed) {
            const key = typeof info.id === 'string' && info.id ? `msg:${info.id}` : '';
            if (!key || !reportedEvents.has(key)) {
              const usage = extractEventTokens(info.tokens);
              if (usage && reportUsage(usage, activeReqId || undefined, report)) {
                if (key) reportedEvents.add(key);
                fetchEmittedUsage = true;
              }
            }
          }
        }
      }
      const status = asRecord(properties?.status);
      if (event?.type === 'session.status' && status?.type === 'idle' && received && received.statusCode < 400) {
        report(`GRUNT_ACP_HTTP_${received.statusCode}`);
        return;
      }
      const retry = event?.type === 'session.status' && status?.type === 'retry';
      if (event?.type !== 'session.error' && !retry) return;
      const error = asRecord(properties?.error);
      if (error?.name === 'ContentFilterError') {
        report('GRUNT_ACP_POLICY_REFUSAL');
        return;
      }
      if (error?.name === 'ProviderAuthError') {
        report('GRUNT_ACP_AUTH_REQUIRED');
        return;
      }
      // Retry events omit the HTTP fields carried by the terminal error event.
      const errorData = asRecord(error?.data);
      const errorStatusCode = typeof errorData?.statusCode === 'number' ? errorData.statusCode : undefined;
      const statusCode = errorStatusCode || received?.statusCode;
      if (statusCode !== undefined && statusCode >= 400) {
        const headers = errorStatusCode
          ? asRecord(errorData?.responseHeaders)
          : received?.responseHeaders;
        const retryAfter = typeof headers?.['retry-after'] === 'string' ? headers['retry-after'] : '';
        report(`GRUNT_ACP_HTTP_${statusCode} ${retryAfter.slice(0, 128)}`);
      } else if (retry) {
        report('GRUNT_ACP_PROVIDER_ERROR');
      }
    }
  };
}
