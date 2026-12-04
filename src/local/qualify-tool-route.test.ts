import { expect, it } from 'vitest';
import { qualifyToolRoute } from '../../scripts/qualify-tool-route.mjs';

interface ProbeRequest {
  messages: { role: string; content: string }[];
  tools: { function: { name: string } }[];
  tool_choice: 'auto' | 'required' | { function: { name: string } };
}

function reply(delta: Record<string, unknown>, finishReason = 'stop') {
  const event = (data: object) => `data: ${JSON.stringify(data)}\n\n`;
  return new Response(event({ choices: [{ index: 0, delta }] })
    + event({ choices: [{ index: 0, delta: {}, finish_reason: finishReason }] })
    + 'data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
}

function fixture(options: { required: boolean; named: boolean }) {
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
        if (choice === 'required' && options.required) return call('read_file', args);
        if (typeof choice === 'object' && options.named) return call(choice.function.name, args);
        if (typeof choice === 'object' && options.required) return call('read_file', args);
        return reply({ content: 'READY' });
      }
      const path = 'src/count.ts';
      if (!results.length) return call('read_file', { path, start_line: 1, end_line: 3 });
      if (results.length === 1) {
        return call('apply_edit', { path, replacement: { old_text: 'items.length + 1', new_text: 'items.length' } });
      }
      if (results.length === 2) return call('run_tests', { paths: [results[0]!.match(/tests\/[^ ]+?\.test\.ts/)![0]], bail: false });
      return reply({ content: results.at(-1)!.match(/RUN-[a-f0-9]+/)![0] });
    }
  };
}

it.each([
  { required: false, named: false },
  { required: false, named: true },
  { required: true, named: false },
  { required: true, named: true }
])('qualifies only an endpoint that honors both tool-choice modes (%o)', async options => {
  const { fetcher, requests } = fixture(options);
  const result = await qualifyToolRoute({ baseUrl: 'https://fixture.example/v1', model: 'fixture', fetcher });
  expect(result.qualified).toBe(options.required && options.named);
  const controls = requests.filter(body => body.tools.some(tool => tool.function.name === 'read_snapshot'));
  expect(controls.map(body => body.tool_choice)).toEqual([
    'auto', 'required', { type: 'function', function: { name: 'read_file' } }, { type: 'function', function: { name: 'read_snapshot' } }
  ]);
  const controlPayloads = controls.map(({ tool_choice: _choice, ...payload }) => payload);
  expect(controlPayloads.every(payload => JSON.stringify(payload) === JSON.stringify(controlPayloads[0]))).toBe(true);
  expect(result.turns.filter(turn => turn.scenario === 'repair-then-verify').map(turn => turn.passed)).toEqual([true, true, true, true]);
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
