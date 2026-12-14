// Managed by Grunt: sends the active Pi session ID to the local Grunt provider for cross-turn route pinning and registers Grunt tools (look, web_search, web_fetch).
import { constants, readFileSync, writeFileSync } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { isIP } from 'node:net';
import { join, resolve } from 'node:path';

const runtimeBase = './';
// The installer closes registration by removing the empty reader directory.
// A startup that lost that race must load the new script before wiring hooks.
function registerRuntime() {
  if (runtimeBase === './') return true;
  try {
    writeFileSync(new URL(runtimeBase + '.readers/.grunt-session-' + process.pid, import.meta.url),
      '// Managed by Grunt: active Pi session', { mode: 0o600, flag: 'wx' });
    return true;
  } catch (error) {
    return error.code !== 'ENOENT';
  }
}
const registeredRuntime = registerRuntime();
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
const RESUME_BACKOFF_BASE_MS = 5000;
const RESUME_BACKOFF_MAX_MS = 45000;
const ROUTE_RECHECK_MS = 30000;

function sleepMs(ms, signal) {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function textResult(text) {
  return { content: [{ type: 'text', text }] };
}

function clampInt(value, fallback, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function normalizeSnippet(text, maxChars = MAX_SNIPPET_CHARS) {
  if (typeof text !== 'string') return '';
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  if (cleaned.length <= maxChars) return cleaned;
  return cleaned.slice(0, maxChars - 3).trimEnd() + '...';
}

function truncatePageText(text, maxChars) {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  const suffix = '\n...[truncated]';
  return trimmed.slice(0, Math.max(0, maxChars - suffix.length)).trimEnd() + suffix;
}

function isPrivateIpv4(a, b, c) {
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  return false;
}

function expandIpv6(host) {
  let addr = host.toLowerCase();
  if (addr.includes('%')) return null;
  const lastColon = addr.lastIndexOf(':');
  if (lastColon !== -1 && addr.slice(lastColon + 1).includes('.')) {
    const parts = addr.slice(lastColon + 1).split('.').map(Number);
    if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    const hi = ((parts[0] << 8) | parts[1]).toString(16);
    const lo = ((parts[2] << 8) | parts[3]).toString(16);
    addr = addr.slice(0, lastColon + 1) + hi + ':' + lo;
  }
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...left, ...Array(missing).fill('0'), ...right];
  if (groups.length !== 8) return null;
  const nums = groups.map(g => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : -1));
  return nums.some(n => n < 0) ? null : nums;
}

function isPrivateIpv6(host) {
  const g = expandIpv6(host);
  if (!g) return true;
  const allZeroFirst5 = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
  const allZeroFirst6 = allZeroFirst5 && g[5] === 0;
  if (allZeroFirst6 || (allZeroFirst5 && g[5] === 0xffff)) return true;
  if ((g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) || g[0] === 0x2002) return true;
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true;
  if ((g[0] & 0xfe00) === 0xfc00) return true;
  if ((g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xffc0) === 0xfec0) return true;
  if ((g[0] & 0xff00) === 0xff00) return true;
  return false;
}

function parsePublicHttpUrl(rawUrl) {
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
  const ipKind = isIP(rawHost);
  if (ipKind === 4) {
    const [a, b, c] = rawHost.split('.').map(Number);
    if (isPrivateIpv4(a, b, c)) return null;
    return url;
  }
  if (ipKind === 6) {
    if (isPrivateIpv6(rawHost)) return null;
    return url;
  }
  const host = rawHost.toLowerCase();
  if (!host || !host.includes('.')) return null;
  if (host === 'localhost' || host.endsWith('.localhost')
    || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.home.arpa')) {
    return null;
  }
  return url;
}

async function readBoundedResponseText(response, maxBytes, signal) {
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

function parseMcpPayload(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('{')) {
    try {
      return JSON.parse(trimmed);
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
      const parsed = JSON.parse(joined);
      if (parsed && typeof parsed === 'object' && ('result' in parsed || 'error' in parsed)) {
        selected = parsed;
      }
    } catch {
      return null;
    }
  }
  return selected;
}

async function callMcpTool(endpoint, name, args, signal) {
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
  const parts = result.content
    .filter(part => part && part.type === 'text' && typeof part.text === 'string')
    .map(part => part.text);
  if (!parts.length) return null;
  return { ok: true, text: parts.join('\n') };
}

function parseExaSearchResults(text, limit) {
  const normalized = text.replace(/\r\n/g, '\n');
  const headerRe = /^Title:[ \t]*([^\n]+)\nURL:[ \t]*(https?:\/\/[^\s]+)/gm;
  const matches = [];
  let match;
  while ((match = headerRe.exec(normalized)) !== null) {
    matches.push({ index: match.index, end: match.index + match[0].length, title: match[1].trim(), url: match[2].trim() });
  }
  const results = [];
  for (let i = 0; i < matches.length && results.length < limit; i += 1) {
    const entry = matches[i];
    const nextStart = i + 1 < matches.length ? matches[i + 1].index : normalized.length;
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

function parseFirecrawlSearchResults(text, limit) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || parsed.success === false) return null;
  const items = Array.isArray(parsed.data?.web)
    ? parsed.data.web
    : Array.isArray(parsed.web)
      ? parsed.web
      : Array.isArray(parsed.data)
        ? parsed.data
        : null;
  if (!items) return null;
  const results = [];
  for (const item of items) {
    if (results.length >= limit) break;
    if (!item || typeof item !== 'object') continue;
    const url = typeof item.url === 'string' ? item.url.trim() : '';
    if (!/^https?:\/\//i.test(url)) continue;
    const title = typeof item.title === 'string' && item.title.trim() ? item.title.trim() : url;
    const rawSnippet = typeof item.description === 'string' && item.description.trim()
      ? item.description
      : typeof item.snippet === 'string' && item.snippet.trim()
        ? item.snippet
        : typeof item.markdown === 'string'
          ? item.markdown
          : '';
    results.push({ title, url, snippet: normalizeSnippet(rawSnippet) });
  }
  return { results, empty: items.length === 0 };
}

function formatSearchResults(results) {
  return results.map((item, idx) => {
    const lines = [(idx + 1) + '. ' + item.title, '   ' + item.url];
    if (item.snippet) lines.push('   ' + item.snippet);
    return lines.join('\n');
  }).join('\n\n');
}

function extractFirecrawlScrapeText(text) {
  const trimmed = text.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('{')) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return '';
    }
    if (!parsed || typeof parsed !== 'object' || parsed.success === false) return '';
    const content = parsed.markdown ?? parsed.data?.markdown ?? parsed.content ?? parsed.data?.content ?? '';
    return typeof content === 'string' ? content.trim() : '';
  }
  return trimmed;
}

async function readBoundedFile(file, maxBytes, signal) {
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

function detectImageMime(bytes) {
  if (bytes.length >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (bytes.length >= 6) {
    const header = bytes.subarray(0, 6).toString('ascii');
    if (header === 'GIF87a' || header === 'GIF89a') return 'image/gif';
  }
  if (bytes.length >= 12
    && bytes.subarray(0, 4).toString('ascii') === 'RIFF'
    && bytes.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp';
  }
  return null;
}

function resolveGruntBaseUrl(ctx) {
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

function gruntRouteError(message) {
  if (typeof message !== 'string') return null;
  // SDK retry wrappers can prepend a delay before the HTTP status.
  const prefix = /^(?:.*?\)\. )?(402|429|504)(?:: *| +)/.exec(message);
  const status = prefix?.[1];
  try {
    const body = JSON.parse(message.slice(prefix?.[0].length ?? 0));
    const error = body?.error ?? body;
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

function activeToolDefinitions(pi) {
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

function estimatePromptBounds(messages, tools = []) {
  let chars = 0;
  let bytes = 0;
  const addText = (value) => {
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
async function legacyRetryStatus(baseUrl, options, query) {
  const response = await fetch(baseUrl + '/status', options);
  if (!response.ok) { await response.body?.cancel(); return; }
  const { sources } = await response.json();
  let retryAt = Infinity;
  const ready = sources.some(source => {
    if (query.refusedRoutes.includes(source.id)
      || (source.admission?.score !== undefined ? source.admission.score <= 0 : source.admission?.grade === 'experimental')
      || source.maxInputTokens < query.minPromptTokens || source.maxRequestBytes < query.minPromptBytes) return false;
    for (const time of [source.retryAt, source.toolRetryAt]) {
      if (time > Date.now()) retryAt = Math.min(retryAt, time);
    }
    return source.toolRoutable ?? (source.routable && source.supportsFunctionTools !== false && source.acceptsPrivateContext !== false);
  });
  return { ready, retryAt };
}

async function waitForGruntRoute(baseUrl, signal, query, flattened, minResumeAt) {
  while (!signal.aborted) {
    let status;
    try {
      const options = { redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) };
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
      query.minPromptBytes = Math.max(query.minPromptBytes, failure?.request_bytes ?? 0);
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

function utf8Head(bytes, end) {
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString('utf8');
}

const PI_CARRYOVER_TYPE = 'grunt-session-carryover';
const PI_CARRYOVER_BYTES = 4096;

async function readSessionReport(path, cwd) {
  const file = await open(path, OPEN_READ_FLAGS);
  try {
    let header = true;
    let report = '';
    for await (const line of file.readLines()) {
      let entry;
      try { entry = JSON.parse(line); } catch { /* Pi can leave a partial line after an interrupted write. */ }
      if (header) {
        if (entry?.type !== 'session' || typeof entry.cwd !== 'string' || !entry.cwd || resolve(entry.cwd) !== cwd) return;
        header = false;
        continue;
      }
      const message = entry?.type === 'message' ? entry.message : undefined;
      if (message?.role !== 'assistant' || message.stopReason !== 'stop' || !Array.isArray(message.content)) continue;
      const text = message.content.filter(part => part?.type === 'text' && typeof part.text === 'string')
        .map(part => part.text).join('\n').trim();
      if (text) report = text;
    }
    if (!header) return report;
  } finally {
    await file.close();
  }
}

async function carryOverPiReport(pi, event, ctx) {
  if (event.reason && event.reason !== 'startup' && event.reason !== 'new') return;
  const session = ctx?.sessionManager;
  const directory = session?.getSessionDir?.();
  if (typeof pi.sendMessage !== 'function' || !directory || !ctx.cwd) return;
  if (session.getEntries?.().some(entry => entry.type === 'message' || entry.customType === PI_CARRYOVER_TYPE)) return;

  const currentFile = session.getSessionFile?.();
  const names = await readdir(directory).catch(() => []);
  const files = await Promise.all(names.filter(name => name.endsWith('.jsonl')).map(async name => {
    const path = join(directory, name);
    if (currentFile && resolve(path) === resolve(currentFile)) return;
    const info = await lstat(path).catch(() => undefined);
    if (info?.isFile()) return { path, modified: info.mtimeMs };
  }));
  const cwd = resolve(ctx.cwd);
  for (const { path } of files.filter(Boolean).sort((a, b) => b.modified - a.modified || b.path.localeCompare(a.path))) {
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

function readAddonSettings() {
  try {
    // Pi room homes copy the extensions directory from the operator's profile.
    return JSON.parse(readFileSync(new URL('./grunt-addons.json', import.meta.url), 'utf8'));
  } catch {
    return undefined;
  }
}

export default function gruntSessionExtension(pi) {
  if (!registeredRuntime) {
    const active = new URL('./grunt-session.js', import.meta.url);
    const script = readFileSync(active, 'utf8');
    if (script.startsWith('// Managed by Grunt:') && !script.includes("const runtimeBase = '" + runtimeBase + "';")) {
      active.searchParams.set('reload', String(Date.now()));
      return import(active.href).then(module => module.default(pi));
    }
  }
  const settings = readAddonSettings();
  const enabled = (name, setting) => process.env[name] === undefined ? setting !== false : process.env[name] !== '0';
  const contextPruner = enabled('GRUNT_PI_CONTEXT_PRUNER', settings?.contextPruner);
  const recordReceipts = enabled('GRUNT_PI_RECEIPTS', settings?.receipts);
  const outlineHashline = enabled('GRUNT_PI_OUTLINE_HASHLINE', settings?.outlineHashline);
  const carryOver = enabled('GRUNT_PI_CARRYOVER', settings?.carryOver);
  const resumeSteer = enabled('GRUNT_PI_RESUME_STEER', settings?.resumeSteer);
  const veritaserum = enabled('GRUNT_PI_VERITASERUM', settings?.veritaserum);
  let resumeBackoffMs = RESUME_BACKOFF_BASE_MS;
  let managedRead = false;
  let piContext;
  function loadPiContext() {
    if (contextPruner) return piContext ??= import(runtimeBase + 'grunt-pi-context.mjs')
      .then(({ createPiContext }) => createPiContext())
      .catch(() => undefined);
  }
  let receipts;
  let compactedState;
  function receiptHooks(ctx) {
    if (!recordReceipts || ctx?.model?.provider !== 'grunt' || !ctx.cwd) return;
    return receipts ??= import(runtimeBase + 'grunt-pi-receipts.mjs').then(module => ({
      state: new module.PiReceipts(ctx.sessionManager?.getBranch?.bind(ctx.sessionManager), () => ctx.sessionManager?.getSessionFile?.()),
      gate: module.evaluatePiCompletionGate
    })).catch(() => undefined);
  }
  const hiddenTools = new Set();
  const syncGruntTools = (model) => {
    if (typeof pi.registerTool !== 'function' || typeof pi.getActiveTools !== 'function' || typeof pi.setActiveTools !== 'function') return;
    const active = pi.getActiveTools();
    const isGrunt = model?.provider === 'grunt';
    if (!isGrunt) {
      const toHide = GRUNT_TOOLS.filter(name => active.includes(name));
      if (toHide.length) {
        for (const name of toHide) hiddenTools.add(name);
        pi.setActiveTools(active.filter(name => !GRUNT_TOOLS.includes(name)));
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
    if (carryOver) return carryOverPiReport(pi, event, ctx);
  });

  pi.on('tool_call', async (event, ctx) => {
    resumeBackoffMs = RESUME_BACKOFF_BASE_MS;
    if (event.toolName === 'bash' && event.input.timeout === undefined) {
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
        ? reservedBytes => context.toolResult(event, ctx, reservedBytes) : undefined;
      const receipt = await hooks.state.toolResult(event, ctx.cwd, (kind, data) => pi.appendEntry?.(kind, data), preview,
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
    const { messages } = event;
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
    const isNote = message => message.role === 'custom' && /^grunt(?:[-_]|$)/.test(message.customType);
    if (!context && !state.length && !messages.some(isNote)) return;
    const instruction = projected.findLastIndex(message => ['user', 'compactionSummary', 'branchSummary'].includes(message.role));
    const turnStart = Math.max(instruction, projected.findLastIndex(message => message.role === 'assistant' && message.stopReason === 'stop'));
    const toolChain = projected.findIndex((message, index) => index > turnStart && message.role === 'assistant'
      && Array.isArray(message.content) && message.content.some(part => part.type === 'toolCall'));
    const anchor = toolChain >= 0 ? toolChain : instruction >= 0 ? instruction : projected.findIndex(message => !isNote(message));
    if (anchor < 0) return { messages: [] };
    const suffix = projected.slice(anchor);
    return { messages: [...projected.slice(0, anchor), ...suffix.filter(isNote), ...suffix.filter(message => !isNote(message))] };
  });

  pi.on('input', async (event, ctx) => {
    if (event.source === 'extension') return;
    const hooks = await receiptHooks(ctx);
    if (hooks) await hooks.state.beginPrompt(ctx.cwd);
  });

  async function stateMessage(hooks, cwd) {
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
      preparation.messagesToSummarize = preparation.messagesToSummarize.map(context.withoutThinking);
      if (preparation.turnPrefixMessages) preparation.turnPrefixMessages = preparation.turnPrefixMessages.map(context.withoutThinking);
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
      if (entry.type !== 'message') continue;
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
      try {
        const sessionId = ctx.sessionManager?.getSessionId?.();
        if (!sessionId || !ctx.cwd) return;
        if (last?.role === 'assistant' && last.stopReason !== 'error' && last.stopReason !== 'aborted') {
          const hooks = await receiptHooks(ctx);
          if (hooks) {
            const text = typeof last.content === 'string' ? last.content :
              last.content?.filter(part => part.type === 'text').map(part => part.text).join('\n');
            const feedback = await hooks.gate(hooks.state, ctx.cwd, text).catch(() => undefined);
            if (feedback) {
              pi.sendUserMessage(feedback, { deliverAs: 'steer' });
              return;
            }
          }
        }
        if (veritaserum) {
          const { auditPiTurn } = await import(runtimeBase + 'grunt-pi-audit.mjs');
          const { blocked, revisionMessage } = await auditPiTurn({ cwd: ctx.cwd, sessionId, messages: event.messages, blocking: true });
          if (blocked && revisionMessage) pi.sendUserMessage(revisionMessage, { deliverAs: 'steer' });
        }
      } catch { /* An unavailable audit must let the turn end. */ }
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
    const minPromptBytes = Math.max(bounds.minBytes, reportedBytes);
    // Keep the run active until the follow-up is queued, and require a fresh
    // eligible route observation after the backoff floor elapses before nudging.
    const query = {
      sessionId: ctx.sessionManager?.getSessionId?.(),
      refusedRoutes: error.request_refused_routes ?? [], minPromptTokens, minPromptBytes,
      toolsRequired: typeof pi.getAllTools !== 'function' || tools.length > 0
    };
    if (!await waitForGruntRoute(baseUrl, signal, query, error.flattened, minResumeAt)
      || signal.aborted || resolveGruntBaseUrl(ctx) !== baseUrl || ctx.hasPendingMessages()) return;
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
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const imagePath = typeof params?.image_path === 'string' ? params.image_path.trim() : '';
      const question = typeof params?.question === 'string' ? params.question.trim() : '';
      if (!imagePath) return textResult('Provide an image_path to inspect.');
      if (!question) return textResult('Provide a specific question to answer about the image.');

      const baseUrl = resolveGruntBaseUrl(ctx);
      if (!baseUrl) return textResult(NO_VISION_MESSAGE);

      const fullPath = resolve(ctx?.cwd || process.cwd(), imagePath);
      let file;
      let bytes;
      try {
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
        const code = error && typeof error === 'object' ? error.code : undefined;
        if (code === 'ENOENT') return textResult('Cannot inspect ' + imagePath + ': file not found.');
        return textResult('Cannot inspect ' + imagePath + ': file could not be read.');
      } finally {
        await file?.close().catch(() => {});
      }

      const mime = detectImageMime(bytes);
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
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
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
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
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
  return Promise.all([
    import(runtimeBase + 'grunt-pi-tools.mjs'),
    import('@earendil-works/pi-coding-agent').catch(() => undefined)
  ])
    .then(([mod, nativePi]) => {
      if (typeof mod?.registerGruntPiTools !== 'function') return;
      mod.registerGruntPiTools(pi, {
        nativePi,
        captureReadSource: async (...args) => (await loadPiContext())?.captureReadSource?.(...args)
      });
      managedRead = true;
    })
    .catch(() => {});
}
