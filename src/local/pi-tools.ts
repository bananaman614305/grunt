import { constants } from 'node:fs';
import { access, lstat, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateOutline } from './pi-outline.js';

export const OUTLINE_LINE_THRESHOLD = 300;
export const DEFAULT_READ_MAX_LINES = 2000;
export const DEFAULT_READ_MAX_BYTES = 50 * 1024;
export const MAX_DISPLAY_LINE_CHARS = 2000;

const IMAGE_SNIFF_BYTES = 4100;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const UNICODE_SPACES_RE = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
const LINE_HASH_PREFIX_RE = /^\d+:[0-9a-f]{2,4}\|/i;
const HASH_REF_RE = /^(\d+):([0-9a-f]{2,4})(?:\|.*)?$/i;
const INLINE_CLIP_MARKER_RE = /\s*\[\.\.\. line \d+ clipped at \d+\/\d+ chars\]$/;
const BANNER_LINE_RES = [
  /^\[Showing lines \d+-\d+ of \d+(?: \([^)]*\))?\. Use offset=\d+ to continue\.\]$/,
  /^\[\d+ more lines in file\. Use offset=\d+ to continue\.\]$/,
  /^\[Outline of .+ \(\d+ lines\) — .*\]$/,
  /^\[\.\.\. \d+ more outline entries omitted; .*\]$/,
];

export interface PiToolTextContent {
  type: 'text';
  text: string;
}

export interface PiToolImageContent {
  type: 'image';
  data: string;
  mimeType: string;
}

export interface PiToolResult {
  content: Array<PiToolTextContent | PiToolImageContent>;
  details?: Record<string, unknown>;
  isError?: boolean;
}

export interface PiToolContext {
  cwd?: string;
  model?: {
    provider?: string;
    input?: string[];
  };
}

export interface PiToolDefinition<TParams = Record<string, unknown>> {
  name: string;
  label: string;
  description: string;
  promptSnippet: string;
  promptGuidelines: string[];
  parameters: Record<string, unknown>;
  constrainedSampling?: { type: 'json_schema'; strict?: 'prefer' | 'require' };
  prepareArguments?: (input: unknown) => unknown;
  execute: (
    toolCallId: string,
    params: TParams,
    signal?: AbortSignal,
    onUpdate?: unknown,
    ctx?: PiToolContext
  ) => Promise<PiToolResult>;
}

export interface PiExtensionLike {
  registerTool?: (tool: PiToolDefinition<never>) => void;
}

export interface ReadToolParams {
  path: string;
  offset?: number;
  limit?: number;
  full?: boolean;
}

export interface HashlineEditItem {
  op?: 'replace' | 'insert_after' | 'delete';
  startRef?: string;
  endRef?: string;
  content?: string;
  oldText?: string;
  newText?: string;
}

export interface EditToolParams {
  path: string;
  edits?: HashlineEditItem[];
  oldText?: string;
  newText?: string;
}

export interface PiToolsOptions {
  cwd?: string;
  grammarsDir?: string;
}

function textResult(text: string, isError = false, details?: Record<string, unknown>): PiToolResult {
  return {
    content: [{ type: 'text', text }],
    ...(isError ? { isError: true } : {}),
    ...(details ? { details } : {}),
  };
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error('Operation aborted');
}

function normalizeInputPath(input: string): string {
  let normalized = input.replace(UNICODE_SPACES_RE, ' ');
  if (normalized.startsWith('@')) normalized = normalized.slice(1);
  if (normalized === '~') return homedir();
  if (normalized.startsWith('~/') || (process.platform === 'win32' && normalized.startsWith('~\\'))) {
    return join(homedir(), normalized.slice(2));
  }
  if (/^file:\/\//.test(normalized)) return fileURLToPath(normalized);
  return normalized;
}

function resolvePathToCwd(filePath: string, cwd: string): string {
  const normalized = normalizeInputPath(filePath);
  const normalizedBase = normalizeInputPath(cwd);
  return isAbsolute(normalized) ? resolve(normalized) : resolve(normalizedBase, normalized);
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function resolveReadPath(filePath: string, cwd: string): Promise<string> {
  const resolved = resolvePathToCwd(filePath, cwd);
  if (await fileExists(resolved)) return resolved;
  const variants = [
    resolved.replace(/ (AM|PM)\./gi, '\u202F$1.'),
    resolved.normalize('NFD'),
    resolved.replace(/'/g, '\u2019'),
    resolved.normalize('NFD').replace(/'/g, '\u2019'),
  ];
  for (const variant of variants) {
    if (variant !== resolved && (await fileExists(variant))) return variant;
  }
  return resolved;
}

function detectImageMime(buffer: Buffer): string | null {
  if (buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return buffer[3] === 0xf7 ? null : 'image/jpeg';
  }
  if (buffer.length >= 16 && PNG_SIGNATURE.every((b, idx) => buffer[idx] === b) && buffer.subarray(12, 16).toString('ascii') === 'IHDR') {
    let offset = 8;
    while (offset + 8 <= buffer.length) {
      const len = buffer.readUInt32BE(offset);
      const type = buffer.subarray(offset + 4, offset + 8).toString('ascii');
      if (type === 'acTL') return null;
      if (type === 'IDAT') return 'image/png';
      const next = offset + 8 + len + 4;
      if (next <= offset || next > buffer.length) return null;
      offset = next;
    }
    return 'image/png';
  }
  const head6 = buffer.subarray(0, 6).toString('ascii');
  if (head6 === 'GIF87a' || head6 === 'GIF89a') return 'image/gif';
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp';
  }
  if (buffer.length >= 26 && buffer.subarray(0, 2).toString('ascii') === 'BM') {
    return 'image/bmp';
  }
  return null;
}

async function sniffImageMimeFromFile(filePath: string): Promise<string | null> {
  const handle = await open(filePath, 'r');
  try {
    const buf = Buffer.alloc(IMAGE_SNIFF_BYTES);
    const { bytesRead } = await handle.read(buf, 0, IMAGE_SNIFF_BYTES, 0);
    return detectImageMime(buf.subarray(0, bytesRead));
  } finally {
    await handle.close();
  }
}

export function splitBom(raw: string): { bom: string; text: string } {
  return raw.startsWith('\uFEFF') ? { bom: '\uFEFF', text: raw.slice(1) } : { bom: '', text: raw };
}

export function detectLineEnding(text: string): '\r\n' | '\n' {
  const crlfCount = (text.match(/\r\n/g) ?? []).length;
  if (crlfCount === 0) return '\n';
  const lfCount = (text.match(/(?<!\r)\n/g) ?? []).length;
  return crlfCount >= lfCount ? '\r\n' : '\n';
}

export function normalizeToLF(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

export interface DocumentLines {
  bom: string;
  lineEnding: '\r\n' | '\n';
  normalizedText: string;
  lines: string[];
  hasTrailingNewline: boolean;
}

export function splitDocumentLines(raw: string): DocumentLines {
  const { bom, text } = splitBom(raw);
  const lineEnding = detectLineEnding(text);
  const normalizedText = normalizeToLF(text);
  if (normalizedText.length === 0) {
    return { bom, lineEnding, normalizedText, lines: [], hasTrailingNewline: false };
  }
  const hasTrailingNewline = normalizedText.endsWith('\n');
  const body = hasTrailingNewline ? normalizedText.slice(0, -1) : normalizedText;
  return {
    bom,
    lineEnding,
    normalizedText,
    lines: body.split('\n'),
    hasTrailingNewline,
  };
}

export function joinDocumentLines(doc: DocumentLines, lines: string[]): string {
  if (lines.length === 0) return doc.bom;
  const body = lines.join('\n') + (doc.hasTrailingNewline ? '\n' : '');
  const restored = doc.lineEnding === '\r\n' ? body.replace(/\n/g, '\r\n') : body;
  return doc.bom + restored;
}

export function hashLine(line: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < line.length; i++) {
    hash ^= line.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return ((hash >>> 0) & 0xfff).toString(16).padStart(3, '0');
}

export function formatHashLine(lineNum: number, fullLine: string): string {
  const hash = hashLine(fullLine);
  if (fullLine.length > MAX_DISPLAY_LINE_CHARS) {
    return `${lineNum}:${hash}|${fullLine.slice(0, MAX_DISPLAY_LINE_CHARS)} [... line ${lineNum} clipped at ${MAX_DISPLAY_LINE_CHARS}/${fullLine.length} chars]`;
  }
  return `${lineNum}:${hash}|${fullLine}`;
}

function formatSnippetAround(lines: string[], targetLines: number[], radius = 3): string {
  if (lines.length === 0) return '[Empty file: 0 lines]';
  const included = new Set<number>();
  for (const target of targetLines) {
    const clamped = Math.min(lines.length, Math.max(1, target));
    const from = Math.max(1, clamped - radius);
    const to = Math.min(lines.length, clamped + radius);
    for (let ln = from; ln <= to; ln++) included.add(ln);
  }
  const sorted = [...included].sort((a, b) => a - b);
  const out: string[] = [];
  let prev = 0;
  for (const ln of sorted) {
    if (prev > 0 && ln > prev + 1) out.push('...');
    out.push(formatHashLine(ln, lines[ln - 1]!));
    prev = ln;
  }
  return out.join('\n');
}

export function sanitizeReplacementText(text: string): string {
  const normalized = normalizeToLF(text);
  const rawLines = normalized.split('\n');
  const cleaned: string[] = [];
  for (const raw of rawLines) {
    if (BANNER_LINE_RES.some(re => re.test(raw))) continue;
    let line = raw;
    if (LINE_HASH_PREFIX_RE.test(line)) {
      line = line.replace(LINE_HASH_PREFIX_RE, '');
    }
    line = line.replace(INLINE_CLIP_MARKER_RE, '');
    cleaned.push(line);
  }
  return cleaned.join('\n');
}

function standardTruncateRead(allLines: string[], offset: number | undefined, limit: number | undefined, path: string): PiToolResult {
  const startLine = offset !== undefined && offset > 0 ? Math.trunc(offset) - 1 : 0;
  const startLineDisplay = startLine + 1;
  if (startLine >= allLines.length) {
    return textResult(`Offset ${offset} is beyond end of file (${allLines.length} lines total)`, true);
  }
  let userLimitedLines: number | undefined;
  let selectedLines: string[];
  if (limit !== undefined) {
    const endLine = Math.min(startLine + Math.max(0, Math.trunc(limit)), allLines.length);
    selectedLines = allLines.slice(startLine, endLine);
    userLimitedLines = endLine - startLine;
  } else {
    selectedLines = allLines.slice(startLine);
  }

  const totalFileLines = allLines.length;
  const selectedContent = selectedLines.join('\n');
  const totalBytes = Buffer.byteLength(selectedContent, 'utf8');
  if (selectedLines.length <= DEFAULT_READ_MAX_LINES && totalBytes <= DEFAULT_READ_MAX_BYTES) {
    if (userLimitedLines !== undefined && startLine + userLimitedLines < allLines.length) {
      const remaining = allLines.length - (startLine + userLimitedLines);
      const nextOffset = startLine + userLimitedLines + 1;
      return textResult(`${selectedContent}\n\n[${remaining} more lines in file. Use offset=${nextOffset} to continue.]`);
    }
    return textResult(selectedContent);
  }

  const firstBytes = Buffer.byteLength(selectedLines[0] ?? '', 'utf8');
  if (firstBytes > DEFAULT_READ_MAX_BYTES) {
    return textResult(`[Line ${startLineDisplay} is ${firstBytes}B, exceeds ${DEFAULT_READ_MAX_BYTES / 1024}KB limit. Use bash: sed -n '${startLineDisplay}p' ${path} | head -c ${DEFAULT_READ_MAX_BYTES}]`);
  }

  const out: string[] = [];
  let outBytes = 0;
  let truncatedBy: 'lines' | 'bytes' = 'lines';
  for (let i = 0; i < selectedLines.length && i < DEFAULT_READ_MAX_LINES; i++) {
    const line = selectedLines[i]!;
    const bytes = Buffer.byteLength(line, 'utf8') + (i > 0 ? 1 : 0);
    if (outBytes + bytes > DEFAULT_READ_MAX_BYTES) {
      truncatedBy = 'bytes';
      break;
    }
    out.push(line);
    outBytes += bytes;
  }
  const endLineDisplay = startLineDisplay + out.length - 1;
  const nextOffset = endLineDisplay + 1;
  const notice = truncatedBy === 'lines'
    ? `[Showing lines ${startLineDisplay}-${endLineDisplay} of ${totalFileLines}. Use offset=${nextOffset} to continue.]`
    : `[Showing lines ${startLineDisplay}-${endLineDisplay} of ${totalFileLines} (${DEFAULT_READ_MAX_BYTES / 1024}KB limit). Use offset=${nextOffset} to continue.]`;
  return textResult(`${out.join('\n')}\n\n${notice}`);
}

function formatSizeShort(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  return `${(bytes / 1024).toFixed(1)}KB`;
}

// Per-file async mutex so concurrent edits to the same path do not race.
const fileQueues = new Map<string, Promise<unknown>>();
function withFileQueue<T>(path: string, fn: () => Promise<T>): Promise<T> {
  const previous = fileQueues.get(path) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(fn);
  const tracked = next.finally(() => {
    if (fileQueues.get(path) === tracked) fileQueues.delete(path);
  });
  fileQueues.set(path, tracked);
  return next;
}

function parseAnchorRef(raw: unknown): { line: number; hash: string } | null {
  if (typeof raw !== 'string') return null;
  const match = raw.trim().match(HASH_REF_RE);
  if (!match) return null;
  const line = Number(match[1]);
  if (!Number.isInteger(line) || line < 1) return null;
  return { line, hash: match[2]!.toLowerCase() };
}

interface ResolvedHashEdit {
  index: number;
  op: 'replace' | 'insert_after' | 'delete';
  startLine: number;
  endLine: number;
  newLines: string[];
}

function applyHashEdits(
  lines: string[],
  edits: HashlineEditItem[],
  filePath: string
): { ok: true; nextLines: string[]; changedSummary: string; focusLines: number[] } | { ok: false; message: string } {
  const mismatches: string[] = [];
  const focusForErrors: number[] = [];
  const resolved: ResolvedHashEdit[] = [];

  for (let i = 0; i < edits.length; i++) {
    const item = edits[i]!;
    const op = item.op ?? 'replace';
    if (op !== 'replace' && op !== 'insert_after' && op !== 'delete') {
      return { ok: false, message: `edits[${i}].op must be "replace", "insert_after", or "delete".` };
    }
    const startAnchor = parseAnchorRef(item.startRef);
    if (!startAnchor) {
      return { ok: false, message: `edits[${i}].startRef must be a "LINE:HASH" anchor (for example "42:a3f").` };
    }
    focusForErrors.push(startAnchor.line);

    let endAnchor: { line: number; hash: string } | null = null;
    if (item.endRef !== undefined) {
      endAnchor = parseAnchorRef(item.endRef);
      if (!endAnchor) {
        return { ok: false, message: `edits[${i}].endRef must be a "LINE:HASH" anchor (for example "45:b19").` };
      }
      focusForErrors.push(endAnchor.line);
      if (endAnchor.line < startAnchor.line) {
        return { ok: false, message: `edits[${i}].endRef (${endAnchor.line}) cannot precede startRef (${startAnchor.line}).` };
      }
    }

    if (lines.length === 0) {
      return { ok: false, message: `Cannot apply hashline edit to empty file ${filePath} (0 lines). Use oldText/newText or write.` };
    }

    if (startAnchor.line > lines.length) {
      mismatches.push(`edits[${i}].startRef line ${startAnchor.line} is beyond EOF (${lines.length} lines).`);
    } else {
      const actual = hashLine(lines[startAnchor.line - 1]!);
      if (actual !== startAnchor.hash) {
        mismatches.push(`edits[${i}].startRef ${startAnchor.line}:${startAnchor.hash} is stale (current hash at line ${startAnchor.line} is ${actual}).`);
      }
    }

    const effectiveEndLine = endAnchor ? endAnchor.line : startAnchor.line;
    if (endAnchor) {
      if (endAnchor.line > lines.length) {
        mismatches.push(`edits[${i}].endRef line ${endAnchor.line} is beyond EOF (${lines.length} lines).`);
      } else {
        const actualEnd = hashLine(lines[endAnchor.line - 1]!);
        if (actualEnd !== endAnchor.hash) {
          mismatches.push(`edits[${i}].endRef ${endAnchor.line}:${endAnchor.hash} is stale (current hash at line ${endAnchor.line} is ${actualEnd}).`);
        }
      }
    }

    let newLines: string[] = [];
    if (op === 'replace' || op === 'insert_after') {
      if (typeof item.content !== 'string') {
        return { ok: false, message: `edits[${i}].content is required for op="${op}".` };
      }
      const cleaned = sanitizeReplacementText(item.content);
      newLines = cleaned.split('\n');
    }

    resolved.push({
      index: i,
      op,
      startLine: startAnchor.line,
      endLine: effectiveEndLine,
      newLines,
    });
  }

  if (mismatches.length > 0) {
    const snippet = formatSnippetAround(lines, focusForErrors);
    return {
      ok: false,
      message: `Hash mismatch in ${filePath} — no changes were written:\n${mismatches.map(m => `- ${m}`).join('\n')}\n\nRefreshed context:\n${snippet}`,
    };
  }

  // Reject overlapping ranges / conflicting insertions before mutating.
  const orderedAsc = [...resolved].sort((a, b) => {
    const aPos = a.op === 'insert_after' ? a.endLine + 0.5 : a.startLine;
    const bPos = b.op === 'insert_after' ? b.endLine + 0.5 : b.startLine;
    return aPos - bPos;
  });
  for (let i = 1; i < orderedAsc.length; i++) {
    const prev = orderedAsc[i - 1]!;
    const curr = orderedAsc[i]!;
    if (prev.op === 'insert_after' && curr.op === 'insert_after') {
      if (prev.endLine === curr.endLine) {
        return { ok: false, message: `edits[${prev.index}] and edits[${curr.index}] both insert_after line ${prev.endLine}; combine them into one edit.` };
      }
    } else if (prev.op === 'insert_after' && curr.op !== 'insert_after') {
      if (prev.endLine >= curr.startLine && prev.endLine <= curr.endLine) {
        return { ok: false, message: `edits[${prev.index}] (insert_after ${prev.endLine}) overlaps edits[${curr.index}] (lines ${curr.startLine}-${curr.endLine}).` };
      }
    } else if (prev.op !== 'insert_after' && curr.op === 'insert_after') {
      if (curr.endLine >= prev.startLine && curr.endLine <= prev.endLine) {
        return { ok: false, message: `edits[${curr.index}] (insert_after ${curr.endLine}) overlaps edits[${prev.index}] (lines ${prev.startLine}-${prev.endLine}).` };
      }
    } else if (prev.endLine >= curr.startLine) {
      return { ok: false, message: `edits[${prev.index}] (lines ${prev.startLine}-${prev.endLine}) overlaps edits[${curr.index}] (lines ${curr.startLine}-${curr.endLine}).` };
    }
  }

  // Apply bottom-to-top so earlier line indices remain stable.
  const nextLines = [...lines];
  const orderedDesc = [...orderedAsc].reverse();
  const focusLines: number[] = [];
  for (const edit of orderedDesc) {
    if (edit.op === 'insert_after') {
      nextLines.splice(edit.endLine, 0, ...edit.newLines);
      focusLines.push(edit.endLine + 1);
    } else if (edit.op === 'delete') {
      nextLines.splice(edit.startLine - 1, edit.endLine - edit.startLine + 1);
      focusLines.push(Math.max(1, edit.startLine));
    } else {
      nextLines.splice(edit.startLine - 1, edit.endLine - edit.startLine + 1, ...edit.newLines);
      focusLines.push(edit.startLine);
    }
  }

  // Adjust focusLines roughly to post-edit positions for display (top-down shift).
  let shift = 0;
  const shiftedFocus: number[] = [];
  for (const edit of orderedAsc) {
    if (edit.op === 'insert_after') {
      shiftedFocus.push(edit.endLine + 1 + shift);
      shift += edit.newLines.length;
    } else if (edit.op === 'delete') {
      shiftedFocus.push(Math.max(1, edit.startLine + shift));
      shift -= (edit.endLine - edit.startLine + 1);
    } else {
      shiftedFocus.push(edit.startLine + shift);
      shift += edit.newLines.length - (edit.endLine - edit.startLine + 1);
    }
  }

  return {
    ok: true,
    nextLines,
    changedSummary: `Applied ${edits.length} hashline edit(s) to ${filePath}.`,
    focusLines: shiftedFocus,
  };
}

function normalizeForFuzzyMatch(text: string): string {
  return text
    .normalize('NFKC')
    .split('\n')
    .map(line => line.trimEnd())
    .join('\n')
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, ' ');
}

function applyLegacyEdits(
  normalizedContent: string,
  rawEdits: Array<{ oldText: string; newText: string }>,
  filePath: string,
  sanitizeGruntMetadata: boolean
): { ok: true; newContent: string } | { ok: false; message: string } {
  const edits = rawEdits.map(edit => ({
    oldText: sanitizeGruntMetadata ? sanitizeReplacementText(edit.oldText) : normalizeToLF(edit.oldText),
    newText: sanitizeGruntMetadata ? sanitizeReplacementText(edit.newText) : normalizeToLF(edit.newText),
  }));

  for (let i = 0; i < edits.length; i++) {
    if (edits[i]!.oldText.length === 0) {
      return { ok: false, message: edits.length === 1 ? `oldText must not be empty in ${filePath}.` : `edits[${i}].oldText must not be empty in ${filePath}.` };
    }
  }

  const exactAll = edits.every(edit => normalizedContent.includes(edit.oldText));
  const base = exactAll ? normalizedContent : normalizeForFuzzyMatch(normalizedContent);

  const matched: Array<{ index: number; start: number; length: number; newText: string }> = [];
  for (let i = 0; i < edits.length; i++) {
    const needle = exactAll ? edits[i]!.oldText : normalizeForFuzzyMatch(edits[i]!.oldText);
    const start = base.indexOf(needle);
    if (start === -1) {
      return {
        ok: false,
        message: edits.length === 1
          ? `Could not find the exact text in ${filePath}. The old text must match exactly including all whitespace and newlines.`
          : `Could not find edits[${i}] in ${filePath}. The oldText must match exactly including all whitespace and newlines.`,
      };
    }
    const occurrences = base.split(needle).length - 1;
    if (occurrences > 1) {
      return {
        ok: false,
        message: edits.length === 1
          ? `Found ${occurrences} occurrences of the text in ${filePath}. The text must be unique.`
          : `Found ${occurrences} occurrences of edits[${i}] in ${filePath}. Each oldText must be unique.`,
      };
    }
    matched.push({ index: i, start, length: needle.length, newText: edits[i]!.newText });
  }

  matched.sort((a, b) => a.start - b.start);
  for (let i = 1; i < matched.length; i++) {
    const prev = matched[i - 1]!;
    const curr = matched[i]!;
    if (prev.start + prev.length > curr.start) {
      return { ok: false, message: `edits[${prev.index}] and edits[${curr.index}] overlap in ${filePath}.` };
    }
  }

  let next = base;
  for (let i = matched.length - 1; i >= 0; i--) {
    const m = matched[i]!;
    next = next.slice(0, m.start) + m.newText + next.slice(m.start + m.length);
  }
  return { ok: true, newContent: next };
}

async function writeAtomicFile(absolutePath: string, content: string): Promise<void> {
  const info = await lstat(absolutePath);
  if (info.isSymbolicLink()) {
    await writeFile(absolutePath, content, 'utf8');
    return;
  }
  const tmpPath = join(dirname(absolutePath), `.grunt-edit-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.tmp`);
  try {
    await writeFile(tmpPath, content, { encoding: 'utf8', mode: info.mode & 0o777, flag: 'wx' });
    await rename(tmpPath, absolutePath);
  } finally {
    await rm(tmpPath, { force: true }).catch(() => {});
  }
}

export function createReadToolDefinition(options: PiToolsOptions = {}): PiToolDefinition<ReadToolParams> {
  const defaultCwd = options.cwd ?? process.cwd();
  return {
    name: 'read',
    label: 'read',
    description: 'Read a file. For files >300 lines read without offset/limit, returns a structural outline with line ranges first; pass offset and limit to inspect specific sections (or full: true for the whole file). Lines are tagged as LINE:HASH|content for reliable editing.',
    promptSnippet: 'Read file outlines (>300 lines) or hash-anchored LINE:HASH|content slices',
    promptGuidelines: [
      'Use read to examine files instead of cat or sed.',
      'When read returns an outline for a >300-line file, call read with offset and limit for the target section before editing.',
      'Use the LINE:HASH prefix from read output (e.g. "42:a3f") as startRef/endRef in edit calls.',
    ],
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to the file to read (relative or absolute)' },
        offset: { type: 'number', description: 'Line number to start reading from (1-indexed)' },
        limit: { type: 'number', description: 'Maximum number of lines to read' },
        full: { type: 'boolean', description: 'Set true to return full LINE:HASH content instead of an outline on >300-line files' },
      },
      required: ['path'],
    },
    constrainedSampling: { type: 'json_schema', strict: 'prefer' },
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      throwIfAborted(signal);
      const rawPath = typeof params?.path === 'string' ? params.path : '';
      if (!rawPath.trim()) return textResult('Provide a file path to read.', true);

      const cwd = ctx?.cwd || defaultCwd;
      const absolutePath = await resolveReadPath(rawPath, cwd);
      throwIfAborted(signal);

      try {
        await access(absolutePath, constants.R_OK);
      } catch (error) {
        throwIfAborted(signal);
        const code = error && typeof error === 'object' && 'code' in error ? String((error as { code?: unknown }).code) : undefined;
        return textResult(`Cannot read ${rawPath}: ${code === 'ENOENT' ? 'file not found' : 'file is not readable'}.`, true);
      }
      throwIfAborted(signal);

      const mimeType = await sniffImageMimeFromFile(absolutePath).catch(() => null);
      if (mimeType) {
        const buffer = await readFile(absolutePath);
        throwIfAborted(signal);
        const nonVisionNote = ctx?.model && Array.isArray(ctx.model.input) && !ctx.model.input.includes('image')
          ? '\n[Current model does not support images. The image will be omitted from this request.]'
          : '';
        return {
          content: [
            { type: 'text', text: `Read image file [${mimeType}]${nonVisionNote}` },
            { type: 'image', data: buffer.toString('base64'), mimeType },
          ],
        };
      }

      const rawText = await readFile(absolutePath, 'utf8');
      throwIfAborted(signal);

      const isGrunt = ctx?.model?.provider === 'grunt';
      const offset = typeof params?.offset === 'number' && Number.isFinite(params.offset) ? params.offset : undefined;
      const limit = typeof params?.limit === 'number' && Number.isFinite(params.limit) ? params.limit : undefined;
      const full = params?.full === true;

      if (!isGrunt) {
        const allLines = rawText.split('\n');
        return standardTruncateRead(allLines, offset, limit, rawPath);
      }

      const doc = splitDocumentLines(rawText);
      const totalLines = doc.lines.length;

      if (totalLines > OUTLINE_LINE_THRESHOLD && offset === undefined && limit === undefined && !full) {
        const outlineOpts: { totalLines: number; grammarsDir?: string } = { totalLines };
        if (options.grammarsDir !== undefined) outlineOpts.grammarsDir = options.grammarsDir;
        const outline = await generateOutline(rawPath, doc.normalizedText, outlineOpts);
        throwIfAborted(signal);
        return textResult(outline, false, { outlined: true, totalLines });
      }

      if (totalLines === 0) {
        if (offset !== undefined && offset > 1) {
          return textResult(`Offset ${offset} is beyond end of file (0 lines total)`, true);
        }
        return textResult('[Empty file: 0 lines]');
      }

      const startIdx = offset !== undefined && offset > 0 ? Math.trunc(offset) - 1 : 0;
      if (startIdx >= totalLines) {
        return textResult(`Offset ${offset} is beyond end of file (${totalLines} lines total)`, true);
      }
      if (limit !== undefined && Math.trunc(limit) < 1) {
        return textResult('limit must be >= 1.', true);
      }

      const requestedEnd = limit !== undefined
        ? Math.min(totalLines, startIdx + Math.trunc(limit))
        : Math.min(totalLines, startIdx + DEFAULT_READ_MAX_LINES);

      const formatted: string[] = [];
      let totalBytes = 0;
      let hitByteLimit = false;
      for (let i = startIdx; i < requestedEnd; i++) {
        const rendered = formatHashLine(i + 1, doc.lines[i]!);
        const lineBytes = Buffer.byteLength(rendered, 'utf8') + (formatted.length > 0 ? 1 : 0);
        // Never silently drop the first line in a range (#10775); stop cleanly only after >=1 line.
        if (formatted.length > 0 && totalBytes + lineBytes > DEFAULT_READ_MAX_BYTES) {
          hitByteLimit = true;
          break;
        }
        formatted.push(rendered);
        totalBytes += lineBytes;
      }

      const lastDisplayed = startIdx + formatted.length;
      const body = formatted.join('\n');
      if (hitByteLimit || (limit === undefined && lastDisplayed < totalLines)) {
        const reason = hitByteLimit ? ` (${formatSizeShort(DEFAULT_READ_MAX_BYTES)} limit)` : '';
        return textResult(`${body}\n\n[Showing lines ${startIdx + 1}-${lastDisplayed} of ${totalLines}${reason}. Use offset=${lastDisplayed + 1} to continue.]`);
      }
      if (limit !== undefined && lastDisplayed < totalLines) {
        const remaining = totalLines - lastDisplayed;
        return textResult(`${body}\n\n[${remaining} more lines in file. Use offset=${lastDisplayed + 1} to continue.]`);
      }
      return textResult(body);
    },
  };
}

function normalizeSingleEdit(entry: unknown): unknown {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
  const obj = { ...(entry as Record<string, unknown>) };
  if (obj['startRef'] === undefined && typeof obj['ref'] === 'string') {
    obj['startRef'] = obj['ref'];
    delete obj['ref'];
  }
  if (obj['startRef'] === undefined && typeof obj['anchor'] === 'string') {
    obj['startRef'] = obj['anchor'];
    delete obj['anchor'];
  }
  if (obj['startRef'] !== undefined && obj['content'] === undefined && typeof obj['newText'] === 'string') {
    obj['content'] = obj['newText'];
    delete obj['newText'];
  }
  return obj;
}

export function prepareEditArguments(input: unknown): unknown {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input;
  const args = { ...(input as Record<string, unknown>) };
  if (typeof args['edits'] === 'string') {
    try {
      const parsed: unknown = JSON.parse(args['edits']);
      if (Array.isArray(parsed)) args['edits'] = parsed.map(normalizeSingleEdit);
      else if (parsed && typeof parsed === 'object') args['edits'] = [normalizeSingleEdit(parsed)];
    } catch {
      // Let schema / execution validation report the malformed input.
    }
  } else if (Array.isArray(args['edits'])) {
    args['edits'] = args['edits'].map(normalizeSingleEdit);
  } else if (args['edits'] && typeof args['edits'] === 'object') {
    args['edits'] = [normalizeSingleEdit(args['edits'])];
  }

  if (typeof args['oldText'] === 'string' && typeof args['newText'] === 'string') {
    const edits = Array.isArray(args['edits']) ? [...args['edits']] : [];
    edits.push({ oldText: args['oldText'], newText: args['newText'] });
    delete args['oldText'];
    delete args['newText'];
    args['edits'] = edits;
  }
  return args;
}

export function createEditToolDefinition(options: PiToolsOptions = {}): PiToolDefinition<EditToolParams> {
  const defaultCwd = options.cwd ?? process.cwd();
  return {
    name: 'edit',
    label: 'edit',
    description: 'Edit a file using hash-anchored line references (startRef/endRef from read output, e.g. "42:a3f") with op "replace", "insert_after", or "delete", or legacy exact oldText/newText replacement. Never include LINE:HASH| prefixes in replacement content.',
    promptSnippet: 'Edit files reliably with LINE:HASH line anchors or exact text replacement',
    promptGuidelines: [
      'Prefer hashline edits: pass startRef ("LINE:HASH" from read) and optional endRef with op "replace" (default), "insert_after", or "delete".',
      'Pass only clean code in content (never copy LINE:HASH| prefixes or truncation banners).',
      'Combine multiple disjoint edits to the same file into a single edits[] array.',
    ],
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to the file to edit (relative or absolute)' },
        edits: {
          type: 'array',
          description: 'List of non-overlapping edits against the current file.',
          items: {
            type: 'object',
            properties: {
              op: { type: 'string', enum: ['replace', 'insert_after', 'delete'], description: 'Hashline edit operation (default "replace").' },
              startRef: { type: 'string', description: 'Anchor "LINE:HASH" from read output.' },
              endRef: { type: 'string', description: 'Optional inclusive end anchor "LINE:HASH" for multi-line replace/delete.' },
              content: { type: 'string', description: 'Clean replacement or inserted text (without LINE:HASH| prefixes).' },
              oldText: { type: 'string', description: 'Legacy exact text to replace.' },
              newText: { type: 'string', description: 'Legacy replacement text.' },
            },
          },
        },
        oldText: { type: 'string', description: 'Legacy single-edit exact text to replace.' },
        newText: { type: 'string', description: 'Legacy single-edit replacement text.' },
      },
      required: ['path'],
    },
    constrainedSampling: { type: 'json_schema', strict: 'prefer' },
    prepareArguments: prepareEditArguments,
    async execute(_toolCallId, rawParams, signal, _onUpdate, ctx) {
      throwIfAborted(signal);
      const params = prepareEditArguments(rawParams) as EditToolParams;
      const rawPath = typeof params?.path === 'string' ? params.path : '';
      if (!rawPath.trim()) return textResult('Provide a file path to edit.', true);

      const edits = Array.isArray(params?.edits) ? params.edits : [];
      if (edits.length === 0) {
        return textResult('Edit tool input is invalid: provide edits[] (with startRef or oldText/newText).', true);
      }

      const isGrunt = ctx?.model?.provider === 'grunt';
      const hasHashEdits = edits.some(e => e.startRef !== undefined || e.endRef !== undefined || e.op !== undefined);
      const hasLegacyEdits = edits.some(e => e.oldText !== undefined);
      if (hasHashEdits && hasLegacyEdits) {
        return textResult('Do not mix hashline (startRef) and legacy (oldText/newText) edits in one call.', true);
      }
      if (!isGrunt && hasHashEdits) {
        return textResult('Hashline edits (startRef) are only enabled for Grunt models; use oldText/newText.', true);
      }
      if (!hasHashEdits && edits.some(e => typeof e.oldText !== 'string' || typeof e.newText !== 'string')) {
        return textResult('Each edit must specify either startRef ("LINE:HASH") or both oldText and newText.', true);
      }

      const cwd = ctx?.cwd || defaultCwd;
      const absolutePath = resolvePathToCwd(rawPath, cwd);

      return withFileQueue(absolutePath, async () => {
        throwIfAborted(signal);
        try {
          await access(absolutePath, constants.R_OK | constants.W_OK);
        } catch (error) {
          throwIfAborted(signal);
          const code = error && typeof error === 'object' && 'code' in error ? String((error as { code?: unknown }).code) : undefined;
          return textResult(`Could not edit file: ${rawPath}. ${code ? `Error code: ${code}` : 'File is not accessible'}.`, true);
        }

        const rawContent = await readFile(absolutePath, 'utf8');
        throwIfAborted(signal);
        const doc = splitDocumentLines(rawContent);

        let finalContent: string;
        let responseText: string;

        if (hasHashEdits) {
          const applied = applyHashEdits(doc.lines, edits, rawPath);
          if (!applied.ok) return textResult(applied.message, true);
          finalContent = joinDocumentLines(doc, applied.nextLines);
          if (finalContent === rawContent) {
            return textResult(`No changes made to ${rawPath}. The replacement produced identical content.`, true);
          }
          await writeAtomicFile(absolutePath, finalContent);
          const refreshed = applied.nextLines.length > 0
            ? `\n\nUpdated context:\n${formatSnippetAround(applied.nextLines, applied.focusLines, 2)}`
            : '';
          responseText = `${applied.changedSummary}${refreshed}`;
        } else {
          const legacyItems = edits as Array<{ oldText: string; newText: string }>;
          const applied = applyLegacyEdits(doc.normalizedText, legacyItems, rawPath, isGrunt);
          if (!applied.ok) return textResult(applied.message, true);
          const restored = doc.lineEnding === '\r\n'
            ? applied.newContent.replace(/\n/g, '\r\n')
            : applied.newContent;
          finalContent = doc.bom + restored;
          if (finalContent === rawContent) {
            return textResult(`No changes made to ${rawPath}. The replacement produced identical content.`, true);
          }
          await writeAtomicFile(absolutePath, finalContent);
          responseText = `Successfully replaced ${edits.length} block(s) in ${rawPath}.`;
        }

        return textResult(responseText);
      });
    },
  };
}

export function registerGruntPiTools(pi: PiExtensionLike, options: PiToolsOptions = {}): void {
  if (typeof pi?.registerTool !== 'function') return;
  pi.registerTool(createReadToolDefinition(options) as unknown as PiToolDefinition<never>);
  pi.registerTool(createEditToolDefinition(options) as unknown as PiToolDefinition<never>);
}
