import { expect, it, vi } from 'vitest';
import { cliConversation, withCliToolChoice } from './cli-tool-choice.js';
import { restoreHermesWorkingDirectory } from './declarative-app-hermes.js';
import { PromptPolicyRefusal } from './provider-error.js';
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
    rewriteMessages: restoreHermesWorkingDirectory('/sandbox/work', request.cwd),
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

it('expands conversation markers inside structured text-part arrays on /chat/completions', async () => {
  const multiTurn: ModelRequest = {
    ...request,
    messages: [
      { role: 'user', content: 'first prompt' },
      { role: 'assistant', content: 'first reply' },
      { role: 'user', content: 'sure' }
    ]
  };
  const conversation = cliConversation(multiTurn, 'sure')!;
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({ choices: [] }));

  await withCliToolChoice({
    upstreamBase: 'https://provider.example/v1',
    label: 'Fixture',
    model: request.model,
    toolNames: [],
    expectedTool: () => undefined,
    wireName: name => name,
    conversation
  }, AbortSignal.timeout(5000), async base => {
    const response = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      body: JSON.stringify({
        model: request.model,
        messages: [
          { role: 'system', content: 'sys' },
          { role: 'user', content: [{ type: 'text', text: conversation.marker }] }
        ]
      })
    });
    expect(response.status).toBe(200);
  }, fetcher);

  const body = JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body));
  expect(body.messages).toEqual([
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'first prompt' },
    { role: 'assistant', content: 'first reply' },
    { role: 'user', content: 'sure' }
  ]);
});

it('Reproduction cli-history-user-turn-1: replays multi-turn history ending in a user message while keeping single-turn fast path', async () => {
  const resumeText = 'Providers are back. Continue where you left off.';
  const multiTurn: ModelRequest = {
    ...request,
    messages: [
      { role: 'system', content: 'Client system text is handled separately.' },
      { role: 'user', content: '# AGENTS.md instructions for /tmp\n<INSTRUCTIONS>\nKeep edits minimal.\n</INSTRUCTIONS>' },
      { role: 'user', content: 'Inspect test.txt and notes.txt' },
      { role: 'assistant', content: '', tool_calls: [
        { id: 'call_alpha_long_id', type: 'function', function: { name: 'read_file', arguments: '{"path":"test.txt"}' } }
      ] },
      { role: 'assistant', content: '', tool_calls: [
        { id: 'call_beta_long_id', type: 'function', function: { name: 'read_file', arguments: '{"path":"notes.txt"}' } }
      ] },
      { role: 'tool', content: 'alpha body', tool_call_id: 'call_alpha_long_id' },
      { role: 'tool', content: 'beta body', tool_call_id: 'call_beta_long_id' },
      { role: 'user', content: `<environment_context>\ncwd: /tmp\n</environment_context>\n${resumeText}` }
    ]
  };

  const conversation = cliConversation(multiTurn, resumeText);
  expect(conversation).toBeDefined();

  const system = { role: 'system', content: 'Native CLI system prompt' };
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({ choices: [] }));
  await withCliToolChoice({
    upstreamBase: 'https://provider.example/v1',
    label: 'Fixture',
    model: request.model,
    toolNames: [],
    expectedTool: () => undefined,
    wireName: name => name,
    conversation
  }, AbortSignal.timeout(5000), async base => {
    const response = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      body: JSON.stringify({ model: request.model, messages: [system, { role: 'user', content: conversation!.marker }] })
    });
    expect(response.status).toBe(200);
  }, fetcher);

  const body = JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body));
  expect(body.messages).toEqual([
    system,
    { role: 'user', content: 'Inspect test.txt and notes.txt' },
    { role: 'assistant', content: '', tool_calls: [
      { id: 'g00000001', type: 'function', function: { name: 'read_file', arguments: '{"path":"test.txt"}' } },
      { id: 'g00000002', type: 'function', function: { name: 'read_file', arguments: '{"path":"notes.txt"}' } }
    ] },
    { role: 'tool', content: 'alpha body', tool_call_id: 'g00000001' },
    { role: 'tool', content: 'beta body', tool_call_id: 'g00000002' },
    { role: 'user', content: resumeText }
  ]);

  // Single-turn requests (even with system or stripped harness envelopes) keep the direct fast path.
  const singleTurn: ModelRequest = {
    ...request,
    messages: [
      { role: 'system', content: 'System prompt' },
      { role: 'user', content: '# AGENTS.md instructions for /tmp\n<INSTRUCTIONS>\nRules.\n</INSTRUCTIONS>' },
      { role: 'user', content: '<environment_context>\ncwd: /tmp\n</environment_context>' },
      { role: 'user', content: 'Plain single-turn question' }
    ]
  };
  expect(cliConversation(singleTurn, 'Plain single-turn question')).toBeUndefined();
  expect(cliConversation(singleTurn, 'Plain single-turn question', true)).toEqual({
    marker: expect.any(String),
    messages: [{ role: 'user', content: 'Plain single-turn question' }]
  });

  // Envelope-only history falls back safely instead of producing an empty message list.
  const envelopeOnly: ModelRequest = {
    ...request,
    messages: [
      { role: 'user', content: '# AGENTS.md instructions for /tmp\n<INSTRUCTIONS>\nRules.\n</INSTRUCTIONS>' },
      { role: 'user', content: '<environment_context>\ncwd: /tmp\n</environment_context>' }
    ]
  };
  expect(cliConversation(envelopeOnly, 'fallback prompt')).toBeUndefined();
  expect(cliConversation(envelopeOnly, 'fallback prompt', true)).toEqual({
    marker: expect.any(String),
    messages: [{ role: 'user', content: 'fallback prompt' }]
  });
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

it('retries oversized HTTP 400 stream_options rejections without stalling and never retries unrelated or policy 400s', async () => {
  const seenUsage: unknown[] = [];
  let mode: 'oversized-so' | 'unrelated' | 'policy' = 'oversized-so';
  const calls: Record<string, unknown>[] = [];
  const encoder = new TextEncoder();
  const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    calls.push(body);
    if (mode === 'oversized-so' && body.stream_options?.include_usage === true) {
      // >128 KiB streaming 400 rejecting stream_options must not stall on a cloned stream.
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('{"error":{"message":"Unknown parameter: stream_options","pad":"'));
          for (let i = 0; i < 16; i++) controller.enqueue(encoder.encode('x'.repeat(16384)));
          controller.enqueue(encoder.encode('"}}'));
          controller.close();
        }
      }), { status: 400, headers: { 'content-type': 'application/json' } });
    }
    if (mode === 'unrelated') {
      return Response.json({ error: { message: 'Invalid temperature value' } }, { status: 400 });
    }
    if (mode === 'policy') {
      return Response.json({ error: { type: 'content_policy', message: 'Prompt refused by content policy' } }, { status: 400 });
    }
    return new Response('data: {"choices":[],"usage":{"prompt_tokens":60,"completion_tokens":10}}\n\ndata: [DONE]\n\n', {
      status: 200, headers: { 'content-type': 'text/event-stream' }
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
    const retried = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      body: JSON.stringify({ model: request.model, messages: request.messages, stream: true })
    });
    expect(retried.status).toBe(200);
    await retried.text();

    mode = 'unrelated';
    const unrelated = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      body: JSON.stringify({ model: request.model, messages: request.messages, stream: true })
    });
    expect(unrelated.status).toBe(400);
    expect(await unrelated.json()).toEqual({ error: { message: 'Invalid temperature value' } });
  }, fetcher);

  expect(calls).toHaveLength(3);
  expect(calls[0]).toMatchObject({ stream_options: { include_usage: true } });
  expect(calls[1]).not.toHaveProperty('stream_options');
  expect(calls[2]).toMatchObject({ stream_options: { include_usage: true } });
  expect(seenUsage).toEqual([{ inputTokens: 60, outputTokens: 10 }]);

  mode = 'policy';
  calls.length = 0;
  await expect(withCliToolChoice({
    upstreamBase: 'https://provider.example/v1',
    label: 'Fixture',
    model: request.model,
    toolNames: [],
    expectedTool: () => undefined,
    wireName: name => name
  }, AbortSignal.timeout(5000), async base => {
    const refused = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      body: JSON.stringify({ model: request.model, messages: request.messages, stream: true })
    });
    expect(refused.status).toBe(400);
    await refused.text();
  }, fetcher)).rejects.toMatchObject({ code: 'refused' });
  expect(calls).toHaveLength(1);
});

it('captures top-level usage incrementally from JSON responses larger than 2 MiB', async () => {
  const seenUsage: unknown[] = [];
  const bigContent = 'prefix "usage":{"prompt_tokens":999999,"completion_tokens":999999} ' + 'a'.repeat(2_300_000);
  const fullJson = JSON.stringify({
    id: 'chatcmpl-big',
    choices: [{ index: 0, message: { role: 'assistant', content: bigContent } }],
    usage: {
      prompt_tokens: 1500,
      completion_tokens: 720,
      prompt_tokens_details: { cached_tokens: 300 },
      completion_tokens_details: { reasoning_tokens: 90 }
    }
  });
  const encoder = new TextEncoder();
  const fetcher = vi.fn<typeof fetch>(async () => new Response(new ReadableStream({
    start(controller) {
      for (let i = 0; i < fullJson.length; i += 65537) {
        controller.enqueue(encoder.encode(fullJson.slice(i, i + 65537)));
      }
      controller.close();
    }
  }), { status: 200, headers: { 'content-type': 'application/json' } }));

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
      body: JSON.stringify({ model: request.model, messages: request.messages, stream: false })
    });
    expect(response.status).toBe(200);
    const body = await response.json() as { choices: { message: { content: string } }[] };
    expect(body.choices[0]?.message.content.length).toBe(bigContent.length);
  }, fetcher);

  expect(seenUsage).toEqual([
    { inputTokens: 1500, outputTokens: 720, cachedInputTokens: 300, reasoningTokens: 90 }
  ]);
});

it('does not retry a 400 error that merely echoes stream_options in the request payload, and captures nested response.usage from large JSON', async () => {
  const seenUsage: unknown[] = [];
  const calls: Record<string, unknown>[] = [];
  let mode: 'echo-400' | 'nested-json' = 'echo-400';
  const bigNested = JSON.stringify({
    response: {
      id: 'resp_nested',
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'x'.repeat(2_200_000) }] }],
      usage: { input_tokens: 321, output_tokens: 54 }
    }
  });
  const encoder = new TextEncoder();
  const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
    calls.push(JSON.parse(String(init?.body)));
    if (mode === 'echo-400') {
      return Response.json({
        error: { type: 'invalid_request_error', message: 'Maximum context length is 8192 tokens.' },
        request: { model: request.model, stream: true, stream_options: { include_usage: true } }
      }, { status: 400 });
    }
    return new Response(new ReadableStream({
      start(controller) {
        for (let i = 0; i < bigNested.length; i += 65537) {
          controller.enqueue(encoder.encode(bigNested.slice(i, i + 65537)));
        }
        controller.close();
      }
    }), { status: 200, headers: { 'content-type': 'application/json' } });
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
    const echoed = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      body: JSON.stringify({ model: request.model, messages: request.messages, stream: true })
    });
    expect(echoed.status).toBe(400);
    await echoed.json();

    mode = 'nested-json';
    const nested = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      body: JSON.stringify({ model: request.model, messages: request.messages, stream: false })
    });
    expect(nested.status).toBe(200);
    const parsed = await nested.json() as { response: { id: string } };
    expect(parsed.response.id).toBe('resp_nested');
  }, fetcher);

  expect(calls).toHaveLength(2);
  expect(seenUsage).toEqual([{ inputTokens: 321, outputTokens: 54 }]);
});

it('ignores echoed prompt text in truncated 400s, handles malformed validation arrays and structured policy refusals without retry, retries string-valued error rejections, and parses escaped SSE usage keys', async () => {
  const seenUsage: unknown[] = [];
  const calls: Record<string, unknown>[] = [];
  let mode: 'truncated-echo' | 'malformed-detail' | 'malformed-loc' | 'malformed-complete-context' | 'malformed-complete-json-ct' | 'bom-json' | 'policy-code' | 'policy-type' | 'policy-breach' | 'policy-object-blocked' | 'policy-doc-plain' | 'policy-doc-param' | 'content-policy-doc-plain' | 'content-policy-doc-param' | 'field-rejected-policy-plain' | 'field-rejected-policy-param' | 'string-error' = 'truncated-echo';
  const malformedCompleteContextBody = '{"error":{"message":"Maximum context length exceeded"},"echo":"Unknown field: stream_options"';
  const malformedCompleteJsonCtBody = 'malformed: context length exceeded (Unknown field: stream_options)';
  const bomJsonBody = '\uFEFF{"error":{"param":"stream_options","message":"Unknown field: stream_options"}}';
  const policyDocText = 'Unsupported stream_options. See the prompt policy documentation for supported settings.';
  const contentPolicyDocText = 'Unsupported stream_options. See the content policy documentation for supported settings.';
  const fieldRejectedPolicyText = 'Unsupported stream_options: see our content policy to see which fields are rejected.';
  const encoder = new TextEncoder();
  const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    calls.push(body);
    if (mode === 'truncated-echo') {
      // >128 KiB context-length 400 whose echoed prompt contains "Unknown field: stream_options".
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('{"error":{"type":"invalid_request_error","message":"Maximum context length exceeded"},"request":{"messages":[{"role":"user","content":"Unknown field: stream_options '));
          for (let i = 0; i < 10; i++) controller.enqueue(encoder.encode('p'.repeat(16384)));
          controller.enqueue(encoder.encode('"}]}}'));
          controller.close();
        }
      }), { status: 400, headers: { 'content-type': 'application/json' } });
    }
    if (mode === 'malformed-detail') {
      return new Response('{"detail":[}]}', { status: 400, headers: { 'content-type': 'application/json' } });
    }
    if (mode === 'malformed-loc') {
      return new Response('{"detail":[{"loc":[}]}]}', { status: 400, headers: { 'content-type': 'application/json' } });
    }
    if (mode === 'malformed-complete-context') {
      if (!body.stream_options) return Response.json({ choices: [{ message: { content: 'unexpected retry' } }] }, { status: 200 });
      return new Response(malformedCompleteContextBody, { status: 400, headers: { 'content-type': 'application/json' } });
    }
    if (mode === 'malformed-complete-json-ct') {
      if (!body.stream_options) return Response.json({ choices: [{ message: { content: 'unexpected retry' } }] }, { status: 200 });
      return new Response(malformedCompleteJsonCtBody, { status: 400, headers: { 'content-type': 'application/json' } });
    }
    if (mode === 'bom-json') {
      if (!body.stream_options) return Response.json({ choices: [{ message: { content: 'unexpected retry' } }] }, { status: 200 });
      return new Response(bomJsonBody, { status: 400, headers: { 'content-type': 'application/json' } });
    }
    if (mode === 'policy-code') {
      return Response.json({ error: { code: 'content_policy', message: 'Unknown field: stream_options' } }, { status: 400 });
    }
    if (mode === 'policy-type') {
      return Response.json({ error: { type: 'content_policy', message: 'stream_options is unsupported' } }, { status: 400 });
    }
    if (mode === 'policy-breach') {
      return Response.json({ error: { message: 'This request breaches our content policy (stream_options)' } }, { status: 400 });
    }
    if (mode === 'policy-object-blocked') {
      return Response.json({ error: { message: 'We blocked this request under our content policy (stream_options)' } }, { status: 400 });
    }
    if (mode === 'policy-doc-plain' && body.stream_options?.include_usage === true) {
      return new Response(policyDocText, { status: 400, headers: { 'content-type': 'text/plain' } });
    }
    if (mode === 'policy-doc-param' && body.stream_options?.include_usage === true) {
      return Response.json({ error: { param: 'stream_options', message: policyDocText } }, { status: 400 });
    }
    if (mode === 'content-policy-doc-plain' && body.stream_options?.include_usage === true) {
      return new Response(contentPolicyDocText, { status: 400, headers: { 'content-type': 'text/plain' } });
    }
    if (mode === 'content-policy-doc-param' && body.stream_options?.include_usage === true) {
      return Response.json({ error: { param: 'stream_options', message: contentPolicyDocText } }, { status: 400 });
    }
    if (mode === 'field-rejected-policy-plain' && body.stream_options?.include_usage === true) {
      return new Response(fieldRejectedPolicyText, { status: 400, headers: { 'content-type': 'text/plain' } });
    }
    if (mode === 'field-rejected-policy-param' && body.stream_options?.include_usage === true) {
      return Response.json({ error: { param: 'stream_options', message: fieldRejectedPolicyText } }, { status: 400 });
    }
    if (body.stream_options?.include_usage === true) {
      return Response.json({ error: 'Unknown field: stream_options' }, { status: 400 });
    }
    // Valid SSE JSON using a JSON unicode escape for "usage".
    return new Response('data: {"choices":[],"\\u0075sage":{"prompt_tokens":77,"completion_tokens":11}}\n\ndata: [DONE]\n\n', {
      status: 200, headers: { 'content-type': 'text/event-stream' }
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
    for (const nextMode of ['truncated-echo', 'malformed-detail', 'malformed-loc'] as const) {
      mode = nextMode;
      const res = await fetch(`${base}/chat/completions`, {
        method: 'POST',
        body: JSON.stringify({ model: request.model, messages: request.messages, stream: true })
      });
      expect(res.status).toBe(400);
      await res.text();
    }

    for (const [nextMode, expectedBody] of [
      ['malformed-complete-context', malformedCompleteContextBody],
      ['malformed-complete-json-ct', malformedCompleteJsonCtBody],
      ['bom-json', bomJsonBody]
    ] as const) {
      mode = nextMode;
      const before = calls.length;
      const res = await fetch(`${base}/chat/completions`, {
        method: 'POST',
        body: JSON.stringify({ model: request.model, messages: request.messages, stream: true })
      });
      expect(res.status).toBe(400);
      expect(Buffer.from(await res.arrayBuffer()).toString('utf8')).toBe(expectedBody);
      expect(calls.length - before).toBe(1);
    }

    for (const retryMode of ['string-error', 'policy-doc-plain', 'policy-doc-param', 'content-policy-doc-plain', 'content-policy-doc-param', 'field-rejected-policy-plain', 'field-rejected-policy-param'] as const) {
      mode = retryMode;
      const before = calls.length;
      const retried = await fetch(`${base}/chat/completions`, {
        method: 'POST',
        body: JSON.stringify({ model: request.model, messages: request.messages, stream: true })
      });
      expect(retried.status).toBe(200);
      await retried.text();
      expect(calls.length - before).toBe(2);
    }
  }, fetcher);

  expect(calls).toHaveLength(20);
  for (let idx = 0; idx < 7; idx++) expect(calls[idx]).toMatchObject({ stream_options: { include_usage: true } });
  expect(calls[7]).not.toHaveProperty('stream_options');
  expect(calls[8]).toMatchObject({ stream_options: { include_usage: true } });
  expect(calls[9]).not.toHaveProperty('stream_options');
  expect(calls[10]).toMatchObject({ stream_options: { include_usage: true } });
  expect(calls[11]).not.toHaveProperty('stream_options');
  expect(calls[12]).toMatchObject({ stream_options: { include_usage: true } });
  expect(calls[13]).not.toHaveProperty('stream_options');
  expect(calls[14]).toMatchObject({ stream_options: { include_usage: true } });
  expect(calls[15]).not.toHaveProperty('stream_options');
  expect(calls[16]).toMatchObject({ stream_options: { include_usage: true } });
  expect(calls[17]).not.toHaveProperty('stream_options');
  expect(calls[18]).toMatchObject({ stream_options: { include_usage: true } });
  expect(calls[19]).not.toHaveProperty('stream_options');
  expect(seenUsage).toEqual([
    { inputTokens: 77, outputTokens: 11 },
    { inputTokens: 77, outputTokens: 11 },
    { inputTokens: 77, outputTokens: 11 },
    { inputTokens: 77, outputTokens: 11 },
    { inputTokens: 77, outputTokens: 11 },
    { inputTokens: 77, outputTokens: 11 },
    { inputTokens: 77, outputTokens: 11 }
  ]);

  for (const policyMode of ['policy-code', 'policy-type', 'policy-breach', 'policy-object-blocked'] as const) {
    mode = policyMode;
    const before = calls.length;
    await expect(withCliToolChoice({
      upstreamBase: 'https://provider.example/v1',
      label: 'Fixture',
      model: request.model,
      toolNames: [],
      expectedTool: () => undefined,
      wireName: name => name
    }, AbortSignal.timeout(5000), async base => {
      const res = await fetch(`${base}/chat/completions`, {
        method: 'POST',
        body: JSON.stringify({ model: request.model, messages: request.messages, stream: true })
      });
      expect(res.status).toBe(400);
      await res.text();
    }, fetcher)).rejects.toBeInstanceOf(PromptPolicyRefusal);
    expect(calls.length - before).toBe(1);
  }
});
