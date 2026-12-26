import { createHash, randomUUID } from 'node:crypto';
import { constants, createWriteStream } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { appendFile, chmod, copyFile, mkdtemp, open, realpath, rm, stat, writeFile } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { runSafeGit } from './git.js';
import { PI_READ_CONTINUATION_RE, resolveExistingPiPath } from './pi-file-utils.js';

// The reread-loop session had a median of 197 KB of tool results. Leave room
// above that before masking and retain twice the 96 KiB recent preview allowance.
export const TOOL_RESULT_HIGH_WATER_BYTES = 256 * 1024;
export const TOOL_RESULT_LOW_WATER_BYTES = 192 * 1024;
export const RECENT_TOOL_TURNS = 8;
const READ_BYTES = 20 * 1024;
const READ_LINES = 400;
const RANGED_READ_BYTES = 32 * 1024;
const RANGED_READ_LINES = 2_000;
const BASH_BYTES = 8 * 1024;
const RECENT_PREVIEW_BYTES = 96 * 1024;
const RESERVED_BATCH_BYTES = 8 * 1024;
const MAX_FINGERPRINT_BYTES = 8n * 1024n * 1024n;
const SUMMARY_BYTES = 1_600;

type Text = { type: 'text'; text: string };
type Image = { type: 'image'; data: string; mimeType: string };
type ToolContent = Text | Image;
type ToolUse = { type: 'toolCall'; id: string; name: string; arguments: Record<string, unknown> };
type Part = ToolContent | { type: 'thinking'; thinking: string } | ToolUse;
type Message = {
  role: string;
  stopReason?: string;
  timestamp?: number;
  content?: string | Part[];
  excludeFromContext?: boolean;
  customType?: string;
  display?: boolean;
  toolName?: string;
  toolCallId?: string;
  isError?: boolean;
  details?: ToolDetails;
};
type ToolCall = {
  toolName: string;
  toolCallId: string;
  input: Record<string, unknown>;
  parentToolCallId?: string;
};
type ToolResult = ToolCall & {
  content: ToolContent[];
  isError: boolean;
  details?: ToolDetails;
  structuredContent?: unknown;
};
type Context = { cwd: string; model?: { provider: string }; signal?: AbortSignal };
type ReadRequest = { path: string; offset?: number; limit?: number; full?: boolean };
type ReadWindow = ReadRequest & { id?: string; lines: number };
type ReadSnapshot = { path: string; revision?: string };
type PendingRead = {
  path: string; key: string; fingerprint: string | undefined; snapshot: ReadSnapshot | undefined;
  maxBytes: number; maxLines: number;
};
type ToolDetails = {
  outlined?: boolean;
  truncation?: { truncated?: boolean; firstLineExceedsLimit?: boolean; outputLines?: number };
  fullOutputPath?: string;
  gruntContext?: { read?: ReadWindow; spill?: string; partialSpill?: boolean; spillIndex?: string };
};
type Observation = {
  index: number;
  id: string;
  turn: number;
  message: Message;
  call?: ToolUse;
  read?: ReadWindow;
};

function toolText(parts: readonly Part[]) {
  return parts.filter(part => part.type === 'text').map(part => part.text).join('\n');
}

function withoutThinking(message: Message): Message {
  if (message.role !== 'assistant' || !Array.isArray(message.content)) return message;
  const content = message.content.filter(part => part.type !== 'thinking');
  return content.length === message.content.length ? message : { ...message, content };
}

function replaceText<T extends Part>(parts: T[], text: string): (T | Text)[] {
  let replaced = false;
  return parts.flatMap((part): (T | Text)[] => {
    if (part.type !== 'text') return [part];
    if (replaced) return [];
    replaced = true;
    return [{ type: 'text', text }];
  });
}

function pathFromInput(input: Record<string, unknown>, cwd: string) {
  if (typeof input.path !== 'string' || !input.path) return;
  try { return resolveExistingPiPath(input.path, cwd); }
  catch { return; }
}

function readRequest(input: Record<string, unknown>, cwd: string): ReadRequest | undefined {
  const path = pathFromInput(input, cwd);
  if (!path) return;
  const { offset, limit } = input;
  if (offset !== undefined && (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 1)) return;
  if (limit !== undefined && (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1)) return;
  return { path, ...(offset === undefined ? {} : { offset }), ...(limit === undefined ? {} : { limit }), ...(input.full === true ? { full: true } : {}) };
}

function readKey(read: ReadRequest) {
  return JSON.stringify([read.path, read.offset, read.limit, read.full === true]);
}

function fileRevision(info: BigIntStats) {
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
}

async function fingerprint(path: string) {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    try {
      const before = await file.stat({ bigint: true });
      if (!before.isFile() || before.size === 0n || before.size > MAX_FINGERPRINT_BYTES) return;
      const hash = createHash('sha256');
      const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, Number(before.size)));
      let remaining = Number(before.size);
      while (remaining > 0) {
        const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, remaining));
        if (!bytesRead) return;
        remaining -= bytesRead;
        hash.update(buffer.subarray(0, bytesRead));
      }
      const revision = fileRevision(before);
      if (revision === fileRevision(await file.stat({ bigint: true }))) return `${revision}:${hash.digest('hex')}`;
    } finally { await file.close(); }
  } catch { /* Pi can still try to read the file. */ }
}

async function oversizedReadRange(file: FileHandle, size: number, request: ReadRequest, bytes: number, lines: number, signal?: AbortSignal) {
  const first = request.offset ?? 1;
  const last = request.limit === undefined ? Infinity : first + request.limit - 1;
  let start = first === 1 ? 0 : undefined;
  let line = 1;
  const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, size));
  for (let position = 0; position < size;) {
    signal?.throwIfAborted();
    if (last === Infinity && start !== undefined && (size - start > bytes || line - first >= lines)) return { start, end: size };
    const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, size - position), position);
    if (!bytesRead) return;
    const chunk = buffer.subarray(0, bytesRead);
    for (let newline = chunk.indexOf(10); newline !== -1; newline = chunk.indexOf(10, newline + 1)) {
      if (line === last && start !== undefined) {
        const end = position + newline;
        return end - start > bytes || line - first + 1 > lines ? { start, end } : undefined;
      }
      if (++line === first) start = position + newline + 1;
    }
    position += bytesRead;
  }
  if (start !== undefined && (size - start > bytes || line - first + 1 > lines)) return { start, end: size };
}

async function captureRead(request: ReadRequest, bytes: number, lines: number, directory: () => Promise<string>, signal?: AbortSignal) {
  let path: string | undefined;
  try {
    const file = await open(request.path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    try {
      const info = await file.stat({ bigint: true });
      if (!info.isFile() || !info.size || info.size > BigInt(Number.MAX_SAFE_INTEGER)) return;
      const range = await oversizedReadRange(file, Number(info.size), request, bytes, lines, signal);
      if (!range) return;
      path = join(await directory(), `${randomUUID()}.txt`);
      await pipeline(file.createReadStream({ start: range.start, end: range.end - 1, autoClose: false }),
        createWriteStream(path, { flags: 'wx', mode: 0o600 }), signal ? { signal } : {});
      const revision = fileRevision(info);
      if (revision === fileRevision(await file.stat({ bigint: true }))) return { path, revision };
    } finally { await file.close(); }
  } catch { /* Pi still owns the read and its errors. */ }
  if (path) await rm(path, { force: true }).catch(() => {});
}

function readLimits(input: Record<string, unknown>) {
  return input.offset !== undefined || input.limit !== undefined
    ? { bytes: RANGED_READ_BYTES, lines: RANGED_READ_LINES } : { bytes: READ_BYTES, lines: READ_LINES };
}

function managedOutput(tool: string | undefined) {
  return tool === 'read' || tool === 'bash';
}

function readBody(text: string) {
  return text.replace(PI_READ_CONTINUATION_RE, '');
}

function lineCount(text: string) {
  return text ? text.replace(/\n$/, '').split('\n').length : 0;
}

function takeLines(lines: string[], maxBytes: number, maxLines = Infinity, tail = false) {
  const kept: string[] = [];
  let bytes = 0;
  for (let i = 0; i < lines.length && kept.length < maxLines; i++) {
    const line = lines[tail ? lines.length - 1 - i : i]!;
    bytes += Buffer.byteLength(line) + (i ? 1 : 0);
    if (bytes > maxBytes) break;
    kept.push(line);
  }
  return tail ? kept.reverse() : kept;
}

async function saveOutput(directory: string, text: string, nativePath: string | undefined) {
  const path = join(directory, `${randomUUID()}.txt`);
  if (nativePath) {
    try {
      await copyFile(nativePath, path, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
      await chmod(path, 0o600);
      return { path, native: true };
    } catch {
      await rm(path, { force: true }).catch(() => {});
      // Keep the original Pi result if its own spill is unavailable.
    }
  }
  await writeFile(path, text, { flag: 'wx', mode: 0o600 });
  return { path, native: false };
}

async function savedHead(path: string, budget: number) {
  const file = await open(path, 'r');
  try {
    const buffer = Buffer.allocUnsafe(budget + 1);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    const end = bytesRead <= budget ? bytesRead : buffer.subarray(0, budget + 1).lastIndexOf(10);
    return buffer.subarray(0, Math.max(0, end)).toString('utf8');
  } finally { await file.close(); }
}

function compactSpillPath(path: string) {
  const relativePath = process.env.TMPDIR && relative(process.env.TMPDIR, path);
  return relativePath && /^grunt-pi-spill-[\da-z]+\/[\da-z.-]+$/i.test(relativePath)
    ? `"$TMPDIR/${relativePath}"` : JSON.stringify(path);
}

function spillIndexText(path: string) {
  return `Spill index (JSONL, look up toolCallId for saved output): ${compactSpillPath(path)}`;
}

function spillNotice(path: string, partial: boolean, maxBytes: number) {
  const full = `[Output clipped. ${partial ? 'Pi preview' : 'Full tool output'}: ${JSON.stringify(path)}]`;
  if (Buffer.byteLength(full) <= maxBytes) return full;
  const compact = `${partial ? 'Pi preview' : 'Full output'}: ${compactSpillPath(path)}`;
  if (Buffer.byteLength(compact) <= maxBytes) return compact;
}

function previewLabel(value: string, limit = 160) {
  const text = value.replace(/\s+/g, ' ').trim();
  return text.length <= limit ? text : text.slice(0, limit - 1) + '…';
}

function linesLabel(read: ReadWindow) {
  const start = read.offset ?? 1;
  return `lines ${start}-${start + read.lines - 1}`;
}

function covers(outer: ReadWindow, inner: ReadWindow) {
  const start = outer.offset ?? 1;
  const innerStart = inner.offset ?? 1;
  return start <= innerStart && start + outer.lines >= innerStart + inner.lines;
}

function fileLabel(path: string, cwd: string) {
  return previewLabel(relative(cwd, path) || path);
}

function toolResultTextBytes(message: Message) {
  if (message.excludeFromContext || !Array.isArray(message.content)) return 0;
  return Buffer.byteLength(toolText(message.content));
}

function messageKey(message: Message) {
  return JSON.stringify([message.role, message.timestamp, message.toolName, message.toolCallId]);
}

function observations(messages: Message[], cwd: string) {
  const result: Observation[] = [];
  let calls = new Map<string, ToolUse>();
  let turn = 0;
  for (const [index, message] of messages.entries()) {
    if (message.role === 'assistant') {
      calls = new Map(Array.isArray(message.content) ? message.content
        .filter(part => part.type === 'toolCall').map(call => [call.id, call]) : []);
      if (calls.size) turn++;
    } else if (message.role === 'toolResult') {
      const call = calls.get(message.toolCallId ?? '');
      if (!call) turn++;
      let read = message.details?.gruntContext?.read;
      if (!read && call?.name === 'read' && !message.isError && !message.details?.outlined && Array.isArray(message.content)
        && message.content.every(part => part.type === 'text')) {
        // Sessions recorded before this extension still have Pi's call arguments.
        const request = readRequest(call.arguments, cwd);
        const lines = message.details?.truncation?.firstLineExceedsLimit ? 0 : lineCount(readBody(toolText(message.content)));
        if (request && lines) read = { ...request, lines };
      }
      result.push({ index, id: messageKey(message), turn, message, ...(call ? { call } : {}), ...(read ? { read } : {}) });
    } else {
      calls.clear();
    }
  }
  return { observations: result, turn };
}

// Rebuild references from the visible request after masking. A branch change,
// compaction or a newly masked original can never leave a dangling reference.
function referenceRepeatedBash(messages: Message[], results: Observation[], turn: number) {
  // Advance in batches to keep the provider cache prefix stable between batches.
  const through = Math.floor(turn / RECENT_TOOL_TURNS) * RECENT_TOOL_TURNS - RECENT_TOOL_TURNS;
  if (through < 2) return;
  const plain = new Map<string, number>();
  const receipted = new Map<string, number>();
  let ordinal = 0;
  for (const { index, turn: batch, call, message } of results) {
    if (batch > through) break;
    if (message.excludeFromContext) continue;
    ordinal++;
    if (messages[index] !== message || message.toolName !== 'bash' || call?.name !== 'bash'
      || message.isError !== false || message.details?.truncation?.truncated || message.details?.gruntContext?.spill
      || message.details?.gruntContext?.spillIndex || message.details?.fullOutputPath) continue;
    const { content } = message;
    if (!Array.isArray(content) || content.length !== 1 || content[0]?.type !== 'text') continue;
    const { text } = content[0];
    // Pi receipts differ per invocation. Keep each first line verbatim and
    // compare only the body, without trusting the banner as evidence.
    const banner = /^\[RECEIPT rcpt_\d+ \| [^\r\n\]]+\]\n/.exec(text)?.[0] ?? '';
    const body = text.slice(banner.length);
    if (Buffer.byteLength(body) < 1024) continue;
    const originals = banner ? receipted : plain;
    const original = originals.get(body);
    if (original === undefined) originals.set(body, ordinal);
    else {
      const reference = `[Identical bash output to tool result #${original} in this history.]`;
      messages[index] = { ...message, content: [{ ...content[0], text: banner + reference }] };
    }
  }
}

async function gitDiffStat(cwd: string) {
  try {
    const { stdout } = await runSafeGit(['diff', '--no-ext-diff', '--no-textconv', '--stat=76', '--stat-count=6'], {
      cwd, timeoutMs: 800, maxBufferBytes: 4096, optionalLocks: false
    });
    return stdout.trim();
  } catch {
    return '';
  }
}

function workingSet(cwd: string, diff: string, reads: ReadWindow[]) {
  const lines = [
    'Working set',
    ...(diff ? ['git diff --stat', ...diff.split('\n')] : []),
    ...(reads.length ? ['Visible file slices', ...reads.slice(0, 8).map(read => `${fileLabel(read.path, cwd)} (${linesLabel(read)})`)] : [])
  ];
  return lines.length === 1 ? '' : takeLines(lines, SUMMARY_BYTES).join('\n');
}

export function createPiContext() {
  const referenceDuplicates = process.env.GRUNT_PI_DEDUP_BASH === '1';
  const pending = new Map<string, PendingRead>();
  const fingerprints = new Map<string, { path: string; value: string }>();
  let activeReads = new Map<string, ReadWindow>();
  let masked = new Map<string, string>();
  let spillDirectory: Promise<string> | undefined;
  const summaries = new Map<string | undefined, Message>();
  let summaryText = '';
  let diff = '';
  let diffDirty = true;
  let firstMessage: string | undefined;
  let lastMessage: string | undefined;
  let nextBatchBytes = RANGED_READ_BYTES;
  let batchCallBytes = RANGED_READ_BYTES;
  let batchIndex: { path: string; written: Promise<void> } | undefined;
  const spillRoot = () => spillDirectory ??= mkdtemp(join(tmpdir(), 'grunt-pi-spill-')).catch(error => {
    spillDirectory = undefined;
    throw error;
  });
  const outputBudget = (event: ToolCall) => Math.min(batchCallBytes, event.toolName === 'read' ? readLimits(event.input).bytes : BASH_BYTES);

  async function indexSpill(toolCallId: string, path: string, partial: boolean) {
    const index = batchIndex ??= { path: join(dirname(path), `index-${randomUUID()}.jsonl`), written: Promise.resolve() };
    const entry = JSON.stringify({ toolCallId, path, partial });
    const write = index.written.then(() => appendFile(index.path, entry + '\n', { mode: 0o600 }));
    index.written = write.catch(() => {});
    await write;
    return index.path;
  }

  return {
    withoutThinking,

    messageEnd(event: { message: Message }, ctx: Context) {
      if (ctx.model?.provider !== 'grunt' || event.message.role !== 'assistant' || !Array.isArray(event.message.content)) return;
      batchIndex = undefined;
      const count = event.message.content.filter(part => part.type === 'toolCall' && managedOutput(part.name)).length;
      // Leave room for one index announcement before dividing the share among calls.
      const indexPath = join(tmpdir(), 'grunt-pi-spill-000000', `index-${'0'.repeat(36)}.jsonl`);
      const reserve = Buffer.byteLength(spillIndexText(indexPath));
      batchCallBytes = count ? Math.floor(Math.max(0, nextBatchBytes - reserve) / count) : nextBatchBytes;
    },

    toolOutputBudget(event: ToolCall) {
      if (managedOutput(event.toolName) && !event.parentToolCallId) return outputBudget(event);
    },

    async toolCall(event: ToolCall, ctx: Context, managedRead = false) {
      if (ctx.model?.provider !== 'grunt' || event.toolName !== 'read' || event.parentToolCallId) return;
      const request = readRequest(event.input, ctx.cwd);
      if (!request) return;
      const path = await realpath(request.path).catch(() => undefined);
      if (!path) return;
      const key = readKey({ ...request, path });
      const version = await fingerprint(path);
      const visible = activeReads.get(key);
      if (version && visible?.id && fingerprints.get(visible.id)?.value === version) {
        return { block: true, reason: `Already in context (${linesLabel(visible)}, unchanged). Use a different offset or limit for more lines.` };
      }
      const limits = readLimits(event.input);
      const maxBytes = outputBudget(event);
      const snapshot = managedRead ? undefined
        : await captureRead({ ...request, path }, maxBytes, limits.lines, spillRoot, ctx.signal);
      pending.set(event.toolCallId, { path, key, fingerprint: version, snapshot, maxBytes, maxLines: limits.lines });
    },

    async captureReadSource(toolCallId: string, bytes: number, lines: number, truncated: boolean, source: () => string) {
      const read = pending.get(toolCallId);
      if (!read || (!truncated && bytes <= read.maxBytes && lines <= read.maxLines)) return;
      try {
        const { path } = await saveOutput(await spillRoot(), source(), undefined);
        if (pending.get(toolCallId) === read) read.snapshot = { path };
        else await rm(path, { force: true });
      } catch { /* The managed read can still return its preview. */ }
    },

    async toolResult(event: ToolResult, ctx: Context, reservedBytes = 0) {
      if (ctx.model?.provider !== 'grunt') return;
      if (event.toolName === 'edit' || event.toolName === 'write') {
        diffDirty = true;
        const path = !event.isError && pathFromInput(event.input, ctx.cwd);
        if (path) {
          const actual = await realpath(path).catch(() => path);
          for (const [id, read] of fingerprints) {
            if (read.path === actual || read.path === path) fingerprints.delete(id);
          }
          for (const read of pending.values()) {
            if (read.path === actual || read.path === path) read.fingerprint = undefined;
          }
        }
        return;
      }
      const isRead = event.toolName === 'read';
      if (event.toolName === 'bash') diffDirty = true;
      if (event.parentToolCallId || !managedOutput(event.toolName)) return;
      const before = pending.get(event.toolCallId);
      const original = toolText(event.content);
      const limits = isRead ? readLimits(event.input) : { bytes: BASH_BYTES, lines: Infinity };
      const maxBytes = Math.max(0, outputBudget(event) - reservedBytes);
      const maxLines = limits.lines;
      const textRead = isRead && !event.isError && !event.details?.outlined && event.content.every(part => part.type === 'text')
        && !original.startsWith('Read image file [');
      const request = textRead ? readRequest(event.input, ctx.cwd) : undefined;
      const path = request && await realpath(request.path).catch(() => request.path);
      const oversizedFirstLine = textRead && event.details?.truncation?.firstLineExceedsLimit;
      const nativeReadTruncated = textRead && event.details?.truncation?.truncated;
      const body = isRead ? (event.details?.truncation?.firstLineExceedsLimit ? '' : readBody(original)) : original;
      let preview = original;
      let lines = !isRead || event.details?.truncation?.firstLineExceedsLimit ? 0 : lineCount(body);
      let saved: string | undefined;
      let spillIndex: string | undefined;
      let partialSpill = false;
      if (nativeReadTruncated || Buffer.byteLength(original) > maxBytes || lines > maxLines) {
        const nativePath = isRead ? undefined : event.details?.fullOutputPath;
        const snapshot = before?.snapshot;
        const spill = await (async () => {
          try {
            if (snapshot && request && path && before?.key === readKey({ ...request, path })) {
              if (!snapshot.revision) return { path: snapshot.path, native: true };
              const current = await stat(path, { bigint: true }).catch(() => undefined);
              if (current && snapshot.revision === fileRevision(current)) return { path: snapshot.path, native: true };
            }
            // For a line Pi could not read, its recovery hint is the only usable result.
            if (oversizedFirstLine) return;
            const spillText = textRead && !nativeReadTruncated ? body : original;
            try {
              return await saveOutput(await spillRoot(), spillText, nativePath && isAbsolute(nativePath) ? nativePath : undefined);
            } catch (error) {
              spillDirectory = undefined;
              throw error;
            }
          } catch {
            return undefined;
          }
        })();
        saved = spill?.path;
        partialSpill = Boolean((nativeReadTruncated || nativePath) && !spill?.native);
        if (!oversizedFirstLine || saved) {
          const inline = saved && spillNotice(saved, partialSpill, maxBytes);
          if (saved && !inline) spillIndex = await indexSpill(event.toolCallId, saved, partialSpill).catch(() => undefined);
          const failure = saved ? '[Spill index unavailable]' : '[Output clipped. Full output could not be saved]';
          const note = inline || (spillIndex ? ''
            : Buffer.byteLength(failure) <= maxBytes ? failure : maxBytes >= 9 ? '[Clipped]' : '');
          const chunks = body.split('\n');
          if (isRead && spill && body) {
            const head = takeLines(chunks, maxBytes - Buffer.byteLength(note) - 96, maxLines);
            lines = head.length;
            const next = lines && request ? ` Use read offset=${(request.offset ?? 1) + lines} to continue.` : '';
            preview = [head.join('\n'), note + next].filter(Boolean).join('\n');
          } else {
            const budget = Math.max(0, maxBytes - Buffer.byteLength(note) - 2);
            const headBudget = Math.floor(budget / 5);
            const head = !isRead && spill?.native ? await savedHead(spill.path, headBudget).catch(() => '')
              : takeLines(chunks, headBudget, maxLines / 5).join('\n');
            const tail = takeLines(chunks, budget - headBudget, maxLines * 4 / 5, true).join('\n');
            lines = lineCount(head);
            preview = [head, note, tail].filter(Boolean).join('\n');
          }
        }
      }

      let read: ReadWindow | undefined;
      if (lines && request && path) {
        read = { ...request, path, lines };
        const version = before?.fingerprint;
        if (version && before.key === readKey(read) && version === await fingerprint(path)
          && pending.get(event.toolCallId) === before && before.fingerprint === version) {
          read.id = randomUUID();
          fingerprints.set(read.id, { path, value: version });
        }
      }
      if (before?.snapshot && saved !== before.snapshot.path) await rm(before.snapshot.path, { force: true }).catch(() => {});
      if (pending.get(event.toolCallId) === before) pending.delete(event.toolCallId);
      if (preview === original && !read) return;
      return {
        ...(preview === original ? {} : { content: replaceText(event.content, preview), structuredContent: event.structuredContent }),
        ...(read || saved ? { details: { ...event.details, gruntContext: {
          read, spill: saved, ...(partialSpill ? { partialSpill } : {}), ...(spillIndex ? { spillIndex } : {})
        } } } : {})
      };
    },

    async context(event: { messages: Message[] }, ctx: Context) {
      if (ctx.model?.provider !== 'grunt') return;
      const messages = event.messages.slice();
      const { observations: results, turn } = observations(messages, ctx.cwd);
      const batches = new Map<number, { last: number; paths: Set<string> }>();
      for (const result of results) {
        const batch = batches.get(result.turn) ?? { last: result.index, paths: new Set<string>() };
        batch.last = result.index;
        const path = result.message.details?.gruntContext?.spillIndex;
        if (path) batch.paths.add(path);
        batches.set(result.turn, batch);
      }
      const indexNotices = new Map<number, { turn: number; message: Message }>();
      for (const [batchTurn, { last, paths }] of batches) {
        if (!paths.size) continue;
        indexNotices.set(last, {
          turn: batchTurn,
          message: { role: 'custom', customType: 'grunt-spill-index', display: false, timestamp: 0,
            content: [...paths].map(spillIndexText).join('\n') }
        });
      }
      const resultIds = new Set(results.map(result => result.id));
      masked = new Map([...masked].filter(([id]) => resultIds.has(id)));
      const visibleByFile = new Map<string, ReadWindow[]>();
      const visible = new Map<string, ReadWindow>();
      let changedPrefix = false;
      const mask = (result: Observation, text: string) => {
        const { message, index } = result;
        if (!Array.isArray(message.content)) return;
        if (!masked.has(result.id)) changedPrefix = true;
        masked.set(result.id, text);
        if (result.read?.id) fingerprints.delete(result.read.id);
        messages[index] = { ...message, content: replaceText(message.content, text) };
      };
      for (const result of results.toReversed()) {
        const { read } = result;
        const previous = masked.get(result.id);
        if (previous) {
          mask(result, previous);
        } else if (read) {
          const newer = visibleByFile.get(read.path) ?? [];
          const replacement = newer.find(window => covers(window, read));
          if (replacement) {
            mask(result, `[Read ${fileLabel(read.path, ctx.cwd)} (${linesLabel(read)}) superseded by ${linesLabel(replacement)}. Re-read those lines if needed.]`);
          } else {
            newer.push(read);
            visibleByFile.set(read.path, newer);
            visible.set(result.id, read);
          }
        }
      }

      const nextFirst = messages.length ? messageKey(messages[0]!) : undefined;
      const rebased = !lastMessage || nextFirst !== firstMessage || !messages.some(message => messageKey(message) === lastMessage);
      let toolBytes = results.reduce((sum, { index }) => sum + toolResultTextBytes(messages[index]!), 0);
      if (toolBytes > TOOL_RESULT_HIGH_WATER_BYTES) {
        for (const result of results) {
          if (toolBytes <= TOOL_RESULT_LOW_WATER_BYTES) break;
          const { message, read, call } = result;
          const age = turn - result.turn;
          if (masked.has(result.id) || age < RECENT_TOOL_TURNS || (message.isError && age < 2 * RECENT_TOOL_TURNS)) continue;
          const bytes = toolResultTextBytes(message);
          if (!bytes) continue;
          const args = call && (call.arguments.path ?? call.arguments.command ?? call.arguments.query);
          const subject = read ? `${fileLabel(read.path, ctx.cwd)} (${linesLabel(read)})`
            : typeof args === 'string' ? previewLabel(args) : '';
          const spill = message.details?.gruntContext?.spill ?? message.details?.fullOutputPath;
          const spillLabel = message.details?.gruntContext?.partialSpill ? 'Pi preview' : 'Full output';
          const retrieval = spill && spill.length <= 1024 ? `${spillLabel}: ${JSON.stringify(spill)}.`
            : read ? 'Re-read those lines if needed.' : 'Rerun only if needed.';
          const replacement = message.details?.gruntContext?.spillIndex ? '[See spill index]'
            : `[${message.toolName ?? call?.name ?? 'Tool'}${subject ? ' ' + subject : ''} output masked (${bytes} bytes). ${retrieval}]`;
          const replacementBytes = Buffer.byteLength(replacement);
          if (replacementBytes >= bytes) continue;
          mask(result, replacement);
          toolBytes -= bytes - replacementBytes;
        }
      }

      if (referenceDuplicates) referenceRepeatedBash(messages, results, turn);
      const reads = [...visible].filter(([id]) => !masked.has(id)).map(([, read]) => read);
      activeReads = new Map();
      for (const read of reads) {
        const key = readKey(read);
        if (!activeReads.has(key)) activeReads.set(key, read);
      }
      const activeIds = new Set([...activeReads.values()].map(read => read.id));
      for (const id of fingerprints.keys()) {
        if (!activeIds.has(id)) fingerprints.delete(id);
      }
      await Promise.all([...pending.values()].flatMap(({ snapshot }) =>
        snapshot ? [rm(snapshot.path, { force: true }).catch(() => {})] : []));
      pending.clear();

      const recentBatches = new Map<number, number>();
      for (const { message, turn: observationTurn, index, call } of results) {
        if (turn - observationTurn >= RECENT_TOOL_TURNS - 1 || !managedOutput(message.toolName ?? call?.name)) continue;
        const content = messages[index]!.content;
        if (Array.isArray(content)) recentBatches.set(observationTurn, (recentBatches.get(observationTurn) ?? 0) + Buffer.byteLength(toolText(content)));
      }
      for (const { turn: batchTurn, message } of indexNotices.values()) {
        if (turn - batchTurn < RECENT_TOOL_TURNS - 1 && typeof message.content === 'string') {
          recentBatches.set(batchTurn, (recentBatches.get(batchTurn) ?? 0) + Buffer.byteLength(message.content));
        }
      }
      const borrowed = [...recentBatches.values()].reduce((total, bytes) => total + Math.max(0, bytes - RESERVED_BATCH_BYTES), 0);
      const spare = RECENT_PREVIEW_BYTES - RECENT_TOOL_TURNS * RESERVED_BATCH_BYTES;
      nextBatchBytes = Math.min(RANGED_READ_BYTES, RESERVED_BATCH_BYTES + Math.max(0, spare - borrowed));
      batchCallBytes = nextBatchBytes;

      // Keep prior snapshots at the same positions until masking or a history change
      // already invalidates the prefix. Place an incremental update after the tool batch.
      const reset = rebased || changedPrefix;
      if (reset) {
        summaries.clear();
        summaryText = '';
      }
      if (reset || diffDirty) {
        diffDirty = false;
        diff = await gitDiffStat(ctx.cwd);
      }
      firstMessage = nextFirst;
      lastMessage = messages.length ? messageKey(messages.at(-1)!) : undefined;
      const state = workingSet(ctx.cwd, diff, reads);
      if (state !== summaryText) {
        summaryText = state;
        summaries.set(reset ? undefined : lastMessage, {
          role: 'custom', customType: 'grunt-working-set', display: false, timestamp: 0, content: state || 'Working set is empty.'
        });
      }
      const projected: Message[] = [];
      const prefix = summaries.get(undefined);
      if (prefix) projected.push(prefix);
      // Keep the active tool chain's thinking available to providers that need it.
      // Apply this after context budgeting so stored history and tool previews are unaffected.
      const turnBoundary = messages.findLastIndex(message => message.role === 'user'
        || (message.role === 'assistant' && message.stopReason === 'stop'));
      for (const [index, message] of messages.entries()) {
        const activeToolCall = index > turnBoundary && message.role === 'assistant'
          && Array.isArray(message.content) && message.content.some(part => part.type === 'toolCall');
        const outbound = activeToolCall ? message : withoutThinking(message);
        if (outbound === message || outbound.content?.length) projected.push(outbound);
        const lookup = indexNotices.get(index);
        if (lookup) projected.push(lookup.message);
        const update = summaries.get(messageKey(message));
        if (update) projected.push(update);
      }
      return { messages: projected };
    }
  };
}
