export interface JsonUsageScannerResult {
  type?: string;
  usage?: unknown;
  usageMetadata?: unknown;
  response?: {
    usage?: unknown;
    usageMetadata?: unknown;
  };
}

export interface JsonUsageScanner {
  write(chunk: string): void;
  result(): JsonUsageScannerResult | undefined;
}

/**
 * Incrementally extracts top-level and `response`-nested usage/usageMetadata/type
 * fields from a JSON object stream in bounded memory.
 */
export function createJsonUsageScanner(): JsonUsageScanner {
  const maxKeyChars = 32;
  const maxFieldChars = 16384;
  let rootState: 'init' | 'object' | 'other' = 'init';
  let depth = 0;
  let inString = false;
  let escaped = false;
  const expectingKey: [boolean, boolean] = [false, false];
  const waitingColon: [boolean, boolean] = [false, false];
  const currentKey: [string, string] = ['', ''];
  let readingKeyLevel: -1 | 0 | 1 = -1;
  let keyBuf = '';
  let keyOversized = false;
  let enteringResponse = false;
  let inResponseObject = false;
  let capturingObj: 'usage' | 'usageMetadata' | 'response.usage' | 'response.usageMetadata' | undefined;
  let captureTargetDepth = 0;
  let captureStarted = false;
  let captureBuf = '';
  let captureOversized = false;
  let capturingType = false;
  let readingType = false;
  let typeBuf = '';
  let rootType: string | undefined;
  let usageObj: unknown;
  let usageMetadataObj: unknown;
  let responseUsageObj: unknown;
  let responseUsageMetadataObj: unknown;

  const activeLevel = (): -1 | 0 | 1 => depth === 1 ? 0 : depth === 2 && inResponseObject ? 1 : -1;

  const write = (chunk: string) => {
    if (rootState === 'other') return;
    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i]!;
      if (rootState === 'init') {
        if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\ufeff') continue;
        if (ch === '{') {
          rootState = 'object';
          depth = 1;
          expectingKey[0] = true;
        } else {
          rootState = 'other';
          return;
        }
        continue;
      }
      if (capturingObj) {
        if (captureStarted) {
          if (!captureOversized) {
            if (captureBuf.length < maxFieldChars) captureBuf += ch;
            else { captureOversized = true; captureBuf = ''; }
          }
        } else if (depth === captureTargetDepth && !inString && ch === '{') {
          captureStarted = true;
          captureBuf = '{';
          captureOversized = false;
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
        if (ch === '\\') {
          escaped = true;
          continue;
        }
        if (ch === '"') {
          inString = false;
          if (readingKeyLevel !== -1) {
            currentKey[readingKeyLevel] = keyOversized ? '' : keyBuf;
            waitingColon[readingKeyLevel] = true;
            readingKeyLevel = -1;
          } else if (readingType) {
            readingType = false;
            capturingType = false;
            rootType = typeBuf;
          }
          continue;
        }
        if (readingKeyLevel !== -1) {
          if (!keyOversized && keyBuf.length < maxKeyChars) keyBuf += ch;
          else keyOversized = true;
        } else if (readingType && typeBuf.length < maxKeyChars) {
          typeBuf += ch;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
        const level = activeLevel();
        if (level !== -1 && expectingKey[level]) {
          expectingKey[level] = false;
          readingKeyLevel = level;
          keyBuf = '';
          keyOversized = false;
        } else if (depth === 1 && capturingType) {
          readingType = true;
          typeBuf = '';
        } else {
          if (depth === 1 && enteringResponse) enteringResponse = false;
          if (capturingObj && !captureStarted && depth === captureTargetDepth) capturingObj = undefined;
        }
        continue;
      }
      if (ch === '{' || ch === '[') {
        if (depth === 1 && capturingType) capturingType = false;
        if (depth === 1 && enteringResponse) {
          enteringResponse = false;
          if (ch === '{') {
            inResponseObject = true;
            expectingKey[1] = true;
            waitingColon[1] = false;
            currentKey[1] = '';
          }
        }
        if (capturingObj && !captureStarted && depth === captureTargetDepth && ch === '[') {
          capturingObj = undefined;
        }
        depth++;
        continue;
      }
      if (ch === '}' || ch === ']') {
        depth--;
        if (capturingObj && captureStarted && depth === captureTargetDepth && ch === '}') {
          const field = capturingObj;
          capturingObj = undefined;
          captureStarted = false;
          if (!captureOversized) {
            try {
              const parsed: unknown = JSON.parse(captureBuf);
              if (field === 'usage') usageObj = parsed;
              else if (field === 'usageMetadata') usageMetadataObj = parsed;
              else if (field === 'response.usage') responseUsageObj = parsed;
              else responseUsageMetadataObj = parsed;
            } catch { /* Ignore malformed usage object. */ }
          }
          captureBuf = '';
        } else if (capturingObj && !captureStarted && depth < captureTargetDepth) {
          capturingObj = undefined;
        }
        if (inResponseObject && depth === 1 && ch === '}') {
          inResponseObject = false;
          expectingKey[1] = false;
          waitingColon[1] = false;
          currentKey[1] = '';
        }
        if (depth <= 0) {
          rootState = 'other';
          return;
        }
        continue;
      }
      const level = activeLevel();
      if (level !== -1) {
        if (ch === ':' && waitingColon[level]) {
          waitingColon[level] = false;
          const key = currentKey[level];
          if (key === 'usage' || key === 'usageMetadata') {
            capturingObj = level === 0 ? key : (key === 'usage' ? 'response.usage' : 'response.usageMetadata');
            captureTargetDepth = depth;
            captureStarted = false;
            captureBuf = '';
            captureOversized = false;
          } else if (level === 0 && key === 'type') {
            capturingType = true;
            readingType = false;
            typeBuf = '';
          } else if (level === 0 && key === 'response') {
            enteringResponse = true;
          }
        } else if (ch === ',') {
          if (capturingObj && !captureStarted && depth === captureTargetDepth) capturingObj = undefined;
          if (level === 0) {
            capturingType = false;
            enteringResponse = false;
          }
          waitingColon[level] = false;
          expectingKey[level] = true;
          currentKey[level] = '';
        }
      }
    }
  };

  const result = (): JsonUsageScannerResult | undefined => {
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
  };

  return { write, result };
}

export interface ExtractedJsonError {
  isJsonObject: boolean;
  malformed?: boolean;
  param?: string;
  messages: string[];
  details: { loc: string[]; type?: string; msg?: string }[];
  types: string[];
}

export function extractJsonErrorFieldsFromObject(obj: Record<string, unknown>): ExtractedJsonError {
  let param: string | undefined;
  const messages: string[] = [];
  const details: { loc: string[]; type?: string; msg?: string }[] = [];
  const types: string[] = [];

  const readDetails = (raw: unknown) => {
    if (!Array.isArray(raw)) return;
    for (const item of raw) {
      if (details.length >= 32) break;
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const entry = item as Record<string, unknown>;
      const loc = Array.isArray(entry.loc)
        ? entry.loc.filter((part): part is string => typeof part === 'string').slice(0, 16)
        : [];
      const type = typeof entry.type === 'string' ? entry.type.slice(0, 128) : undefined;
      const msg = typeof entry.msg === 'string' ? entry.msg.slice(0, 2048) : undefined;
      details.push({ loc, ...(type === undefined ? {} : { type }), ...(msg === undefined ? {} : { msg }) });
    }
  };

  const readErrorObj = (raw: Record<string, unknown>) => {
    if (typeof raw.param === 'string') param = raw.param.slice(0, 128);
    if (typeof raw.message === 'string') messages.push(raw.message.slice(0, 4096));
    if (typeof raw.detail === 'string') messages.push(raw.detail.slice(0, 4096));
    else if (Array.isArray(raw.detail)) readDetails(raw.detail);
    if (typeof raw.type === 'string') types.push(raw.type.slice(0, 128));
    if (typeof raw.code === 'string') types.push(raw.code.slice(0, 128));
  };

  for (const key of ['error', 'message'] as const) {
    const val = obj[key];
    if (typeof val === 'string') messages.push(val.slice(0, 4096));
    else if (val && typeof val === 'object' && !Array.isArray(val)) readErrorObj(val as Record<string, unknown>);
  }
  if (typeof obj.detail === 'string') messages.push(obj.detail.slice(0, 4096));
  else if (Array.isArray(obj.detail)) readDetails(obj.detail);
  if (typeof obj.type === 'string') types.push(obj.type.slice(0, 128));
  if (typeof obj.code === 'string') types.push(obj.code.slice(0, 128));

  return { isJsonObject: true, ...(param === undefined ? {} : { param }), messages, details, types };
}

/**
 * Parses only provider error fields from a complete or truncated JSON object
 * prefix, ignoring echoed request/prompt fields.
 */
export function extractJsonErrorFields(text: string): ExtractedJsonError {
  let i = 0;
  const n = text.length;
  let malformed = false;
  const fail = (): ExtractedJsonError => ({ isJsonObject: true, malformed: true, messages: [], details: [], types: [] });
  const skipWs = () => {
    while (i < n && (text[i] === ' ' || text[i] === '\t' || text[i] === '\r' || text[i] === '\n' || text[i] === '\ufeff')) i++;
  };
  const readString = (maxLen = 4096): string => {
    if (text[i] !== '"') return '';
    i++;
    let out = '';
    while (i < n) {
      const ch = text[i++]!;
      if (ch === '"') return out;
      if (ch === '\\') {
        if (i >= n) return out;
        const esc = text[i++]!;
        let decoded = esc;
        if (esc === 'n') decoded = '\n';
        else if (esc === 'r') decoded = '\r';
        else if (esc === 't') decoded = '\t';
        else if (esc === 'b') decoded = '\b';
        else if (esc === 'f') decoded = '\f';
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
  const skipValue = (): boolean => {
    skipWs();
    if (i >= n) return true;
    const ch = text[i]!;
    if (ch === '"') { readString(0); return true; }
    if (ch === '{' || ch === '[') {
      let depth = 0;
      let inStr = false;
      let esc = false;
      while (i < n) {
        const c = text[i++]!;
        if (inStr) {
          if (esc) { esc = false; continue; }
          if (c === '\\') { esc = true; continue; }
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
    while (i < n && text[i] !== ',' && text[i] !== '}' && text[i] !== ']' && text[i] !== ' ' && text[i] !== '\t' && text[i] !== '\r' && text[i] !== '\n') i++;
    if (i === start) { malformed = true; return false; }
    return true;
  };
  const readStringArray = (): string[] => {
    const arr: string[] = [];
    if (text[i] !== '[') { malformed = true; return arr; }
    i++;
    while (i < n && !malformed) {
      skipWs();
      if (i >= n) break;
      if (text[i] === ']') { i++; break; }
      if (text[i] === ',') { i++; continue; }
      const before = i;
      if (text[i] === '"') {
        if (arr.length < 16) arr.push(readString(128));
        else readString(0);
      } else if (!skipValue()) {
        return arr;
      }
      if (i <= before) { malformed = true; return arr; }
    }
    return arr;
  };

  skipWs();
  if (i >= n || text[i] !== '{') return { isJsonObject: false, messages: [], details: [], types: [] };
  i++;

  let param: string | undefined;
  const messages: string[] = [];
  const details: { loc: string[]; type?: string; msg?: string }[] = [];
  const types: string[] = [];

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
        let loc: string[] = [];
        let type: string | undefined;
        let msg: string | undefined;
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
          i++;
          skipWs();
          if (i >= n) break;
          if (k === 'loc' && text[i] === '[') loc = readStringArray();
          else if (k === 'type' && text[i] === '"') type = readString(128);
          else if (k === 'msg' && text[i] === '"') msg = readString(2048);
          else if (!skipValue()) return;
          if (i <= innerBefore) { malformed = true; return; }
        }
        if (malformed) return;
        if (details.length < 32) {
          details.push({ loc, ...(type === undefined ? {} : { type }), ...(msg === undefined ? {} : { msg }) });
        }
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
      i++;
      skipWs();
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
    i++;
    skipWs();
    if (i >= n) break;
    if (key === 'error' || key === 'message') {
      if (text[i] === '"') messages.push(readString(4096));
      else if (text[i] === '{') readErrorObject();
      else if (!skipValue()) break;
    } else if (key === 'detail') {
      if (text[i] === '"') messages.push(readString(4096));
      else if (text[i] === '[') readDetailArray();
      else if (!skipValue()) break;
    } else if ((key === 'type' || key === 'code') && text[i] === '"') {
      types.push(readString(128));
    } else if (!skipValue()) {
      break;
    }
    if (i <= before) { malformed = true; break; }
  }
  if (malformed) return fail();
  return { isJsonObject: true, ...(param === undefined ? {} : { param }), messages, details, types };
}

export interface ResponsePrefix {
  text: string;
  json: Record<string, unknown> | undefined;
  complete: boolean;
  isJsonContentType: boolean;
  toStream(): ReadableStream<Uint8Array> | null;
  cancel(): Promise<void>;
}

function readPrefixChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal?: AbortSignal
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (!signal) return reader.read();
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    reader.read().then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value); },
      error => { signal.removeEventListener('abort', onAbort); reject(error); }
    );
  });
}

export interface PeekResponsePrefixOptions {
  signal?: AbortSignal | undefined;
  ignoreBOM?: boolean | undefined;
}

/**
 * Buffers up to `maxBytes` of an HTTP response body for error classification
 * and exposes `toStream()` to replay the inspected prefix with the rest of the body.
 */
export async function peekResponsePrefix(
  response: Response,
  maxBytes: number,
  options: PeekResponsePrefixOptions = {}
): Promise<ResponsePrefix> {
  const { signal, ignoreBOM = false } = options;
  const isJsonContentType = (response.headers.get('content-type') ?? '').toLowerCase().includes('json');
  if (!response.body) {
    return { text: '', json: undefined, complete: true, isJsonContentType, toStream: () => null, cancel: async () => {} };
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let done = false;
  try {
    while (total <= maxBytes) {
      const part = await readPrefixChunk(reader, signal);
      if (part.done) { done = true; break; }
      if (part.value.byteLength) {
        chunks.push(part.value);
        total += part.value.byteLength;
      }
    }
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  }
  const combined = new Uint8Array(Math.min(total, maxBytes));
  let offset = 0;
  for (const chunk of chunks) {
    const take = Math.min(chunk.byteLength, combined.byteLength - offset);
    if (take > 0) {
      combined.set(chunk.subarray(0, take), offset);
      offset += take;
    }
    if (offset >= combined.byteLength) break;
  }
  const text = new TextDecoder('utf-8', { ignoreBOM }).decode(combined);
  const complete = done && total <= maxBytes;
  let json: Record<string, unknown> | undefined;
  if (complete && text.trim()) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        json = parsed as Record<string, unknown>;
      }
    } catch { /* Malformed or non-JSON error body. */ }
  }
  const cancel = async () => {
    try { await reader.cancel(); } catch { /* Reader already closed. */ }
    try { reader.releaseLock(); } catch { /* Lock already released. */ }
  };
  const toStream = () => new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      if (done) {
        try { reader.releaseLock(); } catch { /* Lock already released. */ }
        controller.close();
      }
    },
    async pull(controller) {
      if (done) return;
      try {
        const part = await reader.read();
        if (part.done) {
          done = true;
          try { reader.releaseLock(); } catch { /* Lock already released. */ }
          controller.close();
        } else {
          controller.enqueue(part.value);
        }
      } catch (error) {
        controller.error(error);
      }
    },
    cancel(reason) {
      return reader.cancel(reason).catch(() => {});
    }
  });
  return { text, json, complete, isJsonContentType, toStream, cancel };
}

const streamOptionsFieldRe = /^(?:stream_options(?:\.include_usage)?|include_usage)$/i;
const streamOptionsBeforeRe = /(?:unknown|unrecognized|unsupported|unexpected|invalid|forbidden|disallowed|extra(?:\s+inputs?)?|additional\s+propert(?:y|ies)|not\s+(?:permitted|allowed|supported)|does\s+not\s+support|cannot\s+(?:be\s+used|use)|rejected?)[^\n.{}]{0,60}\b(?:stream_options(?:\.include_usage)?|include_usage)\b/i;
const streamOptionsAfterRe = /\b(?:stream_options(?:\.include_usage)?|include_usage)\b[^\n.{}]{0,60}(?:unknown|unrecognized|unsupported|unexpected|invalid|forbidden|disallowed|extra(?:\s+inputs?)?|additional\s+propert(?:y|ies)|not\s+(?:permitted|allowed|supported)|does\s+not\s+support|cannot\s+(?:be\s+used|use)|rejected?)/i;
const structuredPolicyCodeRe = /^(?:content[ _-](?:policy(?:[ _-](?:refused|violation))?|filter(?:ed)?|safety)|prompt[ _-]policy(?:[ _-](?:refused|violation))?|ContentFilterError|PolicyError|policy[ _-](?:refused|violation))$/i;

const policyTargetRe = /(?:prompt|content)[ _-]policy\b/;
const policySubjectNounRe = /(?:request|prompt|message|input|submission)/;
const policyRefusalVerbRe = /(?:refus(?:al|e[ds]?|ing)|block(?:ed|ing|s)?|reject(?:ed|ing|s)?|den(?:y|ies|ied)|prohibit(?:ed|ing|s)?|disallow(?:ed|ing|s)?)/;
const policyBreachRe = new RegExp(
  `(?:(?:violat(?:e|ed|es|ing|ion)|breach(?:e[ds]|ing)?)(?:\\s+of)?\\s+|in\\s+breach\\s+of\\s+|(?:does\\s+not|doesn't|did\\s+not|didn't|failed\\s+to)\\s+comply\\s+with\\s+|non[- ]?complian(?:t|ce)\\s+with\\s+|against\\s+)(?:the\\s+|our\\s+|this\\s+|a\\s+)?${policyTargetRe.source}`,
  'i'
);
const policyOutcomeRe = new RegExp(
  `\\b(?:prompt|content)[ _-]policy[ _-]+(?:violation|violated|breach|breached|refusal|refused|blocked|rejected|denied|prohibits|disallows)\\b`,
  'i'
);
const requestPolicyRefusalRe = new RegExp(
  `\\b(?:${policySubjectNounRe.source}[^\\n.;,{}]{0,30}\\b${policyRefusalVerbRe.source}`
  + `|${policyRefusalVerbRe.source}[^\\n.;,{}]{0,20}\\b${policySubjectNounRe.source})\\b`
  + `[^\\n.;,{}]{0,40}\\b(?:by|under|due\\s+to|for|because)\\b[^\\n.;,{}]{0,40}\\b${policyTargetRe.source}`,
  'i'
);
const directPolicyPassiveRe = new RegExp(
  `(?:^|[:.\\n]\\s*|\\b(?:was|is)\\s+)(?:refused|blocked|rejected|denied)\\s+(?:by|under|due\\s+to)\\s+(?:the\\s+|our\\s+|this\\s+)?${policyTargetRe.source}`,
  'i'
);

export function hasPromptPolicySignal(value: unknown): boolean {
  const text = typeof value === 'string' ? value : JSON.stringify(value) ?? '';
  return /\b(?:ContentFilterError|PolicyError|content[ _-]filter(?:ed)?)\b/i.test(text)
    || policyBreachRe.test(text)
    || policyOutcomeRe.test(text)
    || requestPolicyRefusalRe.test(text)
    || directPolicyPassiveRe.test(text)
    || /\b(?:prompt (?:was )?(?:refused|blocked|rejected)|refused (?:the|this) prompt)\b/i.test(text)
    || /^(?:content|prompt)_policy$/i.test(text.trim())
    || /"(?:code|type)"\s*:\s*"(?:content|prompt)_policy"/i.test(text);
}

function matchesStreamOptionsMessage(text: string): boolean {
  return streamOptionsBeforeRe.test(text) || streamOptionsAfterRe.test(text);
}

/**
 * Returns true when an inspected 400 response rejects `stream_options.include_usage`
 * rather than refusing a prompt policy or echoing user text.
 */
export function isStreamOptionsRejection(
  prefix: Pick<ResponsePrefix, 'text' | 'json' | 'complete' | 'isJsonContentType'>
): boolean {
  const isPolicySignal = (value: unknown): boolean => hasPromptPolicySignal(value);
  const isStructuredPolicyCode = (value: string): boolean => {
    const trimmed = value.trim();
    return structuredPolicyCodeRe.test(trimmed) || isPolicySignal(trimmed);
  };
  const trimmed = prefix.text.trimStart();
  const looksLikeJson = prefix.isJsonContentType || trimmed.startsWith('{') || trimmed.startsWith('[');
  let fields: ExtractedJsonError;
  if (prefix.complete) {
    if (prefix.json) {
      fields = extractJsonErrorFieldsFromObject(prefix.json);
    } else if (looksLikeJson) {
      return false;
    } else {
      if (isPolicySignal(prefix.text)) return false;
      return matchesStreamOptionsMessage(prefix.text);
    }
  } else {
    fields = extractJsonErrorFields(prefix.text);
    if (!fields.isJsonObject) {
      if (looksLikeJson) return false;
      if (isPolicySignal(prefix.text)) return false;
      return matchesStreamOptionsMessage(prefix.text);
    }
  }
  if (fields.malformed) return false;
  if (fields.types.some(isStructuredPolicyCode)) return false;
  if (fields.details.some(d => (d.type !== undefined && isStructuredPolicyCode(d.type)) || (d.msg !== undefined && isPolicySignal(d.msg)))) {
    return false;
  }
  if (fields.messages.some(isPolicySignal)) return false;
  if (fields.param && streamOptionsFieldRe.test(fields.param.trim())) return true;
  for (const detail of fields.details) {
    const targetsField = detail.loc.some(part => streamOptionsFieldRe.test(part));
    const detailText = `${detail.type ?? ''} ${detail.msg ?? ''}`;
    if (targetsField && /(?:extra|forbidden|unknown|unrecognized|unsupported|unexpected|invalid|not\s+(?:permitted|allowed|supported))/i.test(detailText)) {
      return true;
    }
    if (detail.msg && matchesStreamOptionsMessage(detail.msg)) return true;
  }
  return fields.messages.some(matchesStreamOptionsMessage);
}

export function injectIncludeUsage(body: Record<string, unknown>): (() => void) | undefined {
  if (body.stream !== true) return undefined;
  const raw = body.stream_options;
  const current = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  if (current.include_usage === true || current.include_usage === false) return undefined;
  const hadOwn = Object.hasOwn(body, 'stream_options');
  body.stream_options = { ...current, include_usage: true };
  return () => {
    if (hadOwn) body.stream_options = raw;
    else delete body.stream_options;
  };
}

export interface StreamOptionsFallbackOptions {
  injected: boolean;
  send: (withIncludeUsage: boolean) => Promise<Response>;
  maxInspectBytes?: number | undefined;
  signal?: AbortSignal | undefined;
  ignoreBOM?: boolean | undefined;
}

export async function fetchWithStreamOptionsFallback(
  options: StreamOptionsFallbackOptions
): Promise<{ response: Response; inspected?: ResponsePrefix | undefined }> {
  const response = await options.send(options.injected);
  if (response.status !== 400 || !options.injected) return { response };
  const inspected = await peekResponsePrefix(response, options.maxInspectBytes ?? 65536, {
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.ignoreBOM !== undefined ? { ignoreBOM: options.ignoreBOM } : {})
  }).catch(() => undefined);
  if (inspected && isStreamOptionsRejection(inspected)) {
    void inspected.cancel();
    return { response: await options.send(false) };
  }
  return { response, inspected };
}

export function isSseResponse(contentType: string, isStreamRequest: boolean): boolean {
  const normalized = contentType.toLowerCase();
  return normalized.includes('text/event-stream') || (isStreamRequest && !normalized.includes('application/json'));
}

export interface WireUsageTapOptions {
  isSse: boolean;
  maxLineChars?: number | undefined;
  onSseEvent: (parsed: unknown) => void;
  onSseDone: () => void;
  onJsonResult: (scanned: JsonUsageScannerResult | undefined) => void;
  onFlush?: (() => void) | undefined;
}

export interface WireUsageTap {
  pushBytes(chunk: Uint8Array): void;
  finish(): void;
}

export function createWireUsageTap(options: WireUsageTapOptions): WireUsageTap {
  const maxLineChars = options.maxLineChars ?? 256 * 1024;
  const decoder = new TextDecoder('utf-8');
  const jsonScanner = options.isSse ? undefined : createJsonUsageScanner();
  let lineBuffer = '';
  let lineOversized = false;

  const parseSseLine = (rawLine: string) => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (!line.startsWith('data:')) return;
    const payload = line.slice(5).trim();
    if (!payload) return;
    if (payload === '[DONE]') {
      options.onSseDone();
      return;
    }
    try {
      options.onSseEvent(JSON.parse(payload));
    } catch { /* Ignore malformed or non-JSON SSE frames. */ }
  };

  const pushText = (text: string) => {
    if (!text) return;
    if (!options.isSse) {
      jsonScanner?.write(text);
      return;
    }
    const parts = text.split('\n');
    if (parts.length === 1) {
      if (!lineOversized) {
        lineBuffer += parts[0]!;
        if (lineBuffer.length > maxLineChars) {
          lineBuffer = '';
          lineOversized = true;
        }
      }
    } else {
      if (!lineOversized) parseSseLine(lineBuffer + parts[0]!);
      lineBuffer = '';
      lineOversized = false;
      for (let i = 1; i < parts.length - 1; i++) parseSseLine(parts[i]!);
      const tail = parts.at(-1)!;
      if (tail.length > maxLineChars) lineOversized = true;
      else lineBuffer = tail;
    }
  };

  return {
    pushBytes(chunk: Uint8Array) {
      if (!chunk.byteLength) return;
      pushText(decoder.decode(chunk, { stream: true }));
    },
    finish() {
      const remaining = decoder.decode();
      if (options.isSse) {
        if (!lineOversized) {
          const full = lineBuffer + remaining;
          if (full) {
            for (const part of full.split('\n')) parseSseLine(part);
          }
        }
        options.onFlush?.();
      } else if (jsonScanner) {
        if (remaining) jsonScanner.write(remaining);
        options.onJsonResult(jsonScanner.result());
      }
    }
  };
}

export interface ConversationMarkerPayload {
  marker: string;
  messages: readonly unknown[];
}

const asPlainRecord = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;

function hasConversationMarker(value: unknown, marker: string): boolean {
  const message = asPlainRecord(value);
  if (!message || message.role !== 'user') return false;
  if (typeof message.content === 'string') return message.content.includes(marker);
  if (Array.isArray(message.content)) {
    return message.content.some(part => {
      const block = asPlainRecord(part);
      return (block?.type === 'text' || block?.type === 'input_text')
        && typeof block.text === 'string'
        && block.text.includes(marker);
    });
  }
  return false;
}

/**
 * Replaces the bootstrap user message containing `conversation.marker` inside an
 * OpenAI `/chat/completions` `messages` array with the full normalized history.
 */
export function expandChatCompletionsConversation(
  messages: readonly unknown[],
  conversation: ConversationMarkerPayload
): { messages: unknown[]; matched: boolean } {
  const { marker, messages: replay } = conversation;
  if (!marker || !replay.length) return { messages: [...messages], matched: false };
  let matched = false;
  const expanded = messages.flatMap(value => {
    if (!hasConversationMarker(value, marker)) return [value];
    matched = true;
    return replay;
  });
  return { messages: expanded, matched };
}
