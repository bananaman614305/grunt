import { setTimeout as delay } from 'node:timers/promises';
import type { PiAgentMessage, PiSessionContext, PiRuntimeTools } from './pi-session-types.js';

export const RESUME_BACKOFF_BASE_MS = 5000;
export const RESUME_BACKOFF_MAX_MS = 45000;
const ROUTE_RECHECK_MS = 30000;

interface RetryStatusQuery {
  sessionId?: string;
  refusedRoutes: string[];
  minPromptTokens: number;
  minPromptBytes: number;
  requestBytes: number;
  toolsRequired: boolean;
}
interface RetryStatusSource {
  id: string;
  admission?: { score?: number; grade?: string };
  maxInputTokens: number;
  maxRequestBytes: number;
  retryAt?: number;
  toolRetryAt?: number;
  toolRoutable?: boolean;
  routable?: boolean;
  supportsFunctionTools?: boolean;
  acceptsPrivateContext?: boolean;
}
export function resolveGruntBaseUrl(ctx?: PiSessionContext, modelOverride?: PiSessionContext['model']) {
  const model = modelOverride ?? ctx?.model;
  if (model?.provider !== 'grunt') return null;
  const candidate = typeof model.baseUrl === 'string' && model.baseUrl.trim()
    ? model.baseUrl.trim()
    : ctx?.modelRegistry?.find?.('grunt', 'grunt')?.baseUrl;
  if (typeof candidate !== 'string' || !candidate.trim()) return null;
  try {
    const url = new URL(candidate.trim());
    if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(url.hostname)
      || url.username || url.password || url.search || url.hash) {
      return null;
    }
    return candidate.trim().replace(/\/+$/, '');
  } catch {
    return null;
  }
}

export interface GruntRouteError extends Record<string, unknown> {
  retry?: { retryable?: boolean; reason?: string; retry_after_ms?: number; [key: string]: unknown };
  type?: string;
  code?: string;
  message?: string;
  reason?: string;
  retry_after_ms?: number;
  request_bytes?: number;
  request_refused_routes?: string[];
  flattened?: string;
}

const TERMINAL_ERROR_TYPES = new Set([
  'invalid_request_error',
  'authentication_error',
  'permission_error',
  'auth_error',
  'authorization_error',
  'configuration_error',
  'config_error',
  'billing_error',
  'not_found_error'
]);
const TERMINAL_ERROR_CODES = new Set([
  'invalid_request',
  'invalid_api_key',
  'unauthorized',
  'forbidden',
  'auth',
  'auth_error',
  'config',
  'config_error',
  'misconfigured',
  'model_not_found'
]);
// Known terminal request, auth, and configuration HTTP statuses.
const TERMINAL_CLIENT_STATUSES = new Set(['400', '401', '403', '404', '405', '413', '414', '415', '422']);

function isTerminalGruntError(error: GruntRouteError): boolean {
  const type = typeof error.type === 'string' ? error.type.toLowerCase() : '';
  const code = typeof error.code === 'string' ? error.code.toLowerCase() : '';
  const reason = typeof error.retry?.reason === 'string' ? error.retry.reason.toLowerCase() : '';
  return TERMINAL_ERROR_TYPES.has(type) || TERMINAL_ERROR_CODES.has(code)
    || TERMINAL_ERROR_TYPES.has(reason) || TERMINAL_ERROR_CODES.has(reason);
}

export function classifyGruntRouteError(message: unknown): GruntRouteError | 'terminal' | null {
  if (typeof message !== 'string') return null;
  // SDK retry wrappers can prepend a delay before the HTTP status.
  const prefix = /^(?:.*?\)\. )?([45]\d\d)(?:: *| +)/.exec(message);
  const status = prefix?.[1];
  // Known terminal request, auth, and configuration HTTP statuses never enter failover.
  if (status && TERMINAL_CLIENT_STATUSES.has(status)) return 'terminal';
  try {
    const body: unknown = JSON.parse(message.slice(prefix?.[0].length ?? 0));
    if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
    const errorValue = (body as Record<string, unknown>).error ?? body;
    if (!errorValue || typeof errorValue !== 'object' || Array.isArray(errorValue)) return null;
    const error = errorValue as GruntRouteError;
    const bodyStatus = (body as Record<string, unknown>).status ?? error.status;
    if (typeof bodyStatus === 'number' && TERMINAL_CLIENT_STATUSES.has(String(bodyStatus))) return 'terminal';
    if (isTerminalGruntError(error)) return 'terminal';
    if (error.retry) return error.retry.retryable === true ? { ...error, ...error.retry } : 'terminal';
    // Older daemons only identify pool exhaustion and quota structurally.
    if (error?.type || error?.code) {
      return error.type === 'pool_exhausted' || status === '429' && error.type === 'server_error' && error.code === 'quota'
        ? error : 'terminal';
    }
  } catch { /* The SDK can leave only the status and plain text. */ }
  // A message-only JSON object has lost the same metadata as plain text.
  return status === '429' || status === '504' ? { flattened: status } : null;
}

export function formatGruntFailoverWarning(error: GruntRouteError, rawMessage?: unknown): string {
  const detail = typeof error.message === 'string' && error.message.trim()
    ? error.message
    : typeof rawMessage === 'string' ? rawMessage : '';
  const reason = typeof error.reason === 'string' ? error.reason : undefined;
  if (reason === 'recovery_timeout' || error.flattened === '504' || error.code === 'timeout') {
    const durationMatch = /\((\d+s)\)|\b(?:after|timeout(?:\s+of)?)\s+(\d+s)\b/i.exec(detail);
    const duration = durationMatch?.[1] ?? durationMatch?.[2];
    return duration
      ? `Route timed out after ${duration}; failing over to next Grunt route...`
      : 'Grunt route timed out; failing over to next available route...';
  }
  if (reason === 'task_busy' || error.code === 'task_busy') return 'Waiting for the previous request in this task to finish...';
  if (reason === 'pool_exhausted' || error.type === 'pool_exhausted'
    || reason === 'quota' || error.code === 'quota' || error.flattened === '429') {
    return 'Grunt routes busy; waiting for next available route...';
  }
  return 'Grunt route unavailable; failing over to next available route...';
}

function activeToolDefinitions(pi: PiRuntimeTools) {
  if (typeof pi?.getAllTools !== 'function') return [];
  const all = pi.getAllTools();
  if (!Array.isArray(all) || !all.length) return [];
  const activeNames = typeof pi.getActiveTools === 'function' ? pi.getActiveTools() : null;
  const activeSet = Array.isArray(activeNames) ? new Set(activeNames) : null;
  return all
    .filter(tool => tool && typeof tool === 'object' && typeof tool.name === 'string' && (!activeSet || activeSet.has(tool.name)))
    .map(tool => ({
      type: 'function',
      function: {
        name: tool.name,
        ...(typeof tool.description === 'string' ? { description: tool.description } : {}),
        ...(tool.parameters !== undefined ? { parameters: tool.parameters } : {})
      }
    }));
}

function estimatePromptBounds(messages: unknown, tools: unknown[] = []) {
  let chars = 0;
  let bytes = 0;
  const addText = (value: unknown) => {
    if (typeof value !== 'string' || !value.length) return;
    chars += value.length;
    bytes += Buffer.byteLength(value, 'utf8');
  };
  if (Array.isArray(messages)) {
    for (const message of messages) {
      if (!message || typeof message !== 'object') continue;
      if (typeof message.content === 'string') addText(message.content);
      else if (Array.isArray(message.content)) {
        for (const part of message.content) {
          if (!part || typeof part !== 'object') continue;
          addText(part.text);
          if (typeof part.arguments === 'string') addText(part.arguments);
          else if (part.arguments && typeof part.arguments === 'object') {
            try { addText(JSON.stringify(part.arguments)); } catch { /* ignore non-serializable */ }
          }
        }
      }
      if (Array.isArray(message.tool_calls)) {
        for (const call of message.tool_calls) {
          addText(call?.function?.name);
          addText(call?.function?.arguments);
        }
      }
    }
  }
  if (Array.isArray(tools) && tools.length) {
    try {
      bytes += Buffer.byteLength(JSON.stringify(tools), 'utf8');
    } catch { /* ignore non-serializable tool schemas */ }
  }
  return { minTokens: Math.floor(chars / 6), minBytes: bytes };
}

// Only used during upgrades when the daemon lacks retry-status.
async function legacyRetryStatus(baseUrl: string, options: RequestInit, query: RetryStatusQuery) {
  const response = await fetch(baseUrl + '/status', options);
  if (!response.ok) { await response.body?.cancel(); return; }
  const payload: unknown = await response.json();
  if (!payload || typeof payload !== 'object' || !('sources' in payload) || !Array.isArray(payload.sources)) return;
  const sources = payload.sources as RetryStatusSource[];
  let retryAt = Infinity;
  const ready = sources.some((source: RetryStatusSource) => {
    if (query.refusedRoutes.includes(source.id)
      || (source.admission?.score !== undefined ? source.admission.score <= 0 : source.admission?.grade === 'experimental')
      || source.maxInputTokens < query.minPromptTokens || source.maxRequestBytes < Math.max(query.minPromptBytes, query.requestBytes)) return false;
    for (const time of [source.retryAt, source.toolRetryAt]) {
      if (typeof time === 'number' && time > Date.now()) retryAt = Math.min(retryAt, time);
    }
    return source.toolRoutable ?? (source.routable && source.supportsFunctionTools !== false && source.acceptsPrivateContext !== false);
  });
  return { ready, retryAt };
}

export async function waitForGruntRoute(
  baseUrl: string,
  signal: AbortSignal | undefined,
  query: RetryStatusQuery,
  flattened: string | undefined,
  minResumeAt: number,
  onConfirmed?: (failure?: Record<string, unknown>) => void
) {
  while (!signal?.aborted) {
    let status;
    try {
      const timeout = AbortSignal.timeout(5000);
      const options: RequestInit = { redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout };
      const response = await fetch(baseUrl + '/retry-status', {
        ...options, method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(query)
      });
      if (response.ok) status = await response.json();
      else {
        await response.body?.cancel();
        if (response.status === 404) status = await legacyRetryStatus(baseUrl, options, query);
      }
    } catch { /* The daemon may be restarting while the pool recovers. */ }

    if (status && flattened) {
      const failure = status.lastFailure;
      if (failure ? !failure.retryable : flattened !== '429') return false;
      // Retain the original constraints if the daemon restarts during a wait.
      query.refusedRoutes = failure?.request_refused_routes ?? [];
      query.requestBytes = failure?.request_bytes ?? 0;
      flattened = undefined;
      onConfirmed?.(failure && typeof failure === 'object' ? failure as Record<string, unknown> : undefined);
    }
    const now = Date.now();
    if (status?.ready === true && now >= minResumeAt) return true;
    const retryDelay = status?.retryAt > now ? status.retryAt - now : status?.retryAfterMs;
    const recheck = retryDelay > 0 ? Math.min(retryDelay, ROUTE_RECHECK_MS) : ROUTE_RECHECK_MS;
    const waitMs = Math.max(minResumeAt - now, status?.ready ? 0 : recheck);
    if (waitMs > 0) await delay(waitMs, undefined, signal ? { signal } : undefined).catch(() => {});
  }
  return false;
}

export interface GruntFailoverWaitOptions {
  pi: PiRuntimeTools;
  ctx?: PiSessionContext | undefined;
  model?: PiSessionContext['model'] | undefined;
  messages?: unknown;
  tools?: unknown[] | undefined;
  sessionId?: string | undefined;
  error: GruntRouteError;
  backoffMs: number;
  signal?: AbortSignal | undefined;
  checkPendingMessages?: boolean;
  onConfirmedRetryable?: (confirmedError: GruntRouteError) => void;
}

export async function waitForGruntFailover({
  pi, ctx, model, messages, tools: explicitTools, sessionId: explicitSessionId,
  error, backoffMs, signal, checkPendingMessages = false, onConfirmedRetryable
}: GruntFailoverWaitOptions) {
  const baseUrl = resolveGruntBaseUrl(ctx, model);
  if (!baseUrl) return false;
  const minResumeAt = Date.now() + backoffMs;
  const activeTools = activeToolDefinitions(pi);
  const tools = activeTools.length ? activeTools : (Array.isArray(explicitTools) ? explicitTools : []);
  const bounds = estimatePromptBounds(messages, tools);
  const contextTokens = typeof ctx?.getContextUsage === 'function' ? ctx.getContextUsage()?.tokens : undefined;
  const minPromptTokens = typeof contextTokens === 'number' && Number.isFinite(contextTokens) && contextTokens > 0
    ? contextTokens : bounds.minTokens;
  const reportedBytes = typeof error.request_bytes === 'number' && Number.isFinite(error.request_bytes) && error.request_bytes > 0
    ? error.request_bytes : 0;
  // Keep the run active until the follow-up is queued, and require a fresh
  // eligible route observation after the backoff floor elapses before retrying.
  const sessionId = explicitSessionId ?? ctx?.sessionManager?.getSessionId?.();
  const query: RetryStatusQuery = {
    ...(sessionId ? { sessionId } : {}),
    refusedRoutes: error.request_refused_routes ?? [], minPromptTokens,
    minPromptBytes: bounds.minBytes, requestBytes: reportedBytes,
    toolsRequired: typeof pi.getAllTools !== 'function' || tools.length > 0
  };
  let confirmed = false;
  const notifyConfirmed = (failure?: Record<string, unknown>) => {
    if (confirmed) return;
    confirmed = true;
    const confirmedError: GruntRouteError = failure ? { ...error, ...failure } : error;
    onConfirmedRetryable?.(confirmedError);
  };
  if (!error.flattened) notifyConfirmed();
  if (!await waitForGruntRoute(baseUrl, signal, query, error.flattened, minResumeAt, notifyConfirmed)
    || signal?.aborted || resolveGruntBaseUrl(ctx, model) !== baseUrl
    || (checkPendingMessages && ctx?.hasPendingMessages?.())) return false;
  return true;
}

export async function resumePiTurn(pi: PiRuntimeTools, ctx: PiSessionContext, messages: PiAgentMessage[],
  error: GruntRouteError, backoffMs: number) {
  if (!ctx.signal) return false;
  return waitForGruntFailover({ pi, ctx, messages, error, backoffMs, signal: ctx.signal, checkPendingMessages: true });
}
