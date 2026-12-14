import { expect, it } from 'vitest';
import { decode, encode, events } from './api.js';
import { wireCodec } from './api-codecs.js';

const call = { id: 'lookup', type: 'function', function: { name: 'read', arguments: '{ "x": 1 }' } } as const;
const question = { role: 'user', content: 'inspect this' };
const followup = { role: 'user', content: 'continue' };
const fixtures = [
  { api: 'chat', body: { messages: [question, { role: 'assistant', tool_calls: [call] }, { role: 'tool', tool_call_id: call.id, content: 'ok' }, followup] } },
  { api: 'messages', body: { messages: [question, { role: 'assistant', content: [{ type: 'tool_use', id: call.id, name: 'read', input: { x: 1 } }] },
    { role: 'user', content: [{ type: 'text', text: 'continue' }, { type: 'tool_result', tool_use_id: call.id, content: 'ok' }] }] } },
  { api: 'responses', body: { input: [question, { type: 'function_call', call_id: call.id, namespace: 'fs', ...call.function },
    { type: 'custom_tool_call', call_id: 'patch', name: 'edit', input: 'diff' }, followup,
    { type: 'function_call_output', call_id: call.id, output: 'ok' }, { type: 'custom_tool_call_output', call_id: 'patch', output: 'done' }],
    tools: [{ type: 'namespace', name: 'fs', tools: [{ type: 'function', name: 'read' }] }] } }
] as const;

it.each(fixtures)('frames buffered and live $api tool history and cutoff replies consistently', ({ api, body }) => {
  const codec = wireCodec(api);
  const request = codec.decodeBody(body, body);
  expect(request.userMessages).toEqual(['inspect this', 'continue']);
  expect(request.messages.map(m => m.role)).toEqual(['user', 'assistant', 'tool', ...(api === 'responses' ? ['tool'] : []), 'user']);
  const calls = request.messages[1]!.tool_calls!;
  expect(calls[0]?.id).toBe(call.id);
  for (const usage of [{}, { inputTokens: 8, outputTokens: 2 }]) {
    const completion = { text: 'partial', reasoning: 'plan', calls, finishReason: 'length' as const, ...usage };
    const live = codec.openLiveStream('grunt', request.responseNamespaces, true);
    const frames = [...live.start, ...live.delta('reasoning', 'plan'), ...live.delta('text', 'partial'), ...live.finish(completion)];
    const { value } = codec.encode(completion, 'grunt', request.responseNamespaces);
    const buffered = codec.events(value, { includeUsage: true });
    const normalize = (data: string) => data === '[DONE]' ? data : JSON.parse(data.replace(/[a-f0-9]{8}-[a-f0-9-]{27}/g, 'ID'), (key, v) => ['created', 'created_at'].includes(key) ? 0 : v);
    const actual = frames.map(frame => normalize(frame.data));
    const expected = buffered.map(frame => normalize(frame.data));
    if (api === 'messages') {
      expect(expected[0].message.usage.input_tokens).toBe(usage.inputTokens ?? 0);
      expected[0].message.usage.input_tokens = 0;
      expect(actual.at(-2).delta.stop_reason).toBe('max_tokens');
    } else if (api === 'responses') {
      expect(actual.map(frame => frame.sequence_number)).toEqual(actual.map((_, i) => i));
      expect(actual.at(-1)).toMatchObject({ type: 'response.incomplete', response: { id: 'resp_ID', output: [
        { type: 'message' }, { id: 'fc_lookup', namespace: 'fs', name: 'read', arguments: call.function.arguments }, { id: 'ctc_patch', input: 'diff' }
      ] } });
    } else {
      expect(actual.at(-3).choices[0].finish_reason).toBe('length');
      expect(actual.at(-2).usage).toEqual(usage.inputTokens ? { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 } : null);
      expect(actual.at(-1)).toBe('[DONE]');
    }
    expect(frames.map(frame => frame.event)).toEqual(buffered.map(frame => frame.event));
    expect(actual).toEqual(expected);
  }
});

it('falls back to unnumbered Responses events for an unknown protocol', () => {
  const value = encode({ text: 'hello' }, 'grunt', 'responses');
  const frames = events(value, 'other');
  expect(frames.map(frame => frame.event)).toEqual(events(value, 'responses').map(frame => frame.event));
  expect(frames.at(-1)?.event).toBe('response.completed');
  for (const frame of frames) expect(JSON.parse(frame.data)).not.toHaveProperty('sequence_number');
});

it('keeps inherited reasoning settings when rewriting image content', () => {
  const body = Object.assign(Object.create({ reasoning_effort: 'high' }), {
    messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.test/photo' } }] }]
  });
  expect(decode(body, 'chat', undefined, { omitImages: true }).reasoningEffort).toBe('high');
});

it('rejects a relative working directory before converting the model to a string', () => {
  const body = { cwd: 'relative', model: { toString: null }, messages: [question] };
  expect(() => decode(body, 'chat')).toThrow('Working directory must be an absolute path');
});
