import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { chmod, copyFile, mkdtemp, open, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const HIGH_WATER_TOKENS = 40_000;
export const LOW_WATER_TOKENS = 20_000;
export const RECENT_TOOL_TURNS = 8;
const READ_BYTES = 20 * 1024;
const READ_LINES = 400;
const RANGED_READ_BYTES = 32 * 1024;
const RANGED_READ_LINES = 2_000;
const BASH_BYTES = 8 * 1024;
const MAX_FINGERPRINT_BYTES = 8n * 1024n * 1024n;
const SUMMARY_BYTES = 1_600;

type Text = { type: 'text'; text: string };
type Image = { type: 'image'; data: string; mimeType: string };
type ToolContent = Text | Image;
type ToolUse = { type: 'toolCall'; id: string; name: string; arguments: Record<string, unknown> };
type Part = ToolContent | { type: 'thinking'; thinking: string } | ToolUse;
type Message = {
  role: string;
  timestamp?: number;
  content?: string | Part[];
  summary?: string;
  command?: string;
  output?: string;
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
type Context = { cwd: string; model?: { provider: string }; getSystemPrompt?: () => string };
type ReadRequest = { path: string; offset?: number; limit?: number };
type ReadWindow = ReadRequest & { id?: string; lines: number };
type ToolDetails = {
  truncation?: { firstLineExceedsLimit?: boolean; outputLines?: number };
  fullOutputPath?: string;
  gruntContext?: { read?: ReadWindow; spill?: string };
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
  const path = input.path.replace(/^@/, '').replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, ' ');
  if (path === '~') return homedir();
  if (path.startsWith('~/')) return resolve(homedir(), path.slice(2));
  if (path.startsWith('file://')) {
    try { return fileURLToPath(path); }
    catch { return; }
  }
  return resolve(cwd, path);
}

function readRequest(input: Record<string, unknown>, cwd: string): ReadRequest | undefined {
  const path = pathFromInput(input, cwd);
  if (!path) return;
  const { offset, limit } = input;
  if (offset !== undefined && (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 1)) return;
  if (limit !== undefined && (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1)) return;
  return { path, ...(offset === undefined ? {} : { offset }), ...(limit === undefined ? {} : { limit }) };
}

function readKey(read: ReadRequest) {
  return JSON.stringify([read.path, read.offset, read.limit]);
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

function readBody(text: string) {
  // Pi adds either of these footers to tell the caller how to continue a read.
  return text.replace(/\n\n\[(?:Showing lines \d+-\d+ of \d+(?: \([^\n]*\))?\. |\d+ more lines in file\. )Use offset=\d+ to continue\.\]$/, '');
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

function previewLabel(value: string, limit = 160) {
  const text = value.replace(/\s+/g, ' ').trim();
  return text.length <= limit ? text : text.slice(0, limit - 1) + '…';
}

function linesLabel(read: ReadWindow) {
  const start = read.offset ?? 1;
  return `lines ${start}-${start + read.lines - 1}`;
}

function fileLabel(path: string, cwd: string) {
  return previewLabel(relative(cwd, path) || path);
}

function textTokens(text: string) {
  return Math.ceil(Buffer.byteLength(text) / 4);
}

function messageTokens(message: Message) {
  if (message.excludeFromContext) return 0;
  let tokens = 8;
  for (const text of [message.summary, message.command, message.output]) {
    if (typeof text === 'string') tokens += textTokens(text);
  }
  if (typeof message.content === 'string') return tokens + textTokens(message.content);
  for (const part of message.content ?? []) {
    switch (part.type) {
      case 'text': tokens += textTokens(part.text); break;
      case 'thinking': tokens += textTokens(part.thinking); break;
      case 'toolCall': tokens += textTokens(part.name + JSON.stringify(part.arguments)); break;
      case 'image': tokens += 1024; break;
    }
  }
  return tokens;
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
      if (!read && call?.name === 'read' && !message.isError && Array.isArray(message.content)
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

function gitDiffStat(cwd: string) {
  return new Promise<string>(resolveStat => execFile('git', [
    '--no-pager', '-c', 'core.fsmonitor=false', 'diff', '--no-ext-diff', '--no-textconv', '--stat=76', '--stat-count=6'
  ], { cwd, timeout: 800, maxBuffer: 4096 }, (error, stdout) => resolveStat(error ? '' : stdout.trim())));
}

async function workingSet(cwd: string, reads: ReadWindow[]): Promise<Message | undefined> {
  const diff = await gitDiffStat(cwd);
  const lines = [
    'Working set',
    ...(diff ? ['git diff --stat', ...diff.split('\n')] : []),
    ...(reads.length ? ['Visible file slices', ...reads.slice(0, 8).map(read => `${fileLabel(read.path, cwd)} (${linesLabel(read)})`)] : [])
  ];
  if (lines.length === 1) return;
  return { role: 'custom', customType: 'grunt-working-set', content: takeLines(lines, SUMMARY_BYTES).join('\n'), timestamp: 0, display: false };
}

export function createPiContext() {
  const pending = new Map<string, { path: string; key: string; fingerprint: string }>();
  const fingerprints = new Map<string, { path: string; value: string }>();
  let activeReads = new Map<string, ReadWindow>();
  let masked = new Map<string, string>();
  let spillDirectory: Promise<string> | undefined;
  let summary: Message | undefined;
  let firstMessage: string | undefined;
  let lastMessage: string | undefined;

  return {
    async toolCall(event: ToolCall, ctx: Context) {
      if (ctx.model?.provider !== 'grunt' || event.toolName !== 'read' || event.parentToolCallId) return;
      const request = readRequest(event.input, ctx.cwd);
      if (!request) return;
      const path = await realpath(request.path).catch(() => undefined);
      if (!path) return;
      const key = readKey({ ...request, path });
      const version = await fingerprint(path);
      if (!version) return;
      const visible = activeReads.get(key);
      if (visible?.id && fingerprints.get(visible.id)?.value === version) {
        return { block: true, reason: `Already in context (${linesLabel(visible)}, unchanged). Use a different offset or limit for more lines.` };
      }
      pending.set(event.toolCallId, { path, key, fingerprint: version });
    },

    async toolResult(event: ToolResult, ctx: Context) {
      if (ctx.model?.provider !== 'grunt') return;
      if (event.toolName === 'edit' || event.toolName === 'write') {
        const path = !event.isError && pathFromInput(event.input, ctx.cwd);
        if (path) {
          const actual = await realpath(path).catch(() => path);
          for (const [id, read] of fingerprints) {
            if (read.path === actual || read.path === path) fingerprints.delete(id);
          }
          for (const [id, read] of pending) {
            if (read.path === actual || read.path === path) pending.delete(id);
          }
        }
        return;
      }
      const isRead = event.toolName === 'read';
      if (event.parentToolCallId || (!isRead && event.toolName !== 'bash')) return;
      const before = pending.get(event.toolCallId);
      const original = toolText(event.content);
      const ranged = isRead && (event.input.offset !== undefined || event.input.limit !== undefined);
      const maxBytes = isRead ? (ranged ? RANGED_READ_BYTES : READ_BYTES) : BASH_BYTES;
      const maxLines = isRead ? (ranged ? RANGED_READ_LINES : READ_LINES) : Infinity;
      const body = isRead ? readBody(original) : original;
      let preview = original;
      let lines = !isRead || event.details?.truncation?.firstLineExceedsLimit ? 0 : lineCount(body);
      let saved: string | undefined;
      if (Buffer.byteLength(original) > maxBytes || lines > maxLines) {
        const nativePath = isRead ? undefined : event.details?.fullOutputPath;
        const spill = await (async () => {
          try {
            spillDirectory ??= mkdtemp(join(tmpdir(), 'grunt-pi-spill-'));
            return await saveOutput(await spillDirectory, original, nativePath && isAbsolute(nativePath) ? nativePath : undefined);
          } catch {
            spillDirectory = undefined;
            return undefined;
          }
        })();
        saved = spill?.path;
        const pathLabel = saved && JSON.stringify(saved);
        const note = '[Output clipped. ' + (pathLabel && Buffer.byteLength(pathLabel) <= maxBytes / 2
          ? `Full ${nativePath && !spill?.native ? 'Pi result' : 'tool output'}: ${pathLabel}`
          : 'Full output could not be saved') + ']';
        const chunks = body.split('\n');
        if (isRead && spill) {
          const head = takeLines(chunks, maxBytes - Buffer.byteLength(note) - 96, maxLines);
          lines = head.length;
          const request = readRequest(event.input, ctx.cwd);
          const next = lines && request ? ` Use read offset=${(request.offset ?? 1) + lines} to continue.` : '';
          preview = [head.join('\n'), note + next].filter(Boolean).join('\n');
        } else {
          const budget = maxBytes - Buffer.byteLength(note) - 2;
          const headBudget = Math.floor(budget / 5);
          const head = spill?.native ? await savedHead(spill.path, headBudget).catch(() => '')
            : takeLines(chunks, headBudget, maxLines / 5).join('\n');
          const tail = takeLines(chunks, budget - headBudget, maxLines * 4 / 5, true).join('\n');
          lines = lineCount(head);
          preview = [head, note, tail].filter(Boolean).join('\n');
        }
      }

      let read: ReadWindow | undefined;
      if (isRead && lines && !event.isError && event.content.every(part => part.type === 'text')
        && !original.startsWith('Read image file [')) {
        const request = readRequest(event.input, ctx.cwd);
        if (request) {
          const path = await realpath(request.path).catch(() => request.path);
          read = { ...request, path, lines };
          if (before?.key === readKey(read) && before.fingerprint === await fingerprint(path)
            && pending.get(event.toolCallId) === before) {
            read.id = randomUUID();
            fingerprints.set(read.id, { path, value: before.fingerprint });
          }
        }
      }
      if (pending.get(event.toolCallId) === before) pending.delete(event.toolCallId);
      if (preview === original && !read) return;
      return {
        ...(preview === original ? {} : { content: replaceText(event.content, preview), structuredContent: event.structuredContent }),
        ...(read || saved ? { details: { ...event.details, gruntContext: { read, spill: saved } } } : {})
      };
    },

    async context(event: { messages: Message[] }, ctx: Context) {
      if (ctx.model?.provider !== 'grunt') return;
      const messages = event.messages.slice();
      const { observations: results, turn } = observations(messages, ctx.cwd);
      const resultIds = new Set(results.map(result => result.id));
      masked = new Map([...masked].filter(([id]) => resultIds.has(id)));
      const latestForFile = new Map<string, Observation & { read: ReadWindow }>();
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
          const latest = latestForFile.get(read.path);
          if (latest) {
            mask(result, `[Read ${fileLabel(read.path, ctx.cwd)} (${linesLabel(read)}) superseded by ${linesLabel(latest.read)}. Re-read those lines if needed.]`);
          } else {
            latestForFile.set(read.path, { ...result, read });
          }
        }
      }

      // Count the visible prompt without Pi's tool schemas. The reserve covers the working-set message.
      let tokens = Math.ceil(SUMMARY_BYTES / 4) + textTokens(ctx.getSystemPrompt?.() ?? '')
        + messages.reduce((sum, message) => sum + messageTokens(message), 0);
      if (tokens > HIGH_WATER_TOKENS) {
        for (const result of results) {
          if (tokens <= LOW_WATER_TOKENS) break;
          const { message, index, read, call } = result;
          const age = turn - result.turn;
          if (masked.has(result.id) || age < RECENT_TOOL_TURNS || (message.isError && age < 2 * RECENT_TOOL_TURNS)) continue;
          if (!Array.isArray(message.content) || !message.content.some(part => part.type === 'text')) continue;
          const bytes = Buffer.byteLength(toolText(message.content));
          const args = call && (call.arguments.path ?? call.arguments.command ?? call.arguments.query);
          const subject = read ? `${fileLabel(read.path, ctx.cwd)} (${linesLabel(read)})`
            : typeof args === 'string' ? previewLabel(args) : '';
          const spill = message.details?.gruntContext?.spill ?? message.details?.fullOutputPath;
          const retrieval = spill && spill.length <= 1024 ? `Full output: ${JSON.stringify(spill)}.`
            : read ? 'Re-read those lines if needed.' : 'Rerun only if needed.';
          const replacement = `[${message.toolName ?? call?.name ?? 'Tool'}${subject ? ' ' + subject : ''} output masked (${bytes} bytes). ${retrieval}]`;
          if (Buffer.byteLength(replacement) >= bytes) continue;
          const before = messageTokens(message);
          mask(result, replacement);
          tokens -= before - messageTokens(messages[index]!);
        }
      }

      activeReads = new Map([...latestForFile.values()].filter(result => !masked.has(result.id))
        .map(({ read }) => [readKey(read), read]));
      const activeIds = new Set([...activeReads.values()].map(read => read.id));
      for (const id of fingerprints.keys()) {
        if (!activeIds.has(id)) fingerprints.delete(id);
      }
      pending.clear();

      // Keep the prepended snapshot byte-for-byte stable while the transcript only grows.
      // Refresh it when a mask already changes the prefix, or Pi replaces the history.
      const nextFirst = messages.length ? messageKey(messages[0]!) : undefined;
      if (!lastMessage || nextFirst !== firstMessage || changedPrefix || !messages.some(message => messageKey(message) === lastMessage)) {
        summary = await workingSet(ctx.cwd, [...activeReads.values()]);
      }
      firstMessage = nextFirst;
      lastMessage = messages.length ? messageKey(messages.at(-1)!) : undefined;
      return { messages: summary ? [summary, ...messages] : messages };
    }
  };
}
