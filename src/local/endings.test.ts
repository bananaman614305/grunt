import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DiagnosticsStore, sanitizeDiagnosticEvent, withDiagnosticContext } from './diagnostics.js';
import { SourceStatus } from './source-status.js';
import { SourceError, Sources, completionEnding, endingOf, guardToolCalls, withEnding } from './source.js';
import type { Completion, ModelRequest, Source } from './source.js';
import { createLocalApp } from './api.js';
import { bundledRegistry } from '../registry.js';

const HOUR = 3_600_000;
const directories: string[] = [], stores: DiagnosticsStore[] = [];
afterEach(async () => { await Promise.all(stores.splice(0).map(s => s.close())); await Promise.all(directories.splice(0).map(d => rm(d, { recursive: true, force: true }))); vi.restoreAllMocks(); });
const dir = async () => { const d = await mkdtemp(join(await realpath(tmpdir()), 'grunt-endings-')); directories.push(d); return d; };
const request: ModelRequest = { model: 'grunt', messages: [{ role: 'user', content: 'PRIVATE_PROMPT' }], cwd: '/private', stream: false, tools: [] };
const call = { id: 'call_1', type: 'function' as const, function: { name: 'probe', arguments: '{}' } };
const source = (reply: () => Completion): Source => ({ id: 'kilo', available: async () => true, complete: async () => reply() });

it('retains exact known provider reasons and redacts arbitrary values', () => {
  expect(completionEnding('stop', {}, false)).toEqual({ finish: 'stop', providerFinish: 'stop', toolCalls: false });
  expect(completionEnding('tool_calls', {}, true)).toEqual({ finish: 'tool_calls', providerFinish: 'tool_calls', toolCalls: true });
  expect(completionEnding('max_tokens', {}, false)).toEqual({ finish: 'length', providerFinish: 'max_tokens', toolCalls: false });
  expect(completionEnding('eos', {}, false)).toEqual({ finish: 'other', providerFinish: 'eos', toolCalls: false });
  for (const raw of ['PRIVATE_SECRET_REASON', 7, {}, '']) expect(completionEnding(raw, {}, false)).toEqual({ finish: 'other', toolCalls: false });
  expect(completionEnding(null, {}, false)).toEqual({ toolCalls: false });
  expect(completionEnding('stop', { completion_tokens_details: { reasoning_tokens: 42 } }, false).reasoningTokens).toBe(42);
  expect(completionEnding('stop', { completion_tokens_details: { reasoning_tokens: -1 } }, false)).not.toHaveProperty('reasoningTokens');
  expect(completionEnding('stop', { completion_tokens_details: { reasoning_tokens: '9' } }, false)).not.toHaveProperty('reasoningTokens');
});
it('records content-free endings on a successful attempt and lists them per attempt', async () => {
  const journal = await DiagnosticsStore.open({ directory: await dir() }); stores.push(journal);
  const status = new SourceStatus(['kilo']); status.setDiagnostics(journal);
  const requestId = randomUUID();
  await withDiagnosticContext({ requestId, kind: 'user' }, () => status.complete(source(() => withEnding({ text: 'PRIVATE_ANSWER', free: true, servedModel: 'm/free', inputTokens: 3, outputTokens: 4 },
    completionEnding('PRIVATE_SECRET_REASON', { completion_tokens_details: { reasoning_tokens: 2 } }, false))), request, new AbortController().signal));
  await withDiagnosticContext({ requestId: randomUUID(), kind: 'user' }, () => status.complete(source(() => ({ text: 'plain' })), request, new AbortController().signal));
  const { events } = await journal.list();
  const finished = events.filter(e => e.type === 'attempt.finish');
  expect(finished[0]).toMatchObject({ outcome: 'passed', model: 'm/free', finishReason: 'other', hadToolCalls: false, reasoningTokens: 2 });
  // An adapter that reports nothing records nothing new.
  expect(finished[1]).not.toHaveProperty('finishReason'); expect(finished[1]).not.toHaveProperty('hadToolCalls'); expect(finished[1]).not.toHaveProperty('reasoningTokens');
  const stored = JSON.stringify(events);
  expect(stored).not.toContain('PRIVATE'); expect(stored).not.toContain('call_1');
  expect((await journal.trace(requestId)).events.find(e => e.type === 'attempt.finish')).toMatchObject({ finishReason: 'other' });
  expect(sanitizeDiagnosticEvent({ ...finished[0], finishReason: 'PRIVATE_SECRET_REASON', hadToolCalls: 'yes', reasoningTokens: -3 })).not.toHaveProperty('finishReason');
});
it('rejects a tool-call ending with no call as an invalid sample, and leaves text stops alone', () => {
  const ended = (finish: string, extra: Partial<Completion> = {}) => withEnding({ text: 'I will call it now', inputTokens: 5, outputTokens: 9, ...extra }, completionEnding(finish, {}, false));
  for (const finish of ['tool_calls', 'function_call']) {
    expect(() => guardToolCalls(ended(finish), {})).toThrow(SourceError);
    try { guardToolCalls(ended(finish), {}); } catch (error) {
      expect(error).toMatchObject({ code: 'upstream', diagnostics: { failureReason: 'response_tools', httpStatus: 200 } });
      expect((error as Error).message).not.toContain('I will call');
    }
  }
  for (const finish of ['stop', 'content_filter', 'other', 'length']) { const reply = ended(finish); expect(guardToolCalls(reply, {})).toBe(reply); }
  const unknown: Completion = { text: 'No ending reported' }; expect(guardToolCalls(unknown, {})).toBe(unknown);
  const withCall = withEnding({ text: '', calls: [call] }, completionEnding('tool_calls', {}, true)); expect(guardToolCalls(withCall, {})).toBe(withCall);
  // At its output budget the reply was cut off, not malformed (under tool_choice: auto).
  const cut = guardToolCalls(ended('tool_calls'), { maxTokens: 9 });
  expect(cut).toMatchObject({ text: 'I will call it now', finishReason: 'length' }); expect(endingOf(cut)?.finish).toBe('length');
  // Under required or named tool_choice, even non-empty length-truncated replies without a valid required call are rejected.
  const requiredReq = { maxTokens: 9, tools: [{ type: 'function' as const, function: { name: 'read', parameters: { type: 'object' } } }], expectedFunctionCall: { name: 'read' } };
  expect(() => guardToolCalls({ text: 'Partial text cut at budget', finishReason: 'length' }, requiredReq))
    .toThrow(expect.objectContaining({ code: 'upstream', diagnostics: { failureReason: 'response_tools', httpStatus: 200 } }));
  expect(() => guardToolCalls({ text: 'Partial text', finishReason: 'length', calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{"broken":' } }] }, requiredReq))
    .toThrow(expect.objectContaining({ code: 'upstream', diagnostics: { failureReason: 'response_tools', httpStatus: 200 } }));
});

it('rejects non-empty length-truncated replies without a required tool call over HTTP on both auto failover and explicit selection while preserving tool_choice auto text', async () => {
  const readTool = { type: 'function' as const, function: { name: 'read', parameters: { type: 'object' } } };
  const adapters = ['zro', 'numes'].map(id => ({ ...bundledRegistry.adapters.find(a => a.id === id)!, fit: 'possible' as const, weight: 0.5 }));
  const makePool = () => {
    const truncated: Source = {
      id: 'zro', supportsFunctionTools: true, inferenceOnly: true, available: async () => true,
      complete: vi.fn(async () => ({ text: 'Partial non-empty prose cut off at limit', finishReason: 'length' as const }))
    };
    const healthy: Source = {
      id: 'numes', supportsFunctionTools: true, inferenceOnly: true, available: async () => true,
      complete: vi.fn(async () => ({ text: '', calls: [{ id: 'c_read', type: 'function', function: { name: 'read', arguments: '{}' } }] }))
    };
    const pool = new Sources([truncated, healthy], { registry: () => ({ ...bundledRegistry, adapters }), random: () => 0 });
    return { pool, app: createLocalApp(pool), truncated, healthy };
  };

  // 1. Automatic routing fails over to healthy peer; truncated source is not left ready.
  const auto = makePool();
  try {
    const res = await auto.app.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'grunt', cwd: '/tmp', messages: [{ role: 'user', content: 'read file' }], tools: [readTool], tool_choice: { type: 'function', function: { name: 'read' } } })
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Grunt-Source')).toBe('numes');
    expect(auto.healthy.complete).toHaveBeenCalledOnce();
    expect(auto.pool.status().sources.find(s => s.id === 'zro')).toMatchObject({ state: 'error', toolRoutable: false });
  } finally { await auto.pool.close(); }

  // 2. Explicit selection rejects with provider error instead of HTTP 200.
  const explicit = makePool();
  try {
    const res = await explicit.app.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'zro', cwd: '/tmp', messages: [{ role: 'user', content: 'read file' }], tools: [readTool], tool_choice: 'required' })
    });
    expect(res.status).toBe(503);
    expect(explicit.pool.status().sources.find(s => s.id === 'zro')).toMatchObject({ state: 'error', toolRoutable: false });
    expect(explicit.healthy.complete).not.toHaveBeenCalled();
  } finally { await explicit.pool.close(); }

  // 3. tool_choice: auto still accepts normal text completion.
  const autoText = makePool();
  vi.mocked(autoText.truncated.complete).mockResolvedValueOnce({ text: 'Normal text reply.' });
  try {
    const res = await autoText.app.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'zro', cwd: '/tmp', messages: [{ role: 'user', content: 'answer' }], tools: [readTool], tool_choice: 'auto' })
    });
    expect(res.status).toBe(200);
    expect((await res.json() as { choices: [{ message: { content: string } }] }).choices[0].message.content).toBe('Normal text reply.');
  } finally { await autoText.pool.close(); }
});
it('reaches the pool as a failed attempt that is not a provider outage', async () => {
  const journal = await DiagnosticsStore.open({ directory: await dir() }); stores.push(journal);
  const status = new SourceStatus(['kilo']); status.setDiagnostics(journal);
  await expect(withDiagnosticContext({ requestId: randomUUID(), kind: 'user' }, () => status.complete(source(() => withEnding({ text: 'x' }, completionEnding('tool_calls', {}, false))), request, new AbortController().signal)))
    .rejects.toMatchObject({ code: 'upstream', diagnostics: { failureReason: 'response_tools', httpStatus: 200 } });
  expect((await journal.list()).events.find(e => e.type === 'attempt.finish')).toMatchObject({ outcome: 'failed', errorCode: 'upstream', failureReason: 'response_tools', httpStatus: 200 });
});
it('keeps endings out of hourly metrics', async () => {
  const end = Math.floor(Date.UTC(2026, 10, 24, 12) / HOUR) * HOUR;
  const metrics: { buckets: Record<string, unknown>[]; histogram: unknown }[] = [];
  vi.spyOn(performance, 'now').mockReturnValue(0);
  for (const withEndings of [false, true]) {
    const directory = await dir(); let now = end - 2 * HOUR + 1000;
    const journal = await DiagnosticsStore.open({ directory, now: () => now, runtimeVersion: '1.2.3' }); stores.push(journal);
    const status = new SourceStatus(['kilo'], () => now); status.setDiagnostics(journal);
    for (const finish of ['stop', 'tool_calls', 'weird']) {
      const reply: Completion = { text: 'a', inputTokens: 1, outputTokens: 2 };
      if (finish === 'tool_calls') reply.calls = [call];
      await withDiagnosticContext({ requestId: randomUUID(), kind: 'user' }, () => status.complete(source(() => withEndings
        ? withEnding({ ...reply }, completionEnding(finish, { completion_tokens_details: { reasoning_tokens: 5 } }, !!reply.calls)) : { ...reply }), request, new AbortController().signal));
    }
    now = end;
    const m = await journal.metrics({ since: end - 2 * HOUR, until: end });
    metrics.push(JSON.parse(JSON.stringify({ buckets: m.buckets, histogram: m.histogram })) as { buckets: Record<string, unknown>[]; histogram: unknown });
    if (withEndings) {
      const event = (await journal.list()).events.find(e => e.type === 'attempt.finish' && e.finishReason === 'tool_calls')!;
      expect(event).toMatchObject({ hadToolCalls: true, reasoningTokens: 5 });
    }
  }
  // Ending labels (finishReason, hadToolCalls) never enter hourly metrics or split series cardinality;
  // reasoning token counts aggregate onto the existing attempt.finish bucket.
  const withoutReasoning = (entry: { buckets: Record<string, unknown>[]; histogram: unknown }) => ({
    histogram: entry.histogram,
    buckets: entry.buckets.map(({ reasoningTokens: _r, unknownReasoning: _u, ...rest }) => rest)
  });
  expect(withoutReasoning(metrics[0]!)).toEqual(withoutReasoning(metrics[1]!));
  expect(JSON.stringify(metrics)).not.toMatch(/finishReason|hadToolCalls/);
  const attempt0 = metrics[0]!.buckets.find(b => (b.dimensions as { type?: string }).type === 'attempt.finish');
  const attempt1 = metrics[1]!.buckets.find(b => (b.dimensions as { type?: string }).type === 'attempt.finish');
  expect(attempt0).toMatchObject({ reasoningTokens: 0, unknownReasoning: 3 });
  expect(attempt1).toMatchObject({ reasoningTokens: 15, unknownReasoning: 0 });
});
