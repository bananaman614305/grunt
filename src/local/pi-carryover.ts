import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { PiSessionContext, PiSessionStartEvent } from './pi-session-types.js';

const OPEN_READ_FLAGS = constants.O_RDONLY | (constants.O_NONBLOCK || 0);

function utf8Head(bytes: Buffer, end: number) {
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString('utf8');
}

const PI_CARRYOVER_TYPE = 'grunt-session-carryover';
const PI_CARRYOVER_BYTES = 4096;

export interface PiCarryoverMessage {
  customType: typeof PI_CARRYOVER_TYPE;
  content: string;
  display: false;
}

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

export async function carryOverPiReport(pi: { sendMessage?: (message: PiCarryoverMessage) => void }, event: PiSessionStartEvent, ctx: PiSessionContext) {
  if (event.reason && event.reason !== 'startup' && event.reason !== 'new') return;
  const session = ctx?.sessionManager;
  const directory = session?.getSessionDir?.();
  if (!session || typeof pi.sendMessage !== 'function' || !directory || !ctx.cwd) return;
  if (session.getEntries?.()?.some(entry => entry.type === 'message' || entry.customType === PI_CARRYOVER_TYPE)) return;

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
