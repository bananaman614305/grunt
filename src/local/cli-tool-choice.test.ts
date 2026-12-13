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

it('captures split-chunk SSE usage, injects stream_options.include_usage, and ignores malformed SSE chunks', async () => {
  const seenUsage: unknown[] = [];
  const sseBody = [
    'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n',
    'data: {"not-json\n\n',
    'data: {"choices":[],"usage":{"prompt_tokens":420,"completion_tokens":37,"prompt_tokens_details":{"cached_tokens":120},"completion_tokens_details":{"reasoning_tokens":11}}}\n\n',
    'data: [DONE]\n\n'
  ].join('');
  // Slice across chunk boundaries inside the usage JSON line to exercise line buffering.
  const parts = [
    sseBody.slice(0, 72),
    sseBody.slice(72, 115),
    sseBody.slice(115, 160),
    sseBody.slice(160)
  ];
  const encoder = new TextEncoder();
  const fetcher = vi.fn<typeof fetch>(async () => new Response(new ReadableStream({
    start(controller) {
      for (const part of parts) controller.enqueue(encoder.encode(part));
      controller.close();
    }
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } }));

  await withCliToolChoice({
    upstreamBase: 'https://provider.example/v1',
    label: 'Fixture',
    model: request.model,
    toolNames: [],
    expectedTool: () => undefined,
    wireName: name => name,
    onUsage: usage => seenUsage.push(usage)
  }, AbortSignal.timeout(5000), async base => {
    const response = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      body: JSON.stringify({ model: request.model, messages: request.messages, stream: true })
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(sseBody);
  }, fetcher);

  expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).toMatchObject({
    stream: true,
    stream_options: { include_usage: true }
  });
  expect(seenUsage).toEqual([
    { inputTokens: 420, outputTokens: 37, cachedInputTokens: 120, reasoningTokens: 11 }
  ]);
});

it('captures non-streaming JSON usage and falls back once on HTTP 400 when injected stream_options is rejected', async () => {
  const seenUsage: unknown[] = [];
  let streamAttempts = 0;
  const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.stream === true) {
      streamAttempts++;
      if (body.stream_options?.include_usage === true) {
        return Response.json({ error: { message: 'Unknown field: stream_options' } }, { status: 400 });
      }
      return new Response('data: {"choices":[],"usage":{"prompt_tokens":80,"completion_tokens":15}}\n\ndata: [DONE]\n\n', {
        status: 200, headers: { 'content-type': 'text/event-stream' }
      });
    }
    return Response.json({
      choices: [{ message: { role: 'assistant', content: 'ok' } }],
      usage: { prompt_tokens: 95, completion_tokens: 12, cached_tokens: 20 }
    });
  });

  await withCliToolChoice({
    upstreamBase: 'https://provider.example/v1',
    label: 'Fixture',
    model: request.model,
    toolNames: [],
    expectedTool: () => undefined,
    wireName: name => name,
    onUsage: usage => seenUsage.push(usage)
  }, AbortSignal.timeout(5000), async base => {
    const jsonResp = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      body: JSON.stringify({ model: request.model, messages: request.messages, stream: false })
    });
    expect(jsonResp.status).toBe(200);
    await jsonResp.json();

    const streamResp = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      body: JSON.stringify({ model: request.model, messages: request.messages, stream: true })
    });
    expect(streamResp.status).toBe(200);
    await streamResp.text();

    // Respect explicit stream_options.include_usage: false without overriding or retrying.
    const optOutResp = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      body: JSON.stringify({ model: request.model, messages: request.messages, stream: true, stream_options: { include_usage: false } })
    });
    expect(optOutResp.status).toBe(200);
    await optOutResp.text();
  }, fetcher);

  expect(streamAttempts).toBe(3);
  expect(JSON.parse(String(fetcher.mock.calls[1]?.[1]?.body))).toMatchObject({ stream: true, stream_options: { include_usage: true } });
  expect(JSON.parse(String(fetcher.mock.calls[2]?.[1]?.body))).not.toHaveProperty('stream_options');
  expect(JSON.parse(String(fetcher.mock.calls[3]?.[1]?.body))).toMatchObject({ stream_options: { include_usage: false } });
  expect(seenUsage).toEqual([
    { inputTokens: 95, outputTokens: 12, cachedInputTokens: 20 },
    { inputTokens: 80, outputTokens: 15 },
    { inputTokens: 80, outputTokens: 15 }
  ]);
});
