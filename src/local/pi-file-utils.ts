import { accessSync, constants, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PI_GRAMMARS_DIR = 'grunt-pi-grammars';

export const PI_GRAMMAR_SPECS = [
  { fileName: 'web-tree-sitter.wasm', packageName: 'web-tree-sitter', specifier: 'web-tree-sitter/web-tree-sitter.wasm' },
  { fileName: 'tree-sitter-html.wasm', packageName: 'tree-sitter-html', specifier: 'tree-sitter-html/tree-sitter-html.wasm' },
  { fileName: 'tree-sitter-javascript.wasm', packageName: 'tree-sitter-javascript', specifier: 'tree-sitter-javascript/tree-sitter-javascript.wasm' },
  { fileName: 'tree-sitter-typescript.wasm', packageName: 'tree-sitter-typescript', specifier: 'tree-sitter-typescript/tree-sitter-typescript.wasm' },
  { fileName: 'tree-sitter-tsx.wasm', packageName: 'tree-sitter-typescript', specifier: 'tree-sitter-typescript/tree-sitter-tsx.wasm' },
  { fileName: 'tree-sitter-css.wasm', packageName: 'tree-sitter-css', specifier: 'tree-sitter-css/tree-sitter-css.wasm' },
  { fileName: 'tree-sitter-python.wasm', packageName: 'tree-sitter-python', specifier: 'tree-sitter-python/tree-sitter-python.wasm' },
] as const;

const req = createRequire(import.meta.url);

export function resolvePiGrammarSource(fileName: string): string {
  const spec = PI_GRAMMAR_SPECS.find(item => item.fileName === fileName);
  if (!spec) throw new Error(`Unknown Pi grammar file: ${fileName}`);
  return req.resolve(spec.specifier);
}

export function resolvePiGrammarAsset(fileName: string, moduleUrl: string, explicitDir?: string): string | undefined {
  const candidates = explicitDir ? [join(explicitDir, fileName)] : [
    fileURLToPath(new URL(`./${PI_GRAMMARS_DIR}/${fileName}`, moduleUrl)),
    fileURLToPath(new URL(`../../dist/local/${PI_GRAMMARS_DIR}/${fileName}`, moduleUrl)),
  ];
  for (const candidate of candidates) {
    try { accessSync(candidate, constants.R_OK); return candidate; } catch { /* Try the next installed location. */ }
  }
  if (explicitDir) return undefined;
  try {
    const resolved = resolvePiGrammarSource(fileName);
    accessSync(resolved, constants.R_OK);
    return resolved;
  } catch { return undefined; }
}

const UNICODE_SPACES_RE = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
const IMAGE_SNIFF_BYTES = 4100;

export function normalizePiPathInput(input: string): string {
  let normalized = input;
  if (normalized.startsWith('@')) normalized = normalized.slice(1);
  if (normalized === '~') return homedir();
  if (normalized.startsWith('~/') || (process.platform === 'win32' && normalized.startsWith('~\\'))) {
    return join(homedir(), normalized.slice(2));
  }
  if (/^file:\/\//.test(normalized)) return fileURLToPath(normalized);
  return normalized;
}

export function resolvePiPath(input: string, cwd: string): string {
  const normalized = normalizePiPathInput(input);
  const base = normalizePiPathInput(cwd);
  return isAbsolute(normalized) ? resolve(normalized) : resolve(base, normalized);
}

export function piPathFallbacks(path: string): string[] {
  const normalizedSpaces = path.replace(UNICODE_SPACES_RE, ' ');
  return [...new Set([
    path.replace(/ (AM|PM)\./gi, '\u202F$1.'),
    normalizedSpaces,
    path.normalize('NFD'),
    path.replace(/'/g, '\u2019'),
    path.normalize('NFD').replace(/'/g, '\u2019'),
    normalizedSpaces.normalize('NFD'),
    normalizedSpaces.replace(/'/g, '\u2019'),
    normalizedSpaces.normalize('NFD').replace(/'/g, '\u2019'),
  ])];
}

export function resolveExistingPiPath(input: string, cwd: string): string {
  const resolved = resolvePiPath(input, cwd);
  if (existsSync(resolved)) return resolved;
  return piPathFallbacks(resolved).find(candidate => existsSync(candidate)) ?? resolved;
}

export function resolveLiteralOrPiPath(input: string, cwd: string): string {
  const literal = resolve(isAbsolute(input) ? input : join(cwd, input));
  if (existsSync(literal)) return literal;
  return resolveExistingPiPath(input, cwd);
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const isJpegHeader = (buffer: Buffer) => buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
const hasPngSignature = (buffer: Buffer) => buffer.length >= 8 && buffer.subarray(0, 8).equals(PNG_SIGNATURE);

function detectCommonImageMime(buffer: Buffer): 'image/gif' | 'image/webp' | null {
  const head6 = buffer.subarray(0, 6).toString('ascii');
  if (head6 === 'GIF87a' || head6 === 'GIF89a') return 'image/gif';
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return null;
}

function isStaticPng(buffer: Buffer): boolean {
  if (buffer.length < 16 || !hasPngSignature(buffer) || buffer.subarray(12, 16).toString('ascii') !== 'IHDR') return false;
  let offset = 8;
  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.subarray(offset + 4, offset + 8).toString('ascii');
    if (type === 'acTL') return false;
    if (type === 'IDAT') return true;
    const next = offset + 8 + length + 4;
    if (next <= offset || next > buffer.length) return false;
    offset = next;
  }
  return true;
}

/** Sniff image formats for Pi's read tool (excludes JPEG-LS and APNG, includes BMP). */
export function detectPiReadImageMime(buffer: Buffer): string | null {
  if (isJpegHeader(buffer)) return buffer[3] !== 0xf7 ? 'image/jpeg' : null;
  if (isStaticPng(buffer)) return 'image/png';
  const common = detectCommonImageMime(buffer);
  if (common) return common;
  if (buffer.length >= 26 && buffer.subarray(0, 2).toString('ascii') === 'BM') return 'image/bmp';
  return null;
}

/** Sniff web image formats for Pi's look tool (JPEG, PNG/APNG, GIF, WebP). */
export function detectPiWebImageMime(buffer: Buffer): string | null {
  if (isJpegHeader(buffer)) return 'image/jpeg';
  if (hasPngSignature(buffer)) return 'image/png';
  return detectCommonImageMime(buffer);
}

export async function sniffPiImageMime(file: { read(buffer: Buffer, offset: number, length: number, position: number): Promise<{ bytesRead: number }> }): Promise<string | null> {
  const buffer = Buffer.alloc(IMAGE_SNIFF_BYTES);
  const { bytesRead } = await file.read(buffer, 0, IMAGE_SNIFF_BYTES, 0);
  return detectPiReadImageMime(buffer.subarray(0, bytesRead));
}

export const PI_READ_MORE_BANNER = (remaining: number, offset: number) => `[${remaining} more lines in file. Use offset=${offset} to continue.]`;
export const PI_READ_WINDOW_BANNER = (first: number, last: number, total: number, reason = '') =>
  `[Showing lines ${first}-${last} of ${total}${reason}. Use offset=${last + 1} to continue.]`;
export const PI_READ_BANNER_LINE_RE = /^\[(?:Showing lines \d+-\d+ of \d+(?: \([^\]]*\))?\. |\d+ more lines in file\. )Use offset=\d+ to continue\.\]$/;
export const PI_READ_CONTINUATION_RE = new RegExp(`\\n\\n${PI_READ_BANNER_LINE_RE.source.slice(1, -1)}$`);
export const PI_OUTLINE_BANNER = (filePath: string, totalLines: number) =>
  `[Outline of ${filePath} (${totalLines} lines) — showing structure instead of full dump. Use read({ path: ${JSON.stringify(filePath)}, offset: <start>, limit: <count> }) to inspect lines, or full: true for the entire file.]`;
export const PI_OUTLINE_OMITTED_BANNER = (omitted: number, filePath: string) =>
  `[... ${omitted} more outline entries omitted; use read({ path: ${JSON.stringify(filePath)}, offset, limit }) to inspect specific sections.]`;
export const PI_OUTLINE_BANNER_LINE_RE = /^\[Outline of .+ \(\d+ lines\) — .*\]$/;
export const PI_OUTLINE_OMITTED_BANNER_LINE_RE = /^\[\.\.\. \d+ more outline entries omitted; .*\]$/;
