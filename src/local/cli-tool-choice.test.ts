import { expect, it, vi } from 'vitest';
import { cliConversation, withCliToolChoice } from './cli-tool-choice.js';
import type { ModelRequest } from './source-contract.js';

const request: ModelRequest = {
  model: 'fixture',
  cwd: '/tmp',
  stream: false,
  tools: [],
  messages: [{ role: 'user', content: 'Read the fixture.\r\nThe literal sample is \x1b[31mred\x1b[0m.' }]
};

it.each([false, true])('restores verbatim user text and any prior tool results before inference (history: %s)', async toolHistory => {
  const continuation: ModelRequest = toolHistory ? {
    ...request,
    messages: [
      { role: 'system', content: 'Client system text is handled separately.' },
      ...request.messages,
      { role: 'assistant', content: '', tool_calls: [
        { id: 'other-route-id', type: 'function', function: { name: 'read_file', arguments: '{"path":"test.txt"}' } }
      ] },
      { role: 'tool', content: 'File content\r\nAnother line\x00', tool_call_id: 'other-route-id' }
    ]
  } : request;
  const conversation = cliConversation(continuation, String(request.messages[0]!.content), true)!;
  const system = { role: 'system', content: 'Current working directory: /sandbox/work' };
  const next = { role: 'assistant', content: 'Subsequent message from the CLI.' };
  const messages = [system, { role: 'user', content: conversation.marker }, next];
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({ choices: [] }));

  await withCliToolChoice({
    upstreamBase: 'https://provider.example/v1',
    label: 'Fixture',
    model: request.model,
    toolNames: [],
    expectedTool: () => undefined,
    wireName: name => name,
    workingDirectory: { sandbox: '/sandbox/work', request: request.cwd },
    conversation
  }, AbortSignal.timeout(5000), async base => {
    const response = await fetch(`${base}/chat/completions`, { method: 'POST', body: JSON.stringify({ model: request.model, messages }) });
    expect(response.status).toBe(200);
  }, fetcher);

  const body = JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body));
  expect(body.messages).toEqual([
    { ...system, content: 'Current working directory: /tmp' },
    ...request.messages,
    ...(toolHistory ? [
      { role: 'assistant', content: '', tool_calls: [
        { id: 'g00000001', type: 'function', function: { name: 'read_file', arguments: '{"path":"test.txt"}' } }
      ] },
      { role: 'tool', content: 'File content\r\nAnother line\x00', tool_call_id: 'g00000001' }
    ] : []),
    next
  ]);
});
