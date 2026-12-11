import { admittedModels, publishedRegistry } from '../registry.js';
import { readEffectiveRegistry } from './registry.js';
import { configRoot } from '../brand.js';
import { spawn } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { constants } from 'node:fs';
import { access, copyFile, lstat, mkdir, mkdtemp, open, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { applyEdits, modify, parse } from 'jsonc-parser';
import { SIGNUP_CONSENTS, signupMcp } from './signup-mcp.js';
import type { SignupAgent } from './signup-mcp.js';
import { SetupRefusal, setupFailureReason, signupOperatorUnavailable } from './setup-failure.js';
import { NO_TOOL_SOURCE, SourceError } from './source-contract.js';
import { missingBinaryMessage } from './dependency-hints.js';
import { bundlePiReceipts, PI_RECEIPTS_MODULE_FILE } from './pi-receipts-bundle.js';
import { bundlePiAudit, PI_AUDIT_MODULE_FILE } from './pi-audit-bundle.js';
import { bundlePiContext, PI_CONTEXT_MODULE_FILE } from './pi-context-bundle.js';
import {
  buildPiGrammarsLicenseNotice,
  bundlePiTools,
  PI_GRAMMAR_SPECS,
  PI_GRAMMARS_DIR,
  PI_GRAMMARS_LICENSE_FILE,
  PI_TOOLS_MODULE_FILE,
  resolvePiGrammarSource
} from './pi-tools-bundle.js';

// Writes a whole config file only when its text changes, after copying the old
// file aside. Repeated setup runs therefore leave files and backups untouched.
export async function writeConfig(path: string, text: string, mode = 0o600) {
  let old: string | undefined;
  try { old = await readFile(path, 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  if (old === text) return { changed: false } as const;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  let backup: string | undefined;
  if (old !== undefined) {
    backup = `${path}.grunt-backup-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    await copyFile(path, backup, constants.COPYFILE_EXCL);
  }
  const temporary = `${path}.${process.pid}.tmp`;
  try { await writeFile(temporary, text, { mode, flag: 'wx' }); await rename(temporary, path); }
  finally { await rm(temporary, { force: true }); }
  return { changed: true, backup } as const;
}
type Change = Awaited<ReturnType<typeof writeConfig>>;
const objectOrEmpty = (value: unknown, what: string) => {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Invalid ${what}`);
  return value as Record<string, unknown>;
};
async function readJson(path: string, what: string) {
  try { return objectOrEmpty(JSON.parse(await readFile(path, 'utf8')), what); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new Error(`Cannot read ${what}; repair it before retrying setup. Run: npx usegrunt setup`, { cause: error });
  }
}

export const PI_WORKING_CONTEXT_TOKENS = 262144;
export const PI_MIN_WORKING_CONTEXT_TOKENS = 32768;
export const PI_COMPACTION_MODEL_OVERRIDE = { reserveTokens: 65536, keepRecentTokens: 28672 } as const;
const PI_MEDIUM_CONTEXT_COMPACTION_OVERRIDE = { reserveTokens: 32768, keepRecentTokens: 28672 } as const;
const PI_SMALL_CONTEXT_COMPACTION_OVERRIDE = { reserveTokens: 16384, keepRecentTokens: 14336 } as const;
export const PI_DEFAULT_RETRY_SETTINGS = { enabled: false, maxRetries: 0, provider: { maxRetries: 0 } } as const;
const LEGACY_PI_WORKING_CONTEXT_TOKENS = [36864, 65536, 128000, 131072] as const;
// Coding-sized output budget so multi-turn Pi sessions keep headroom instead of
// hitting context_length_exceeded from reserving 65536 output tokens.
export const PI_MAX_OUTPUT_TOKENS = 12288;
const LEGACY_PI_MAX_OUTPUT_TOKENS = [4096, 8192, 16384, 65536] as const;
const PI_MODEL_INPUT = ['text'] as const;
export const PI_MODEL_COMPAT = { sendSessionAffinityHeaders: true, sessionAffinityFormat: 'openrouter', supportsDeveloperRole: false } as const;
export const PI_SESSION_EXTENSION_FILE = 'grunt-session.js';
export const PI_SESSION_EXTENSION_MAX_BYTES = 64 * 1024;
export const PI_SESSION_EXTENSION_SOURCE = `// Managed by Grunt: sends the active Pi session ID to the local Grunt provider for cross-turn route pinning and registers Grunt tools (look, web_search, web_fetch).
import { constants, readFileSync } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { isIP } from 'node:net';
import { join, resolve } from 'node:path';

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
  const cleaned = text.replace(/\\s+/g, ' ').trim();
  if (!cleaned) return '';
  if (cleaned.length <= maxChars) return cleaned;
  return cleaned.slice(0, maxChars - 3).trimEnd() + '...';
}

function truncatePageText(text, maxChars) {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  const suffix = '\\n...[truncated]';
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
    : url.hostname.replace(/\\.+$/, '');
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
  const blocks = trimmed.replace(/\\r\\n/g, '\\n').split(/\\n\\n+/);
  let selected = null;
  for (const block of blocks) {
    const dataLines = [];
    for (const line of block.split('\\n')) {
      if (line.startsWith('data:')) {
        dataLines.push(line.startsWith('data: ') ? line.slice(6) : line.slice(5));
      }
    }
    if (!dataLines.length) continue;
    const joined = dataLines.join('\\n');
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
  return { ok: true, text: parts.join('\\n') };
}

function parseExaSearchResults(text, limit) {
  const normalized = text.replace(/\\r\\n/g, '\\n');
  const headerRe = /^Title:[ \\t]*([^\\n]+)\\nURL:[ \\t]*(https?:\\/\\/[^\\s]+)/gm;
  const matches = [];
  let match;
  while ((match = headerRe.exec(normalized)) !== null) {
    matches.push({ index: match.index, end: match.index + match[0].length, title: match[1].trim(), url: match[2].trim() });
  }
  const results = [];
  for (let i = 0; i < matches.length && results.length < limit; i += 1) {
    const entry = matches[i];
    const nextStart = i + 1 < matches.length ? matches[i + 1].index : normalized.length;
    let body = normalized.slice(entry.end, nextStart).replace(/^\\n+/, '');
    while (/^(?:Published(?: Date)?|Author|ID|Score):[^\\n]*(?:\\n|$)/i.test(body)) {
      body = body.replace(/^(?:Published(?: Date)?|Author|ID|Score):[^\\n]*(?:\\n|$)/i, '');
    }
    body = body.replace(/^(?:Highlights|Text):[ \\t]*\\n?/i, '');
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
    if (!/^https?:\\/\\//i.test(url)) continue;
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
    return lines.join('\\n');
  }).join('\\n\\n');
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
    return candidate.trim().replace(/\\/+$/, '');
  } catch {
    return null;
  }
}

function gruntRouteError(message) {
  // Pi can report the structured error or flatten it to the message alone.
  // The local status endpoint still has the route deadlines.
  const text = message ?? '';
  const detail = text.replace(/^Server requested \\d+s retry delay \\(max: \\d+s\\)\\. /, '');
  const prefix = /^(402|429|504)(?:: *| +)/.exec(detail);
  if (!prefix) return null;
  const status = prefix[1];
  const bodyText = detail.slice(prefix[0].length);
  const recoveryTimeout = /^Failed-attempt recovery budget \\(\\d+s\\) exhausted after \\d+ routes?$/;
  try {
    const body = JSON.parse(bodyText);
    const error = body?.error ?? body;
    const unavailable = status === '504'
      ? error?.type === 'server_error' && error.code === 'timeout' && recoveryTimeout.test(error.message)
      : error?.type === 'pool_exhausted'
        || status === '429' && error?.type === 'server_error' && error.code === 'quota';
    return unavailable ? error : null;
  } catch {
    if (status === '504' && recoveryTimeout.test(bodyText)) return {};
    if (status !== '429') return null;
    const unavailable = detail !== text
      || bodyText.startsWith('Grunt pool globally exhausted:')
      || bodyText.startsWith(${JSON.stringify(NO_TOOL_SOURCE)})
      || bodyText.startsWith('No eligible adapter is available; finish setup or retry after quota resets')
      || /^Every eligible (?:tool-capable )?adapter is paced or busy in Grunt /.test(bodyText)
      || /; the other (?:eligible|tool-capable) adapters are cooling down or limited; retry after the reset/.test(bodyText);
    return unavailable ? {} : null;
  }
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

function isSizeIncompatible(source, minPromptTokens, minPromptBytes) {
  if (Number.isFinite(source?.maxInputTokens) && Number.isFinite(minPromptTokens) && source.maxInputTokens < minPromptTokens) {
    return true;
  }
  if (Number.isFinite(source?.maxRequestBytes) && Number.isFinite(minPromptBytes) && source.maxRequestBytes < minPromptBytes) {
    return true;
  }
  return false;
}

function isToolRoutableSource(source, minPromptTokens, minPromptBytes) {
  if (!source || typeof source !== 'object' || isSizeIncompatible(source, minPromptTokens, minPromptBytes)) return false;
  if (source.toolRoutable !== undefined) return source.toolRoutable === true;
  return source.routable === true && source.supportsFunctionTools !== false && source.acceptsPrivateContext !== false;
}

async function waitForGruntRoute(baseUrl, signal, requestRefusedRoutes, minPromptTokens, minPromptBytes, minResumeAt = 0) {
  const refused = new Set(Array.isArray(requestRefusedRoutes) ? requestRefusedRoutes : []);
  while (!signal.aborted) {
    let sources = [];
    try {
      const response = await fetch(baseUrl + '/status', {
        redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(5000)])
      });
      if (response.ok) {
        const status = await response.json();
        if (Array.isArray(status?.sources)) {
          sources = status.sources.filter(source => !refused.has(source?.id) && source?.admission?.grade !== 'experimental');
        }
      } else await response.body?.cancel();
    } catch { /* The daemon may be restarting while the pool recovers. */ }

    const now = Date.now();
    const ready = sources.some(source => isToolRoutableSource(source, minPromptTokens, minPromptBytes));
    if (ready && now >= minResumeAt) return true;
    const retryAt = Math.min(...sources
      .filter(source => !isSizeIncompatible(source, minPromptTokens, minPromptBytes))
      .flatMap(source => [source?.retryAt, source?.toolRetryAt])
      .filter(time => Number.isFinite(time) && time > now));
    // A cooldown only predicts when that route can recover. Another route can
    // become ready without publishing a deadline, including after a daemon restart.
    const nextCheck = ready
      ? minResumeAt
      : Math.max(Math.min(retryAt, now + ROUTE_RECHECK_MS), minResumeAt);
    await sleepMs(nextCheck - now, signal);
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
        .map(part => part.text).join('\\n').trim();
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
      const label = 'Previous Pi session — final assistant report\\n\\n';
      const suffix = '\\n[Report clipped]';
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
    if (contextPruner) return piContext ??= import('./${PI_CONTEXT_MODULE_FILE}')
      .then(({ createPiContext }) => createPiContext())
      .catch(() => undefined);
  }
  let receipts;
  let compactedState;
  function receiptHooks(ctx) {
    if (!recordReceipts || ctx?.model?.provider !== 'grunt' || !ctx.cwd) return;
    return receipts ??= import('./${PI_RECEIPTS_MODULE_FILE}').then(module => ({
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
    return { systemPrompt: event.systemPrompt + '\\n\\n' + await hooks.state.state(ctx.cwd) };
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
              last.content?.filter(part => part.type === 'text').map(part => part.text).join('\\n');
            const feedback = await hooks.gate(hooks.state, ctx.cwd, text).catch(() => undefined);
            if (feedback) {
              pi.sendUserMessage(feedback, { deliverAs: 'steer' });
              return;
            }
          }
        }
        if (veritaserum) {
          const { auditPiTurn } = await import('./${PI_AUDIT_MODULE_FILE}');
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
    const bounds = estimatePromptBounds(event.messages, activeToolDefinitions(pi));
    const contextTokens = typeof ctx?.getContextUsage === 'function' ? ctx.getContextUsage()?.tokens : undefined;
    const minPromptTokens = typeof contextTokens === 'number' && Number.isFinite(contextTokens) && contextTokens > 0
      ? contextTokens : bounds.minTokens;
    const reportedBytes = typeof error.request_bytes === 'number' && Number.isFinite(error.request_bytes) && error.request_bytes > 0
      ? error.request_bytes : 0;
    const minPromptBytes = Math.max(bounds.minBytes, reportedBytes);
    // Keep the run active until the follow-up is queued, and require a fresh
    // eligible route observation after the backoff floor elapses before nudging.
    if (!await waitForGruntRoute(baseUrl, signal, error.request_refused_routes, minPromptTokens, minPromptBytes, minResumeAt)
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
          ? content.filter(part => part && part.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\\n').trim()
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
        if (/\\bno\\b[^\\n]*\\bresults?\\b/i.test(exa.text)) exaCleanEmpty = true;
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
    import('./${PI_TOOLS_MODULE_FILE}'),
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
`;
const piProvider = (port: number, contextWindow = PI_WORKING_CONTEXT_TOKENS) => ({ baseUrl: `http://127.0.0.1:${port}/v1`, api: 'openai-completions', apiKey: 'local',
  models: [{ id: 'grunt', name: 'grunt', reasoning: true, input: [...PI_MODEL_INPUT], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow, maxTokens: PI_MAX_OUTPUT_TOKENS, compat: { ...PI_MODEL_COMPAT } }] });
interface PiContextOptions { workingContextTokens?: number; fromContextWindows?: readonly number[] }
interface PiConfigureOptions extends PiContextOptions { env?: NodeJS.ProcessEnv }
const piFailure = (reason: string) => new SetupRefusal(reason, `Cannot safely update Pi models config: ${reason}. Repair it, then run: npx usegrunt setup`);
const piSettingsFailure = (reason: string) => new SetupRefusal(reason, `Cannot safely update Pi settings config: ${reason}. Repair it, then run: npx usegrunt setup`);
// Group write is the umask 002 default (Ubuntu's per-user groups); write by every user is not.
const privatePiMode = (mode: number) => process.platform === 'win32' || (mode & 0o002) === 0;
function piContext(env: NodeJS.ProcessEnv, explicit?: number) {
  const setting = explicit ?? (env.GRUNT_WORKING_CONTEXT_TOKENS === undefined ? PI_WORKING_CONTEXT_TOKENS
    : /^\d+$/.test(env.GRUNT_WORKING_CONTEXT_TOKENS) ? Number(env.GRUNT_WORKING_CONTEXT_TOKENS) : NaN);
  if (!Number.isSafeInteger(setting) || setting < PI_MIN_WORKING_CONTEXT_TOKENS || setting > PI_WORKING_CONTEXT_TOKENS) {
    throw new Error(`GRUNT_WORKING_CONTEXT_TOKENS must be an integer from ${PI_MIN_WORKING_CONTEXT_TOKENS} to ${PI_WORKING_CONTEXT_TOKENS}`);
  }
  return setting;
}
async function piDirectory(path: string, create: boolean): Promise<boolean> {
  let current = path, missing = false;
  for (;;) {
    try {
      const info = await lstat(current);
      if (!info.isDirectory() || info.isSymbolicLink()) throw piFailure('a Pi config path is not a plain directory');
      if (current === path && process.getuid && info.uid !== process.getuid()) throw piFailure('Pi agent directory is owned by another user');
      if (current === path && !privatePiMode(info.mode)) throw piFailure('Pi agent directory is writable by every user');
    } catch (error) {
      if (error instanceof SetupRefusal) throw error;
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw piFailure('Pi agent directory is unreadable');
      if (current === path) missing = true;
    }
    const parent = dirname(current);
    if (current === parent) break;
    current = parent;
  }
  if (missing && create) {
    await mkdir(path, { recursive: true, mode: 0o700 });
    return piDirectory(path, false);
  }
  return !missing;
}
async function readPiConfig(env: NodeJS.ProcessEnv) {
  const directory = resolve(env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent')), path = join(directory, 'models.json');
  if (!await piDirectory(directory, false)) return { directory, path, saved: {} as Record<string, unknown>, text: undefined as string | undefined };
  let file;
  try {
    if ((await lstat(path)).isSymbolicLink()) throw piFailure('Pi models.json is a symbolic link');
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await file.stat();
    if (!info.isFile()) throw piFailure('Pi models.json is not a file');
    if (process.getuid && info.uid !== process.getuid()) throw piFailure('Pi models.json is owned by another user');
    if (!privatePiMode(info.mode)) throw piFailure('Pi models.json is writable by every user');
    if (info.size > 2 * 1024 * 1024) throw piFailure('Pi models.json is larger than 2 MiB');
    const text = await file.readFile('utf8');
    return { directory, path, saved: objectOrEmpty(JSON.parse(text), 'Pi models config'), text };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { directory, path, saved: {} as Record<string, unknown>, text: undefined as string | undefined };
    if (error instanceof SetupRefusal) throw error;
    throw piFailure(error instanceof SyntaxError ? 'Pi models.json is not valid JSON' : 'Pi models.json is unreadable or not a JSON object');
  } finally { await file?.close(); }
}
async function writePiConfig(current: Awaited<ReturnType<typeof readPiConfig>>, saved: Record<string, unknown>): Promise<Change> {
  const text = JSON.stringify(saved, null, 2) + '\n';
  if (current.text === text) return { changed: false };
  await piDirectory(current.directory, true);
  // Re-read without following links before either backing up or replacing a
  // profile. Backups use the bytes already read, never a second symlink-following copy.
  const before = await readPiConfig({ PI_CODING_AGENT_DIR: current.directory });
  if (before.text !== current.text) throw new SetupRefusal('Pi models config changed during setup', 'Pi models config changed during setup; retry without overwriting it');
  const suffix = `${process.pid}-${randomInt(100000, 1000000)}`;
  const temporary = `${current.path}.${suffix}.tmp`;
  let backup: string | undefined;
  try {
    if (current.text !== undefined) {
      backup = `${current.path}.grunt-backup-${new Date().toISOString().replace(/[:.]/g, '-')}-${suffix}`;
      await writeFile(backup, current.text, { mode: 0o600, flag: 'wx' });
    }
    await writeFile(temporary, text, { mode: 0o600, flag: 'wx' });
    const latest = await readPiConfig({ PI_CODING_AGENT_DIR: current.directory });
    if (latest.text !== current.text) throw new SetupRefusal('Pi models config changed during setup', 'Pi models config changed during setup; retry without overwriting it');
    await rename(temporary, current.path);
    return { changed: true, backup };
  } finally { await rm(temporary, { force: true }); }
}
function localPiProvider(value: unknown, port?: number) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const provider = value as Record<string, unknown>;
  if (provider.api !== 'openai-completions' || provider.apiKey !== 'local' || typeof provider.baseUrl !== 'string') return false;
  try {
    const url = new URL(provider.baseUrl);
    return url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname) && !url.username && !url.password && !url.search && !url.hash
      && /^\/v1\/?$/.test(url.pathname) && /^\d+$/.test(url.port) && Number(url.port) >= 1 && Number(url.port) <= 65535 && (port === undefined || Number(url.port) === port);
  } catch { return false; }
}
function managedPiModelInput(input: unknown) {
  return Array.isArray(input) && (
    (input.length === 1 && input[0] === 'text')
    || (input.length === 2 && input[0] === 'text' && input[1] === 'image')
  );
}
function hasCurrentPiModelInput(input: unknown) {
  return Array.isArray(input) && input.length === 1 && input[0] === 'text';
}
function hasCurrentPiCompat(compat: unknown) {
  return Boolean(compat && typeof compat === 'object' && !Array.isArray(compat)
    && 'sendSessionAffinityHeaders' in compat && 'supportsDeveloperRole' in compat);
}
function mergeManagedPiCompat(compat: unknown): Record<string, unknown> {
  const existing = compat && typeof compat === 'object' && !Array.isArray(compat) ? compat as Record<string, unknown> : {};
  return { ...PI_MODEL_COMPAT, ...existing };
}
async function readPiExtensionFile(directory: string, name: string) {
  const extensionsDir = join(directory, 'extensions'), path = join(extensionsDir, name);
  if (!await piDirectory(extensionsDir, false)) return { extensionsDir, path, text: undefined as string | undefined };
  let file;
  try {
    if ((await lstat(path)).isSymbolicLink()) throw piFailure(`Pi ${name} is a symbolic link`);
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await file.stat();
    if (!info.isFile()) throw piFailure(`Pi ${name} is not a file`);
    if (process.getuid && info.uid !== process.getuid()) throw piFailure(`Pi ${name} is owned by another user`);
    if (!privatePiMode(info.mode)) throw piFailure(`Pi ${name} is writable by every user`);
    if (name === PI_SESSION_EXTENSION_FILE && info.size > PI_SESSION_EXTENSION_MAX_BYTES) throw piFailure(`Pi ${name} is larger than 64 KiB`);
    return { extensionsDir, path, text: await file.readFile('utf8') };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { extensionsDir, path, text: undefined as string | undefined };
    if (error instanceof SetupRefusal) throw error;
    throw piFailure(`Pi ${name} is unreadable`);
  } finally { await file?.close(); }
}
async function writePiExtensionFile(directory: string, name: string, current: Awaited<ReturnType<typeof readPiExtensionFile>>, text: string): Promise<Change> {
  if (current.text === text) return { changed: false };
  await piDirectory(current.extensionsDir, true);
  const suffix = `${process.pid}-${randomInt(100000, 1000000)}`;
  const temporary = `${current.path}.${suffix}.tmp`;
  try {
    await writeFile(temporary, text, { mode: 0o600, flag: 'wx' });
    const latest = await readPiExtensionFile(directory, name);
    if (latest.text !== current.text) throw new SetupRefusal('Pi session extension changed during setup', 'Pi session extension changed during setup; retry without overwriting it');
    await rename(temporary, current.path);
    return { changed: true, backup: undefined };
  } finally { await rm(temporary, { force: true }); }
}
let developmentPiAuditBundle: Promise<string> | undefined;
let developmentPiContextBundle: Promise<string> | undefined;
let developmentPiReceiptsBundle: Promise<string> | undefined;
let developmentPiToolsBundle: Promise<string> | undefined;
async function readPiBinaryFile(path: string, label: string): Promise<Buffer | undefined> {
  let file;
  try {
    if ((await lstat(path)).isSymbolicLink()) throw piFailure(`Pi ${label} is a symbolic link`);
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await file.stat();
    if (!info.isFile()) throw piFailure(`Pi ${label} is not a file`);
    if (process.getuid && info.uid !== process.getuid()) throw piFailure(`Pi ${label} is owned by another user`);
    if (!privatePiMode(info.mode)) throw piFailure(`Pi ${label} is writable by every user`);
    return await file.readFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    if (error instanceof SetupRefusal) throw error;
    throw piFailure(`Pi ${label} is unreadable`);
  } finally { await file?.close(); }
}
async function writePiGrammarFiles(directory: string): Promise<Change> {
  const grammarsDir = join(directory, 'extensions', PI_GRAMMARS_DIR);
  await piDirectory(grammarsDir, true);
  let changed = false;
  const files = [...PI_GRAMMAR_SPECS.map(spec => spec.fileName), PI_GRAMMARS_LICENSE_FILE];
  for (const fileName of files) {
    const targetPath = join(grammarsDir, fileName);
    const existing = await readPiBinaryFile(targetPath, `${PI_GRAMMARS_DIR}/${fileName}`);
    const source = await readFile(new URL(`./${PI_GRAMMARS_DIR}/${fileName}`, import.meta.url)).catch(async error => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      if (fileName === PI_GRAMMARS_LICENSE_FILE) return Buffer.from(await buildPiGrammarsLicenseNotice(), 'utf8');
      return readFile(resolvePiGrammarSource(fileName));
    });
    if (existing && existing.equals(source)) continue;
    const temporary = `${targetPath}.${process.pid}-${randomInt(100000, 1000000)}.tmp`;
    try {
      await writeFile(temporary, source, { mode: 0o600, flag: 'wx' });
      await rename(temporary, targetPath);
      changed = true;
    } finally { await rm(temporary, { force: true }); }
  }
  return changed ? { changed: true, backup: undefined } : { changed: false };
}
async function writePiSessionExtension(directory: string): Promise<Change> {
  const current = await readPiExtensionFile(directory, PI_SESSION_EXTENSION_FILE);
  // A custom Pi extension with the same name owns its stop hook.
  if (current.text !== undefined && !current.text.startsWith('// Managed by Grunt:')) return { changed: false };
  const receipts = await readPiExtensionFile(directory, PI_RECEIPTS_MODULE_FILE);
  if (receipts.text !== undefined && !receipts.text.startsWith('// Managed by Grunt:')) throw piFailure(`Pi ${PI_RECEIPTS_MODULE_FILE} is not managed by Grunt`);
  const receiptsSource = await readFile(new URL(`./${PI_RECEIPTS_MODULE_FILE}`, import.meta.url), 'utf8').catch(error => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    // Source checkout setup and tests can run before building the npm package.
    return developmentPiReceiptsBundle ??= bundlePiReceipts();
  });
  const audit = await readPiExtensionFile(directory, PI_AUDIT_MODULE_FILE);
  if (audit.text !== undefined && !audit.text.startsWith('// Managed by Grunt:')) throw piFailure(`Pi ${PI_AUDIT_MODULE_FILE} is not managed by Grunt`);
  const context = await readPiExtensionFile(directory, PI_CONTEXT_MODULE_FILE);
  if (context.text !== undefined && !context.text.startsWith('// Managed by Grunt:')) throw piFailure(`Pi ${PI_CONTEXT_MODULE_FILE} is not managed by Grunt`);
  const auditSource = await readFile(new URL(`./${PI_AUDIT_MODULE_FILE}`, import.meta.url), 'utf8').catch(error => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    // Source checkout setup and tests can run before building the npm package.
    return developmentPiAuditBundle ??= bundlePiAudit();
  });
  const contextSource = await readFile(new URL(`./${PI_CONTEXT_MODULE_FILE}`, import.meta.url), 'utf8').catch(error => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return developmentPiContextBundle ??= bundlePiContext();
  });
  const tools = await readPiExtensionFile(directory, PI_TOOLS_MODULE_FILE);
  if (tools.text !== undefined && !tools.text.startsWith('// Managed by Grunt:')) throw piFailure(`Pi ${PI_TOOLS_MODULE_FILE} is not managed by Grunt`);
  const toolsSource = await readFile(new URL(`./${PI_TOOLS_MODULE_FILE}`, import.meta.url), 'utf8').catch(error => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return developmentPiToolsBundle ??= bundlePiTools();
  });
  const receiptsChange = await writePiExtensionFile(directory, PI_RECEIPTS_MODULE_FILE, receipts, receiptsSource);
  const auditChange = await writePiExtensionFile(directory, PI_AUDIT_MODULE_FILE, audit, auditSource);
  const contextChange = await writePiExtensionFile(directory, PI_CONTEXT_MODULE_FILE, context, contextSource);
  const toolsChange = await writePiExtensionFile(directory, PI_TOOLS_MODULE_FILE, tools, toolsSource);
  const grammarsChange = await writePiGrammarFiles(directory);
  const extensionChange = await writePiExtensionFile(directory, PI_SESSION_EXTENSION_FILE, current, PI_SESSION_EXTENSION_SOURCE);
  return combine(receiptsChange, auditChange, contextChange, toolsChange, grammarsChange, extensionChange);
}
function managedPiModel(model: Record<string, unknown>) {
  const cost = model.cost && typeof model.cost === 'object' && !Array.isArray(model.cost) ? model.cost as Record<string, unknown> : {};
  return model.id === 'grunt' && model.name === 'grunt' && typeof model.reasoning === 'boolean'
    && (model.maxTokens === PI_MAX_OUTPUT_TOKENS || (LEGACY_PI_MAX_OUTPUT_TOKENS as readonly unknown[]).includes(model.maxTokens))
    && managedPiModelInput(model.input)
    && ['input', 'output', 'cacheRead', 'cacheWrite'].every(key => cost[key] === 0);
}
function piModels(provider: Record<string, unknown>) {
  if (provider.models === undefined) return [] as Record<string, unknown>[];
  if (!Array.isArray(provider.models) || provider.models.some(model => !model || typeof model !== 'object' || Array.isArray(model))) throw piFailure('Pi grunt provider has invalid models');
  return provider.models as Record<string, unknown>[];
}
async function readPiSettings(directory: string) {
  const path = join(directory, 'settings.json');
  if (!await piDirectory(directory, false)) return { directory, path, saved: {} as Record<string, unknown>, text: undefined as string | undefined };
  let file;
  try {
    if ((await lstat(path)).isSymbolicLink()) throw piSettingsFailure('Pi settings.json is a symbolic link');
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await file.stat();
    if (!info.isFile()) throw piSettingsFailure('Pi settings.json is not a file');
    if (process.getuid && info.uid !== process.getuid()) throw piSettingsFailure('Pi settings.json is owned by another user');
    if (!privatePiMode(info.mode)) throw piSettingsFailure('Pi settings.json is writable by every user');
    if (info.size > 2 * 1024 * 1024) throw piSettingsFailure('Pi settings.json is larger than 2 MiB');
    const text = await file.readFile('utf8');
    return { directory, path, saved: objectOrEmpty(JSON.parse(text), 'Pi settings config'), text };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { directory, path, saved: {} as Record<string, unknown>, text: undefined as string | undefined };
    if (error instanceof SetupRefusal) throw error;
    throw piSettingsFailure(error instanceof SyntaxError ? 'Pi settings.json is not valid JSON' : 'Pi settings.json is unreadable or not a JSON object');
  } finally { await file?.close(); }
}
async function writePiSettings(current: Awaited<ReturnType<typeof readPiSettings>>, contextWindow: unknown): Promise<Change> {
  let override: { reserveTokens: number; keepRecentTokens: number } = PI_SMALL_CONTEXT_COMPACTION_OVERRIDE;
  if (typeof contextWindow === 'number' && contextWindow >= PI_WORKING_CONTEXT_TOKENS) override = PI_COMPACTION_MODEL_OVERRIDE;
  else if (typeof contextWindow === 'number' && contextWindow >= 131072) override = PI_MEDIUM_CONTEXT_COMPACTION_OVERRIDE;
  const rawCompaction = current.saved.compaction;
  if (rawCompaction !== undefined && (!rawCompaction || typeof rawCompaction !== 'object' || Array.isArray(rawCompaction))) {
    throw piSettingsFailure('Pi settings.json has invalid compaction config');
  }
  const compaction = (rawCompaction ?? {}) as Record<string, unknown>;
  const rawOverrides = compaction.modelOverrides;
  if (rawOverrides !== undefined && (!rawOverrides || typeof rawOverrides !== 'object' || Array.isArray(rawOverrides))) {
    throw piSettingsFailure('Pi settings.json has invalid compaction modelOverrides');
  }
  const modelOverrides = (rawOverrides ?? {}) as Record<string, unknown>;
  const existingOverride = modelOverrides['grunt/grunt'];
  const overrideMatches = Boolean(
    existingOverride && typeof existingOverride === 'object' && !Array.isArray(existingOverride)
    && (existingOverride as Record<string, unknown>).reserveTokens === override.reserveTokens
    && (existingOverride as Record<string, unknown>).keepRecentTokens === override.keepRecentTokens
    && Object.keys(existingOverride as Record<string, unknown>).length === 2
  );
  if (overrideMatches && current.saved.retry !== undefined) return { changed: false };
  const updated: Record<string, unknown> = {
    ...current.saved,
    compaction: {
      ...compaction,
      modelOverrides: {
        ...modelOverrides,
        'grunt/grunt': { ...override }
      }
    },
    ...(current.saved.retry === undefined ? { retry: { ...PI_DEFAULT_RETRY_SETTINGS, provider: { ...PI_DEFAULT_RETRY_SETTINGS.provider } } } : {})
  };
  const text = JSON.stringify(updated, null, 2) + '\n';
  if (current.text === text) return { changed: false };
  await piDirectory(current.directory, true);
  const before = await readPiSettings(current.directory);
  if (before.text !== current.text) throw new SetupRefusal('Pi settings config changed during setup', 'Pi settings config changed during setup; retry without overwriting it');
  const suffix = `${process.pid}-${randomInt(100000, 1000000)}`;
  const temporary = `${current.path}.${suffix}.tmp`;
  let backup: string | undefined;
  try {
    if (current.text !== undefined) {
      backup = `${current.path}.grunt-backup-${new Date().toISOString().replace(/[:.]/g, '-')}-${suffix}`;
      await writeFile(backup, current.text, { mode: 0o600, flag: 'wx' });
    }
    await writeFile(temporary, text, { mode: 0o600, flag: 'wx' });
    const latest = await readPiSettings(current.directory);
    if (latest.text !== current.text) throw new SetupRefusal('Pi settings config changed during setup', 'Pi settings config changed during setup; retry without overwriting it');
    await rename(temporary, current.path);
    return { changed: true, backup };
  } finally { await rm(temporary, { force: true }); }
}
export async function configurePi(port = 8788, options: PiConfigureOptions = {}): Promise<Change> {
  const env = options.env ?? process.env, current = await readPiConfig(env), providers = objectOrEmpty(current.saved.providers, 'Pi models config');
  const previous = providers.grunt;
  if (previous !== undefined && !localPiProvider(previous)) throw new SetupRefusal('Pi has an unmanaged grunt provider', 'An unmanaged Grunt Pi provider already exists; preserve it under another provider name before running Grunt setup');
  const provider = objectOrEmpty(previous, 'Grunt Pi provider'), models = piModels(provider), primary = models.filter(model => model.id === 'grunt');
  if (primary.length > 1) throw piFailure('Pi grunt provider lists model grunt twice');
  if (previous !== undefined && (primary.length !== 1 || primary[0]!.name !== 'grunt')) {
    throw new SetupRefusal('Pi has an unmanaged grunt model', 'An unmanaged Grunt Pi model already exists; preserve it under another provider name before running Grunt setup');
  }
  const explicit = options.workingContextTokens !== undefined || env.GRUNT_WORKING_CONTEXT_TOKENS !== undefined;
  const from = options.fromContextWindows ?? LEGACY_PI_WORKING_CONTEXT_TOKENS;
  const contextWindow = piContext(env, options.workingContextTokens), generated = piProvider(port, contextWindow);
  const currentSettings = await readPiSettings(current.directory);
  const merged = models.map(model => {
    if (model.id !== 'grunt') return model;
    const managed = managedPiModel(model);
    return { ...model, ...(managed ? { reasoning: true, input: [...PI_MODEL_INPUT], maxTokens: PI_MAX_OUTPUT_TOKENS, compat: mergeManagedPiCompat(model.compat) } : {}),
      ...(explicit || managed && typeof model.contextWindow === 'number' && from.includes(model.contextWindow) ? { contextWindow } : {}) };
  });
  if (!primary.length) merged.push(generated.models[0]!);
  const configChange = await writePiConfig(current, { ...current.saved, providers: { ...providers, grunt: { ...provider, ...generated, models: merged } } });
  const settingsChange = await writePiSettings(currentSettings, merged.find(model => model.id === 'grunt')?.contextWindow);
  const extensionChange = await writePiSessionExtension(current.directory);
  return combine(configChange, settingsChange, extensionChange);
}
/** Update the output budget, input modalities, reasoning capability, compaction/retry defaults, session pinning hooks, and legacy context of an existing managed profile on this daemon's endpoint. */
export async function migrateManagedPiWorkingContext(port: number, env: NodeJS.ProcessEnv = process.env, options: PiContextOptions = {}): Promise<Change & { contextChanged?: boolean }> {
  const target = piContext(env, options.workingContextTokens), current = await readPiConfig(env);
  if (current.text === undefined) return { changed: false };
  const providers = objectOrEmpty(current.saved.providers, 'Pi models config'), provider = providers.grunt;
  if (!localPiProvider(provider, port)) return { changed: false };
  const selected = provider as Record<string, unknown>, models = piModels(selected), primary = models.filter(model => model.id === 'grunt');
  if (primary.length !== 1) return { changed: false };
  const model = primary[0]!, from = options.fromContextWindows ?? LEGACY_PI_WORKING_CONTEXT_TOKENS;
  if (!managedPiModel(model)) return { changed: false };
  const currentSettings = await readPiSettings(current.directory);
  const contextWindow = typeof model.contextWindow === 'number' && from.includes(model.contextWindow) ? target : model.contextWindow;
  const configNeedsUpdate = model.reasoning !== true || model.maxTokens !== PI_MAX_OUTPUT_TOKENS || model.contextWindow !== contextWindow || !hasCurrentPiModelInput(model.input) || !hasCurrentPiCompat(model.compat);
  const configChange: Change = configNeedsUpdate
    ? await writePiConfig(current, { ...current.saved, providers: { ...providers, grunt: { ...selected,
      models: models.map(item => item === model ? { ...item, reasoning: true, input: [...PI_MODEL_INPUT], contextWindow, maxTokens: PI_MAX_OUTPUT_TOKENS, compat: mergeManagedPiCompat(item.compat) } : item) } } })
    : { changed: false };
  const settingsChange = await writePiSettings(currentSettings, contextWindow);
  const extensionChange = await writePiSessionExtension(current.directory);
  const combined = combine(configChange, settingsChange, extensionChange);
  return combined.changed ? { ...combined, contextChanged: contextWindow !== model.contextWindow } : { changed: false };
}
// Codex layers $CODEX_HOME/<name>.config.toml over config.toml for `codex --profile <name>`,
// so grunt gets its own file and the user's config.toml is never edited. Native subagents
// (spawn_agent) inherit the session's model, so `codex --profile grunt` puts them on grunt too.
export const codexProfilePath = () => join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'grunt.config.toml');
export async function launchCodex(args: string[]): Promise<number> {
  let directory = process.cwd();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') break;
    if (arg === '--cd' || arg === '-C') {
      const next = args[++i];
      if (!next) throw new Error(arg + ' requires a directory');
      directory = next;
    } else if (arg.startsWith('--cd=')) directory = arg.slice('--cd='.length);
    else if (arg.startsWith('-C') && arg.length > 2) directory = arg.slice(2).replace(/^=/, '');
  }
  const cwd = await realpath(directory);
  const child = spawn('codex', ['--profile', 'grunt', '-c',
    'model_providers.grunt.env_http_headers={"x-grunt-cwd"="GRUNT_CODEX_CWD"}', ...args],
  { stdio: 'inherit', env: { ...process.env, GRUNT_CODEX_CWD: cwd } });
  return new Promise((done, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => done(code ?? (signal === 'SIGINT' ? 130 : 1)));
  });
}
export async function configureCodex(port = 8788): Promise<Change> {
  const profile = `# Written by usegrunt setup for \`codex --profile grunt\`. Your config.toml is unchanged.
model = "grunt"
model_provider = "grunt"
# Codex's hosted web_search tool is not supported by grunt; leaving it on makes every request fail.
web_search = "disabled"

[model_providers.grunt]
name = "grunt"
base_url = "http://127.0.0.1:${port}/v1"
wire_api = "responses"
http_headers = { "x-grunt-cwd-source" = "codex-hook" }
# Grunt manages provider failover itself; disable client retries so global exhaustion stops immediately.
request_max_retries = 0

# Codex runs this hook in the effective checkout, including after --cd.
[[hooks.UserPromptSubmit]]
hooks = [{ type = "command", command = ${JSON.stringify(`node -p "'grunt-codex-cwd=' + Buffer.from(process.cwd()).toString('base64url')"`)} }]
`;
  const path = codexProfilePath();
  try {
    // Codex appends hook trust decisions to its active profile.
    const old = await readFile(path, 'utf8');
    const updated = old.replace(/^base_url = "http:\/\/127\.0\.0\.1:\d+\/v1"$/m, `base_url = "http://127.0.0.1:${port}/v1"`);
    if (updated.startsWith(profile)) return writeConfig(path, updated);
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  return writeConfig(path, profile);
}
const openCodeProvider = (port: number) => ({ name: 'grunt', npm: '@ai-sdk/openai-compatible', options: { baseURL: `http://127.0.0.1:${port}/v1`, apiKey: 'local' }, models: { grunt: { name: 'grunt', tool_call: true, limit: { context: 128000, output: 8192 } } } });
export const opencodeConfigDir = () => join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'opencode');
// Both Claude Code and OpenCode get a Grunt-owned file that opts a session into grunt for
// the main model and every native subagent. Their own settings files are never edited.
const combine = (...changes: Change[]): Change => {
  const written = changes.filter(change => change.changed);
  return written.length ? { changed: true, backup: written.find(change => change.changed && change.backup)?.backup } : { changed: false };
};
const quoted = (path: string) => /^[\w@%+=:,./-]+$/.test(path) ? path : `"${path}"`;
// OpenCode merges the file named by OPENCODE_CONFIG over its normal configuration, so the
// provider added below stays an ordinary extra model until a session sets this file.
export const opencodeProfilePath = () => join(opencodeConfigDir(), 'grunt.opencode.json');
const openCodeProfile = () => JSON.stringify({ $schema: 'https://opencode.ai/config.json', model: 'grunt/grunt', small_model: 'grunt/grunt' }, null, 2) + '\n';
// Adds a grunt provider and leaves OpenCode's default model alone; pick it with /models, or
// run `OPENCODE_CONFIG=<grunt.opencode.json> opencode` to use grunt for the session and its subagents.
export async function configureOpenCode(port = 8788): Promise<Change> {
  const directory = opencodeConfigDir();
  const path = join(directory, 'opencode.jsonc');
  let jsonc: string | undefined;
  try { jsonc = await readFile(path, 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const profile = () => writeConfig(opencodeProfilePath(), openCodeProfile());
  if (jsonc !== undefined) {
    const errors: Parameters<typeof parse>[1] = [];
    const saved = parse(jsonc, errors, { allowTrailingComma: true });
    if (errors.length) throw new Error('Cannot read OpenCode JSONC config; repair it, then run: npx usegrunt setup');
    const providers = objectOrEmpty(objectOrEmpty(saved, 'OpenCode JSONC config').provider, 'OpenCode JSONC providers');
    if (JSON.stringify(providers.grunt) === JSON.stringify(openCodeProvider(port))) return profile();
    return combine(await writeConfig(path, applyEdits(jsonc, modify(jsonc, ['provider', 'grunt'], openCodeProvider(port), { formattingOptions: { insertSpaces: true, tabSize: 2 } }))), await profile());
  }
  const json = join(directory, 'opencode.json');
  const saved = await readJson(json, 'OpenCode config');
  const provider = objectOrEmpty(saved.provider, 'OpenCode config');
  provider.grunt = openCodeProvider(port);
  return combine(await writeConfig(json, JSON.stringify({ $schema: 'https://opencode.ai/config.json', ...saved, provider }, null, 2) + '\n'), await profile());
}
// Claude Code layers `claude --settings <file>` over the user's settings, and its `env` block
// reaches the session and its subagents. Every model alias a subagent may ask for maps to grunt,
// so nothing requests a model grunt does not serve.
// Claude Code sends an exported ANTHROPIC_API_KEY as x-api-key beside the auth token, and
// interactive sessions ask to approve it. An empty value in this file overrides the shell
// (verified on 2.1.331), so the person's real key never reaches grunt.
export const claudeProfilePath = () => join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'grunt.settings.json');
const claudeEnv = (port: number) => ({
  ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, ANTHROPIC_AUTH_TOKEN: 'local', ANTHROPIC_API_KEY: '',
  ANTHROPIC_DEFAULT_SONNET_MODEL: 'grunt', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'grunt', ANTHROPIC_DEFAULT_OPUS_MODEL: 'grunt', CLAUDE_CODE_SUBAGENT_MODEL: 'grunt'
});
export async function configureClaude(port = 8788): Promise<Change> {
  return writeConfig(claudeProfilePath(), JSON.stringify({ env: claudeEnv(port) }, null, 2) + '\n');
}

// Free services refuse a message repeated word for word as automated use, so each check differs.
const prompt = (tool: string) => `Reply only: grunt is ready for ${tool} (check ${randomInt(1000, 10000)}). Do not use tools or change files.`;
export interface SignupPreparationInput {
  directory: string;
  port: number;
  endpoint: { url: string; authorization: string };
  prompt: string;
  model?: string;
}

export interface Harness {
  id: 'pi' | 'codex' | 'opencode' | 'claude';
  name: string;
  binary: string;
  configure(port: number): Promise<Change | undefined>;
  // One non-interactive request through the harness itself.
  check(port: number): { args: string[]; env?: Record<string, string | undefined> };
  // The command that opts one session into grunt, using the real configured paths.
  launch(port: number): string;
  // Grunt-owned file `configure` writes, when the harness has one; Pi has none.
  profile?(): string;
  // Prepares a temporary isolated signup invocation for this harness.
  prepareSignup?(input: SignupPreparationInput): Promise<{ args: string[]; env: Record<string, string | undefined> }>;
}
const writeSignupJson = (directory: string, name: string, content: unknown) =>
  writeFile(join(directory, name), JSON.stringify(content), { mode: 0o600 });
export const HARNESSES: Harness[] = [
  { id: 'pi', name: 'Pi', binary: 'pi', configure: configurePi,
    check: () => ({ args: ['-p', '--provider', 'grunt', '--model', 'grunt', '--no-session', prompt('Pi')] }),
    launch: () => 'pi --provider grunt --model grunt',
    prepareSignup: async ({ directory, port, endpoint, prompt: text, model }) => {
      if (model) await ownPiConfig(directory);
      else await writeSignupJson(directory, 'models.json', { providers: { grunt: piProvider(port) } });
      const config = { url: endpoint.url, headers: { Authorization: `Bearer ${endpoint.authorization}` } };
      await writeSignupJson(directory, 'mcp.json', { mcpServers: { squire: { ...config, exposure: 'direct' } } });
      return { args: [...piArgs(model ?? 'grunt/grunt'), text], env: { PI_CODING_AGENT_DIR: directory } };
    } },
  { id: 'codex', name: 'Codex', binary: 'codex', configure: configureCodex,
    check: port => ({ args: ['exec', '--skip-git-repo-check', '--ephemeral', '--sandbox', 'read-only', '-c', 'model="grunt"',
      '-c', 'model_provider="grunt"', '-c', 'model_providers.grunt.name="grunt"', '-c', 'model_providers.grunt.wire_api="responses"',
      '-c', `model_providers.grunt.base_url="http://127.0.0.1:${port}/v1"`, '-c', 'model_providers.grunt.env_http_headers={"x-grunt-cwd"="PWD"}', '-c', 'model_providers.grunt.request_max_retries=0', prompt('Codex')] }),
    launch: () => 'usegrunt codex', profile: codexProfilePath,
    prepareSignup: async ({ directory, port, endpoint, prompt: text }) => {
      await writeFile(join(directory, 'config.toml'), [
        'model = "grunt"', 'model_provider = "grunt"', 'approval_policy = "never"', 'web_search = "disabled"',
        '[features]', 'shell_tool = false', 'multi_agent = false', 'goals = false', 'plugins = false', '[model_providers.grunt]', 'name = "grunt"', 'wire_api = "responses"',
        `base_url = "http://127.0.0.1:${port}/v1"`, '[mcp_servers.squire]', `url = "${endpoint.url}"`,
        'bearer_token_env_var = "GRUNT_SIGNUP_MCP_TOKEN"', 'default_tools_approval_mode = "approve"'
      ].join('\n'), { mode: 0o600 });
      return {
        args: ['exec', '--skip-git-repo-check', '--ephemeral', '--sandbox', 'read-only', text],
        env: { GRUNT_SIGNUP_MCP_TOKEN: endpoint.authorization, CODEX_HOME: directory }
      };
    } },
  { id: 'opencode', name: 'OpenCode', binary: 'opencode', configure: configureOpenCode,
    // grunt's own OpenCode source sets OPENCODE_CONFIG; check the user's config without it.
    check: () => ({ args: ['run', '--pure', '-m', 'grunt/grunt', prompt('OpenCode')], env: { OPENCODE_CONFIG: undefined, OPENCODE_CONFIG_CONTENT: undefined } }),
    launch: () => `OPENCODE_CONFIG=${quoted(opencodeProfilePath())} opencode`, profile: opencodeProfilePath,
    prepareSignup: async ({ directory, port, endpoint, prompt: text, model }) => {
      const config = { url: endpoint.url, headers: { Authorization: `Bearer ${endpoint.authorization}` } };
      await writeSignupJson(directory, 'opencode.json', {
        provider: { grunt: openCodeProvider(port) },
        mcp: { squire: { type: 'remote', ...config } },
        // OpenCode's free tier refuses requests that carry none of its own tools,
        // so keep read; outside this temporary directory it stays denied.
        permission: { '*': 'deny', read: 'allow', 'squire_*': 'allow' },
        share: 'disabled'
      });
      // --print-logs puts OpenCode's free-limit error on stderr, so runHarness can stop at once.
      return {
        args: ['run', '--pure', '--print-logs', '-m', model ?? 'grunt/grunt', text],
        env: { ...openCodeAlone(directory), OPENCODE_CONFIG: join(directory, 'opencode.json') }
      };
    } },
  { id: 'claude', name: 'Claude Code', binary: 'claude', configure: configureClaude,
    check: port => ({ args: ['-p', '--model', 'grunt', prompt('Claude Code')], env: { ...claudeEnv(port), ANTHROPIC_API_KEY: undefined } }),
    launch: () => `claude --settings ${quoted(claudeProfilePath())} --model grunt`, profile: claudeProfilePath,
    prepareSignup: async ({ directory, port, endpoint, prompt: text }) => {
      const config = { url: endpoint.url, headers: { Authorization: `Bearer ${endpoint.authorization}` } };
      await writeSignupJson(directory, 'mcp.json', { mcpServers: { squire: { type: 'http', ...config } } });
      return {
        args: ['-p', '--model', 'grunt', '--tools', '', '--strict-mcp-config', '--mcp-config', join(directory, 'mcp.json'), '--allowedTools', 'mcp__squire__*', '--no-session-persistence', '--', text],
        env: { ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, ANTHROPIC_AUTH_TOKEN: 'local', ANTHROPIC_API_KEY: undefined }
      };
    } }
];

export async function onPath(binary: string, path = process.env.PATH ?? '') {
  for (const directory of path.split(delimiter).filter(Boolean)) {
    try { await access(join(directory, binary), constants.X_OK); return true; } catch { /* Try the next PATH entry. */ }
  }
  return false;
}
export async function detectHarnesses(harnesses = HARNESSES) {
  const found = await Promise.all(harnesses.map(harness => onPath(harness.binary)));
  return harnesses.filter((_, index) => found[index]);
}
// One plain line per harness: `→ Claude Code on grunt: claude --settings ... --model grunt`.
export const launchLines = (harnesses: readonly Harness[], port: number) => harnesses.map(harness => `→ ${harness.name} on grunt: ${harness.launch(port)}`);
// Harnesses on PATH whose Grunt-owned file exists, for `usegrunt status`. Pi has no such file.
export async function configuredHarnesses(harnesses = HARNESSES, path = process.env.PATH ?? '') {
  const ready = await Promise.all(harnesses.map(async harness => {
    if (!harness.profile || !await onPath(harness.binary, path)) return false;
    try { await access(harness.profile(), constants.R_OK); return true; } catch { return false; }
  }));
  return harnesses.filter((_, index) => ready[index]);
}
const FREE_LIMIT = /FreeUsageLimitError|Free usage limit reached|free_tier_limit/;
// OpenCode's --print-logs line for a failed main-model request, which it then
// retries: the driver has stopped making progress, so hand off now.
const STREAM_ERROR = /level=ERROR\b(?![^\n]*\bsmall=true)[^\n]*message="stream error"/;
export async function runHarness(binary: string, args: string[], env: Record<string, string | undefined> = {}, timeoutMs = 240000, options: { cwd?: string; signal?: AbortSignal } = {}) {
  const cwd = options.cwd ?? await mkdtemp(join(tmpdir(), 'grunt-harness-check-'));
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
  const merged: NodeJS.ProcessEnv = { ...process.env };
  for (const [key, value] of Object.entries(env)) { if (value === undefined) delete merged[key]; else merged[key] = value; }
  let child: ReturnType<typeof spawn> | undefined;
  let closed: Promise<void> | undefined;
  try {
    return await new Promise<string>((resolve, reject) => {
      const running = spawn(binary, args, { cwd, env: merged, stdio: ['ignore', 'pipe', 'pipe'], signal });
      child = running;
      closed = new Promise<void>(done => running.once('close', () => done()));
      let stdout = '', stderr = '', limited = false;
      // OpenCode retries its free limit until the next UTC day, and other failed
      // model requests with backoff; fail fast instead.
      const watch = (text: string) => {
        const quota = FREE_LIMIT.test(text);
        if (limited || (!quota && !STREAM_ERROR.test(text))) return;
        limited = true;
        running.kill();
        reject(quota ? new Error('quota exhausted: free usage limit reached') : new SourceError('upstream', `${binary} model request failed`));
      };
      running.stdout.on('data', (chunk: Buffer) => { stdout = (stdout + chunk.toString()).slice(-65536); watch(stdout); });
      running.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-65536); watch(stderr); });
      running.once('error', error => reject(new Error(error.name === 'AbortError'
        ? `${binary} did not answer within ${Math.round(timeoutMs / 1000)} seconds`
        : missingBinaryMessage(binary, `Could not run ${binary}`))));
      running.once('close', code => {
        const reason = setupFailureReason(new Error(stdout + '\n' + stderr));
        // A failed exit that prints the model's own error names it: a rate limit
        // or payment wall is quota, and a provider 5xx is a failed request.
        const reported = reason !== 'setup failed' ? reason
          : /\b(?:ModelNotFoundError|ProviderModelNotFoundError|model_not_found)\b/.test(stderr + stdout) ? 'model pool unavailable'
          : /\b(?:402|payment required|rate.?limit(?:ed)?|too many requests)\b/i.test(stderr + stdout) ? 'quota exhausted'
            : /\b(?:50[0-4]|bad gateway|service unavailable|internal server error|overloaded)\b/i.test(stderr + stdout) ? 'provider request failed' : undefined;
        if (code !== 0 || /^\s*(?:error|api error).*?(?:quota|429)/im.test(stdout)) {
          reject(reported === 'provider request failed' ? new SourceError('upstream', `${binary} model request failed`) : new Error(reported ?? `${binary} exited with code ${code}`));
        }
        else if (!stdout.trim()) reject(new Error(`${binary} printed no answer`));
        else resolve(stdout.trim());
      });
    });
  } finally {
    // Abort and quota detection can reject before a CLI exits. OpenCode may
    // ignore SIGTERM; reap it before removing its temporary configuration.
    if (child && closed) {
      const running = child;
      const timer = setTimeout(() => running.kill('SIGKILL'), 2000);
      try {
        if (running.exitCode === null && running.signalCode === null) running.kill();
        await closed;
      } finally { clearTimeout(timer); }
    }
    if (!options.cwd) await rm(cwd, { recursive: true, force: true });
  }
}
export async function connectHarness(harness: Harness, port: number, run = runHarness) {
  const change = await harness.configure(port);
  const check = harness.check(port);
  const answer = await run(harness.binary, check.args, check.env);
  return { change, answer };
}

// A free model an installed harness CLI reaches on its own, as `provider/id`.
export interface FreeModel { harness: 'opencode' | 'pi'; model: string }
const splitModel = (model: string) => { const slash = model.indexOf('/'); return [model.slice(0, slash), model.slice(slash + 1)] as const; };
const loopbackURL = (value: unknown) => {
  try { return ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(String(value)).hostname); } catch { return false; }
};
// The person's own Pi providers, copied into a private temporary agent directory
// so Pi runs without their extensions, sessions or MCP servers. OAuth entries stay
// behind: Pi may rotate a refresh token, which must happen only in the real file.
// Read as Pi itself reads them; Grunt never writes these files here.
async function ownPiConfig(directory: string) {
  const agent = resolve(process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent'));
  const read = async (name: string) => {
    try { return objectOrEmpty(JSON.parse(await readFile(join(agent, name), 'utf8')), `Pi ${name}`); } catch { return {}; }
  };
  const [models, auth] = await Promise.all([read('models.json'), read('auth.json')]);
  const keys = Object.fromEntries(Object.entries(auth).filter(([, value]) => (value as { type?: unknown } | null)?.type === 'api_key'));
  await writeFile(join(directory, 'models.json'), JSON.stringify(models), { mode: 0o600 });
  await writeFile(join(directory, 'auth.json'), JSON.stringify(keys), { mode: 0o600 });
  const providers = models.providers;
  return providers && typeof providers === 'object' && !Array.isArray(providers) ? providers as Record<string, unknown> : {};
}
// Anonymous OpenCode: the signup driver's own config and data stay in this directory.
const openCodeAlone = (directory: string) => ({ OPENCODE_API_KEY: undefined, OPENCODE_CONFIG: undefined, OPENCODE_CONFIG_CONTENT: undefined, XDG_CONFIG_HOME: directory, XDG_DATA_HOME: directory, XDG_STATE_HOME: directory });
const piArgs = (model: string) => { const [provider, id] = splitModel(model); return ['-p', '--provider', provider, '--model', id, '--no-session', '--no-builtin-tools', '--no-skills', '--no-context-files']; };
async function inTemporary<T>(use: (directory: string) => Promise<T>) {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-free-model-'));
  try { return await use(directory); } finally { await rm(directory, { recursive: true, force: true }); }
}
/**
 * Lists the free models installed harness CLIs reach on their own (docs/router.md):
 * OpenCode's anonymous free models, then the free models of the person's Pi providers.
 */
export async function listFreeModels(reach: { openCode: boolean; pi: boolean }, run = runHarness, signal?: AbortSignal): Promise<FreeModel[]> {
  signal?.throwIfAborted();
  const registry = publishedRegistry(readEffectiveRegistry(configRoot()));
  const found: FreeModel[] = [];
  if (reach.openCode) {
    // Anonymous OpenCode lists only the free models it can reach.
    const text = await inTemporary(directory => {
      signal?.throwIfAborted();
      return run('opencode', ['models', 'opencode'], openCodeAlone(directory), 45000, { cwd: directory, ...(signal ? { signal } : {}) });
    }).catch(() => { signal?.throwIfAborted(); return ''; });
    const listed = new Set(text.split('\n').map(line => line.trim()));
    const ordered = admittedModels('opencode', registry).map(id => `opencode/${id}`).filter(id => listed.has(id));
    found.push(...ordered.map(model => ({ harness: 'opencode' as const, model })));
  }
  signal?.throwIfAborted();
  if (reach.pi) {
    await inTemporary(async directory => {
      const providers = await ownPiConfig(directory);
      signal?.throwIfAborted();
      const text = await run('pi', ['--offline', '--list-models'], { PI_CODING_AGENT_DIR: directory }, 45000, { cwd: directory, ...(signal ? { signal } : {}) });
      for (const line of text.split('\n').slice(1)) {
        const [provider, id] = line.trim().split(/\s+/);
        if (!provider || !id || !admittedModels(provider, registry).includes(id)) continue;
        // A provider on this machine (Grunt itself) is not a model of Pi's own.
        if (loopbackURL((providers[provider] as { baseUrl?: unknown } | undefined)?.baseUrl)) continue;
        found.push({ harness: 'pi', model: `${provider}/${id}` });
      }
    }).catch(() => { signal?.throwIfAborted(); });
  }
  signal?.throwIfAborted();
  if (!found.length) throw new SourceError('refused', 'Installed harnesses list no admitted model');
  return found;
}
// One short request on a free model, in the same isolated configuration a signup uses.
export const probeFreeModel = (free: FreeModel, signal?: AbortSignal, run = runHarness) => inTemporary(async directory => {
  if (free.harness === 'opencode') return run('opencode', ['run', '--pure', '--print-logs', '-m', free.model, prompt('OpenCode')], openCodeAlone(directory), 45000, { cwd: directory, ...(signal ? { signal } : {}) });
  await ownPiConfig(directory);
  return run('pi', [...piArgs(free.model), prompt('Pi')], { PI_CODING_AGENT_DIR: directory }, 45000, { cwd: directory, ...(signal ? { signal } : {}) });
});

// `model` runs OpenCode or Pi on a free model it reaches on its own instead of on model grunt.
export const signupHarness = (harness: Harness, port: number, run = runHarness, model?: string): SignupAgent => async input => {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-signup-'));
  const endpoint = await signupMcp(input);
  try {
    const prompt = [
      `Set up the free ${input.service} provider at ${new URL(input.url).origin}.`, input.goal,
      'Call Squire operate_drive first. If Jev is unsure or needs a value, observe the current page and choose an offered answer or take one observed browser step. Resume operate_drive.',
      'On OAuth not_attempted or Retry oauth_login, wait and retry. Never repeat a dispatched OAuth click.',
      'Use only the existing Squire-connected identity. Never type secrets or select payment, an upgrade or billing changes.',
      SIGNUP_CONSENTS,
      'Stop on refusal, and stop when a step needs the person (SMS, passkey or another verification Squire cannot do): no one is watching this browser.',
      'Capture any requested key directly into the Squire vault with operate_extract store. If no value is found, pass capture {store, source: {role: "textbox" or "code", name}} for the revealed key field; if storage is unresolved, retry with the returned capture write_id. Never read or return a raw secret. Report only whether Squire completed.',
      'When operate_drive returns status complete, Squire has already stored any requested key in the vault: stop calling tools and report completion. Use operate_extract only when Squire says a key was not stored.'
    ].join('\n');
    const prepare = harness.prepareSignup ?? HARNESSES.find(item => item.id === harness.id)?.prepareSignup;
    if (!prepare) throw new Error(`Unsupported signup harness: ${harness.id}`);
    const { args, env } = await prepare({ directory, port, endpoint, prompt, ...(model !== undefined ? { model } : {}) });
    await run(harness.binary, args, env, 240000, { cwd: directory, signal: input.signal });
  } finally {
    endpoint.close();
    await rm(directory, { recursive: true, force: true });
  }
};
const freeModelSignup = (free: FreeModel, port: number, run = runHarness) => signupHarness(HARNESSES.find(harness => harness.id === free.harness)!, port, run, free.model);
// Hands the same signup to the next driver when one cannot run (no model, quota,
// upstream failure, unavailable CLI); the last driver's failure is returned.
// A driver that made no tool call is replaced by a fresh start. Once one has
// acted, the next continues the same Squire signup session and never starts over.
const SIGNUP_HANDOFF = 'Another driver already worked on this signup in the same Squire browser session. Continue it from the current page with operate_drive; never start the signup over or create another account.';
export const nextDriver = (first: SignupAgent, ...rest: SignupAgent[]): SignupAgent => async input => {
  let acted = false;
  const tracked = { ...input, call: (name: string, args: Parameters<typeof input.call>[1]) => { acted = true; return input.call(name, args); } };
  for (const [index, driver] of [first, ...rest].entries()) {
    try { return await driver(acted ? { ...tracked, goal: `${input.goal}\n${SIGNUP_HANDOFF}` } : tracked); }
    catch (error) {
      input.signal.throwIfAborted();
      if (index === rest.length || !signupOperatorUnavailable(setupFailureReason(error))) throw error;
    }
  }
};
/**
 * The daemon's signup driver (docs/router.md): the first harness on model grunt
 * while an open tool-capable route can take it, then every free model an
 * installed harness CLI reaches on its own. Undefined means Squire drives alone.
 */
export async function signupDriver(port: number, options: { routed: boolean; openCode: boolean; list?: typeof listFreeModels; run?: typeof runHarness }): Promise<SignupAgent | undefined> {
  const [harness] = options.routed ? await detectHarnesses() : [];
  const routed = harness ? signupHarness(harness, port, options.run) : undefined;
  const reach = { openCode: options.openCode && await onPath('opencode'), pi: await onPath('pi') };
  // Listed when a signup needs it, so a pass with a working route never runs the CLIs.
  const free: SignupAgent | undefined = reach.openCode || reach.pi ? async input => {
    const [first, ...rest] = (await (options.list ?? listFreeModels)(reach, options.run, input.signal)).map(model => freeModelSignup(model, port, options.run));
    if (!first) throw new Error('Free harness model pool unavailable');
    await nextDriver(first, ...rest)(input);
  } : undefined;
  return routed && free ? nextDriver(routed, free) : routed ?? free;
}
