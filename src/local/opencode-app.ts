import { access, lstat, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'jsonc-parser';
import { bundledRegistry, isDeclarativeAppAdapter, resolveRegistryMigrations } from '../registry.js';
import type { Registry } from '../registry.js';
import { ACP_NATIVE_TOOL_NAMES } from './acp-client.js';
import { DeclarativeApp } from './declarative-app.js';
import { MetadataFlights } from './metadata-flight.js';
import { preferredLiveModel } from './model-catalog.js';
import { executable } from './multiplexer.js';
import { readOpenCodeCatalog } from './opencode-catalog.js';
import { hasOwnerMode } from './private-file.js';
import { noModelRefusal, SourceError } from './source-contract.js';
import type { Source } from './source-contract.js';
import { Sources } from './source.js';

const runtimePluginFile = 'grunt-opencode-runtime.mjs';
const runtimeReadyFile = '.grunt-opencode-ready';
// This plugin runs inside OpenCode. Native tool schemas remain available to the
// model, while the execution hook denies everything except Grunt's MCP tools.
export const openCodeRuntimePlugin = `
import { writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';

const report = line => writeSync(2, line + '\\n');
const nativeToolNames = new Set(${JSON.stringify(ACP_NATIVE_TOOL_NAMES)});
const maxUsageLineChars = 256 * 1024;
const maxErrorInspectBytes = 65536;
const nonNegInt = value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

const reportUsage = (usage, reqId) => {
  if (!usage) return false;
  const inputTokens = nonNegInt(usage.inputTokens);
  const outputTokens = nonNegInt(usage.outputTokens);
  if (inputTokens === undefined || outputTokens === undefined) return false;
  const cached = nonNegInt(usage.cachedInputTokens);
  const reasoning = nonNegInt(usage.reasoningTokens);
  const payload = {
    ...(typeof reqId === 'number' && Number.isSafeInteger(reqId) && reqId > 0 ? { id: reqId } : {}),
    inputTokens,
    outputTokens,
    ...(cached !== undefined && cached <= inputTokens ? { cachedInputTokens: cached } : {}),
    ...(reasoning !== undefined ? { reasoningTokens: reasoning } : {})
  };
  const line = 'GRUNT_ACP_USAGE ' + JSON.stringify(payload);
  if (line.length <= 4096) {
    report(line);
    return true;
  }
  return false;
};

const extractWireUsage = (obj, state) => {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;
  if (obj.type === 'message_start' && obj.message?.usage) {
    const u = obj.message.usage;
    const base = nonNegInt(u.input_tokens);
    const cacheRead = nonNegInt(u.cache_read_input_tokens);
    const cacheWrite = nonNegInt(u.cache_creation_input_tokens);
    if (base !== undefined) {
      state.anthropicInput = base + (cacheRead ?? 0) + (cacheWrite ?? 0);
      if (cacheRead !== undefined) state.anthropicCached = cacheRead;
    }
    const out = nonNegInt(u.output_tokens);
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
  if (obj.type === 'message_delta' && obj.usage) {
    const u = obj.usage;
    const base = nonNegInt(u.input_tokens);
    const cacheRead = nonNegInt(u.cache_read_input_tokens);
    const cacheWrite = nonNegInt(u.cache_creation_input_tokens);
    if (base !== undefined) {
      state.anthropicInput = base + (cacheRead ?? 0) + (cacheWrite ?? 0);
      if (cacheRead !== undefined) state.anthropicCached = cacheRead;
    }
    const out = nonNegInt(u.output_tokens);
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
  const u = obj.usage ?? obj.response?.usage;
  if (u && typeof u === 'object' && !Array.isArray(u)) {
    const isAnthropic = obj.type === 'message' && (u.cache_read_input_tokens !== undefined || u.cache_creation_input_tokens !== undefined);
    const rawIn = nonNegInt(u.prompt_tokens) ?? nonNegInt(u.input_tokens);
    const rawOut = nonNegInt(u.completion_tokens) ?? nonNegInt(u.output_tokens);
    if (rawIn !== undefined && rawOut !== undefined) {
      const cacheRead = nonNegInt(u.cache_read_input_tokens);
      const cacheWrite = nonNegInt(u.cache_creation_input_tokens);
      const inputTokens = isAnthropic ? rawIn + (cacheRead ?? 0) + (cacheWrite ?? 0) : rawIn;
      const cached = isAnthropic
        ? cacheRead
        : (nonNegInt(u.prompt_tokens_details?.cached_tokens) ?? nonNegInt(u.input_tokens_details?.cached_tokens) ?? nonNegInt(u.prompt_cache_hit_tokens) ?? nonNegInt(u.cached_tokens));
      const reasoning = nonNegInt(u.completion_tokens_details?.reasoning_tokens) ?? nonNegInt(u.output_tokens_details?.reasoning_tokens) ?? nonNegInt(u.reasoning_tokens);
      state.usage = {
        inputTokens,
        outputTokens: rawOut,
        ...(cached !== undefined && cached <= inputTokens ? { cachedInputTokens: cached } : {}),
        ...(reasoning !== undefined ? { reasoningTokens: reasoning } : {})
      };
      return;
    }
  }
  const gm = obj.usageMetadata ?? obj.response?.usageMetadata;
  if (gm && typeof gm === 'object' && !Array.isArray(gm)) {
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
};

const extractEventTokens = tokens => {
  if (!tokens || typeof tokens !== 'object' || Array.isArray(tokens)) return undefined;
  const rawIn = nonNegInt(tokens.input);
  const rawOut = nonNegInt(tokens.output);
  if (rawIn === undefined || rawOut === undefined) return undefined;
  const cacheRead = nonNegInt(tokens.cache?.read);
  const cacheWrite = nonNegInt(tokens.cache?.write);
  const reasoning = nonNegInt(tokens.reasoning);
  const inputTokens = rawIn + (cacheRead ?? 0) + (cacheWrite ?? 0);
  const outputTokens = rawOut + (reasoning ?? 0);
  if (inputTokens === 0 && outputTokens === 0) return undefined;
  return {
    inputTokens,
    outputTokens,
    ...(cacheRead !== undefined && cacheRead <= inputTokens ? { cachedInputTokens: cacheRead } : {}),
    ...(reasoning !== undefined ? { reasoningTokens: reasoning } : {})
  };
};

const createJsonScanner = () => {
  const maxKeyChars = 32;
  const maxFieldChars = 16384;
  let rootState = 'init', depth = 0, inString = false, escaped = false;
  const expectingKey = [false, false], waitingColon = [false, false], currentKey = ['', ''];
  let readingKeyLevel = -1, keyBuf = '', keyOversized = false, enteringResponse = false, inResponseObject = false;
  let capturingObj, captureTargetDepth = 0, captureStarted = false, captureBuf = '', captureOversized = false;
  let capturingType = false, readingType = false, typeBuf = '', rootType, usageObj, usageMetadataObj, responseUsageObj, responseUsageMetadataObj;
  const activeLevel = () => depth === 1 ? 0 : depth === 2 && inResponseObject ? 1 : -1;
  return {
    write(chunk) {
      if (rootState === 'other') return;
      for (let i = 0; i < chunk.length; i++) {
        const ch = chunk[i];
        if (rootState === 'init') {
          if (ch === ' ' || ch === '\\t' || ch === '\\r' || ch === '\\n' || ch === '\\ufeff') continue;
          if (ch === '{') { rootState = 'object'; depth = 1; expectingKey[0] = true; }
          else { rootState = 'other'; return; }
          continue;
        }
        if (capturingObj) {
          if (captureStarted) {
            if (!captureOversized) {
              if (captureBuf.length < maxFieldChars) captureBuf += ch;
              else { captureOversized = true; captureBuf = ''; }
            }
          } else if (depth === captureTargetDepth && !inString && ch === '{') {
            captureStarted = true; captureBuf = '{'; captureOversized = false;
          }
        }
        if (inString) {
          if (escaped) {
            escaped = false;
            if (readingKeyLevel !== -1 && !keyOversized && keyBuf.length < maxKeyChars) keyBuf += ch;
            else if (readingKeyLevel !== -1) keyOversized = true;
            else if (readingType && typeBuf.length < maxKeyChars) typeBuf += ch;
            continue;
          }
          if (ch === '\\\\') { escaped = true; continue; }
          if (ch === '"') {
            inString = false;
            if (readingKeyLevel !== -1) { currentKey[readingKeyLevel] = keyOversized ? '' : keyBuf; waitingColon[readingKeyLevel] = true; readingKeyLevel = -1; }
            else if (readingType) { readingType = false; capturingType = false; rootType = typeBuf; }
            continue;
          }
          if (readingKeyLevel !== -1) {
            if (!keyOversized && keyBuf.length < maxKeyChars) keyBuf += ch;
            else keyOversized = true;
          } else if (readingType && typeBuf.length < maxKeyChars) typeBuf += ch;
          continue;
        }
        if (ch === '"') {
          inString = true;
          const level = activeLevel();
          if (level !== -1 && expectingKey[level]) { expectingKey[level] = false; readingKeyLevel = level; keyBuf = ''; keyOversized = false; }
          else if (depth === 1 && capturingType) { readingType = true; typeBuf = ''; }
          else {
            if (depth === 1 && enteringResponse) enteringResponse = false;
            if (capturingObj && !captureStarted && depth === captureTargetDepth) capturingObj = undefined;
          }
          continue;
        }
        if (ch === '{' || ch === '[') {
          if (depth === 1 && capturingType) capturingType = false;
          if (depth === 1 && enteringResponse) {
            enteringResponse = false;
            if (ch === '{') { inResponseObject = true; expectingKey[1] = true; waitingColon[1] = false; currentKey[1] = ''; }
          }
          if (capturingObj && !captureStarted && depth === captureTargetDepth && ch === '[') capturingObj = undefined;
          depth++;
          continue;
        }
        if (ch === '}' || ch === ']') {
          depth--;
          if (capturingObj && captureStarted && depth === captureTargetDepth && ch === '}') {
            const field = capturingObj; capturingObj = undefined; captureStarted = false;
            if (!captureOversized) {
              try {
                const parsed = JSON.parse(captureBuf);
                if (field === 'usage') usageObj = parsed;
                else if (field === 'usageMetadata') usageMetadataObj = parsed;
                else if (field === 'response.usage') responseUsageObj = parsed;
                else responseUsageMetadataObj = parsed;
              } catch {}
            }
            captureBuf = '';
          } else if (capturingObj && !captureStarted && depth < captureTargetDepth) capturingObj = undefined;
          if (inResponseObject && depth === 1 && ch === '}') {
            inResponseObject = false; expectingKey[1] = false; waitingColon[1] = false; currentKey[1] = '';
          }
          if (depth <= 0) { rootState = 'other'; return; }
          continue;
        }
        const level = activeLevel();
        if (level !== -1) {
          if (ch === ':' && waitingColon[level]) {
            waitingColon[level] = false;
            const key = currentKey[level];
            if (key === 'usage' || key === 'usageMetadata') {
              capturingObj = level === 0 ? key : (key === 'usage' ? 'response.usage' : 'response.usageMetadata');
              captureTargetDepth = depth; captureStarted = false; captureBuf = ''; captureOversized = false;
            } else if (level === 0 && key === 'type') {
              capturingType = true; readingType = false; typeBuf = '';
            } else if (level === 0 && key === 'response') {
              enteringResponse = true;
            }
          } else if (ch === ',') {
            if (capturingObj && !captureStarted && depth === captureTargetDepth) capturingObj = undefined;
            if (level === 0) { capturingType = false; enteringResponse = false; }
            waitingColon[level] = false; expectingKey[level] = true; currentKey[level] = '';
          }
        }
      }
    },
    result() {
      const hasNested = responseUsageObj !== undefined || responseUsageMetadataObj !== undefined;
      if (usageObj === undefined && usageMetadataObj === undefined && !hasNested) return undefined;
      return {
        ...(rootType === undefined ? {} : { type: rootType }),
        ...(usageObj === undefined ? {} : { usage: usageObj }),
        ...(usageMetadataObj === undefined ? {} : { usageMetadata: usageMetadataObj }),
        ...(hasNested ? {
          response: {
            ...(responseUsageObj === undefined ? {} : { usage: responseUsageObj }),
            ...(responseUsageMetadataObj === undefined ? {} : { usageMetadata: responseUsageMetadataObj })
          }
        } : {})
      };
    }
  };
};

const peekPrefix = async (response, maxBytes) => {
  const isJsonContentType = (response.headers.get('content-type') || '').toLowerCase().includes('json');
  if (!response.body) return { text: '', json: undefined, complete: true, isJsonContentType, toStream: () => null, cancel: async () => {} };
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0, done = false;
  try {
    while (total <= maxBytes) {
      const part = await reader.read();
      if (part.done) { done = true; break; }
      if (part.value?.byteLength) { chunks.push(part.value); total += part.value.byteLength; }
    }
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  }
  const combined = new Uint8Array(Math.min(total, maxBytes));
  let offset = 0;
  for (const chunk of chunks) {
    const take = Math.min(chunk.byteLength, combined.byteLength - offset);
    if (take > 0) { combined.set(chunk.subarray(0, take), offset); offset += take; }
    if (offset >= combined.byteLength) break;
  }
  const text = new TextDecoder('utf-8').decode(combined);
  const complete = done && total <= maxBytes;
  let json;
  if (complete && text.trim()) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) json = parsed;
    } catch {}
  }
  return {
    text,
    json,
    complete,
    isJsonContentType,
    cancel: async () => {
      try { await reader.cancel(); } catch {}
      try { reader.releaseLock(); } catch {}
    },
    toStream: () => new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        if (done) { try { reader.releaseLock(); } catch {} controller.close(); }
      },
      async pull(controller) {
        if (done) return;
        try {
          const part = await reader.read();
          if (part.done) { done = true; try { reader.releaseLock(); } catch {} controller.close(); }
          else controller.enqueue(part.value);
        } catch (error) { controller.error(error); }
      },
      cancel(reason) { return reader.cancel(reason).catch(() => {}); }
    })
  };
};

const extractJsonErrorFieldsFromObject = obj => {
  let param;
  const messages = [], details = [], types = [];
  const readDetails = raw => {
    if (!Array.isArray(raw)) return;
    for (const item of raw) {
      if (details.length >= 32) break;
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const loc = Array.isArray(item.loc) ? item.loc.filter(p => typeof p === 'string').slice(0, 16) : [];
      const type = typeof item.type === 'string' ? item.type.slice(0, 128) : undefined;
      const msg = typeof item.msg === 'string' ? item.msg.slice(0, 2048) : undefined;
      details.push({ loc, type, msg });
    }
  };
  const readErrorObj = raw => {
    if (typeof raw.param === 'string') param = raw.param.slice(0, 128);
    if (typeof raw.message === 'string') messages.push(raw.message.slice(0, 4096));
    if (typeof raw.detail === 'string') messages.push(raw.detail.slice(0, 4096));
    else if (Array.isArray(raw.detail)) readDetails(raw.detail);
    if (typeof raw.type === 'string') types.push(raw.type.slice(0, 128));
    if (typeof raw.code === 'string') types.push(raw.code.slice(0, 128));
  };
  for (const key of ['error', 'message']) {
    const val = obj[key];
    if (typeof val === 'string') messages.push(val.slice(0, 4096));
    else if (val && typeof val === 'object' && !Array.isArray(val)) readErrorObj(val);
  }
  if (typeof obj.detail === 'string') messages.push(obj.detail.slice(0, 4096));
  else if (Array.isArray(obj.detail)) readDetails(obj.detail);
  if (typeof obj.type === 'string') types.push(obj.type.slice(0, 128));
  if (typeof obj.code === 'string') types.push(obj.code.slice(0, 128));
  return { isJsonObject: true, param, messages, details, types };
};

const extractJsonErrorFields = text => {
  let i = 0;
  const n = text.length;
  let malformed = false;
  const fail = () => ({ isJsonObject: true, malformed: true, messages: [], details: [], types: [] });
  const skipWs = () => {
    while (i < n && (text[i] === ' ' || text[i] === '\\t' || text[i] === '\\r' || text[i] === '\\n' || text[i] === '\\ufeff')) i++;
  };
  const readString = (maxLen = 4096) => {
    if (text[i] !== '"') return '';
    i++;
    let out = '';
    while (i < n) {
      const ch = text[i++];
      if (ch === '"') return out;
      if (ch === '\\\\') {
        if (i >= n) return out;
        const esc = text[i++];
        let decoded = esc;
        if (esc === 'n') decoded = '\\n';
        else if (esc === 'r') decoded = '\\r';
        else if (esc === 't') decoded = '\\t';
        else if (esc === 'b') decoded = '\\b';
        else if (esc === 'f') decoded = '\\f';
        else if (esc === 'u' && i + 4 <= n) {
          const hex = text.slice(i, i + 4);
          if (/^[0-9a-fA-F]{4}$/.test(hex)) { decoded = String.fromCharCode(parseInt(hex, 16)); i += 4; }
        }
        if (out.length < maxLen) out += decoded;
        continue;
      }
      if (out.length < maxLen) out += ch;
    }
    return out;
  };
  const skipValue = () => {
    skipWs();
    if (i >= n) return true;
    const ch = text[i];
    if (ch === '"') { readString(0); return true; }
    if (ch === '{' || ch === '[') {
      let depth = 0, inStr = false, esc = false;
      while (i < n) {
        const c = text[i++];
        if (inStr) {
          if (esc) { esc = false; continue; }
          if (c === '\\\\') { esc = true; continue; }
          if (c === '"') inStr = false;
          continue;
        }
        if (c === '"') { inStr = true; continue; }
        if (c === '{' || c === '[') depth++;
        else if (c === '}' || c === ']') { depth--; if (depth <= 0) return true; }
      }
      return true;
    }
    const start = i;
    while (i < n && text[i] !== ',' && text[i] !== '}' && text[i] !== ']' && text[i] !== ' ' && text[i] !== '\\t' && text[i] !== '\\r' && text[i] !== '\\n') i++;
    if (i === start) { malformed = true; return false; }
    return true;
  };
  const readStringArray = () => {
    const arr = [];
    if (text[i] !== '[') { malformed = true; return arr; }
    i++;
    while (i < n && !malformed) {
      skipWs();
      if (i >= n) break;
      if (text[i] === ']') { i++; break; }
      if (text[i] === ',') { i++; continue; }
      const before = i;
      if (text[i] === '"') { if (arr.length < 16) arr.push(readString(128)); else readString(0); }
      else if (!skipValue()) return arr;
      if (i <= before) { malformed = true; return arr; }
    }
    return arr;
  };
  skipWs();
  if (i >= n || text[i] !== '{') return { isJsonObject: false, messages: [], details: [], types: [] };
  i++;
  let param;
  const messages = [], details = [], types = [];
  const readDetailArray = () => {
    if (text[i] !== '[') { malformed = true; return; }
    i++;
    while (i < n && !malformed) {
      skipWs();
      if (i >= n) break;
      if (text[i] === ']') { i++; break; }
      if (text[i] === ',') { i++; continue; }
      const before = i;
      if (text[i] === '{') {
        i++;
        let loc = [], type, msg;
        while (i < n && !malformed) {
          skipWs();
          if (i >= n) break;
          if (text[i] === '}') { i++; break; }
          if (text[i] === ',') { i++; continue; }
          if (text[i] !== '"') { malformed = true; return; }
          const innerBefore = i;
          const k = readString(32);
          skipWs();
          if (i >= n) break;
          if (text[i] !== ':') { malformed = true; return; }
          i++; skipWs();
          if (i >= n) break;
          if (k === 'loc' && text[i] === '[') loc = readStringArray();
          else if (k === 'type' && text[i] === '"') type = readString(128);
          else if (k === 'msg' && text[i] === '"') msg = readString(2048);
          else if (!skipValue()) return;
          if (i <= innerBefore) { malformed = true; return; }
        }
        if (malformed) return;
        if (details.length < 32) details.push({ loc, type, msg });
      } else if (!skipValue()) {
        return;
      }
      if (i <= before) { malformed = true; return; }
    }
  };
  const readErrorObject = () => {
    if (text[i] !== '{') { malformed = true; return; }
    i++;
    while (i < n && !malformed) {
      skipWs();
      if (i >= n) break;
      if (text[i] === '}') { i++; break; }
      if (text[i] === ',') { i++; continue; }
      if (text[i] !== '"') { malformed = true; return; }
      const before = i;
      const k = readString(32);
      skipWs();
      if (i >= n) break;
      if (text[i] !== ':') { malformed = true; return; }
      i++; skipWs();
      if (i >= n) break;
      if (k === 'param' && text[i] === '"') param = readString(128);
      else if (k === 'message' && text[i] === '"') messages.push(readString(4096));
      else if (k === 'detail') {
        if (text[i] === '"') messages.push(readString(4096));
        else if (text[i] === '[') readDetailArray();
        else if (!skipValue()) return;
      } else if ((k === 'type' || k === 'code') && text[i] === '"') types.push(readString(128));
      else if (!skipValue()) return;
      if (i <= before) { malformed = true; return; }
    }
  };
  while (i < n && !malformed) {
    skipWs();
    if (i >= n) break;
    if (text[i] === '}') break;
    if (text[i] === ',') { i++; continue; }
    if (text[i] !== '"') { malformed = true; break; }
    const before = i;
    const key = readString(64);
    skipWs();
    if (i >= n) break;
    if (text[i] !== ':') { malformed = true; break; }
    i++; skipWs();
    if (i >= n) break;
    if (key === 'error' || key === 'message') {
      if (text[i] === '"') messages.push(readString(4096));
      else if (text[i] === '{') readErrorObject();
      else if (!skipValue()) break;
    } else if (key === 'detail') {
      if (text[i] === '"') messages.push(readString(4096));
      else if (text[i] === '[') readDetailArray();
      else if (!skipValue()) break;
    } else if ((key === 'type' || key === 'code') && text[i] === '"') types.push(readString(128));
    else if (!skipValue()) break;
    if (i <= before) { malformed = true; break; }
  }
  if (malformed) return fail();
  return { isJsonObject: true, param, messages, details, types };
};

const streamOptionsFieldRe = /^(?:stream_options(?:\\.include_usage)?|include_usage)$/i;
const streamOptionsBeforeRe = /(?:unknown|unrecognized|unsupported|unexpected|invalid|forbidden|disallowed|extra(?:\\s+inputs?)?|additional\\s+propert(?:y|ies)|not\\s+(?:permitted|allowed|supported)|does\\s+not\\s+support|cannot\\s+(?:be\\s+used|use)|rejected?)[^\\n.{}]{0,60}\\b(?:stream_options(?:\\.include_usage)?|include_usage)\\b/i;
const streamOptionsAfterRe = /\\b(?:stream_options(?:\\.include_usage)?|include_usage)\\b[^\\n.{}]{0,60}(?:unknown|unrecognized|unsupported|unexpected|invalid|forbidden|disallowed|extra(?:\\s+inputs?)?|additional\\s+propert(?:y|ies)|not\\s+(?:permitted|allowed|supported)|does\\s+not\\s+support|cannot\\s+(?:be\\s+used|use)|rejected?)/i;
const matchesStreamOptionsMessage = text => streamOptionsBeforeRe.test(text) || streamOptionsAfterRe.test(text);
const structuredPolicyCodeRe = /^(?:content[ _-](?:policy(?:[ _-](?:refused|violation))?|filter(?:ed)?|safety)|prompt[ _-]policy(?:[ _-](?:refused|violation))?|ContentFilterError|PolicyError|policy[ _-](?:refused|violation))$/i;
const policySignalRe = /ContentFilterError|PolicyError|content[ _-]policy|content[ _-]filter|prompt[ _-]policy|prompt (?:was )?(?:refused|blocked|rejected)|refused (?:the|this) prompt/i;
const isPolicyCode = value => structuredPolicyCodeRe.test(value.trim()) || policySignalRe.test(value);
const isStreamOptionsRejection = prefix => {
  const trimmed = prefix.text.trimStart();
  const looksLikeJson = prefix.isJsonContentType || trimmed.startsWith('{') || trimmed.startsWith('[');
  let fields;
  if (prefix.complete) {
    if (prefix.json) {
      fields = extractJsonErrorFieldsFromObject(prefix.json);
    } else if (looksLikeJson) {
      return false;
    } else {
      if (policySignalRe.test(prefix.text)) return false;
      return matchesStreamOptionsMessage(prefix.text);
    }
  } else {
    fields = extractJsonErrorFields(prefix.text);
    if (!fields.isJsonObject) {
      if (looksLikeJson) return false;
      if (policySignalRe.test(prefix.text)) return false;
      return matchesStreamOptionsMessage(prefix.text);
    }
  }
  if (fields.malformed) return false;
  if (fields.types.some(isPolicyCode)) return false;
  if (fields.details.some(d => (d.type && isPolicyCode(d.type)) || (d.msg && policySignalRe.test(d.msg)))) return false;
  if (fields.messages.some(m => policySignalRe.test(m))) return false;
  if (fields.param && streamOptionsFieldRe.test(fields.param.trim())) return true;
  for (const detail of fields.details) {
    const targetsField = detail.loc.some(part => streamOptionsFieldRe.test(part));
    const detailText = (detail.type || '') + ' ' + (detail.msg || '');
    if (targetsField && /(?:extra|forbidden|unknown|unrecognized|unsupported|unexpected|invalid|not\\s+(?:permitted|allowed|supported))/i.test(detailText)) return true;
    if (detail.msg && matchesStreamOptionsMessage(detail.msg)) return true;
  }
  return fields.messages.some(matchesStreamOptionsMessage);
};

export default async ({ directory }) => {
  let nextRequestAllowed = true;
  let received;
  let deniedNativeTool;
  let continuedAfterDenial = false;
  let fetchEmittedUsage = false;
  let requestSeq = 0;
  let activeReqId = 0;
  const reportedEvents = new Set();
  return {
    config(config) {
      const provider = config.provider.opencode;
      provider.options ??= {};
      provider.options.fetch = async (input, init) => {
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
        const url = String(typeof input === 'string' ? input : input?.url ?? '');
        if (typeof init?.body === 'string') {
          try {
            const parsed = JSON.parse(init.body);
            if (parsed && typeof parsed === 'object' && parsed.stream === true) {
              isStreamRequest = true;
              if (url.includes('/chat/completions')) {
                const so = parsed.stream_options && typeof parsed.stream_options === 'object' ? parsed.stream_options : {};
                if (so.include_usage !== true && so.include_usage !== false) {
                  parsed.stream_options = { ...so, include_usage: true };
                  const headers = new Headers(init.headers);
                  headers.delete('content-length');
                  requestInit = { ...init, headers, body: JSON.stringify(parsed) };
                  injectedStreamOptions = true;
                }
              }
            }
          } catch {}
        }
        let response = await fetch(input, requestInit);
        if (response.status === 400 && injectedStreamOptions) {
          const prefix = await peekPrefix(response, maxErrorInspectBytes).catch(() => undefined);
          if (prefix) {
            if (isStreamOptionsRejection(prefix)) {
              void prefix.cancel();
              response = await fetch(input, init);
            } else {
              response = new Response(prefix.toStream(), { status: response.status, statusText: response.statusText, headers: response.headers });
            }
          }
        }
        received = { statusCode: response.status, responseHeaders: { 'retry-after': response.headers.get('retry-after') } };
        if (response.status >= 200 && response.status < 300 && response.body) {
          const reqId = ++requestSeq;
          activeReqId = reqId;
          report('GRUNT_ACP_USAGE_START ' + reqId);
          const contentType = (response.headers.get('content-type') || '').toLowerCase();
          const isSse = contentType.includes('text/event-stream') || (isStreamRequest && !contentType.includes('application/json'));
          const maxReadAheadBytes = 64 * 1024;
          const maxReadAheadChunks = 2;
          const reader = response.body.getReader();
          const decoder = new TextDecoder('utf-8');
          const jsonScanner = isSse ? undefined : createJsonScanner();
          const state = {};
          let lineBuffer = '', lineOversized = false, emitted = false, ended = false;
          let reading = false, eof = false, cancelled = false, pullCount = 0;
          let streamController;
          const pendingChunks = [];
          let queuedBytes = 0;
          const finishTap = () => {
            if (ended) return;
            ended = true;
            try { reader.releaseLock(); } catch {}
            report('GRUNT_ACP_USAGE_END ' + reqId);
          };
          const emit = () => {
            if (emitted || !state.usage) return;
            if (reportUsage(state.usage, reqId)) {
              emitted = true;
              if (activeReqId === reqId) fetchEmittedUsage = true;
            }
          };
          const parseSseLine = rawLine => {
            const line = rawLine.endsWith('\\r') ? rawLine.slice(0, -1) : rawLine;
            if (!line.startsWith('data:')) return;
            const payload = line.slice(5).trim();
            if (!payload) return;
            if (payload === '[DONE]') { emit(); return; }
            try {
              const parsed = JSON.parse(payload);
              extractWireUsage(parsed, state);
              if (parsed?.type === 'message_stop' || parsed?.type === 'response.completed' || parsed?.type === 'response.incomplete') emit();
            } catch {}
          };
          const processChunk = value => {
            if (!value?.byteLength) return;
            const text = decoder.decode(value, { stream: true });
            if (!text) return;
            if (isSse) {
              const parts = text.split('\\n');
              if (parts.length === 1) {
                if (!lineOversized) {
                  lineBuffer += parts[0];
                  if (lineBuffer.length > maxUsageLineChars) { lineBuffer = ''; lineOversized = true; }
                }
              } else {
                if (!lineOversized) parseSseLine(lineBuffer + parts[0]);
                lineBuffer = ''; lineOversized = false;
                for (let i = 1; i < parts.length - 1; i++) parseSseLine(parts[i]);
                const tail = parts[parts.length - 1];
                if (tail.length > maxUsageLineChars) lineOversized = true;
                else lineBuffer = tail;
              }
            } else {
              jsonScanner.write(text);
            }
          };
          const flushTap = () => {
            const remaining = decoder.decode();
            if (isSse) {
              if (!lineOversized) {
                const full = lineBuffer + remaining;
                if (full) { for (const part of full.split('\\n')) parseSseLine(part); }
              }
              emit();
            } else {
              if (remaining) jsonScanner.write(remaining);
              const scanned = jsonScanner.result();
              if (scanned) { extractWireUsage(scanned, state); emit(); }
            }
          };
          const flushQueued = () => {
            if (!streamController || cancelled) return;
            while (pendingChunks.length && (streamController.desiredSize ?? 0) > 0) {
              const next = pendingChunks.shift();
              queuedBytes -= next.byteLength;
              streamController.enqueue(next);
            }
            if (eof && pendingChunks.length === 0) {
              try { streamController.close(); } catch {}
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
                if (part.value?.byteLength) {
                  processChunk(part.value);
                  if ((streamController.desiredSize ?? 0) > 0 && pendingChunks.length === 0) {
                    streamController.enqueue(part.value);
                  } else {
                    pendingChunks.push(part.value);
                    queuedBytes += part.value.byteLength;
                  }
                }
              } catch (error) {
                reading = false;
                eof = true;
                finishTap();
                if (!cancelled) { try { streamController.error(error); } catch {} }
                return;
              }
            }
          };
          const clientStream = new ReadableStream({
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
      writeFileSync(join(directory, ${JSON.stringify(runtimeReadyFile)}), '', { mode: 0o600 });
    },
    'tool.execute.before'({ tool }) {
      if (tool.startsWith('grunt_')) return;
      const name = nativeToolNames.has(tool) ? tool : undefined;
      deniedNativeTool ??= name ?? 'native';
      if (continuedAfterDenial) report('GRUNT_ACP_NATIVE_ACTION' + (name ? ' ' + name : ''));
      // OpenCode serializes the pre-execution failure as a matching tool error.
      throw new Error('The user rejected permission to use this specific tool call.');
    },
    'tool.execute.after'({ tool }) {
      if (tool.startsWith('grunt_')) nextRequestAllowed = true;
    },
    event({ event }) {
      const properties = event?.properties;
      if (!fetchEmittedUsage) {
        if (event?.type === 'message.part.updated' && properties?.part?.type === 'step-finish') {
          const part = properties.part;
          const key = part.id ? 'part:' + part.id : '';
          if (!key || !reportedEvents.has(key)) {
            const usage = extractEventTokens(part.tokens);
            if (usage && reportUsage(usage, activeReqId || undefined)) {
              if (key) reportedEvents.add(key);
              fetchEmittedUsage = true;
            }
          }
        } else if (event?.type === 'message.updated' && properties?.info?.role === 'assistant' && properties.info.time?.completed) {
          const info = properties.info;
          const key = info.id ? 'msg:' + info.id : '';
          if (!key || !reportedEvents.has(key)) {
            const usage = extractEventTokens(info.tokens);
            if (usage && reportUsage(usage, activeReqId || undefined)) {
              if (key) reportedEvents.add(key);
              fetchEmittedUsage = true;
            }
          }
        }
      }
      const status = properties?.status;
      if (event?.type === 'session.status' && status?.type === 'idle' && received?.statusCode < 400) {
        report('GRUNT_ACP_HTTP_' + received.statusCode);
        return;
      }
      const retry = event?.type === 'session.status' && status?.type === 'retry';
      if (event?.type !== 'session.error' && !retry) return;
      const error = properties?.error;
      if (error?.name === 'ContentFilterError') {
        report('GRUNT_ACP_POLICY_REFUSAL');
        return;
      }
      if (error?.name === 'ProviderAuthError') {
        report('GRUNT_ACP_AUTH_REQUIRED');
        return;
      }
      // Retry events omit the HTTP fields carried by the terminal error event.
      const data = error?.data?.statusCode ? error.data : received;
      if (data?.statusCode >= 400) {
        const retryAfter = data.responseHeaders?.['retry-after'] ?? '';
        report('GRUNT_ACP_HTTP_' + data.statusCode + ' ' + retryAfter.slice(0, 128));
      } else if (retry) {
        report('GRUNT_ACP_PROVIDER_ERROR');
      }
    },
  };
};
`;

export async function verifyOpenCode(source: Source, signal = AbortSignal.timeout(120000)) {
  const sources = new Sources([source]);
  try {
    await sources.complete({ model: 'opencode', cwd: process.cwd(), messages: [{ role: 'user', content: 'Reply only: grunt is ready. Do not use tools or change files.' }], tools: [], stream: false }, signal);
  } finally { await sources.close(); }
}

async function readOptional(path: string) {
  try { return await readFile(path, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return '{}';
  }
}

async function openCodeLogin(directory: string) {
  // Import the Zen login only. An old Grunt grant may include the former
  // relay URL, which must never become the app's provider endpoint.
  const grant = join(directory, 'opencode-free.json');
  const metadata = await lstat(grant).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (metadata?.isFile() && hasOwnerMode(metadata, 0o600)) {
    const key = parse(await readOptional(grant))?.provider?.opencode?.options?.apiKey;
    if (typeof key === 'string' && key) return { opencode: { type: 'api', key } };
  }
  const data = process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share');
  const login = parse(process.env.OPENCODE_AUTH_CONTENT || await readOptional(join(data, 'opencode', 'auth.json')))?.opencode;
  return login?.type === 'api' && typeof login.key === 'string' ? { opencode: { type: 'api', key: login.key } } : {};
}

export function openCodeApp(directory: string, models?: () => readonly string[] | undefined, registry: () => Registry = () => bundledRegistry, signupModel?: string) {
  const resolvedRegistry = () => resolveRegistryMigrations(registry());
  const catalogReads = new MetadataFlights(15000);
  return new DeclarativeApp('opencode', {
    directory,
    registry: resolvedRegistry,
    installOnDemand: async () => Boolean(await executable('opencode').catch(() => undefined)),
    adapter: () => {
      const entry = resolvedRegistry().adapters.find(adapter => adapter.id === 'opencode');
      return isDeclarativeAppAdapter(entry) ? entry : undefined;
    },
    allowAcpToolUpdates: true,
    launchEnv: async (adapter, workspace, hasProjectInstructions, hostWorkspace) => {
      const env = adapter.declarativeApp.env!;
      await writeFile(join(hostWorkspace, runtimePluginFile), openCodeRuntimePlugin, { mode: 0o600, flag: 'wx' });
      return {
        ...env,
        OPENCODE_AUTH_CONTENT: JSON.stringify(signupModel === undefined ? await openCodeLogin(directory) : {}),
        // Keep plugin discovery and native logs in the disposable workspace.
        HOME: workspace,
        XDG_CONFIG_HOME: join(workspace, 'config'),
        XDG_DATA_HOME: join(workspace, 'data'),
        XDG_STATE_HOME: join(workspace, 'state'),
        // The bundled plugin has no npm dependencies.
        npm_config_offline: 'true',
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          ...JSON.parse(env.OPENCODE_CONFIG_CONTENT!),
          plugin: [join(workspace, runtimePluginFile)],
          ...(hasProjectInstructions ? { instructions: [join(workspace, 'AGENTS.md')] } : {}),
        }),
      };
    },
    beforeAcpPrompt: async hostWorkspace => {
      await access(join(hostWorkspace, runtimeReadyFile)).catch(() => {
        throw new SourceError('upstream', 'OpenCode did not load its native tool guard');
      });
    },
    prepare: async (adapter, signal) => {
      const catalog = await catalogReads.run('models', shared => readOpenCodeCatalog(shared, fetch, signupModel === undefined ? 'coding' : 'signup'), signal);
      const model = signupModel === undefined
        ? preferredLiveModel(adapter, models?.(), Object.keys(catalog.models), resolvedRegistry())
        : Object.hasOwn(catalog.models, signupModel) ? signupModel : undefined;
      if (!model) throw noModelRefusal('OpenCode currently offers no allowlisted free models');
      const selected = `opencode/${model}`;
      return { ...adapter, model, models: [model], declarativeApp: { ...adapter.declarativeApp, env: {
        ...adapter.declarativeApp.env,
        OPENCODE_DB: ':memory:',
        OPENCODE_DISABLE_PROJECT_CONFIG: '1',
        OPENCODE_DISABLE_DEFAULT_PLUGINS: '1',
        OPENCODE_DISABLE_EXTERNAL_SKILLS: '1',
        OPENCODE_DISABLE_CLAUDE_CODE: '1',
        OPENCODE_DISABLE_AUTOCOMPACT: '1',
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          model: selected, small_model: selected, enabled_providers: ['opencode'],
          provider: { opencode: { whitelist: [model] } },
          // Keep the final deny rule path-scoped so OpenCode retains its tool
          // schemas. The wildcard and the execution hook deny native actions.
          permission: { '*': { '*': 'deny', './**': 'deny' }, 'grunt_*': 'allow' },
          agent: { title: { disable: true } },
          snapshot: false, share: 'disabled',
        }),
      } } };
    },
  });
}
