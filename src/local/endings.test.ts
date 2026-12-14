import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DiagnosticsStore } from './diagnostics.js';
import { sanitizeDiagnosticEvent, withDiagnosticContext } from './diagnostic-types.js';
import { SourceStatus } from './source-status.js';
import { SourceError, Sources, completionEnding, endingOf, guardToolCalls, withEnding, withObservedEnding } from './source.js';
import type { Completion, ModelRequest, Source } from './source.js';
import { FreeApi, FREE_API_PROVIDERS } from './free-api.js';
import { RoutingHistory, generalHold, toolHold } from './routing-history.js';
import { emitStreamText } from './attempt-context.js';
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
  expect(completionEnding('tool_use', {}, true)).toEqual({ finish: 'tool_calls', providerFinish: 'tool_use', toolCalls: true });
  expect(completionEnding('tool-calls', {}, true)).toEqual({ finish: 'tool_calls', providerFinish: 'tool-calls', toolCalls: true });
  expect(completionEnding('max_tokens', {}, false)).toEqual({ finish: 'length', providerFinish: 'max_tokens', toolCalls: false });
  expect(completionEnding('max_output_tokens', {}, false)).toEqual({ finish: 'length', providerFinish: 'max_output_tokens', toolCalls: false });
  expect(completionEnding('model_context_window_exceeded', {}, false)).toEqual({ finish: 'length', providerFinish: 'model_context_window_exceeded', toolCalls: false });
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

it('rejects observed providerFinish tool_calls/function_call without calls and enforces declared names, schemas, and unique call IDs across auto and required turns', () => {
  const responseToolsError = expect.objectContaining({ code: 'upstream', diagnostics: { failureReason: 'response_tools', httpStatus: 200 } });

  // Observed endings (no normalized finish) still catch empty tool_calls / function_call replies.
  for (const finish of ['tool_calls', 'function_call'] as const) {
    const observed = withObservedEnding({ text: 'Calling now', inputTokens: 5, outputTokens: 9 }, finish, {}, false);
    expect(() => guardToolCalls(observed, {})).toThrow(responseToolsError);
  }

  const readTool = {
    type: 'function' as const,
    function: {
      name: 'read_file',
      parameters: {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        properties: { path: { type: 'string' }, limit: { type: 'integer' } },
        required: ['path']
      }
    }
  };
  const omitParamsTool = { type: 'function' as const, function: { name: 'ping', parameters: undefined as unknown } };
  const uncompilableTool = {
    type: 'function' as const,
    function: { name: 'exotic', parameters: { $schema: 'https://json-schema.org/draft/9999/schema', type: 'object' } }
  };
  const customTool = { type: 'custom' as const, name: 'apply_patch', format: { type: 'text' } };
  const tools = [readTool, omitParamsTool, uncompilableTool, customTool];

  // Undeclared tool name on auto and parallel mixed (valid + hallucinated) on auto and required.
  expect(() => guardToolCalls({
    text: '',
    calls: [{ id: 'c_hallucinated', type: 'function', function: { name: 'delete_everything', arguments: '{}' } }]
  }, { tools })).toThrow(responseToolsError);

  for (const expectedFunctionCall of [undefined, {}, { name: 'read_file' }] as const) {
    expect(() => guardToolCalls({
      text: '',
      calls: [
        { id: 'c_ok', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } },
        { id: 'c_bad', type: 'function', function: { name: 'not_declared', arguments: '{}' } }
      ]
    }, { tools, ...(expectedFunctionCall ? { expectedFunctionCall } : {}) })).toThrow(responseToolsError);
  }

  // Schema-invalid arguments (missing required field or wrong JSON type) rejected on auto and required.
  for (const badArgs of ['{}', '{"path":123}', '{"path":"a.ts","limit":"ten"}', '']) {
    expect(() => guardToolCalls({
      text: '',
      calls: [{ id: 'c_schema', type: 'function', function: { name: 'read_file', arguments: badArgs } }]
    }, { tools })).toThrow(responseToolsError);
  }

  // Valid schema-conforming call, omitted parameters (treated as {}), custom tool, and uncompilable schema pass.
  const validReply: Completion = {
    text: '',
    calls: [
      { id: 'c_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"README.md","limit":10}' } },
      { id: 'c_2', type: 'function', function: { name: 'ping', arguments: '' } },
      { id: 'c_3', type: 'function', function: { name: 'exotic', arguments: '{"anything":true}' } },
      { id: 'c_4', type: 'function', function: { name: 'apply_patch', arguments: '{"input":"*** Begin Patch"}' }, customInput: '*** Begin Patch' }
    ]
  };
  expect(guardToolCalls(validReply, { tools })).toBe(validReply);
  expect(validReply.calls![1]!.function.arguments).toBe('{}');

  // Uncompilable schema still rejects non-object JSON arguments and undeclared names.
  expect(() => guardToolCalls({
    text: '',
    calls: [{ id: 'c_arr', type: 'function', function: { name: 'exotic', arguments: '[1,2]' } }]
  }, { tools })).toThrow(responseToolsError);

  // Duplicate call.id within the same reply or colliding with prior request.messages history.
  expect(() => guardToolCalls({
    text: '',
    calls: [
      { id: 'c_dup', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } },
      { id: 'c_dup', type: 'function', function: { name: 'read_file', arguments: '{"path":"b.ts"}' } }
    ]
  }, { tools })).toThrow(responseToolsError);

  expect(() => guardToolCalls({
    text: '',
    calls: [{ id: 'c_old', type: 'function', function: { name: 'read_file', arguments: '{"path":"b.ts"}' } }]
  }, {
    tools,
    messages: [
      { role: 'user', content: 'read a.ts' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'c_old', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } }] },
      { role: 'tool', tool_call_id: 'c_old', content: 'ok' }
    ]
  })).toThrow(responseToolsError);
});

it.each([
  {
    label: 'undeclared tool name',
    messages: [{ role: 'user', content: 'read README.md' }],
    badCalls: [{ id: 'call_bad_name', type: 'function', function: { name: 'hallucinated_tool', arguments: '{}' } }]
  },
  {
    label: 'schema-invalid arguments',
    messages: [{ role: 'user', content: 'read README.md' }],
    badCalls: [{ id: 'call_bad_args', type: 'function', function: { name: 'read_file', arguments: '{"path":42}' } }]
  },
  {
    label: 'duplicate call IDs in turn',
    messages: [{ role: 'user', content: 'read both files' }],
    badCalls: [
      { id: 'call_same', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } },
      { id: 'call_same', type: 'function', function: { name: 'read_file', arguments: '{"path":"b.ts"}' } }
    ]
  },
  {
    label: 'reused call ID from conversation history',
    messages: [
      { role: 'user', content: 'read a.ts' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'call_prior', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } }] },
      { role: 'tool', tool_call_id: 'call_prior', content: 'contents of a.ts' },
      { role: 'user', content: 'now read b.ts' }
    ],
    badCalls: [{ id: 'call_prior', type: 'function', function: { name: 'read_file', arguments: '{"path":"b.ts"}' } }]
  }
])('Reproduction tool-val-1: fails over on auto turn with $label instead of crediting Thompson win or pinning broken FreeApi', async ({ messages, badCalls }) => {
  const grant = { base_url: 'https://grant.test/live-val', token: 'synthetic-grant' };
  const readTool = {
    type: 'function' as const,
    function: {
      name: 'read_file',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }
    }
  };
  const brokenFetcher = vi.fn<typeof fetch>(async () => Response.json({
    model: FREE_API_PROVIDERS.zro.model,
    choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls: badCalls } }],
    usage: { prompt_tokens: 12, completion_tokens: 8 }
  }));
  const healthyFetcher = vi.fn<typeof fetch>(async () => Response.json({
    model: FREE_API_PROVIDERS.numes.model,
    choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls: [{ id: 'call_healthy_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"README.md"}' } }] } }],
    usage: { prompt_tokens: 12, completion_tokens: 8 }
  }));
  const broken = new FreeApi('zro', { loadGrant: async () => grant, fetcher: brokenFetcher, allowStream: false });
  const healthy = new FreeApi('numes', { loadGrant: async () => grant, fetcher: healthyFetcher, allowStream: false });
  const adapters = ['zro', 'numes'].map(id => ({ ...bundledRegistry.adapters.find(a => a.id === id)!, fit: 'possible' as const, weight: 0.5 }));
  const directory = await dir();
  const journal = await DiagnosticsStore.open({ directory }); stores.push(journal);
  const history = await RoutingHistory.open(directory);
  const pool = new Sources([broken, healthy], { registry: () => ({ ...bundledRegistry, adapters }), random: () => 0 });
  pool.setDiagnostics(journal);
  await pool.setRoutingHistory(history);
  const app = createLocalApp(pool);
  try {
    const res = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-grunt-session-id': 'sess-tool-val-1' },
      body: JSON.stringify({ model: 'grunt', cwd: '/tmp', messages, tools: [readTool], tool_choice: 'auto' })
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Grunt-Source')).toBe('numes');
    const body = await res.json() as { choices: [{ finish_reason: string; message: { tool_calls: { id: string; function: { name: string } }[] } }] };
    expect(body.choices[0].message.tool_calls).toEqual([expect.objectContaining({ id: 'call_healthy_1', function: expect.objectContaining({ name: 'read_file' }) })]);

    // Broken primary is benched for tools, records response_tools failure, and earns zero Thompson wins.
    expect(pool.status().sources.find(s => s.id === 'zro')).toMatchObject({ toolRoutable: false });
    const trace = await journal.trace(res.headers.get('X-Grunt-Request-Id')!);
    expect(trace.events.find(e => e.type === 'attempt.finish' && e.source === 'zro')).toMatchObject({
      outcome: 'failed', errorCode: 'upstream', failureReason: 'response_tools', httpStatus: 200
    });
    const saved = await history.snapshot();
    const zroPerf = saved.performance.filter(row => row.source === 'zro');
    expect(zroPerf.length).toBeGreaterThan(0);
    expect(zroPerf.every(row => row.value.bandit.wins === 0 && row.value.bandit.losses > 0)).toBe(true);

    // Follow-up turn in the same session stays on the healthy peer rather than pinning to broken zro.
    const followUp = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-grunt-session-id': 'sess-tool-val-1' },
      body: JSON.stringify({ model: 'grunt', cwd: '/tmp', messages: [{ role: 'user', content: 'read next' }], tools: [readTool], tool_choice: 'auto' })
    });
    expect(followUp.status).toBe(200);
    expect(followUp.headers.get('X-Grunt-Source')).toBe('numes');
    expect(brokenFetcher).toHaveBeenCalledOnce();
  } finally {
    await pool.close();
    await history.close();
  }
});

it('prevents double-streaming and records toolFault with no Thompson win when malformed tool call follows already-streamed visible text', async () => {
  const readTool = {
    type: 'function' as const,
    function: {
      name: 'read_file',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }
    }
  };
  const visiblePrefix = 'Inspecting the workspace files carefully before running a tool. '.repeat(6);
  const primary: Source = {
    id: 'zro', supportsFunctionTools: true, inferenceOnly: true, available: async () => true,
    complete: vi.fn(async () => {
      emitStreamText(visiblePrefix);
      return {
        text: visiblePrefix,
        calls: [{ id: 'c_bad_after_stream', type: 'function', function: { name: 'read_file', arguments: '{"path":123}' } }]
      };
    })
  };
  const backup: Source = {
    id: 'numes', supportsFunctionTools: true, inferenceOnly: true, available: async () => true,
    complete: vi.fn(async () => ({
      text: 'Should never stream after primary already committed',
      calls: [{ id: 'c_backup', type: 'function', function: { name: 'read_file', arguments: '{"path":"ok.ts"}' } }]
    }))
  };
  const adapters = ['zro', 'numes'].map(id => ({ ...bundledRegistry.adapters.find(a => a.id === id)!, fit: 'possible' as const, weight: 0.5 }));
  const directory = await dir();
  const journal = await DiagnosticsStore.open({ directory }); stores.push(journal);
  const history = await RoutingHistory.open(directory);
  const pool = new Sources([primary, backup], { registry: () => ({ ...bundledRegistry, adapters }), random: () => 0 });
  pool.setDiagnostics(journal);
  await pool.setRoutingHistory(history);
  const app = createLocalApp(pool);
  try {
    const res = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'grunt', cwd: '/tmp', stream: true, messages: [{ role: 'user', content: 'read file' }], tools: [readTool], tool_choice: 'auto' })
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Grunt-Source')).toBe('zro');
    const wire = await res.text();
    expect(wire).toContain('Inspecting the workspace files');
    expect(wire).toContain('"error":');
    expect(wire).not.toContain('c_bad_after_stream');
    expect(backup.complete).not.toHaveBeenCalled();

    expect(pool.status().sources.find(s => s.id === 'zro')).toMatchObject({ toolRoutable: false });
    const trace = await journal.trace(res.headers.get('X-Grunt-Request-Id')!);
    expect(trace.events.find(e => e.type === 'attempt.finish' && e.source === 'zro')).toMatchObject({
      outcome: 'failed', errorCode: 'upstream', failureReason: 'response_tools', httpStatus: 200
    });
    const zroPerf = (await history.snapshot()).performance.filter(row => row.source === 'zro');
    expect(zroPerf.length).toBeGreaterThan(0);
    expect(zroPerf.every(row => row.value.bandit.wins === 0 && row.value.bandit.losses > 0)).toBe(true);
  } finally {
    await pool.close();
    await history.close();
  }
});

it('normalizes FreeApi preserveFinish stop with valid tool_calls to tool_calls on tool_choice auto turns', async () => {
  const grant = { base_url: 'https://grant.test/preserve-finish', token: 'synthetic-grant' };
  const readTool = {
    type: 'function' as const,
    function: {
      name: 'read_file',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }
    }
  };
  const validCall = { id: 'call_auto_stop', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } };
  const sseBody = [
    `data: ${JSON.stringify({ model: FREE_API_PROVIDERS.zro.model, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: validCall.id, type: 'function', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } }] }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ model: FREE_API_PROVIDERS.zro.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\n`,
    'data: [DONE]\n\n'
  ].join('');
  for (const mode of ['json', 'sse'] as const) {
    const fetcher = vi.fn<typeof fetch>(async () => mode === 'sse'
      ? new Response(sseBody, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
      : Response.json({ model: FREE_API_PROVIDERS.zro.model, choices: [{ finish_reason: 'stop', message: { content: null, tool_calls: [validCall] } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
    const source = new FreeApi('zro', { loadGrant: async () => grant, fetcher, preserveFinish: true });
    const pool = new Sources([source]);
    const app = createLocalApp(pool);
    try {
      const res = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'zro', cwd: '/tmp', messages: [{ role: 'user', content: 'read a.ts' }], tools: [readTool], tool_choice: 'auto' })
      });
      expect(res.status).toBe(200);
      const body = await res.json() as { choices: [{ finish_reason: string; message: { tool_calls: unknown[] } }] };
      expect(body.choices[0].finish_reason).toBe('tool_calls');
      expect(body.choices[0].message.tool_calls).toHaveLength(1);
    } finally {
      await pool.close();
    }
  }
});

it('rejects malformed non-array historical tool_calls as HTTP 400 before dispatch without benching any provider', async () => {
  const readTool = { type: 'function' as const, function: { name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } };
  const adapters = ['zro', 'numes'].map(id => ({ ...bundledRegistry.adapters.find(a => a.id === id)!, fit: 'possible' as const, weight: 0.5 }));
  const zroComplete = vi.fn(async () => ({ text: '', calls: [{ id: 'c_ok', type: 'function' as const, function: { name: 'read_file', arguments: '{"path":"a.ts"}' } }] }));
  const numesComplete = vi.fn(async () => ({ text: '', calls: [{ id: 'c_ok2', type: 'function' as const, function: { name: 'read_file', arguments: '{"path":"a.ts"}' } }] }));
  const pool = new Sources([
    { id: 'zro', supportsFunctionTools: true, inferenceOnly: true, available: async () => true, complete: zroComplete },
    { id: 'numes', supportsFunctionTools: true, inferenceOnly: true, available: async () => true, complete: numesComplete }
  ], { registry: () => ({ ...bundledRegistry, adapters }), random: () => 0 });
  const app = createLocalApp(pool);
  try {
    const res = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'grunt',
        cwd: '/tmp',
        messages: [
          { role: 'user', content: 'read a.ts' },
          { role: 'assistant', content: '', tool_calls: 'not-an-array' },
          { role: 'user', content: 'continue' }
        ],
        tools: [readTool],
        tool_choice: 'auto'
      })
    });
    expect(res.status).toBe(400);
    expect(zroComplete).not.toHaveBeenCalled();
    expect(numesComplete).not.toHaveBeenCalled();
    expect(pool.status().sources.every(s => s.state !== 'error')).toBe(true);

    // Direct programmatic Sources.complete with malformed history also fails as RequestError before dispatch.
    await expect(pool.complete({
      model: 'grunt',
      cwd: '/tmp',
      stream: false,
      tools: [readTool],
      messages: [
        { role: 'assistant', content: '', tool_calls: 'not-an-array' as unknown as [] }
      ]
    }, AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'refused', diagnostics: { failureReason: 'request_tools' } });
    expect(zroComplete).not.toHaveBeenCalled();

    // A subsequent valid request still succeeds on the primary source (provider health untouched).
    const okRes = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'grunt', cwd: '/tmp', messages: [{ role: 'user', content: 'read a.ts' }], tools: [readTool], tool_choice: 'auto' })
    });
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get('X-Grunt-Source')).toBe('zro');
    expect(zroComplete).toHaveBeenCalledOnce();
  } finally {
    await pool.close();
  }
});

it.each(['json', 'sse'] as const)('classifies empty tool_calls finish on FreeApi %s as response_tools (30s tool-only bench, not general cooldown)', async mode => {
  const grant = { base_url: 'https://grant.test/empty-tool-finish', token: 'synthetic-grant' };
  const readTool = { type: 'function' as const, function: { name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } };
  const sseEmpty = [
    `data: ${JSON.stringify({ model: FREE_API_PROVIDERS.zro.model, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 4 } })}\n\n`,
    'data: [DONE]\n\n'
  ].join('');
  const brokenFetcher = vi.fn<typeof fetch>(async () => mode === 'sse'
    ? new Response(sseEmpty, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
    : Response.json({ model: FREE_API_PROVIDERS.zro.model, choices: [{ finish_reason: 'tool_calls', message: { content: null } }], usage: { prompt_tokens: 10, completion_tokens: 4 } }));
  const healthyFetcher = vi.fn<typeof fetch>(async () => Response.json({
    model: FREE_API_PROVIDERS.numes.model,
    choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls: [{ id: 'c_healthy', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } }] } }],
    usage: { prompt_tokens: 10, completion_tokens: 4 }
  }));
  const broken = new FreeApi('zro', { loadGrant: async () => grant, fetcher: brokenFetcher, allowStream: mode === 'sse' });
  const healthy = new FreeApi('numes', { loadGrant: async () => grant, fetcher: healthyFetcher, allowStream: false });
  const adapters = ['zro', 'numes'].map(id => ({ ...bundledRegistry.adapters.find(a => a.id === id)!, fit: 'possible' as const, weight: 0.5 }));
  const directory = await dir();
  const journal = await DiagnosticsStore.open({ directory }); stores.push(journal);
  const history = await RoutingHistory.open(directory);
  const pool = new Sources([broken, healthy], { registry: () => ({ ...bundledRegistry, adapters }), random: () => 0 });
  pool.setDiagnostics(journal);
  await pool.setRoutingHistory(history);
  const app = createLocalApp(pool);
  try {
    const res = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'grunt', cwd: '/tmp', messages: [{ role: 'user', content: 'read a.ts' }], tools: [readTool], tool_choice: 'auto' })
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Grunt-Source')).toBe('numes');
    const trace = await journal.trace(res.headers.get('X-Grunt-Request-Id')!);
    expect(trace.events.find(e => e.type === 'attempt.finish' && e.source === 'zro')).toMatchObject({
      outcome: 'failed', errorCode: 'upstream', failureReason: 'response_tools', httpStatus: 200
    });
    const backoff = (await history.snapshot()).backoff.find(b => b.source === 'zro')?.value;
    expect(backoff).toBeDefined();
    expect(generalHold(backoff)).toBeUndefined();
    const hold = toolHold(backoff);
    expect(hold).toBeDefined();
    expect(hold!.until - hold!.at).toBe(30_000);
  } finally {
    await pool.close();
    await history.close();
  }
});

it('rejects empty-name tool declarations before dispatch and never lets undeclared calls pass when declared map is empty', async () => {
  const responseToolsError = expect.objectContaining({ code: 'upstream', diagnostics: { failureReason: 'response_tools', httpStatus: 200 } });
  // Direct guardToolCalls: tools present with only empty-name declaration still rejects any returned call.
  expect(() => guardToolCalls({
    text: '',
    calls: [{ id: 'c_1', type: 'function', function: { name: 'unrelated_tool', arguments: '{}' } }]
  }, { tools: [{ type: 'function', function: { name: '', parameters: { type: 'object' } } }] })).toThrow(responseToolsError);

  // Over HTTP: empty-name function tool declaration is rejected as HTTP 400 before dispatch.
  const adapters = ['zro'].map(id => ({ ...bundledRegistry.adapters.find(a => a.id === id)!, fit: 'possible' as const, weight: 1 }));
  const complete = vi.fn(async () => ({ text: '', calls: [{ id: 'c_1', type: 'function' as const, function: { name: 'unrelated_tool', arguments: '{}' } }] }));
  const pool = new Sources([{ id: 'zro', supportsFunctionTools: true, inferenceOnly: true, available: async () => true, complete }],
    { registry: () => ({ ...bundledRegistry, adapters }), random: () => 0 });
  const app = createLocalApp(pool);
  try {
    const res = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'grunt',
        cwd: '/tmp',
        messages: [{ role: 'user', content: 'do something' }],
        tools: [{ type: 'function', function: { name: '', parameters: { type: 'object' } } }],
        tool_choice: 'auto'
      })
    });
    expect(res.status).toBe(400);
    expect(complete).not.toHaveBeenCalled();
  } finally {
    await pool.close();
  }
});

it('enforces boolean false JSON Schema in guardToolCalls and over HTTP failover', async () => {
  const responseToolsError = expect.objectContaining({ code: 'upstream', diagnostics: { failureReason: 'response_tools', httpStatus: 200 } });
  const neverTool = { type: 'function' as const, function: { name: 'forbidden_args', parameters: false } };
  const allowTool = { type: 'function' as const, function: { name: 'any_args', parameters: true } };

  expect(() => guardToolCalls({
    text: '',
    calls: [{ id: 'c_false', type: 'function', function: { name: 'forbidden_args', arguments: '{}' } }]
  }, { tools: [neverTool] })).toThrow(responseToolsError);

  const okReply: Completion = { text: '', calls: [{ id: 'c_true', type: 'function', function: { name: 'any_args', arguments: '{"x":1}' } }] };
  expect(guardToolCalls(okReply, { tools: [allowTool] })).toBe(okReply);

  // Over HTTP: provider calling a tool with parameters: false triggers failover to healthy peer returning text.
  const adapters = ['zro', 'numes'].map(id => ({ ...bundledRegistry.adapters.find(a => a.id === id)!, fit: 'possible' as const, weight: 0.5 }));
  const grant = { base_url: 'https://grant.test/bool-schema', token: 'synthetic-grant' };
  const broken = new FreeApi('zro', {
    loadGrant: async () => grant, allowStream: false,
    fetcher: vi.fn<typeof fetch>(async () => Response.json({
      model: FREE_API_PROVIDERS.zro.model,
      choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls: [{ id: 'c_false', type: 'function', function: { name: 'forbidden_args', arguments: '{}' } }] } }],
      usage: { prompt_tokens: 10, completion_tokens: 5 }
    }))
  });
  const healthy = new FreeApi('numes', {
    loadGrant: async () => grant, allowStream: false,
    fetcher: vi.fn<typeof fetch>(async () => Response.json({
      model: FREE_API_PROVIDERS.numes.model,
      choices: [{ finish_reason: 'stop', message: { content: 'Cannot call forbidden_args because its schema rejects all inputs.' } }],
      usage: { prompt_tokens: 10, completion_tokens: 12 }
    }))
  });
  const pool = new Sources([broken, healthy], { registry: () => ({ ...bundledRegistry, adapters }), random: () => 0 });
  const app = createLocalApp(pool);
  try {
    const res = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'grunt', cwd: '/tmp', messages: [{ role: 'user', content: 'try tool' }], tools: [neverTool], tool_choice: 'auto' })
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Grunt-Source')).toBe('numes');
    expect(pool.status().sources.find(s => s.id === 'zro')).toMatchObject({ toolRoutable: false });
  } finally {
    await pool.close();
  }
});

it.each(['sse', 'json'] as const)('fails over without cooldown or Thompson loss when FreeApi (%s) hits max_tokens on an empty tool_calls finish', async mode => {
  const grant = { base_url: 'https://grant.test/empty-tool-budget', token: 'synthetic-grant' };
  const readTool = { type: 'function' as const, function: { name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } };
  const sseAtBudget = [
    `data: ${JSON.stringify({ model: FREE_API_PROVIDERS.zro.model, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 16 } })}\n\n`,
    'data: [DONE]\n\n'
  ].join('');
  const primary = new FreeApi('zro', {
    loadGrant: async () => grant,
    allowStream: mode === 'sse',
    fetcher: vi.fn<typeof fetch>(async () => mode === 'sse'
      ? new Response(sseAtBudget, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
      : Response.json({ model: FREE_API_PROVIDERS.zro.model, choices: [{ finish_reason: 'tool_calls', message: { content: null } }], usage: { prompt_tokens: 10, completion_tokens: 16 } }))
  });
  const backup = new FreeApi('numes', {
    loadGrant: async () => grant,
    allowStream: false,
    fetcher: vi.fn<typeof fetch>(async () => Response.json({
      model: FREE_API_PROVIDERS.numes.model,
      choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls: [{ id: 'c_ok', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } }] } }],
      usage: { prompt_tokens: 10, completion_tokens: 8 }
    }))
  });
  const adapters = ['zro', 'numes'].map(id => ({ ...bundledRegistry.adapters.find(a => a.id === id)!, fit: 'possible' as const, weight: 0.5 }));
  const directory = await dir();
  const journal = await DiagnosticsStore.open({ directory }); stores.push(journal);
  const history = await RoutingHistory.open(directory);
  const pool = new Sources([primary, backup], { registry: () => ({ ...bundledRegistry, adapters }), random: () => 0 });
  pool.setDiagnostics(journal);
  await pool.setRoutingHistory(history);
  const app = createLocalApp(pool);
  try {
    const res = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'grunt', cwd: '/tmp', max_tokens: 16, messages: [{ role: 'user', content: 'read a.ts' }], tools: [readTool], tool_choice: 'auto' })
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Grunt-Source')).toBe('numes');
    const trace = await journal.trace(res.headers.get('X-Grunt-Request-Id')!);
    expect(trace.events.find(e => e.type === 'attempt.finish' && e.source === 'zro')).toMatchObject({
      outcome: 'failed', errorCode: 'upstream', failureReason: 'length', httpStatus: 200
    });
    const saved = await history.snapshot();
    expect(saved.backoff.some(b => b.source === 'zro')).toBe(false);
    expect(saved.performance.some(p => p.source === 'zro')).toBe(false);
  } finally {
    await pool.close();
    await history.close();
  }
});
