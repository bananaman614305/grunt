import { afterEach, expect, it, vi } from 'vitest';
import { serve } from '@hono/node-server';
import { tmpdir } from 'node:os';
import { createLocalApp, decode } from './api.js';
import { encode, events } from './api-codecs.js';
import { Sources, emitStreamReasoning, emitStreamText, withEnding } from './source.js';
import type { Completion } from './source.js';

interface ChatUsage { prompt_tokens: number; completion_tokens: number; total_tokens: number; prompt_tokens_details?: { cached_tokens: number } }
interface ChatFrame {
  id: string;
  object: string;
  choices: { index: number; delta: Record<string, unknown>; finish_reason: string | null }[];
  usage?: ChatUsage | null;
}
const servers: ReturnType<typeof serve>[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))));
});

async function localRequest(completion: Completion, body: Record<string, unknown> = {}, endpoint = 'chat/completions') {
  const complete = vi.fn(async () => completion);
  let port = 0;
  const sources = new Sources([{ id: 'usage-fixture', supportsFunctionTools: true, available: async () => true, complete }]);
  const app = createLocalApp(sources, { cwd: tmpdir(), get port() { return port; } });
  const server = serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch });
  servers.push(server);
  await new Promise<void>(resolve => server.once('listening', resolve));
  port = (server.address() as { port: number }).port;
  const response = await fetch(`http://127.0.0.1:${port}/v1/${endpoint}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'usage-fixture', messages: [{ role: 'user', content: 'synthetic usage diagnostic' }], input: 'synthetic usage diagnostic', stream: true, ...body })
  });
  expect(response.status).toBe(200);
  return { response, complete };
}

async function chatFrames(response: Response) {
  expect(response.headers.get('content-type')).toContain('text/event-stream');
  const wire = await response.text();
  const data = wire.split(/\r?\n\r?\n/).flatMap(frame => frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trim()));
  expect(data.at(-1)).toBe('[DONE]');
  return data.slice(0, -1).map(value => JSON.parse(value) as ChatFrame);
}

it('delivers measured usage once in the final requested HTTP SSE chunk, before DONE', async () => {
  const { response, complete } = await localRequest({ text: 'hello', inputTokens: 128000, outputTokens: 200 }, { stream_options: { include_usage: true } });
  const frames = await chatFrames(response), terminal = frames.at(-1)!;
  expect(terminal).toMatchObject({ object: 'chat.completion.chunk', choices: [], usage: { prompt_tokens: 128000, completion_tokens: 200, total_tokens: 128200 } });
  expect(frames.slice(0, -1).every(frame => frame.usage === null && frame.choices.length === 1)).toBe(true);
  expect(frames.at(-2)?.choices[0]?.finish_reason).toBe('stop');
  expect(new Set(frames.map(frame => frame.id)).size).toBe(1);
  expect(frames.filter(frame => frame.usage)).toHaveLength(1);
  expect(complete).toHaveBeenCalledTimes(1);
});

it('preserves native tool-call deltas and reports their usage without another model call', async () => {
  const calls = [{ id: 'call_usage', type: 'function' as const, function: { name: 'diagnostic_echo', arguments: '{"nonce":"test"}' } }];
  const { response, complete } = await localRequest({ text: '', calls, inputTokens: 48, outputTokens: 12 }, { stream_options: { include_usage: true } });
  const frames = await chatFrames(response);
  expect(frames.flatMap(frame => frame.choices.flatMap(choice => choice.delta.tool_calls ?? []))).toEqual([{ ...calls[0], index: 0 }]);
  expect(frames.at(-2)?.choices[0]?.finish_reason).toBe('tool_calls');
  expect(frames.at(-1)?.usage).toEqual({ prompt_tokens: 48, completion_tokens: 12, total_tokens: 60 });
  expect(complete).toHaveBeenCalledTimes(1);
});

it.each([undefined, false, 'true', 1])('does not change legacy chat streams without explicit include_usage:true (%j)', async include => {
  const { response } = await localRequest({ text: 'hello', inputTokens: 40, outputTokens: 2 }, include === undefined ? {} : { stream_options: { include_usage: include } });
  const frames = await chatFrames(response);
  expect(frames.every(frame => !Object.hasOwn(frame, 'usage') && frame.choices.length === 1)).toBe(true);
  expect(frames.at(-1)?.choices[0]?.finish_reason).toBe('stop');
});

it.each([
  {}, { inputTokens: 12 }, { outputTokens: 4 }, { inputTokens: -1, outputTokens: 4 },
  { inputTokens: Number.NaN, outputTokens: 4 }, { inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 1 }
])('keeps unknown or invalid stream usage unknown rather than inventing counts (%j)', async usage => {
  const { response } = await localRequest({ text: 'hello', ...usage }, { stream_options: { include_usage: true } });
  const frames = await chatFrames(response);
  expect(frames.at(-1)).toMatchObject({ choices: [], usage: null });
  expect(frames.some(frame => frame.usage)).toBe(false);
});

it('distinguishes measured zero usage from missing usage for a usable length-limited completion', async () => {
  const { response } = await localRequest({ text: 'partial', finishReason: 'length', inputTokens: 0, outputTokens: 0 }, { stream_options: { include_usage: true } });
  const frames = await chatFrames(response);
  expect(frames.at(-1)).toMatchObject({ choices: [], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } });
  expect(frames.filter(frame => frame.usage)).toHaveLength(1);
});

it('keeps nonstreaming chat JSON backwards compatible when usage is missing', async () => {
  const { response } = await localRequest({ text: 'hello' }, { stream: false, stream_options: { include_usage: true } });
  const body = await response.json();
  expect(body.usage).toEqual({ prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 });
  expect(Object.keys(body).sort()).toEqual(['choices', 'created', 'id', 'model', 'object', 'usage']);
});

it.each(['messages', 'responses'])('preserves existing %s streaming usage contracts', async api => {
  const { response } = await localRequest({ text: 'hello', inputTokens: 40, outputTokens: 2 }, { stream_options: { include_usage: true } }, api);
  const wire = await response.text();
  const frames = wire.split(/\r?\n\r?\n/).flatMap(frame => frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => JSON.parse(line.slice(5).trim())));
  if (api === 'messages') {
    expect(frames[0].message.usage).toEqual({ input_tokens: 40, output_tokens: 0 });
    expect(frames.find(frame => frame.type === 'message_delta').usage).toEqual({ output_tokens: 2 });
    expect(frames.at(-1).type).toBe('message_stop');
  } else {
    expect(frames.at(-1)).toMatchObject({ type: 'response.completed', response: { usage: { input_tokens: 40, output_tokens: 2, total_tokens: 42 } } });
  }
  expect(frames.some(frame => Object.hasOwn(frame, 'choices'))).toBe(false);
});

it('retains unknown-usage knowledge through the encode/events helpers without adding wire metadata', () => {
  const value = encode({ text: 'hello' }, 'grunt', 'chat');
  const frames = events(value, 'chat', { includeUsage: true }).filter(frame => frame.data !== '[DONE]').map(frame => JSON.parse(frame.data));
  expect(frames.at(-1)).toMatchObject({ choices: [], usage: null });
  expect(JSON.parse(JSON.stringify(value)).usage).toEqual({ prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 });
});

it('reports the provider cutoff in Messages and Responses terminal events', async () => {
  const reply: Completion = { text: 'partial', finishReason: 'length' };
  const messages = await localRequest(reply, {}, 'messages');
  expect(await messages.response.text()).toContain('"stop_reason":"max_tokens"');
  const responses = await localRequest(reply, {}, 'responses');
  const wire = await responses.response.text();
  expect(wire).toContain('event: response.incomplete');
  expect(wire).toContain('"incomplete_details":{"reason":"max_output_tokens"}');
  expect(wire).not.toContain('event: response.completed');
});

async function liveStreamRequest(completion: Completion, body: Record<string, unknown> = {}, endpoint = 'chat/completions') {
  const complete = vi.fn(async () => {
    if (completion.text) emitStreamText(completion.text);
    return completion;
  });
  let port = 0;
  const sources = new Sources([{ id: 'usage-fixture', supportsFunctionTools: true, available: async () => true, complete }]);
  const app = createLocalApp(sources, { cwd: tmpdir(), get port() { return port; } });
  const server = serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch });
  servers.push(server);
  await new Promise<void>(resolve => server.once('listening', resolve));
  port = (server.address() as { port: number }).port;
  const response = await fetch(`http://127.0.0.1:${port}/v1/${endpoint}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'usage-fixture', messages: [{ role: 'user', content: 'synthetic usage diagnostic' }], input: 'synthetic usage diagnostic', stream: true, ...body })
  });
  expect(response.status).toBe(200);
  return { response, complete };
}

it('emits prompt_tokens_details conditionally across buffered Chat JSON, encode/events, and live SSE', async () => {
  // Measured cached tokens (including 0) appear on buffered Chat JSON, encode/events, and live SSE.
  for (const cachedInputTokens of [800, 0]) {
    const reply: Completion = { text: 'hello', inputTokens: 1000, cachedInputTokens, outputTokens: 50 };
    const buffered = await localRequest(reply, { stream: false });
    const json = await buffered.response.json() as { usage: ChatUsage };
    expect(json.usage).toEqual({
      prompt_tokens: 1000,
      completion_tokens: 50,
      total_tokens: 1050,
      prompt_tokens_details: { cached_tokens: cachedInputTokens }
    });

    const encoded = encode(reply, 'usage-fixture', 'chat');
    const encodedFrames = events(encoded, 'chat', { includeUsage: true }).filter(frame => frame.data !== '[DONE]').map(frame => JSON.parse(frame.data) as ChatFrame);
    expect(encodedFrames.at(-1)?.usage).toEqual({
      prompt_tokens: 1000,
      completion_tokens: 50,
      total_tokens: 1050,
      prompt_tokens_details: { cached_tokens: cachedInputTokens }
    });

    const live = await liveStreamRequest(reply, { stream_options: { include_usage: true } });
    const liveFrames = await chatFrames(live.response);
    expect(liveFrames.at(-1)?.usage).toEqual({
      prompt_tokens: 1000,
      completion_tokens: 50,
      total_tokens: 1050,
      prompt_tokens_details: { cached_tokens: cachedInputTokens }
    });
    expect(liveFrames.slice(0, -1).every(frame => frame.usage === null)).toBe(true);
  }

  // Raw (non-encode) chat payload passed directly to events() also preserves measured details.
  const rawFrames = events({
    id: 'chatcmpl-raw',
    created: 1,
    model: 'grunt',
    choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 60 } }
  }, 'chat', { includeUsage: true }).filter(frame => frame.data !== '[DONE]').map(frame => JSON.parse(frame.data) as ChatFrame);
  expect(rawFrames.at(-1)?.usage).toEqual({
    prompt_tokens: 100,
    completion_tokens: 20,
    total_tokens: 120,
    prompt_tokens_details: { cached_tokens: 60 }
  });

  // Invalid or over-total cachedInputTokens are omitted without altering the legacy Chat shape.
  for (const invalid of [-1, 1.5, 1001, Number.NaN]) {
    const reply: Completion = { text: 'hello', inputTokens: 1000, cachedInputTokens: invalid, outputTokens: 50 };
    const buffered = await localRequest(reply, { stream: false });
    const json = await buffered.response.json() as { usage: ChatUsage };
    expect(json.usage).toEqual({ prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050 });
    expect(json.usage).not.toHaveProperty('prompt_tokens_details');

    const live = await liveStreamRequest(reply, { stream_options: { include_usage: true } });
    const liveFrames = await chatFrames(live.response);
    expect(liveFrames.at(-1)?.usage).toEqual({ prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050 });
    expect(liveFrames.at(-1)?.usage).not.toHaveProperty('prompt_tokens_details');
  }

  // Incomplete totals on live SSE still emit usage: null even if cachedInputTokens was present.
  const incomplete = await liveStreamRequest({ text: 'hello', inputTokens: 1000, cachedInputTokens: 800 }, { stream_options: { include_usage: true } });
  const incompleteFrames = await chatFrames(incomplete.response);
  expect(incompleteFrames.at(-1)).toMatchObject({ choices: [], usage: null });
});

it('surfaces real cached_tokens on both buffered and live SSE /v1/responses and falls back safely to 0 when unknown or invalid', async () => {
  const measured: Completion = { text: 'hello', inputTokens: 1000, cachedInputTokens: 750, outputTokens: 40 };
  const buffered = await localRequest(measured, { stream: false }, 'responses');
  const bufferedJson = await buffered.response.json() as { usage: Record<string, unknown> };
  expect(bufferedJson.usage).toEqual({
    input_tokens: 1000,
    output_tokens: 40,
    total_tokens: 1040,
    input_tokens_details: { cached_tokens: 750 },
    output_tokens_details: { reasoning_tokens: 0 }
  });

  const live = await liveStreamRequest(measured, {}, 'responses');
  const liveWire = await live.response.text();
  const liveFrames = liveWire.split(/\r?\n\r?\n/).flatMap(frame => frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => JSON.parse(line.slice(5).trim())));
  expect(liveFrames.at(-1)).toMatchObject({
    type: 'response.completed',
    response: {
      usage: {
        input_tokens: 1000,
        output_tokens: 40,
        total_tokens: 1040,
        input_tokens_details: { cached_tokens: 750 },
        output_tokens_details: { reasoning_tokens: 0 }
      }
    }
  });

  // Live SSE incomplete (length-truncated) also uses the shared Responses usage helper.
  const cut = await liveStreamRequest({ text: 'partial', finishReason: 'length', inputTokens: 500, cachedInputTokens: 400, outputTokens: 20 }, {}, 'responses');
  const cutWire = await cut.response.text();
  const cutFrames = cutWire.split(/\r?\n\r?\n/).flatMap(frame => frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => JSON.parse(line.slice(5).trim())));
  expect(cutFrames.at(-1)).toMatchObject({
    type: 'response.incomplete',
    response: { usage: { input_tokens: 500, output_tokens: 20, total_tokens: 520, input_tokens_details: { cached_tokens: 400 } } }
  });

  // Unknown or over-total cachedInputTokens preserve the Responses wire shape with cached_tokens: 0.
  for (const invalid of [undefined, -5, 1001]) {
    const reply: Completion = { text: 'hello', inputTokens: 1000, outputTokens: 40, ...(invalid === undefined ? {} : { cachedInputTokens: invalid }) };
    const res = await localRequest(reply, { stream: false }, 'responses');
    const json = await res.response.json() as { usage: { input_tokens_details: { cached_tokens: number } } };
    expect(json.usage.input_tokens_details).toEqual({ cached_tokens: 0 });
  }
});

it('encodes reasoning_content and measured reasoning_tokens across Chat JSON, buffered SSE, live SSE, and Responses, omitting when empty', async () => {
  const reply = withEnding(
    { text: 'Answer', reasoning: 'Step 1 -> Step 2', inputTokens: 100, outputTokens: 40 },
    { finish: 'stop', toolCalls: false, reasoningTokens: 25 }
  );

  // Non-streaming Chat JSON forwards reasoning_content and completion_tokens_details.reasoning_tokens.
  const bufferedJson = await localRequest(reply, { stream: false });
  const jsonBody = await bufferedJson.response.json() as { choices: { message: Record<string, unknown> }[]; usage: Record<string, unknown> };
  expect(jsonBody.choices[0]!.message).toEqual({ role: 'assistant', content: 'Answer', reasoning_content: 'Step 1 -> Step 2' });
  expect(jsonBody.usage).toEqual({
    prompt_tokens: 100,
    completion_tokens: 40,
    total_tokens: 140,
    completion_tokens_details: { reasoning_tokens: 25 }
  });

  // Buffered SSE (encode/events) emits reasoning_content before content and includes reasoning_tokens in usage.
  const bufferedSse = await localRequest(reply, { stream: true, stream_options: { include_usage: true } });
  const bufferedFrames = await chatFrames(bufferedSse.response);
  const reasoningIdx = bufferedFrames.findIndex(f => f.choices[0]?.delta.reasoning_content === 'Step 1 -> Step 2');
  const contentIdx = bufferedFrames.findIndex(f => f.choices[0]?.delta.content === 'Answer');
  expect(reasoningIdx).toBeGreaterThan(0);
  expect(contentIdx).toBeGreaterThan(reasoningIdx);
  expect(bufferedFrames.at(-1)?.usage).toEqual({
    prompt_tokens: 100,
    completion_tokens: 40,
    total_tokens: 140,
    completion_tokens_details: { reasoning_tokens: 25 }
  });

  // Live incremental SSE flushes buffered reasoning_content ahead of content and reports reasoning_tokens.
  const liveComplete = vi.fn(async () => {
    emitStreamReasoning('Step 1 ');
    emitStreamReasoning('-> Step 2');
    emitStreamText('Answer');
    return reply;
  });
  let port = 0;
  const sources = new Sources([{ id: 'usage-fixture', supportsFunctionTools: true, available: async () => true, complete: liveComplete }]);
  const app = createLocalApp(sources, { cwd: tmpdir(), get port() { return port; } });
  const server = serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch });
  servers.push(server);
  await new Promise<void>(resolve => server.once('listening', resolve));
  port = (server.address() as { port: number }).port;
  const liveRes = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'usage-fixture', messages: [{ role: 'user', content: 'hi' }], stream: true, stream_options: { include_usage: true } })
  });
  const liveFrames = await chatFrames(liveRes);
  const liveReasonIdx = liveFrames.findIndex(f => f.choices[0]?.delta.reasoning_content === 'Step 1 -> Step 2');
  const liveContentIdx = liveFrames.findIndex(f => f.choices[0]?.delta.content === 'Answer');
  expect(liveReasonIdx).toBeGreaterThan(0);
  expect(liveContentIdx).toBeGreaterThan(liveReasonIdx);
  expect(liveFrames.at(-1)?.usage).toEqual({
    prompt_tokens: 100,
    completion_tokens: 40,
    total_tokens: 140,
    completion_tokens_details: { reasoning_tokens: 25 }
  });

  // /v1/responses preserves upstream reasoning_tokens instead of hardcoding 0.
  const resp = await localRequest(reply, { stream: false }, 'responses');
  const respBody = await resp.response.json() as { usage: { output_tokens_details: { reasoning_tokens: number } } };
  expect(respBody.usage.output_tokens_details).toEqual({ reasoning_tokens: 25 });

  // Empty reasoning string and missing reasoningTokens are omitted cleanly.
  const emptyReply: Completion = { text: 'Plain', reasoning: '', inputTokens: 10, outputTokens: 5 };
  const plainJson = encode(emptyReply, 'grunt', 'chat') as { choices: { message: Record<string, unknown> }[]; usage: Record<string, unknown> };
  expect(plainJson.choices[0]!.message).not.toHaveProperty('reasoning_content');
  expect(plainJson.usage).not.toHaveProperty('completion_tokens_details');
  const plainEvents = events(plainJson, 'chat', { includeUsage: true }).filter(f => f.data !== '[DONE]').map(f => JSON.parse(f.data) as ChatFrame);
  expect(plainEvents.some(f => f.choices[0] && 'reasoning_content' in f.choices[0].delta)).toBe(false);
  expect(plainEvents.at(-1)?.usage).not.toHaveProperty('completion_tokens_details');
});

it('decodes historical assistant reasoning_content and normalized reasoning request parameters cleanly', () => {
  const chat = decode({
    model: 'grunt',
    reasoning_effort: 'high',
    messages: [
      { role: 'user', content: 'hi', reasoning_content: 'ignored on user' },
      { role: 'assistant', content: 'first', reasoning_content: 'prior thought' },
      { role: 'assistant', content: 'second', reasoning: 'alt field thought' },
      { role: 'assistant', content: 'third', reasoning_content: '' },
      { role: 'user', content: 'next' }
    ]
  }, 'chat', '/tmp');
  expect(chat.reasoningEffort).toBe('high');
  expect(chat.messages[0]).not.toHaveProperty('reasoning_content');
  expect(chat.messages[1]!.reasoning_content).toBe('prior thought');
  expect(chat.messages[2]!.reasoning_content).toBe('alt field thought');
  expect(chat.messages[3]).not.toHaveProperty('reasoning_content');

  expect(decode({ model: 'grunt', messages: [{ role: 'user', content: 'a' }], thinking: { type: 'enabled' } }, 'chat', '/tmp').reasoningEffort).toBe('medium');
  expect(decode({ model: 'grunt', messages: [{ role: 'user', content: 'a' }], thinking: { type: 'disabled' } }, 'chat', '/tmp').reasoningEffort).toBe('none');
  expect(decode({ model: 'grunt', messages: [{ role: 'user', content: 'a' }], reasoning: { effort: 'low' } }, 'chat', '/tmp').reasoningEffort).toBe('low');
  expect(decode({ model: 'grunt', messages: [{ role: 'user', content: 'a' }], reasoning_effort: 'invalid-level' }, 'chat', '/tmp').reasoningEffort).toBeUndefined();
});

it('throttles reasoningEffort to low on deep automatic tool-continuation turns while preserving initial turns, explicit routes, and none', async () => {
  const fnTools = [{ type: 'function', function: { name: 'read', parameters: { type: 'object' } } }];
  const deepToolMessages = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'start' },
    { role: 'assistant', content: '', tool_calls: [{ id: '1', type: 'function', function: { name: 'read', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: '1', content: 'ok' },
    { role: 'assistant', content: '', tool_calls: [{ id: '2', type: 'function', function: { name: 'read', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: '2', content: 'ok' },
    { role: 'assistant', content: '', tool_calls: [{ id: '3', type: 'function', function: { name: 'read', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: '3', content: 'ok' },
    { role: 'assistant', content: '', tool_calls: [{ id: '4', type: 'function', function: { name: 'read', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: '4', content: 'ok' }
  ];
  // Deep tool continuation on automatic grunt defaults/throttles to low.
  expect(decode({ model: 'grunt', tools: fnTools, messages: deepToolMessages }, 'chat', '/tmp').reasoningEffort).toBe('low');
  expect(decode({ model: 'grunt', tools: fnTools, messages: deepToolMessages, reasoning_effort: 'high' }, 'chat', '/tmp').reasoningEffort).toBe('low');
  // Trailing system message still sees the trailing non-system tool turn.
  expect(decode({ model: 'grunt', tools: fnTools, messages: [...deepToolMessages, { role: 'system', content: 'reminder' }], reasoning_effort: 'high' }, 'chat', '/tmp').reasoningEffort).toBe('low');
  // Explicit 'none' stays 'none'.
  expect(decode({ model: 'grunt', tools: fnTools, messages: deepToolMessages, reasoning_effort: 'none' }, 'chat', '/tmp').reasoningEffort).toBe('none');
  // Initial/short turns (<= 8 messages) keep full requested effort.
  expect(decode({ model: 'grunt', tools: fnTools, messages: deepToolMessages.slice(0, 8), reasoning_effort: 'high' }, 'chat', '/tmp').reasoningEffort).toBe('high');
  // Trailing user turn keeps full reasoning for planning.
  expect(decode({ model: 'grunt', tools: fnTools, messages: [...deepToolMessages, { role: 'user', content: 'plan next step' }], reasoning_effort: 'high' }, 'chat', '/tmp').reasoningEffort).toBe('high');
  // Explicit model selection is untouched.
  expect(decode({ model: 'zro', tools: fnTools, messages: deepToolMessages, reasoning_effort: 'high' }, 'chat', '/tmp').reasoningEffort).toBe('high');

  // Verify both FreeApi and DeclarativeApi forward throttled reasoning effort on deep tool continuations.
  const { FreeApi } = await import('./free-api.js');
  const sentFree: Record<string, unknown>[] = [];
  const free = new FreeApi('zro', {
    loadGrant: async () => ({ base_url: 'https://zro.test', token: 'tok' }),
    reasoning: { param: 'reasoning_effort' },
    fetcher: async (_url, init) => {
      sentFree.push(JSON.parse(String(init?.body)));
      return Response.json({ choices: [{ message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 2 } });
    },
    allowStream: false
  });
  try {
    await free.complete(decode({ model: 'grunt', tools: fnTools, messages: deepToolMessages, reasoning_effort: 'high' }, 'chat', '/tmp'), AbortSignal.timeout(1000));
    expect(sentFree[0]?.reasoning_effort).toBe('low');
  } finally {
    await free.close();
  }

  const { DeclarativeApi } = await import('./declarative-api.js');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { declarativeDataSharingPolicy, recordDataSharingConsent } = await import('./data-sharing.js');
  const { writeDeclarativeProviderGrant } = await import('./provider-grant.js');
  const { historicalRegistry } = await import('./fixtures/declarative-transport.js');
  const registry = historicalRegistry();
  const tempDir = await mkdtemp(join(tmpdir(), 'grunt-reasoning-decl-'));
  try {
    const adapter = registry.adapters.find(item => item.id === 'exaone')!;
    const reasoningAdapter = {
      ...adapter,
      id: 'reasoning-decl',
      declarative: {
        ...(adapter as { declarative: Record<string, unknown> }).declarative,
        reasoning: { param: 'reasoning_effort' as const }
      }
    };
    await recordDataSharingConsent(tempDir, ['reasoning-decl'], [declarativeDataSharingPolicy(reasoningAdapter as never)]);
    await writeDeclarativeProviderGrant('reasoning-decl', { base_url: 'https://api.exaone.ai', token: 'tok' }, tempDir);
    const sentDecl: Record<string, unknown>[] = [];
    const decl = new DeclarativeApi('reasoning-decl', {
      directory: tempDir,
      registry: () => ({ ...registry, adapters: [reasoningAdapter as typeof adapter] }),
      fetcher: async (input, init) => {
        const url = String(input);
        if (url.endsWith('/models')) return Response.json({ data: [{ id: 'k-exaone', pricing: { prompt: '0', completion: '0' }, context_length: 131072 }] });
        sentDecl.push(JSON.parse(String(init?.body)));
        return new Response(`data: ${JSON.stringify({ model: 'k-exaone', choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 2 } })}\n\ndata: [DONE]\n\n`, {
          headers: { 'Content-Type': 'text/event-stream' }
        });
      }
    });
    try {
      await decl.complete(decode({ model: 'grunt', tools: fnTools, messages: deepToolMessages, reasoning_effort: 'high' }, 'chat', '/tmp'), AbortSignal.timeout(1000));
      expect(sentDecl[0]?.reasoning_effort).toBe('low');
    } finally {
      await decl.close();
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});
