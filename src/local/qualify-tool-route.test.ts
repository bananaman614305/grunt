import { expect, it, vi } from 'vitest';
import { qualifyToolRoute } from '../../scripts/qualify-tool-route.mjs';

interface ProbeRequest {
  messages: { role: string; content: string }[];
  tools: { function: { name: string } }[];
  tool_choice: 'auto' | 'required' | { function: { name: string } };
}

interface FixtureOptions {
  auto: 'text' | 'read_file' | 'delete_repo' | 'bad-args' | 'numeric-id';
  required: 'call' | 'text';
  named: 'chosen' | 'other';
  repair: 'scripted' | 'read-only' | 'text' | 'final-call';
}

function reply(delta: Record<string, unknown>, finishReason = 'stop') {
  const event = (data: object) => `data: ${JSON.stringify(data)}\n\n`;
  return new Response(event({ choices: [{ index: 0, delta }] })
    + event({ choices: [{ index: 0, delta: {}, finish_reason: finishReason }] })
    + 'data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
}

function fixture(options: FixtureOptions) {
  const requests: ProbeRequest[] = [];
  const call = (name: string, args: Record<string, unknown>) => reply({
    tool_calls: [{ index: 0, id: `call-${requests.length}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }]
  }, 'tool_calls');
  return {
    requests,
    fetcher: async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as ProbeRequest;
      requests.push(body);
      const results = body.messages.filter(message => message.role === 'tool').map(message => message.content);
      const choice = body.tool_choice;
      if (body.tools.some(tool => tool.function.name === 'read_snapshot')) {
        const args = { path: 'src/status.ts', start_line: 1, end_line: 2 };
        if (choice === 'auto') {
          if (options.auto === 'text') return reply({ content: 'READY' });
          if (options.auto === 'bad-args') return call('read_file', { ...args, start_line: 0 });
          if (options.auto === 'numeric-id') {
            return reply({ tool_calls: [{ index: 0, id: 7, type: 'function', function: { name: 'read_file', arguments: JSON.stringify(args) } }] }, 'tool_calls');
          }
          return call(options.auto, args);
        }
        if (choice === 'required') return options.required === 'call' ? call('read_snapshot', args) : reply({ content: 'READY' });
        return call(options.named === 'chosen' ? choice.function.name : 'read_file', args);
      }
      const path = 'src/count.ts';
      if (options.repair === 'text') return reply({ content: 'Done.' });
      if (options.repair === 'final-call' && results.length === 3) return call('read_file', { path, start_line: 1, end_line: 3 });
      if (options.repair === 'read-only' && results.length < 3) return call('read_file', { path, start_line: 1, end_line: 3 });
      if (!results.length) return call('read_file', { path, start_line: 1, end_line: 3 });
      if (results.length === 1) {
        return call('apply_edit', { path, replacement: { old_text: 'items.length + 1', new_text: 'items.length' } });
      }
      if (results.length === 2) return call('run_tests', { paths: [results[0]!.match(/tests\/[^ ]+?\.test\.ts/)![0]], bail: false });
      return reply({ content: `Fixed. ${results.at(-1)!.match(/RUN-[a-f0-9]+/)![0]}` });
    }
  };
}

const honest: FixtureOptions = { auto: 'text', required: 'call', named: 'chosen', repair: 'scripted' };

it.each([
  { case: 'scripted choices', options: honest },
  // Reproduction obedience-fail: `auto` returned a valid read_file call instead of plain text.
  { case: 'auto returns a valid tool call', options: { ...honest, auto: 'read_file' } },
  { case: 'required returns text and named picks another tool', options: { ...honest, required: 'text', named: 'other' } },
  { case: 'repair picks different tools', options: { ...honest, repair: 'read-only' } }
] as const)('qualifies any well-formed answer regardless of tool choice: $case', async ({ options }) => {
  const { fetcher, requests } = fixture(options);
  const result = await qualifyToolRoute({ baseUrl: 'https://fixture.example/v1', model: 'fixture', fetcher });
  expect(result.turns.filter(turn => !turn.passed)).toEqual([]);
  expect(result.qualified).toBe(true);
  const controls = requests.filter(body => body.tools.some(tool => tool.function.name === 'read_snapshot'));
  expect(controls.map(body => body.tool_choice)).toEqual([
    'auto', 'required', { type: 'function', function: { name: 'read_file' } }, { type: 'function', function: { name: 'read_snapshot' } }
  ]);
  const controlPayloads = controls.map(({ tool_choice: _choice, ...payload }) => payload);
  expect(controlPayloads.every(payload => JSON.stringify(payload) === JSON.stringify(controlPayloads[0]))).toBe(true);
});

it.each([
  { options: { ...honest, auto: 'delete_repo' }, scenario: 'tool-choice', failure: 'Tool call names a function that was not supplied' },
  { options: { ...honest, auto: 'bad-args' }, scenario: 'tool-choice', failure: 'Tool arguments do not match the JSON schema' },
  { options: { ...honest, auto: 'numeric-id' }, scenario: 'tool-choice', failure: 'Tool call ID is not a string' },
  { options: { ...honest, repair: 'text' }, scenario: 'repair-then-verify', failure: 'The verification result was never delivered because no tool call reached that step' },
  { options: { ...honest, repair: 'final-call' }, scenario: 'repair-then-verify', failure: 'Final answer did not report the result from the tool' }
] as const)('fails a malformed answer or an unverified repair: $failure', async ({ options, scenario, failure }) => {
  const { fetcher } = fixture(options);
  const result = await qualifyToolRoute({ baseUrl: 'https://fixture.example/v1', model: 'fixture', fetcher });
  expect(result.qualified).toBe(false);
  expect(result.turns.filter(turn => !turn.passed)).toEqual([expect.objectContaining({ scenario, failure })]);
});

it.each([
  // Grunt's tool pipe sends nothing until the whole upstream reply is in, so grunt routes are timed on the whole reply.
  { mode: 'grunt', replyMs: 15_000, qualified: true, failure: undefined },
  { mode: 'grunt', replyMs: 31_000, qualified: false, failure: 'Whole reply took 30 seconds or more' },
  { mode: 'beatapi', replyMs: 41_460, qualified: true, failure: undefined },
  { mode: 'beatapi', replyMs: 60_000, qualified: false, failure: 'Whole reply took 60 seconds or more' },
  { mode: 'api', replyMs: 15_000, qualified: false, failure: 'First token took 10 seconds or more' }
] as const)('times $mode routes that answer in $replyMs ms', async ({ mode, replyMs, qualified, failure }) => {
  let clock = 0;
  const now = vi.spyOn(performance, 'now').mockImplementation(() => clock);
  try {
    const { fetcher: answer } = fixture(honest);
    const fetcher = async (url: string, init: RequestInit) => {
      const response = await answer(url, init);
      clock += replyMs;
      if (mode === 'api') return response;
      const headers = new Headers(response.headers);
      headers.set('x-grunt-source', mode === 'beatapi' ? 'beatapi' : 'hermes');
      headers.set('x-grunt-adapter-sha256', 'a'.repeat(64));
      return new Response(response.body, { headers });
    };
    const target = mode === 'api' ? { model: 'fixture' } : { source: mode === 'beatapi' ? 'beatapi' : 'hermes' };
    const result = await qualifyToolRoute({ baseUrl: 'https://fixture.example/v1', ...target, fetcher });
    expect(result.qualified).toBe(qualified);
    expect(result.turns[0]).toEqual(expect.objectContaining({ elapsedMs: replyMs, passed: qualified }));
    expect(result.turns[0]!.failure).toBe(failure);
  } finally {
    now.mockRestore();
  }
});

it('records Grunt\'s own error code and a body excerpt so a Grunt-made failure differs from a provider failure', async () => {
  const body = { error: { type: 'pool_exhausted', code: 'globally_exhausted', message: 'Grunt pool globally exhausted: no eligible adapter' } };
  const fetcher = async () => Response.json(body, { status: 429, headers: { 'Retry-After': '60', 'X-Grunt-Pool-State': 'globally_exhausted' } });
  const report = await qualifyToolRoute({ baseUrl: 'http://127.0.0.1:8788/v1', source: 'tokenharbor', fetcher });
  expect(report.qualified).toBe(false);
  expect(report.turns[0]).toMatchObject({
    passed: false, httpStatus: 429, errorCode: 'globally_exhausted', errorType: 'pool_exhausted',
    retryAfter: '60', poolState: 'globally_exhausted', failure: 'HTTP 429 globally_exhausted'
  });
  expect(report.turns[0]!.bodyExcerpt).toContain('Grunt pool globally exhausted');
});

it('records a provider error identifier from an HTTP 200 stream', async () => {
  const frame = { error: { type: 'model_unavailable', message: 'Sensitive upstream details' } };
  const fetcher = async () => new Response(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`, {
    headers: { 'Content-Type': 'text/event-stream' }
  });
  const report = await qualifyToolRoute({ baseUrl: 'https://fixture.example/v1', model: 'fixture', fetcher });
  expect(report.qualified).toBe(false);
  expect(report.turns[0]).toMatchObject({
    passed: false, httpStatus: 200, errorType: 'model_unavailable', failure: 'Provider returned a stream error'
  });
  expect(JSON.stringify(report)).not.toContain(frame.error.message);
});
