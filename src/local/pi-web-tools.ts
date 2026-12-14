import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isIP } from 'node:net';
import { isPublicResolvedAddress } from './ip-safety.js';
import { detectPiImageMime, resolveExistingPiPath } from './pi-file-utils.js';
import { resolveGruntBaseUrl } from './pi-resume.js';
import type { PiSessionContext, RuntimeEntry } from './pi-session-types.js';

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
export const GRUNT_TOOLS = ['look', 'web_search', 'web_fetch'];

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
  if (isIP(rawHost)) return isPublicResolvedAddress(rawHost) ? url : null;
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

export function registerGruntWebTools(registerTool: (tool: object) => void) {
  registerTool({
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

      if (!response.ok) {
        await response.body?.cancel?.().catch(() => {});
        return textResult(NO_VISION_MESSAGE);
      }

      let payload;
      try {
        const raw = await readBoundedResponseText(response, MAX_MCP_RESPONSE_BYTES, signal);
        if (raw === null) return textResult(NO_VISION_MESSAGE);
        payload = JSON.parse(raw);
      } catch (error) {
        if (signal?.aborted) throw error;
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

  registerTool({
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

  registerTool({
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
}
