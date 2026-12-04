import { expect, it } from 'vitest';
import { qualifyToolRoute } from '../../scripts/qualify-tool-route.mjs';

interface ProbeRequest {
  messages: { role: string; content: string }[];
  tools: { function: { name: string } }[];
  tool_choice: 'auto' | 'required' | { function: { name: string } };
}

interface FixtureOptions {
  auto: 'text' | 'read_file' | 'delete_repo' | 'bad-args';
  required: 'call' | 'text';
  named: 'chosen' | 'other';
  repair: 'scripted' | 'read-only';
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
          return call(options.auto, args);
        }
        if (choice === 'required') return options.required === 'call' ? call('read_snapshot', args) : reply({ content: 'READY' });
        return call(options.named === 'chosen' ? choice.function.name : 'read_file', args);
      }
      const path = 'src/count.ts';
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
  { auto: 'delete_repo', failure: 'Tool call names a function that was not supplied' },
  { auto: 'bad-args', failure: 'Tool arguments do not match the JSON schema' }
] as const)('fails a malformed tool call ($auto)', async ({ auto, failure }) => {
  const { fetcher } = fixture({ ...honest, auto });
  const result = await qualifyToolRoute({ baseUrl: 'https://fixture.example/v1', model: 'fixture', fetcher });
  expect(result.qualified).toBe(false);
  expect(result.turns[0]).toMatchObject({ toolChoice: 'auto', passed: false, failure });
});
