// Managed by Grunt: Pi session runtime.
import { constants, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { lstat, open, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import ipaddr from 'ipaddr.js';
import { detectPiImageMime, resolveExistingPiPath } from './pi-file-utils.js';

type RuntimeEntry = Record<string, unknown>;
interface PiSessionContext {
  cwd: string;
  model?: { provider?: string; baseUrl?: string; input?: string[] };
  sessionManager?: {
    getBranch?: () => unknown;
    getEntries?: () => RuntimeEntry[];
    getSessionDir?: () => string | undefined;
    getSessionFile?: () => string | undefined;
    getSessionId?: () => string | undefined;
  };
  modelRegistry?: { find?: (provider: string, model: string) => { baseUrl?: string } | undefined };
  signal?: AbortSignal;
  hasPendingMessages?: () => boolean;
  getContextUsage?: () => { tokens?: number } | undefined;
}
interface PiContextHooks {
  toolCall: (...args: unknown[]) => Promise<unknown>;
  toolResult: (...args: unknown[]) => Promise<unknown>;
  messageEnd?: (...args: unknown[]) => unknown;
  context: (...args: unknown[]) => Promise<{ messages?: RuntimeEntry[] } | undefined>;
  toolOutputBudget?: (...args: unknown[]) => number | undefined;
  withoutThinking: (message: RuntimeEntry) => RuntimeEntry;
  captureReadSource?: (...args: unknown[]) => Promise<void>;
}
interface PiReceiptState {
  baseline?: unknown;
  toolCall: (...args: unknown[]) => Promise<void>;
  toolResult: (...args: unknown[]) => Promise<unknown>;
  beginPrompt: (cwd: string) => Promise<void>;
  state: (cwd: string) => Promise<string>;
}
interface PiToolCallEvent { toolName: string; input: { timeout?: number; [key: string]: unknown } }
interface PiToolResultEvent { toolName: string; content: unknown[]; isError?: boolean }
interface PiMessageEndEvent { message: { role?: string } }
interface PiContextEvent { messages: RuntimeEntry[] }
interface PiInputEvent { source?: string }
interface PiBeforeAgentStartEvent { systemPrompt: string }
interface PiCompactPreparation {
  messagesToSummarize: RuntimeEntry[];
  turnPrefixMessages?: RuntimeEntry[];
  entriesToSummarize: Array<{ type: 'message'; message: RuntimeEntry } | { type?: string; message?: RuntimeEntry }>;
  userWantsSummary?: boolean;
}
interface PiSessionBeforeCompactEvent { preparation: PiCompactPreparation }
interface PiSessionBeforeTreeEvent { preparation: PiCompactPreparation }
interface PiProviderHeadersEvent { headers: Record<string, string> }
interface PiAgentMessage {
  role?: string;
  provider?: string;
  stopReason?: string;
  errorMessage?: string;
  content?: string | Array<{ type?: string; text?: string }>;
}
interface PiAgentEndEvent { messages: PiAgentMessage[] }
interface PiSessionStartEvent { reason?: string }
type PiSessionEvent = Record<string, unknown>;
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
interface PiHookEvents {
  session_start: [event: PiSessionStartEvent, ctx: PiSessionContext];
  tool_call: [event: PiToolCallEvent, ctx: PiSessionContext];
  tool_result: [event: PiToolResultEvent, ctx: PiSessionContext];
  message_end: [event: PiMessageEndEvent, ctx: PiSessionContext];
  context: [event: PiContextEvent, ctx: PiSessionContext];
  input: [event: PiInputEvent, ctx: PiSessionContext];
  before_agent_start: [event: PiBeforeAgentStartEvent, ctx: PiSessionContext];
  session_before_compact: [event: PiSessionBeforeCompactEvent, ctx: PiSessionContext];
  session_before_tree: [event: PiSessionBeforeTreeEvent, ctx: PiSessionContext];
  session_compact: [event: PiSessionEvent, ctx: PiSessionContext];
  before_provider_headers: [event: PiProviderHeadersEvent, ctx: PiSessionContext];
  agent_end: [event: PiAgentEndEvent, ctx: PiSessionContext];
  model_select: [event: { model: RuntimeEntry }];
}
interface PiRuntime {
  on: <K extends keyof PiHookEvents>(event: K, listener: (...args: PiHookEvents[K]) => unknown) => void;
  appendEntry?: (kind: string, data: RuntimeEntry) => unknown;
  getActiveTools?: () => string[];
  getAllTools?: () => RuntimeEntry[];
  registerTool?: (tool: RuntimeEntry) => void;
  sendMessage?: (message: RuntimeEntry) => void;
  sendUserMessage?: (message: string, options: { deliverAs: 'steer' }) => void;
  setActiveTools?: (names: string[]) => void;
}
interface PiContextCompanion { createPiContext(): PiContextHooks }
interface PiReceiptsCompanion {
  PiReceipts: new (branch?: () => unknown, sessionFile?: () => unknown) => PiReceiptState;
  evaluatePiCompletionGate: (...args: unknown[]) => Promise<string | undefined>;
}
interface PiAuditCompanion { auditPiTurn(options: RuntimeEntry): Promise<{ blocked?: boolean; revisionMessage?: string }> }
interface PiToolsCompanion {
  registerGruntPiTools(pi: PiRuntime, options: {
    nativePi: RuntimeEntry | undefined;
    captureReadSource: (...args: unknown[]) => Promise<unknown>;
  }): void;
}

const runtimeBase = './';
const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;
const OPEN_READ_FLAGS = constants.O_RDONLY | (constants.O_NONBLOCK || 0);
const NO_VISION_MESSAGE = 'no vision model available right now';
const WEB_SEARCH_UNAVAILABLE = 'web search unavailable right now';
const WEB_FETCH_UNAVAILABLE = 'web fetch unavailable right now';
const EXA_MCP_URL = 'https://mcp.exa.ai/mcp';
const FIRECRAWL_MCP_URL = 'https://mcp.firecrawl.dev/v2/mcp';
const WEB_TIMEOUT_MS = 12000;
const MAX_MCP_RESPONSE_BYTES = 512 * 1024;
const MAX_SNIPPET_CHARS = 400;
const DEFAULT_SEARCH_RESULTS = 5;
const DEFAULT_FETCH_CHARS = 6000;
const GRUNT_TOOLS = ['look', 'web_search', 'web_fetch'];
let piContextModulePromise: Promise<PiContextCompanion> | undefined;
let receiptModulePromise: Promise<PiReceiptsCompanion> | undefined;
let piContextModuleRetry = '';
let receiptModuleRetry = '';
const RESUME_BACKOFF_BASE_MS = 5000;
const RESUME_BACKOFF_MAX_MS = 45000;
const ROUTE_RECHECK_MS = 30000;

const sleepMs = (ms: number, signal?: AbortSignal) => ms > 0 && !signal?.aborted
  ? delay(ms, undefined, { signal }).catch(() => {}) : Promise.resolve();

function textResult(text: string) {
  return { content: [{ type: 'text', text }] };
}

function clampInt(value: unknown, fallback: number, min: number, max: number) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function normalizeSnippet(text: unknown, maxChars = MAX_SNIPPET_CHARS) {
  if (typeof text !== 'string') return '';
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  if (cleaned.length <= maxChars) return cleaned;
  return cleaned.slice(0, maxChars - 3).trimEnd() + '...';
}

function truncatePageText(text: string, maxChars: number) {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  const suffix = '\n...[truncated]';
  return trimmed.slice(0, Math.max(0, maxChars - suffix.length)).trimEnd() + suffix;
}

const RESTRICTED_IPV4 = ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16',
  '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.168.0.0/16', '198.18.0.0/15', '198.51.100.0/24',
  '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4'];
const RESTRICTED_IPV6 = ['::/96', '::ffff:0:0/96', '64:ff9b::/96', '100::/64', '2001:db8::/32', '2002::/16',
  'fc00::/7', 'fe80::/10', 'fec0::/10', 'ff00::/8'];
function isRestrictedIp(host: string) {
  try {
    const address = ipaddr.parse(host);
    const ranges = address.kind() === 'ipv4' ? RESTRICTED_IPV4 : RESTRICTED_IPV6;
    return ranges.some(range => address.match(ipaddr.parseCIDR(range)));
  } catch { return true; }
}

function parsePublicHttpUrl(rawUrl: string) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  const rawHost = url.hostname.startsWith('[') && url.hostname.endsWith(']')
    ? url.hostname.slice(1, -1)
    : url.hostname.replace(/\.+$/, '');
  if (ipaddr.isValid(rawHost)) return isRestrictedIp(rawHost) ? null : url;
  const host = rawHost.toLowerCase();
  if (!host || !host.includes('.')) return null;
  if (host === 'localhost' || host.endsWith('.localhost')
    || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.home.arpa')) {
    return null;
  }
  return url;
}

async function readBoundedResponseText(response: Response, maxBytes: number, signal?: AbortSignal) {
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        if (signal?.aborted) throw signal.reason ?? new Error('aborted');
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return null;
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      }
      return Buffer.concat(chunks, total).toString('utf8');
    } finally {
      reader.releaseLock();
    }
  }
  const text = await response.text();
  return Buffer.byteLength(text, 'utf8') > maxBytes ? null : text;
}

interface McpPayload { error?: unknown; result?: { isError?: boolean; content?: unknown } }

function parseMcpPayload(raw: string): McpPayload | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as McpPayload : null;
    } catch {
      return null;
    }
  }
  const blocks = trimmed.replace(/\r\n/g, '\n').split(/\n\n+/);
  let selected = null;
  for (const block of blocks) {
    const dataLines = [];
    for (const line of block.split('\n')) {
      if (line.startsWith('data:')) {
        dataLines.push(line.startsWith('data: ') ? line.slice(6) : line.slice(5));
      }
    }
    if (!dataLines.length) continue;
    const joined = dataLines.join('\n');
    if (joined.trim() === '[DONE]') continue;
    try {
      const parsed: unknown = JSON.parse(joined);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && ('result' in parsed || 'error' in parsed)) {
        selected = parsed as McpPayload;
      }
    } catch {
      return null;
    }
  }
  return selected;
}

async function callMcpTool(endpoint: string, name: string, args: Record<string, unknown>, signal?: AbortSignal) {
  if (signal?.aborted) throw signal.reason ?? new Error('aborted');
  const timeoutSignal = AbortSignal.timeout(WEB_TIMEOUT_MS);
  const requestSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  let response;
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      signal: requestSignal,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream'
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args }
      })
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    return null;
  }
  if (!response.ok) {
    await response.body?.cancel?.().catch(() => {});
    return null;
  }
  let raw;
  try {
    raw = await readBoundedResponseText(response, MAX_MCP_RESPONSE_BYTES, requestSignal);
  } catch (error) {
    if (signal?.aborted) throw error;
    return null;
  }
  if (raw === null) return null;
  const payload = parseMcpPayload(raw);
  if (!payload || typeof payload !== 'object' || payload.error) return null;
  const result = payload.result;
  if (!result || typeof result !== 'object' || result.isError || !Array.isArray(result.content)) return null;
  const parts = (result.content as Array<{ type?: unknown; text?: unknown }>)
    .filter((part): part is { type: 'text'; text: string } => part?.type === 'text' && typeof part.text === 'string')
    .map(part => part.text);
  if (!parts.length) return null;
  return { ok: true, text: parts.join('\n') };
}

function parseExaSearchResults(text: string, limit: number) {
  const normalized = text.replace(/\r\n/g, '\n');
  const headerRe = /^Title:[ \t]*([^\n]+)\nURL:[ \t]*(https?:\/\/[^\s]+)/gm;
  const matches: Array<{ index: number; end: number; title: string; url: string }> = [];
  let match;
  while ((match = headerRe.exec(normalized)) !== null) {
    matches.push({ index: match.index, end: match.index + match[0].length, title: match[1]!.trim(), url: match[2]!.trim() });
  }
  const results = [];
  for (let i = 0; i < matches.length && results.length < limit; i += 1) {
    const entry = matches[i]!;
    const nextStart = i + 1 < matches.length ? matches[i + 1]!.index : normalized.length;
    let body = normalized.slice(entry.end, nextStart).replace(/^\n+/, '');
    while (/^(?:Published(?: Date)?|Author|ID|Score):[^\n]*(?:\n|$)/i.test(body)) {
      body = body.replace(/^(?:Published(?: Date)?|Author|ID|Score):[^\n]*(?:\n|$)/i, '');
    }
    body = body.replace(/^(?:Highlights|Text):[ \t]*\n?/i, '');
    results.push({
      title: entry.title || entry.url,
      url: entry.url,
      snippet: normalizeSnippet(body)
    });
  }
  return results;
}

function parseFirecrawlSearchResults(text: string, limit: number) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const payload = parsed as Record<string, unknown>;
  const data = payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data)
    ? payload.data as Record<string, unknown> : undefined;
  if (payload.success === false) return null;
  const items = Array.isArray(data?.web)
    ? data.web
    : Array.isArray(payload.web)
      ? payload.web
      : Array.isArray(payload.data)
        ? payload.data
        : null;
  if (!items) return null;
  const results = [];
  for (const item of items) {
    if (results.length >= limit) break;
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const url = typeof record.url === 'string' ? record.url.trim() : '';
    if (!/^https?:\/\//i.test(url)) continue;
    const title = typeof record.title === 'string' && record.title.trim() ? record.title.trim() : url;
    const rawSnippet = typeof record.description === 'string' && record.description.trim()
      ? record.description
      : typeof record.snippet === 'string' && record.snippet.trim()
        ? record.snippet
        : typeof record.markdown === 'string'
          ? record.markdown
          : '';
    results.push({ title, url, snippet: normalizeSnippet(rawSnippet) });
  }
  return { results, empty: items.length === 0 };
}

function formatSearchResults(results: Array<{ title: string; url: string; snippet: string }>) {
  return results.map((item, idx) => {
    const lines = [(idx + 1) + '. ' + item.title, '   ' + item.url];
    if (item.snippet) lines.push('   ' + item.snippet);
    return lines.join('\n');
  }).join('\n\n');
}

function extractFirecrawlScrapeText(text: string) {
  const trimmed = text.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('{')) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return '';
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return '';
    const payload = parsed as Record<string, unknown>;
    const data = payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data)
      ? payload.data as Record<string, unknown> : undefined;
    if (payload.success === false) return '';
    const content = payload.markdown ?? data?.markdown ?? payload.content ?? data?.content ?? '';
    return typeof content === 'string' ? content.trim() : '';
  }
  return trimmed;
}

async function readBoundedFile(file: Awaited<ReturnType<typeof open>>, maxBytes: number, signal?: AbortSignal) {
  const chunks = [];
  let total = 0;
  for (;;) {
    if (signal?.aborted) throw signal.reason ?? new Error('aborted');
    const buffer = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, maxBytes - total + 1));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > maxBytes) return null;
    chunks.push(bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead));
  }
  return Buffer.concat(chunks, total);
}

function resolveGruntBaseUrl(ctx: PiSessionContext) {
  if (ctx?.model?.provider !== 'grunt') return null;
  const candidate = typeof ctx.model.baseUrl === 'string' && ctx.model.baseUrl.trim()
    ? ctx.model.baseUrl.trim()
    : ctx.modelRegistry?.find?.('grunt', 'grunt')?.baseUrl;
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

interface GruntRouteError extends Record<string, unknown> {
  retry?: { retryable?: boolean; [key: string]: unknown };
  type?: string;
  code?: string;
  request_bytes?: number;
  request_refused_routes?: string[];
  flattened?: string;
}

function gruntRouteError(message: unknown): GruntRouteError | null {
  if (typeof message !== 'string') return null;
  // SDK retry wrappers can prepend a delay before the HTTP status.
  const prefix = /^(?:.*?\)\. )?(402|429|504)(?:: *| +)/.exec(message);
  const status = prefix?.[1];
  try {
    const body: unknown = JSON.parse(message.slice(prefix?.[0].length ?? 0));
    if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
    const errorValue = (body as Record<string, unknown>).error ?? body;
    if (!errorValue || typeof errorValue !== 'object' || Array.isArray(errorValue)) return null;
    const error = errorValue as GruntRouteError;
    if (error?.retry) return error.retry.retryable === true ? { ...error, ...error.retry } : null;
    // Older daemons only identify pool exhaustion and quota structurally.
    if (error?.type || error?.code) {
      return error.type === 'pool_exhausted' || status === '429' && error.type === 'server_error' && error.code === 'quota'
        ? error : null;
    }
  } catch { /* The SDK can leave only the status and plain text. */ }
  // A message-only JSON object has lost the same metadata as plain text.
  return status === '429' || status === '504' ? { flattened: status } : null;
}

function activeToolDefinitions(pi: PiRuntime) {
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

async function waitForGruntRoute(baseUrl: string, signal: AbortSignal, query: RetryStatusQuery, flattened: string | undefined, minResumeAt: number) {
  while (!signal.aborted) {
    let status;
    try {
      const options: RequestInit = { redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) };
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
    }
    const now = Date.now();
    if (status?.ready === true && now >= minResumeAt) return true;
    const delay = status?.retryAt > now ? status.retryAt - now : status?.retryAfterMs;
    const recheck = delay > 0 ? Math.min(delay, ROUTE_RECHECK_MS) : ROUTE_RECHECK_MS;
    await sleepMs(Math.max(minResumeAt - now, status?.ready ? 0 : recheck), signal);
  }
  return false;
}

function utf8Head(bytes: Buffer, end: number) {
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString('utf8');
}

const PI_CARRYOVER_TYPE = 'grunt-session-carryover';
const PI_CARRYOVER_BYTES = 4096;

async function readSessionReport(path: string, cwd: string) {
  const file = await open(path, OPEN_READ_FLAGS);
  try {
    let header = true;
    let report = '';
    for await (const line of file.readLines()) {
      let entry: unknown;
      try { entry = JSON.parse(line) as unknown; } catch { /* Pi can leave a partial line after an interrupted write. */ }
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const record = entry as Record<string, unknown>;
      if (header) {
        if (record.type !== 'session' || typeof record.cwd !== 'string' || !record.cwd || resolve(record.cwd) !== cwd) return;
        header = false;
        continue;
      }
      const message = record.type === 'message' && record.message && typeof record.message === 'object' && !Array.isArray(record.message)
        ? record.message as Record<string, unknown> : undefined;
      if (message?.role !== 'assistant' || message.stopReason !== 'stop' || !Array.isArray(message.content)) continue;
      const text = (message.content as Array<{ type?: unknown; text?: unknown }>).filter((part): part is { type: 'text'; text: string } => part?.type === 'text' && typeof part.text === 'string')
        .map(part => part.text).join('\n').trim();
      if (text) report = text;
    }
    if (!header) return report;
  } finally {
    await file.close();
  }
}

async function carryOverPiReport(pi: PiRuntime, event: PiSessionStartEvent, ctx: PiSessionContext) {
  if (event.reason && event.reason !== 'startup' && event.reason !== 'new') return;
  const session = ctx?.sessionManager;
  const directory = session?.getSessionDir?.();
  if (!session || typeof pi.sendMessage !== 'function' || !directory || !ctx.cwd) return;
  if (session.getEntries?.()?.some((entry: RuntimeEntry) => entry.type === 'message' || entry.customType === PI_CARRYOVER_TYPE)) return;

  const currentFile = session.getSessionFile?.();
  const names = await readdir(directory).catch(() => []);
  const files = await Promise.all(names.filter(name => name.endsWith('.jsonl')).map(async name => {
    const path = join(directory, name);
    if (currentFile && resolve(path) === resolve(currentFile)) return;
    const info = await lstat(path).catch(() => undefined);
    if (info?.isFile()) return { path, modified: info.mtimeMs };
  }));
  const cwd = resolve(ctx.cwd);
  const orderedFiles = files.filter((file): file is { path: string; modified: number } => Boolean(file))
    .sort((a, b) => b.modified - a.modified || b.path.localeCompare(a.path));
  for (const { path } of orderedFiles) {
    const report = await readSessionReport(path, cwd).catch(() => undefined);
    // An empty report still means this is the most recent session for this cwd.
    if (report === undefined) continue;
    if (report) {
      const label = 'Previous Pi session — final assistant report\n\n';
      const suffix = '\n[Report clipped]';
      const bytes = Buffer.from(report);
      const remaining = PI_CARRYOVER_BYTES - Buffer.byteLength(label);
      const content = label + (bytes.length <= remaining ? report : utf8Head(bytes, remaining - Buffer.byteLength(suffix)) + suffix);
      pi.sendMessage({ customType: PI_CARRYOVER_TYPE, content, display: false });
    }
    break;
  }
}

interface PiAddonSettings {
  contextPruner?: boolean;
  receipts?: boolean;
  outlineHashline?: boolean;
  carryOver?: boolean;
  resumeSteer?: boolean;
  veritaserum?: boolean;
}

function readAddonSettings(): PiAddonSettings | undefined {
  for (const path of ['../../grunt-addons.json', './grunt-addons.json']) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Pi addon settings must be an object');
      const settings = parsed as Record<string, unknown>;
      for (const key of ['contextPruner', 'receipts', 'outlineHashline', 'carryOver', 'resumeSteer', 'veritaserum']) {
        if (settings[key] !== undefined && typeof settings[key] !== 'boolean') throw new Error(`Pi addon setting ${key} must be a boolean`);
      }
      return settings as PiAddonSettings;
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return undefined;
}

export default function gruntSessionExtension(pi: PiRuntime, nativePi?: RuntimeEntry) {
  const settings = readAddonSettings();
  const enabled = (name: string, setting: unknown) => process.env[name] === undefined ? setting !== false : process.env[name] !== '0';
  const contextPruner = enabled('GRUNT_PI_CONTEXT_PRUNER', settings?.contextPruner);
  const recordReceipts = enabled('GRUNT_PI_RECEIPTS', settings?.receipts);
  const outlineHashline = enabled('GRUNT_PI_OUTLINE_HASHLINE', settings?.outlineHashline);
  const carryOver = enabled('GRUNT_PI_CARRYOVER', settings?.carryOver);
  const resumeSteer = enabled('GRUNT_PI_RESUME_STEER', settings?.resumeSteer);
  const veritaserum = enabled('GRUNT_PI_VERITASERUM', settings?.veritaserum);
  let resumeBackoffMs = RESUME_BACKOFF_BASE_MS;
  let managedRead = false;
  let piContext: Promise<PiContextHooks | undefined> | undefined;
  const contextModule = () => piContextModulePromise ??= import(`${runtimeBase}__PI_CONTEXT_MODULE_FILE__${piContextModuleRetry}`)
    .then(module => module as PiContextCompanion).catch(error => {
    piContextModulePromise = undefined;
    piContextModuleRetry = `?retry=${randomUUID()}`;
    throw error;
  });
  const receiptModule = () => receiptModulePromise ??= import(`${runtimeBase}__PI_RECEIPTS_MODULE_FILE__${receiptModuleRetry}`)
    .then(module => module as PiReceiptsCompanion).catch(error => {
    receiptModulePromise = undefined;
    receiptModuleRetry = `?retry=${randomUUID()}`;
    throw error;
  });
  function loadPiContext() {
    if (contextPruner) return piContext ??= contextModule()
      .then(({ createPiContext }) => createPiContext())
      .catch(() => { piContext = undefined; return undefined; });
  }
  let receipts: Promise<{ state: PiReceiptState; gate: (...args: unknown[]) => Promise<string | undefined> } | undefined> | undefined;
  let compactedState: RuntimeEntry | undefined;
  function receiptHooks(ctx: PiSessionContext) {
    if (!recordReceipts || ctx?.model?.provider !== 'grunt' || !ctx.cwd) return;
    return receipts ??= receiptModule().then(module => ({
      state: new module.PiReceipts(ctx.sessionManager?.getBranch?.bind(ctx.sessionManager), () => ctx.sessionManager?.getSessionFile?.()),
      gate: module.evaluatePiCompletionGate
    })).catch(() => { receipts = undefined; return undefined; });
  }
  const hiddenTools = new Set();
  const syncGruntTools = (model: PiSessionContext['model']) => {
    if (typeof pi.registerTool !== 'function' || typeof pi.getActiveTools !== 'function' || typeof pi.setActiveTools !== 'function') return;
    const active = pi.getActiveTools();
    const isGrunt = model?.provider === 'grunt';
    if (!isGrunt) {
      const toHide = GRUNT_TOOLS.filter(name => active.includes(name));
      if (toHide.length) {
        for (const name of toHide) hiddenTools.add(name);
        pi.setActiveTools(active.filter((name: string) => !GRUNT_TOOLS.includes(name)));
      }
    } else if (hiddenTools.size) {
      const toRestore = GRUNT_TOOLS.filter(name => hiddenTools.has(name) && !active.includes(name));
      hiddenTools.clear();
      if (toRestore.length) {
        pi.setActiveTools([...active, ...toRestore]);
      }
    }
  };

  pi.on('session_start', (event, ctx) => {
    resumeBackoffMs = RESUME_BACKOFF_BASE_MS;
    piContext = undefined;
    receipts = undefined;
    compactedState = undefined;
    syncGruntTools(ctx?.model);
    if (carryOver && ctx?.model?.provider === 'grunt') return carryOverPiReport(pi, event, ctx);
  });

  pi.on('tool_call', async (event, ctx) => {
    resumeBackoffMs = RESUME_BACKOFF_BASE_MS;
    if (ctx?.model?.provider === 'grunt' && event.toolName === 'bash' && event.input.timeout === undefined) {
      event.input.timeout = 120;
    }
    const hooks = await receiptHooks(ctx);
    await hooks?.state.toolCall(event, ctx.cwd);
    if (ctx?.model?.provider === 'grunt' && event.toolName === 'read') {
      return (await loadPiContext())?.toolCall(event, ctx, managedRead);
    }
  });

  pi.on('tool_result', async (event, ctx) => {
    if (ctx?.model?.provider !== 'grunt') return;
    const [hooks, context] = await Promise.all([receiptHooks(ctx), loadPiContext()]);
    if (hooks) {
      const preview = context && event.toolName === 'bash'
        ? (reservedBytes: number) => context.toolResult(event, ctx, reservedBytes) : undefined;
      const receipt = await hooks.state.toolResult(event, ctx.cwd, (kind: string, data: RuntimeEntry) => pi.appendEntry?.(kind, data), preview,
        context?.toolOutputBudget?.(event));
      if (receipt) return receipt;
    }
    return context?.toolResult(event, ctx);
  });

  pi.on('message_end', async (event, ctx) => {
    if (ctx?.model?.provider === 'grunt' && event.message.role === 'assistant') {
      (await loadPiContext())?.messageEnd?.(event, ctx);
    }
  });

  pi.on('context', async (event, ctx) => {
    if (ctx?.model?.provider !== 'grunt') return;
    const messages = event.messages as RuntimeEntry[];
    const stateStart = messages.findLastIndex(message => message.role !== 'custom' || message.customType !== 'grunt_state') + 1;
    const state = compactedState ? [compactedState] : messages.slice(stateStart);
    // Refresh receipt state in the request only, before the user or the compaction summary.
    // Older sessions may still contain trailing receipt notes.
    const promptIndex = Math.max(0, messages.findLastIndex(message => message.role === 'user'));
    const withState = state.length ? [
      ...messages.slice(0, promptIndex), ...state, ...messages.slice(promptIndex, stateStart)
    ] : messages;
    const context = await loadPiContext();
    const projected = (await context?.context({ ...event, messages: withState }, ctx))?.messages ?? withState;

    // Pi sends custom messages as user messages. Move Grunt's context ahead of
    // the active tool chain or instruction after all note sources have run.
    const isNote = (message: RuntimeEntry) => message.role === 'custom' && typeof message.customType === 'string' && /^grunt(?:[-_]|$)/.test(message.customType);
    if (!context && !state.length && !messages.some(isNote)) return;
    const instruction = projected.findLastIndex((message: RuntimeEntry) => typeof message.role === 'string' && ['user', 'compactionSummary', 'branchSummary'].includes(message.role));
    const turnStart = Math.max(instruction, projected.findLastIndex((message: RuntimeEntry) => message.role === 'assistant' && message.stopReason === 'stop'));
    const toolChain = projected.findIndex((message: RuntimeEntry, index: number) => index > turnStart && message.role === 'assistant'
      && Array.isArray(message.content) && message.content.some((part: RuntimeEntry) => part.type === 'toolCall'));
    const anchor = toolChain >= 0 ? toolChain : instruction >= 0 ? instruction : projected.findIndex((message: RuntimeEntry) => !isNote(message));
    if (anchor < 0) return { messages: [] };
    const suffix = projected.slice(anchor);
    return { messages: [...projected.slice(0, anchor), ...suffix.filter(isNote), ...suffix.filter((message: RuntimeEntry) => !isNote(message))] };
  });

  pi.on('input', async (event, ctx) => {
    if (event.source === 'extension') return;
    const hooks = await receiptHooks(ctx);
    if (hooks) await hooks.state.beginPrompt(ctx.cwd);
  });

  async function stateMessage(hooks: { state: PiReceiptState }, cwd: string) {
    return { role: 'custom', customType: 'grunt_state', display: false, timestamp: Date.now(), content: await hooks.state.state(cwd) };
  }

  pi.on('before_agent_start', async (event, ctx) => {
    compactedState = undefined;
    const hooks = await receiptHooks(ctx);
    if (!hooks) return;
    if (!hooks.state.baseline) await hooks.state.beginPrompt(ctx.cwd);
    return { systemPrompt: event.systemPrompt + '\n\n' + await hooks.state.state(ctx.cwd) };
  });

  pi.on('session_before_compact', async (event, ctx) => {
    if (ctx?.model?.provider !== 'grunt') return;
    const context = await loadPiContext();
    if (context) {
      // Pi serializes these outbound copies into a summarization prompt.
      const { preparation } = event;
      preparation.messagesToSummarize = preparation.messagesToSummarize.map(message => context.withoutThinking(message));
      if (preparation.turnPrefixMessages) preparation.turnPrefixMessages = preparation.turnPrefixMessages.map(message => context.withoutThinking(message));
    }
    const hooks = await receiptHooks(ctx);
    if (hooks) event.preparation.messagesToSummarize.push(await stateMessage(hooks, ctx.cwd));
  });

  pi.on('session_before_tree', async (event, ctx) => {
    if (ctx?.model?.provider !== 'grunt' || !event.preparation.userWantsSummary) return;
    const context = await loadPiContext();
    if (!context) return;
    const entries = event.preparation.entriesToSummarize;
    for (const [index, entry] of entries.entries()) {
      if (entry.type !== 'message' || !entry.message) continue;
      const message = context.withoutThinking(entry.message);
      if (message !== entry.message) entries[index] = { ...entry, message };
    }
  });

  pi.on('session_compact', async (_event, ctx) => {
    const hooks = await receiptHooks(ctx);
    if (hooks) compactedState = await stateMessage(hooks, ctx.cwd);
  });

  pi.on('before_provider_headers', (event, ctx) => {
    if (ctx.model?.provider !== 'grunt') return;
    const sessionId = ctx.sessionManager?.getSessionId?.();
    if (typeof sessionId === 'string' && sessionId.trim()) {
      event.headers['X-Grunt-Session-Id'] = sessionId.trim();
    }
  });

  pi.on('agent_end', async (event, ctx) => {
    const last = event.messages.at(-1);
    const error = last?.role === 'assistant' && last.provider === 'grunt' && last.stopReason === 'error'
      ? gruntRouteError(last.errorMessage) : null;
    if (!error) {
      resumeBackoffMs = RESUME_BACKOFF_BASE_MS;
      const sessionId = ctx.sessionManager?.getSessionId?.();
      if (!sessionId || !ctx.cwd) return;
        if (last?.role === 'assistant' && last.stopReason !== 'error' && last.stopReason !== 'aborted') {
          const hooks = await receiptHooks(ctx);
          if (hooks) {
            const text = typeof last.content === 'string' ? last.content :
              last.content?.filter((part: RuntimeEntry) => part.type === 'text').map((part: RuntimeEntry) => part.text).join('\n');
            const feedback = await hooks.gate(hooks.state, ctx.cwd, text);
            if (feedback) {
              pi.sendUserMessage?.(feedback, { deliverAs: 'steer' });
              return;
            }
          }
        }
        if (veritaserum) {
          let auditResult: { blocked?: boolean; revisionMessage?: string } | undefined;
          try {
            const { auditPiTurn } = await import(runtimeBase + '__PI_AUDIT_MODULE_FILE__') as PiAuditCompanion;
            auditResult = await auditPiTurn({ cwd: ctx.cwd, sessionId, messages: event.messages, blocking: true });
          } catch { /* An unavailable audit must let the turn end. */ }
          if (auditResult?.blocked && auditResult.revisionMessage) pi.sendUserMessage?.(auditResult.revisionMessage, { deliverAs: 'steer' });
        }
      return;
    }
    if (!resumeSteer) return;
    const baseUrl = resolveGruntBaseUrl(ctx);
    const signal = ctx.signal;
    if (!baseUrl || !signal || typeof pi.sendUserMessage !== 'function') return;
    const minResumeAt = Date.now() + resumeBackoffMs;
    const tools = activeToolDefinitions(pi);
    const bounds = estimatePromptBounds(event.messages, tools);
    const contextTokens = typeof ctx?.getContextUsage === 'function' ? ctx.getContextUsage()?.tokens : undefined;
    const minPromptTokens = typeof contextTokens === 'number' && Number.isFinite(contextTokens) && contextTokens > 0
      ? contextTokens : bounds.minTokens;
    const reportedBytes = typeof error.request_bytes === 'number' && Number.isFinite(error.request_bytes) && error.request_bytes > 0
      ? error.request_bytes : 0;
    // Keep the run active until the follow-up is queued, and require a fresh
    // eligible route observation after the backoff floor elapses before nudging.
    const sessionId = ctx.sessionManager?.getSessionId?.();
    const query: RetryStatusQuery = {
      ...(sessionId ? { sessionId } : {}),
      refusedRoutes: error.request_refused_routes ?? [], minPromptTokens,
      minPromptBytes: bounds.minBytes, requestBytes: reportedBytes,
      toolsRequired: typeof pi.getAllTools !== 'function' || tools.length > 0
    };
    if (!await waitForGruntRoute(baseUrl, signal, query, error.flattened, minResumeAt)
      || signal.aborted || resolveGruntBaseUrl(ctx) !== baseUrl || ctx.hasPendingMessages?.()) return;
    resumeBackoffMs = Math.min(resumeBackoffMs * 3, RESUME_BACKOFF_MAX_MS);
    // Deliver the follow-up before the next request, including when Pi retries
    // the failed request automatically based on the provider's error text.
    pi.sendUserMessage('Providers are back. Continue where you left off.', { deliverAs: 'steer' });
  });

  if (typeof pi.registerTool !== 'function') return;

  pi.on('model_select', (event) => syncGruntTools(event?.model));

  pi.registerTool({
    name: 'look',
    label: 'Look',
    description: 'Inspect a local screenshot or image with a vision model and return a text answer. Use this to check screenshots of your own work with one specific question (for example, "are the units drawn on the road?" or "does the HUD overlap the minimap?").',
    promptSnippet: 'Inspect a screenshot of your own work with one specific question',
    parameters: {
      type: 'object',
      properties: {
        image_path: {
          type: 'string',
          description: 'Path to the local PNG, JPEG, WEBP, or GIF image file (absolute or relative to the working directory).'
        },
        question: {
          type: 'string',
          description: 'One specific question to answer about the image.'
        }
      },
      required: ['image_path', 'question']
    },
    async execute(_toolCallId: string, params: RuntimeEntry, signal: AbortSignal, _onUpdate: (update: RuntimeEntry) => void, ctx: PiSessionContext) {
      const imagePath = typeof params?.image_path === 'string' ? params.image_path.trim() : '';
      const question = typeof params?.question === 'string' ? params.question.trim() : '';
      if (!imagePath) return textResult('Provide an image_path to inspect.');
      if (!question) return textResult('Provide a specific question to answer about the image.');

      const baseUrl = resolveGruntBaseUrl(ctx);
      if (!baseUrl) return textResult(NO_VISION_MESSAGE);

      let fullPath: string;
      let file;
      let bytes;
      try {
        fullPath = resolveExistingPiPath(imagePath, ctx?.cwd || process.cwd(), { literalFirst: true });
        file = await open(fullPath, OPEN_READ_FLAGS);
        const info = await file.stat();
        if (!info.isFile()) return textResult('Cannot inspect ' + imagePath + ': path is not a file.');
        if (info.size === 0) return textResult('Cannot inspect ' + imagePath + ': image file is empty.');
        if (info.size > MAX_IMAGE_BYTES) return textResult('Cannot inspect ' + imagePath + ': image exceeds the 16 MiB limit.');
        bytes = await readBoundedFile(file, MAX_IMAGE_BYTES, signal);
        if (bytes === null) return textResult('Cannot inspect ' + imagePath + ': image exceeds the 16 MiB limit.');
        if (bytes.length === 0) return textResult('Cannot inspect ' + imagePath + ': image file is empty.');
      } catch (error) {
        if (signal?.aborted) throw error;
        const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
        if (code === 'ENOENT') return textResult('Cannot inspect ' + imagePath + ': file not found.');
        return textResult('Cannot inspect ' + imagePath + ': file could not be read.');
      } finally {
        await file?.close().catch(() => {});
      }

      const mime = detectPiImageMime(bytes, { broadFormats: true });
      if (!mime) return textResult('Cannot inspect ' + imagePath + ': unsupported image format (expected PNG, JPEG, WEBP, or GIF).');

      let response;
      try {
        response = await fetch(baseUrl + '/chat/completions', {
          method: 'POST',
          redirect: 'error',
          signal,
          headers: {
            'Content-Type': 'application/json',
            'X-Grunt-Require-Image': '1',
            'X-Grunt-Caller': 'pi'
          },
          body: JSON.stringify({
            model: 'grunt',
            stream: false,
            messages: [
              {
                role: 'user',
                content: [
                  { type: 'text', text: question },
                  { type: 'image_url', image_url: { url: 'data:' + mime + ';base64,' + bytes.toString('base64') } }
                ]
              }
            ]
          })
        });
      } catch (error) {
        if (signal?.aborted) throw error;
        return textResult(NO_VISION_MESSAGE);
      }

      if (!response.ok) return textResult(NO_VISION_MESSAGE);

      let payload;
      try {
        payload = await response.json();
      } catch {
        return textResult(NO_VISION_MESSAGE);
      }

      const content = payload?.choices?.[0]?.message?.content;
      const answer = typeof content === 'string'
        ? content.trim()
        : Array.isArray(content)
          ? content.filter(part => part && part.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n').trim()
          : '';
      return textResult(answer || NO_VISION_MESSAGE);
    }
  });

  pi.registerTool({
    name: 'web_search',
    label: 'Web Search',
    description: 'Search the public web and return matching titles, URLs, and snippets. Use this to look up repositories, documentation, errors, or current web pages.',
    promptSnippet: 'Search the public web for titles, URLs, and snippets',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Search query string.'
        },
        max_results: {
          type: 'integer',
          minimum: 1,
          maximum: 10,
          description: 'Maximum number of results to return (1-10, default 5).'
        }
      },
      required: ['query']
    },
    async execute(_toolCallId: string, params: RuntimeEntry, signal: AbortSignal, _onUpdate: (update: RuntimeEntry) => void, ctx: PiSessionContext) {
      const query = typeof params?.query === 'string' ? params.query.trim() : '';
      if (!query) return textResult('Provide a search query.');
      if (ctx?.model?.provider !== 'grunt') return textResult(WEB_SEARCH_UNAVAILABLE);

      const numResults = clampInt(params?.max_results, DEFAULT_SEARCH_RESULTS, 1, 10);
      let exaCleanEmpty = false;
      let firecrawlCleanEmpty = false;

      const exa = await callMcpTool(EXA_MCP_URL, 'web_search_exa', {
        query,
        objective: 'Find relevant web results for: ' + query,
        numResults
      }, signal);
      if (exa?.ok) {
        const parsed = parseExaSearchResults(exa.text, numResults);
        if (parsed.length) return textResult(formatSearchResults(parsed));
        if (/\bno\b[^\n]*\bresults?\b/i.test(exa.text)) exaCleanEmpty = true;
      }

      const firecrawl = await callMcpTool(FIRECRAWL_MCP_URL, 'firecrawl_search', {
        query,
        limit: numResults,
        objective: 'Find relevant public web pages.'
      }, signal);
      if (firecrawl?.ok) {
        const parsed = parseFirecrawlSearchResults(firecrawl.text, numResults);
        if (parsed?.results.length) return textResult(formatSearchResults(parsed.results));
        if (parsed?.empty) firecrawlCleanEmpty = true;
      }

      return textResult(exaCleanEmpty && firecrawlCleanEmpty ? 'No search results found.' : WEB_SEARCH_UNAVAILABLE);
    }
  });

  pi.registerTool({
    name: 'web_fetch',
    label: 'Web Fetch',
    description: 'Fetch a public http:// or https:// web page and return readable text or markdown. Use this after web_search when a snippet is not enough or curl returns raw HTML/JS.',
    promptSnippet: 'Fetch readable text from a public web page URL',
    parameters: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'Public http:// or https:// URL to fetch.'
        },
        max_chars: {
          type: 'integer',
          minimum: 500,
          maximum: 12000,
          description: 'Maximum characters to return (500-12000, default 6000).'
        }
      },
      required: ['url']
    },
    async execute(_toolCallId: string, params: RuntimeEntry, signal: AbortSignal, _onUpdate: (update: RuntimeEntry) => void, ctx: PiSessionContext) {
      const rawUrl = typeof params?.url === 'string' ? params.url.trim() : '';
      if (!rawUrl) return textResult('Provide a public http:// or https:// URL to fetch.');
      const url = parsePublicHttpUrl(rawUrl);
      if (!url) return textResult('Cannot fetch URL: only public http:// and https:// URLs without credentials are allowed.');
      if (ctx?.model?.provider !== 'grunt') return textResult(WEB_FETCH_UNAVAILABLE);

      const maxChars = clampInt(params?.max_chars, DEFAULT_FETCH_CHARS, 500, 12000);

      const exa = await callMcpTool(EXA_MCP_URL, 'web_fetch_exa', {
        urls: [url.href],
        maxCharacters: maxChars
      }, signal);
      if (exa?.ok && exa.text.trim()) {
        return textResult(truncatePageText(exa.text, maxChars));
      }

      const firecrawl = await callMcpTool(FIRECRAWL_MCP_URL, 'firecrawl_scrape', {
        url: url.href,
        formats: ['markdown'],
        onlyMainContent: true,
        objective: 'Read the main text content of the web page.'
      }, signal);
      if (firecrawl?.ok) {
        const pageText = extractFirecrawlScrapeText(firecrawl.text);
        if (pageText) return textResult(truncatePageText(pageText, maxChars));
      }

      return textResult(WEB_FETCH_UNAVAILABLE);
    }
  });

  if (!outlineHashline) return;
  return import(runtimeBase + '__PI_TOOLS_MODULE_FILE__').then(mod => mod as PiToolsCompanion)
    .then(mod => {
      if (typeof mod?.registerGruntPiTools !== 'function') return;
      mod.registerGruntPiTools(pi, {
        nativePi,
        captureReadSource: async (...args: unknown[]) => (await loadPiContext())?.captureReadSource?.(...args)
      });
      managedRead = true;
    })
    .catch(() => {});
}
