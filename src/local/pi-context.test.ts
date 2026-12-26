import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createPiContext, RECENT_TOOL_TURNS, TOOL_RESULT_HIGH_WATER_BYTES, TOOL_RESULT_LOW_WATER_BYTES } from './pi-context.js';
import { PiReceipts } from './pi-receipts.js';

type ContextHooks = ReturnType<typeof createPiContext>;
type Message = Parameters<ContextHooks['context']>[0]['messages'][number];
type Result = Parameters<ContextHooks['toolResult']>[0];

let cwd: string;
let spills: string;
let hooks: ContextHooks;
const grunt = () => ({ cwd, model: { provider: 'grunt' } });
const text = (value: string) => ({ type: 'text' as const, text: value });

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'grunt-context-unit-'));
  spills = join(cwd, 'spills');
  await mkdir(spills);
  vi.stubEnv('TMPDIR', spills);
  hooks = createPiContext();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(cwd, { recursive: true, force: true });
});

const readCall = (toolCallId: string, input: Record<string, unknown>) => ({ toolName: 'read', toolCallId, input });
const bashResult = (output: string): Result => ({
  toolCallId: 'shell', toolName: 'bash', input: { command: 'cat log.txt' }, content: [text(output)], isError: false
});
const messageText = (message: Message | undefined) => {
  if (typeof message?.content === 'string') return message.content;
  return message?.content?.filter(part => part.type === 'text').map(part => part.text).join('\n') ?? '';
};
const observation = (messages: Message[], id: string) => messages.find(message => message.toolCallId === id);

it('projects only active tool-call thinking and keeps transcript messages intact', async () => {
  const thinking = (value: string) => ({ type: 'thinking' as const, thinking: value, thinkingSignature: 'reasoning_content' });
  const previousBatch = round(bashResult('previous output'), 1);
  const activeBatch = round(bashResult('active output'), 3);
  const nextBatch = round({ ...bashResult('another active output'), toolCallId: 'next-shell' }, 4);
  const previousCall = { ...previousBatch[0], content: [thinking('previous plan'), ...previousBatch[0].content] };
  const activeCall = { ...activeBatch[0], content: [thinking('active plan'), ...activeBatch[0].content] };
  const nextCall = { ...nextBatch[0], content: [thinking('next step'), ...nextBatch[0].content] };
  const answer = { role: 'assistant', stopReason: 'stop', content: [thinking('previous reasoning'), text('previous answer')] };
  const interrupted = { role: 'assistant', content: [thinking('interrupted reasoning')] };
  const prompt = { role: 'user', content: [text('next task')] };
  const note = { role: 'custom', content: 'tool context' };
  const messages = [
    { role: 'user', content: [text('previous task')] }, previousCall, previousBatch[1], answer,
    prompt, activeCall, activeBatch[1], note, interrupted, nextCall, nextBatch[1]
  ];
  const saved = structuredClone(messages);
  const projected = (await hooks.context({ messages }, grunt()))!.messages;

  expect(projected.filter(message => message.role !== 'custom')).toEqual([
    messages[0], previousBatch[0], previousBatch[1], { ...answer, content: [text('previous answer')] },
    prompt, activeCall, activeBatch[1], nextCall, nextBatch[1]
  ]);
  expect(projected).toContain(note);
  expect(messages).toEqual(saved);
  expect(await hooks.context({ messages }, { cwd, model: { provider: 'another-provider' } })).toBeUndefined();

  const compacted = { role: 'compactionSummary', summary: 'Earlier progress' };
  const compactedContext = [compacted, previousCall, previousBatch[1], answer, activeCall, activeBatch[1]];
  expect((await hooks.context({ messages: compactedContext }, grunt()))!.messages.filter(message => message.role !== 'custom'))
    .toEqual([compacted, previousBatch[0], previousBatch[1], { ...answer, content: [text('previous answer')] }, activeCall, activeBatch[1]]);
});

function round(result: Result, turn: number) {
  return [
    { role: 'assistant', timestamp: turn * 2, content: [
      { type: 'toolCall', id: result.toolCallId, name: result.toolName, arguments: result.input }
    ] },
    { ...result, role: 'toolResult', timestamp: turn * 2 + 1 }
  ] satisfies [Message, Message];
}

async function readRound(id: string, turn: number, input: Record<string, unknown>, content: string) {
  const call = readCall(id, input);
  expect(await hooks.toolCall(call, grunt())).toBeUndefined();
  const result = { ...call, content: [text(content)], isError: false };
  const changed = await hooks.toolResult(result, grunt());
  return round({ ...result, content: changed?.content ?? result.content, details: changed?.details }, turn);
}

function fullOutputPath(content: string) {
  const pointer = content.match(/Full tool output: ("[^"\n]+")/)?.[1];
  expect(pointer).toBeDefined();
  return JSON.parse(pointer!) as string;
}

it('clips reads by UTF-8 bytes and full lines, and keeps a larger safe budget for ranged reads', async () => {
  const lines = Array.from({ length: 500 }, (_, i) => `${i + 1}:a1b2|${'é'.repeat(24)}`);
  const original = lines.join('\n');
  const call = readCall('whole', { path: 'notes.txt' });
  const result = { ...call, content: [text(original)], isError: false };
  const whole = await hooks.toolResult(result, grunt());
  const preview = messageText({ role: 'toolResult', content: whole?.content });
  const shown = preview.split('\n').slice(0, -1);
  expect(Buffer.byteLength(preview)).toBeLessThanOrEqual(20 * 1024);
  expect(shown.length).toBeLessThan(400);
  expect(shown).toEqual(lines.slice(0, shown.length));
  expect(preview).toContain(`offset=${shown.length + 1}`);
  expect(await readFile(fullOutputPath(preview), 'utf8')).toBe(original);

  const ranged = await hooks.toolResult({ ...result, input: { path: 'notes.txt', offset: 5, limit: 500 } }, grunt());
  expect(ranged?.content).toBeUndefined();

  const long = lines.map(line => line + '多'.repeat(32));
  const bounded = await hooks.toolResult({
    ...result, content: [text(long.join('\n'))], input: { path: 'notes.txt', offset: 5, limit: 500 }
  }, grunt());
  const rangedText = messageText({ role: 'toolResult', content: bounded?.content });
  const rangedLines = rangedText.split('\n').slice(0, -1);
  expect(Buffer.byteLength(rangedText)).toBeLessThanOrEqual(32 * 1024);
  expect(rangedLines).toEqual(long.slice(0, rangedLines.length));
  expect(rangedText).toContain(`offset=${rangedLines.length + 5}`);
});

it('labels an already truncated read as a preview if the source snapshot is unavailable', async () => {
  const value = 'first line\n\n[Showing lines 1-1 of 3000. Use offset=2 to continue.]';
  const event: Result = {
    ...readCall('missing-source', { path: 'missing.txt' }), content: [text(value)], isError: false,
    details: { truncation: { truncated: true, outputLines: 1 } }
  };
  const result = await hooks.toolResult(event, grunt());
  expect(messageText({ role: 'toolResult', content: result?.content })).toContain('Pi preview:');
  expect(result?.details?.gruntContext?.partialSpill).toBe(true);
  expect(await readFile(result!.details!.gruntContext!.spill!, 'utf8')).toBe(value);
});

it('preserves the native recovery hint for an oversized first line if spilling fails', async () => {
  const path = join(cwd, 'wide.txt');
  await writeFile(path, 'x'.repeat(60 * 1024));
  vi.stubEnv('TMPDIR', join(cwd, 'missing', 'dir'));
  const call = readCall('wide', { path: 'wide.txt' });
  expect(await hooks.toolCall(call, grunt())).toBeUndefined();
  const event: Result = {
    ...call, isError: false,
    content: [text("[Line 1 is 60.0KB, exceeds 50.0KB limit. Use bash: sed -n '1p' wide.txt | head -c 51200]")],
    details: { truncation: { truncated: true, firstLineExceedsLimit: true } }
  };
  const result = await hooks.toolResult(event, grunt());
  expect(result?.content ?? event.content).toEqual(event.content);
  expect(result?.details?.gruntContext?.spill).toBeUndefined();
});

it('keeps complete bash head and tail lines and their private full output', async () => {
  const lines = Array.from({ length: 500 }, (_, i) => `log ${i} ${'λ'.repeat(40)}`);
  const original = lines.join('\n');
  const event = { ...bashResult(original), structuredContent: { output: original } };
  const result = await hooks.toolResult(event, grunt());
  const preview = messageText({ role: 'toolResult', content: result?.content });
  const shown = preview.split('\n');
  const marker = shown.findIndex(line => line.includes('Full tool output'));
  expect(marker).toBeGreaterThan(0);
  expect(shown.slice(0, marker)).toEqual(lines.slice(0, marker));
  const tail = shown.slice(marker + 1);
  expect(tail).toEqual(lines.slice(-tail.length));
  expect(shown.length - marker).toBeGreaterThan(marker * 3);
  expect(Buffer.byteLength(preview)).toBeLessThanOrEqual(8 * 1024);
  expect(result?.structuredContent).toBe(event.structuredContent);
  const saved = fullOutputPath(preview);
  expect(saved.startsWith(join(spills, 'grunt-pi-spill-'))).toBe(true);
  expect(await readFile(saved, 'utf8')).toBe(original);
  expect((await stat(saved)).mode & 0o777).toBe(0o600);
});

it('uses a shared spill index when a receipt takes the entire preview share', async () => {
  const original = 'a long output line\n'.repeat(450);
  const event = bashResult(original);
  const result = await hooks.toolResult(event, grunt(), 8 * 1024);
  const messages = round({ ...event, content: result?.content ?? event.content, details: result?.details }, 1);
  const projected = (await hooks.context({ messages }, grunt()))!.messages;
  expect(messageText(observation(projected, event.toolCallId))).toBe('');
  const index = projected.at(-1)!;
  expect(index.customType).toBe('grunt-spill-index');
  const relativePath = messageText(index).match(/"\$TMPDIR\/([^"\n]+)"$/)?.[1];
  const saved = JSON.parse(await readFile(join(spills, relativePath!), 'utf8')) as { toolCallId: string; path: string };
  expect(saved.toolCallId).toBe(event.toolCallId);
  expect(await readFile(saved.path, 'utf8')).toBe(original);
});

it('keeps image parts and preserves bounded excerpts when the spill directory is unavailable', async () => {
  const image = { type: 'image' as const, data: 'YQ==', mimeType: 'image/png' };
  const imageRead = { ...readCall('image', { path: 'a.png' }), content: [text('Read image file [image/png]'), image], isError: false };
  expect(await hooks.toolResult(imageRead, grunt())).toBeUndefined();
  vi.stubEnv('TMPDIR', join(cwd, 'missing', 'dir'));
  const original = 'start\n' + 'sample line\n'.repeat(2_000) + 'end';
  const result = await hooks.toolResult({ ...imageRead, content: [text(original), image] }, grunt());
  const preview = messageText({ role: 'toolResult', content: result?.content });
  expect(result?.content?.[1]).toBe(image);
  expect(Buffer.byteLength(preview)).toBeLessThanOrEqual(20 * 1024);
  expect(preview).toMatch(/^start\n[\s\S]*Full output could not be saved[\s\S]*\nend$/);
  expect(result?.details).toBeUndefined();
});

it('blocks only a visible unchanged slice and invalidates it after edits, writes and file changes', async () => {
  const path = join(cwd, 'notes.txt');
  await writeFile(path, 'first\nsecond\n');
  await symlink(path, join(cwd, 'alias.txt'));
  const input = { path: 'notes.txt', offset: 2, limit: 1 };
  const messages = await readRound('first', 1, input, 'second');
  const alias = readCall('again', { ...input, path: 'alias.txt' });
  expect(await hooks.toolCall(alias, grunt())).toBeUndefined();
  const visible = (await hooks.context({ messages }, grunt()))!.messages;
  expect(visible.slice(1)).toEqual(messages);
  expect(messageText(visible[0])).not.toContain('git diff --stat');
  expect(await hooks.toolCall(alias, grunt())).toMatchObject({ block: true, reason: expect.stringContaining('lines 2-2, unchanged') });
  expect(await hooks.toolCall(readCall('different-range', { ...input, limit: 2 }), grunt())).toBeUndefined();

  for (const toolName of ['edit', 'write']) {
    await hooks.toolResult({ toolName, toolCallId: toolName, input: { path: 'alias.txt' }, isError: false, content: [] }, grunt());
    await hooks.context({ messages }, grunt());
    expect(await hooks.toolCall(alias, grunt())).toBeUndefined();
    messages.push(...await readRound('after-' + toolName, messages.length, input, 'second'));
    await hooks.context({ messages }, grunt());
    expect(await hooks.toolCall(alias, grunt())).toMatchObject({ block: true });
  }

  const saved = await stat(path);
  await writeFile(path, 'first\nSECOND\n');
  await utimes(path, saved.atime, saved.mtime);
  expect(await hooks.toolCall(alias, grunt())).toBeUndefined();
});

it('does not record a version when a file changes during the original read', async () => {
  const path = join(cwd, 'notes.txt');
  await writeFile(path, 'old');
  const call = readCall('race', { path });
  await hooks.toolCall(call, grunt());
  await writeFile(path, 'new');
  const result = { ...call, content: [text('old')], isError: false };
  const changed = await hooks.toolResult(result, grunt());
  await hooks.context({ messages: round({ ...result, details: changed?.details }, 1) }, grunt());
  expect(await hooks.toolCall(readCall('again', { path }), grunt())).toBeUndefined();
});

it('closes covered windows while preserving partially overlapping windows', async () => {
  const path = join(cwd, 'notes.txt');
  execFileSync('git', ['init', '-q'], { cwd });
  await writeFile(path, 'first\nsecond\nthird');
  execFileSync('git', ['add', '--', 'notes.txt'], { cwd });
  await writeFile(path, 'first\nsecond\nthird\nchanged\n');
  const firstInput = { path, offset: 1, limit: 1 };
  const secondInput = { path, offset: 1, limit: 3 };
  const first = await readRound('first', 1, firstInput, 'first');
  const initial = (await hooks.context({ messages: first }, grunt()))!.messages;
  expect(messageText(initial[0])).toContain('notes.txt (lines 1-1)');
  expect(messageText(initial[0])).toMatch(/git diff --stat\n *notes\.txt/);
  const second = await readRound('new', 2, secondInput, 'first\nsecond\nthird');
  const original = [...first, ...second];
  const next = (await hooks.context({ messages: original }, grunt()))!.messages;
  expect(messageText(observation(next, 'first'))).toContain('superseded by lines 1-3');
  expect(messageText(observation(original, 'first'))).toBe('first');
  expect(messageText(observation(next, 'new'))).toBe('first\nsecond\nthird');
  expect(messageText(next[0])).toContain('notes.txt (lines 1-3)');
  expect(messageText(next[0])).not.toContain('notes.txt (lines 1-1)');
  expect(await hooks.toolCall(readCall('retry-first', firstInput), grunt())).toBeUndefined();
  expect(await hooks.toolCall(readCall('retry-new', secondInput), grunt())).toMatchObject({ block: true });
  const overlapping = await readRound('overlap', 3, { path, offset: 3, limit: 2 }, 'third\nchanged');
  const withOverlap = (await hooks.context({ messages: [...original, ...overlapping] }, grunt()))!.messages;
  expect(messageText(observation(withOverlap, 'new'))).toBe('first\nsecond\nthird');
  expect(messageText(observation(withOverlap, 'overlap'))).toBe('third\nchanged');
});

it('appends the first visible slice and keeps disjoint pages and prior prompt prefixes', async () => {
  const path = join(cwd, 'notes.txt');
  await writeFile(path, 'first\nsecond\nthird');
  const prompt: Message = { role: 'user', content: 'Read notes.txt', timestamp: 0 };
  const initial = (await hooks.context({ messages: [prompt] }, grunt()))!.messages;
  expect(initial).toEqual([prompt]);
  const firstInput = { path, offset: 1, limit: 2 };
  const first = await readRound('first-page', 1, firstInput, 'first\nsecond');
  const next = (await hooks.context({ messages: [prompt, ...first] }, grunt()))!.messages;
  expect(next.slice(0, initial.length)).toEqual(initial);
  expect(messageText(next.at(-1))).toContain('notes.txt (lines 1-2)');
  const secondInput = { path, offset: 3, limit: 1 };
  const second = await readRound('next-page', 2, secondInput, 'third');
  const paged = (await hooks.context({ messages: [prompt, ...first, ...second] }, grunt()))!.messages;
  expect(paged.slice(0, next.length)).toEqual(next);
  expect(messageText(paged.at(-1))).toContain('notes.txt (lines 1-2)');
  expect(messageText(paged.at(-1))).toContain('notes.txt (lines 3-3)');
  expect(await hooks.toolCall(readCall('again-first', firstInput), grunt())).toMatchObject({ block: true });
  expect(await hooks.toolCall(readCall('again-next', secondInput), grunt())).toMatchObject({ block: true });
});

it('keeps managed outlines out of the visible file-slice ledger', async () => {
  await writeFile(join(cwd, 'notes.txt'), 'first\nsecond');
  const call = readCall('outline', { path: 'notes.txt' });
  const event: Result = {
    ...call, content: [text('[Outline of notes.txt]')], isError: false, details: { outlined: true }
  };
  expect(await hooks.toolCall(call, grunt(), true)).toBeUndefined();
  expect(await hooks.toolResult(event, grunt())).toBeUndefined();
  const messages = round(event, 1);
  expect((await hooks.context({ messages }, grunt()))!.messages).toEqual(messages);
  expect(await hooks.toolCall(readCall('full', { path: 'notes.txt', full: true }), grunt(), true)).toBeUndefined();
});

it('limits the aggregate text across the recent tool batches at ingestion', async () => {
  const messages: Message[] = [];
  const batchBytes: number[] = [];
  const output = 'a long output line\n'.repeat(2_000);
  const bytesFor = (parts: NonNullable<Result['content']>) => Buffer.byteLength(messageText({ role: 'toolResult', content: parts }));
  for (let i = 1; i <= RECENT_TOOL_TURNS + 2; i++) {
    const batch = Array.from({ length: 4 }, (_, j) => ({ ...bashResult(output), toolCallId: `shell-${i}-${j}` }));
    const assistant: Message = { role: 'assistant', timestamp: i, content: batch.map(result => ({
      type: 'toolCall', id: result.toolCallId, name: result.toolName, arguments: result.input
    })) };
    hooks.messageEnd({ message: assistant }, grunt());
    const ingested = await Promise.all(batch.map(async result => {
      const changed = await hooks.toolResult(result, grunt());
      return { ...result, ...changed, role: 'toolResult', timestamp: i, content: changed?.content ?? result.content };
    }));
    messages.push(assistant, ...ingested);
    batchBytes.push(ingested.reduce((sum, message) => sum + bytesFor(message.content), 0));
    const projection = (await hooks.context({ messages }, grunt()))!.messages;
    expect(batchBytes.at(-1)).toBeLessThanOrEqual(32 * 1024);
    expect(batchBytes.slice(-RECENT_TOOL_TURNS).reduce((sum, bytes) => sum + bytes, 0)).toBeLessThanOrEqual(96 * 1024);
    expect(ingested.every(message => messageText(observation(projection, message.toolCallId)) === messageText(message))).toBe(true);
  }
  expect(batchBytes[0]).toBeGreaterThan(24 * 1024);
  expect(batchBytes[RECENT_TOOL_TURNS - 1]).toBeLessThanOrEqual(8 * 1024);
});

it('budgets receipts and spill indexes across wide rolling batches', async () => {
  const messages: Message[] = [{ role: 'user', timestamp: 0, content: 'Check the fixture logs.' }];
  const receipts = new PiReceipts();
  const output = 'a long output line\n'.repeat(80);
  let projected = messages.slice();
  for (let turn = 1; turn <= RECENT_TOOL_TURNS; turn++) {
    const batch = Array.from({ length: 100 }, (_, i) => {
      const toolCallId = `wide-${turn}-${i}`;
      return { ...bashResult(output + toolCallId), toolCallId, input: { command: 'cat log.txt' } };
    });
    const assistant: Message = { role: 'assistant', timestamp: turn, content: batch.map(result => ({
      type: 'toolCall', id: result.toolCallId, name: result.toolName, arguments: result.input
    })) };
    hooks.messageEnd({ message: assistant }, grunt());
    const ingested = await Promise.all(batch.map(async result => {
      const changed = await receipts.toolResult(result, cwd, undefined,
        reserved => hooks.toolResult(result, grunt(), reserved), hooks.toolOutputBudget?.(result));
      return { ...result, ...changed, role: 'toolResult', timestamp: turn } as Message;
    }));
    messages.push(assistant, ...ingested);
    const next = (await hooks.context({ messages }, grunt()))!.messages;
    expect(next.slice(0, projected.length)).toEqual(projected);
    projected = next;
  }

  const recentText = projected.filter(message => message.role === 'toolResult' || message.customType === 'grunt-spill-index');
  const totalBytes = recentText.reduce((sum, message) => sum + Buffer.byteLength(messageText(message)), 0);
  expect(totalBytes).toBeLessThanOrEqual(96 * 1024);
  const indexes = recentText.filter(message => message.customType === 'grunt-spill-index');
  expect(indexes.length).toBeGreaterThan(0);
  const saved = new Map<string, string>();
  const resolveReference = (path: string) => path.startsWith('$TMPDIR/') ? join(spills, path.slice(8)) : path;
  for (const index of indexes) {
    const path = resolveReference(JSON.parse(messageText(index).match(/("[^"\n]+")$/)![1]!));
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    for (const line of (await readFile(path, 'utf8')).trim().split('\n')) {
      const entry = JSON.parse(line) as { toolCallId: string; path: string };
      saved.set(entry.toolCallId, entry.path);
    }
  }
  const toolResults = recentText.filter(message => message.role === 'toolResult');
  expect(toolResults).toHaveLength(100 * RECENT_TOOL_TURNS);
  expect(saved.size).toBeGreaterThanOrEqual(100);
  for (const message of toolResults) {
    const inline = messageText(message).match(/Full (?:tool )?output: ("[^"\n]+")/)?.[1];
    const path = inline ? resolveReference(JSON.parse(inline)) : saved.get(message.toolCallId!);
    expect(path).toBeDefined();
    expect(await readFile(path!, 'utf8')).toBe(output + message.toolCallId);
  }
}, 30_000);

it('keeps tool results outside the recent window when only the assistant history is large', async () => {
  const history = Array.from({ length: RECENT_TOOL_TURNS * 3 }, (_, i) => round({
    ...bashResult(`Result ${i}\n${'a bounded observation\n'.repeat(90)}`),
    toolCallId: `shell-${i}`,
    input: { command: 'pwd', notes: 'x'.repeat(23_000) }
  }, i + 1)).flat();
  const results = history.filter(message => message.role === 'toolResult');
  const projected = (await hooks.context({ messages: history }, grunt()))!.messages;
  expect(projected.filter(message => message.role === 'toolResult')).toEqual(results);
});

it('masks oldest observations at high water, keeps recent tool batches and errors, and holds the prefix until the next mask', async () => {
  const path = join(cwd, 'notes.txt');
  const contents = 'source note\n'.repeat(180);
  await writeFile(path, contents);
  const read = await readRound('read', 1, { path }, contents);
  await hooks.context({ messages: read }, grunt());
  expect(await hooks.toolCall(readCall('repeat', { path }), grunt())).toMatchObject({ block: true });
  const large = 'a verbose observation\n'.repeat(350);
  const history = [...read];
  const lastTurn = 36;
  const firstRecentTurn = lastTurn - RECENT_TOOL_TURNS + 1;
  const errorTurn = lastTurn - 13;
  const makeRound = (i: number) => round({
    ...bashResult(large), toolCallId: `shell-${i}`, isError: i === errorTurn
  }, i);
  for (let i = 2; i <= lastTurn; i++) history.push(...makeRound(i));
  // A second result from the oldest protected assistant batch must also stay verbatim.
  const batchIndex = history.findIndex(message => message.toolCallId === `shell-${firstRecentTurn}`);
  const batch = history[batchIndex - 1]!.content;
  if (!Array.isArray(batch)) throw new Error('Expected a tool call batch');
  batch.push({ type: 'toolCall', id: 'parallel', name: 'bash', arguments: {} });
  history.splice(batchIndex + 1, 0, { role: 'toolResult', toolName: 'bash', toolCallId: 'parallel', timestamp: 2 * firstRecentTurn + 1, content: [text(large)] });
  const original = structuredClone(history);
  const resultBytes = (messages: Message[]) => messages.filter(message => message.role === 'toolResult')
    .reduce((sum, message) => sum + Buffer.byteLength(messageText(message)), 0);
  expect(resultBytes(history)).toBeGreaterThan(TOOL_RESULT_HIGH_WATER_BYTES);
  const masked = (await hooks.context({ messages: history }, grunt()))!.messages;
  expect(history).toEqual(original);
  expect(messageText(observation(masked, 'read'))).toContain('output masked');
  expect(messageText(observation(masked, 'shell-2'))).toContain('output masked');
  expect(messageText(observation(masked, `shell-${errorTurn}`))).toBe(large);
  expect(messageText(observation(masked, 'parallel'))).toBe(large);
  for (let i = firstRecentTurn; i <= lastTurn; i++) expect(messageText(observation(masked, `shell-${i}`))).toBe(large);
  expect(resultBytes(masked)).toBeLessThanOrEqual(TOOL_RESULT_LOW_WATER_BYTES);
  expect(resultBytes(masked)).toBeGreaterThan(TOOL_RESULT_LOW_WATER_BYTES - Buffer.byteLength(large));
  expect(await hooks.toolCall(readCall('after-mask', { path }), grunt())).toBeUndefined();

  history.push(...makeRound(lastTurn + 1));
  const grown = (await hooks.context({ messages: history }, grunt()))!.messages;
  expect(JSON.stringify(grown.slice(0, masked.length))).toBe(JSON.stringify(masked));
  for (let i = lastTurn + 2; i <= lastTurn + 20; i++) history.push(...makeRound(i));
  const remasked = (await hooks.context({ messages: history }, grunt()))!.messages;
  expect(messageText(observation(remasked, `shell-${firstRecentTurn}`))).toContain('output masked');
  expect(messageText(observation(remasked, 'read'))).toBe(messageText(observation(masked, 'read')));
  expect(resultBytes(remasked)).toBeLessThanOrEqual(TOOL_RESULT_LOW_WATER_BYTES);
});

it('passes through all hooks for another provider', async () => {
  const other = { cwd, model: { provider: 'anthropic' } };
  const path = join(cwd, 'notes.txt');
  await writeFile(path, 'content');
  const call = readCall('read', { path });
  const messages = await readRound('read', 1, { path }, 'content');
  await hooks.context({ messages }, grunt());
  expect(await hooks.toolCall(call, other)).toBeUndefined();
  expect(await hooks.toolResult(bashResult('big log\n'.repeat(2000)), other)).toBeUndefined();
  expect(await hooks.context({ messages }, other)).toBeUndefined();
  expect(await hooks.toolCall(call, grunt())).toMatchObject({ block: true });
});

it('optionally references identical visible bash output in older batches without changing the transcript', async () => {
  const output = 'build passed\n'.repeat(512);
  const history: Message[] = [{ role: 'user', content: [text(output)] }];
  const receipts = new PiReceipts();
  for (let i = 1; i <= 32; i++) {
    const event = { ...bashResult(output), toolCallId: `shell-${i}` };
    const receipt = await receipts.toolResult(event, cwd);
    history.push(...round({ ...event, content: receipt!.content as Result['content'] }, i));
  }
  const saved = structuredClone(history);
  vi.stubEnv('GRUNT_PI_DEDUP_BASH', '0');
  const normal = (await createPiContext().context({ messages: history }, grunt()))!.messages;
  expect(normal).toEqual(saved);
  vi.stubEnv('GRUNT_PI_DEDUP_BASH', '1');
  const enabled = createPiContext();
  const projected = (await enabled.context({ messages: history }, grunt()))!.messages;
  const bytes = (messages: Message[]) => Buffer.byteLength(JSON.stringify(messages));
  expect(bytes(projected)).toBeLessThan(bytes(normal) * 0.4);
  expect(projected.map(message => message.toolCallId)).toEqual(history.map(message => message.toolCallId));
  expect(projected.filter(message => message.role !== 'toolResult')).toEqual(history.filter(message => message.role !== 'toolResult'));
  expect(observation(projected, 'shell-1')).toEqual(observation(saved, 'shell-1'));
  expect(messageText(observation(projected, 'shell-24')).split('\n')[0]).toBe(messageText(observation(saved, 'shell-24')).split('\n')[0]);
  expect(messageText(observation(projected, 'shell-24'))).toContain('tool result #1');
  expect(projected.slice(-16)).toEqual(history.slice(-16));
  expect(history).toEqual(saved);

  const grown = [...history, ...round({ ...bashResult('new'), toolCallId: 'new' }, 33)];
  expect((await enabled.context({ messages: grown }, grunt()))!.messages.slice(0, projected.length)).toEqual(projected);
  const rebased = (await enabled.context({ messages: history.slice(3) }, grunt()))!.messages;
  expect(observation(rebased, 'shell-2')).toEqual(observation(saved, 'shell-2'));
  expect(messageText(observation(rebased, 'shell-3'))).toContain('tool result #1');
});

it('keeps errors, mixed content, spills, small and distinct outputs outside bash references', async () => {
  vi.stubEnv('GRUNT_PI_DEDUP_BASH', '1');
  const output = 'λ'.repeat(512);
  const history: Message[] = [];
  for (let i = 1; i <= 24; i++) {
    const pair = round({ ...bashResult(output), toolCallId: `shell-${i}` }, i);
    if (i === 1) pair[1].isError = true;
    if (i === 2) pair[1].content.push({ type: 'image', data: 'AA==', mimeType: 'image/png' });
    if (i === 3) pair[1].details = { fullOutputPath: '/tmp/test' };
    if (i === 4) pair[1].details = { truncation: { truncated: true } };
    if (i === 5 || i === 6) pair[1].content = [text('short')];
    if (i === 7) pair[1].content = [text(output + ' ')];
    history.push(...pair);
  }
  const projected = (await createPiContext().context({ messages: history }, grunt()))!.messages;
  expect(projected.slice(0, 16)).toEqual(history.slice(0, 16));
  expect(messageText(observation(projected, 'shell-9'))).toBe('[Identical bash output to tool result #8 in this history.]');
});

it('references the first remaining copy after older bash results are masked', async () => {
  vi.stubEnv('GRUNT_PI_DEDUP_BASH', '1');
  const output = 'a'.repeat(8192);
  const history = Array.from({ length: 40 }, (_, i) =>
    round({ ...bashResult(output), toolCallId: `shell-${i}` }, i)).flat();
  const projected = (await createPiContext().context({ messages: history }, grunt()))!.messages;
  const results = projected.filter(message => message.role === 'toolResult');
  const first = results.findIndex(message => messageText(message) === output);
  expect(first).toBeGreaterThan(0);
  expect(messageText(results[first + 1])).toContain(`tool result #${first + 1} `);
});
