import { afterEach, expect, it, vi } from 'vitest';
import { MAX_REASONING_ONLY_MS, readOpenAiStream } from './openai-stream.js';
import { withProviderLiveness } from './provider-liveness.js';
import { SourceError, canReplay, endingOf } from './source.js';

const MODEL = 'deepseek-v4.1-flash:free';
const sse = (chunks: unknown[], done = true) =>
  chunks.map(chunk => `data: ${JSON.stringify(chunk)}\r\n\r\n`).join('') + (done ? 'data: [DONE]\r\n\r\n' : '');
const frames = () => [
  { model: MODEL, choices: [{ index: 0, delta: { content: 'Hello' }, finish_reason: null }] },
  { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
  { choices: [], usage: { prompt_tokens: 200123, completion_tokens: 2 } }
];
const streamResponse = (body = sse(frames())) =>
  new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });

const billingNotice = '# Add credits to continue — ExampleProvider\n\n'
  + "Requests with this API key can't be completed right now: the account has no available credit balance or active plan.\n\n"
  + 'Free and pay-as-you-go models need a credit balance of at least $1';
const billingStream = () => streamResponse(sse([
  ...[billingNotice.slice(0, 9), billingNotice.slice(9, 80), billingNotice.slice(80)].map(content => ({
    model: MODEL, choices: [{ index: 0, delta: { content }, finish_reason: null }]
  })),
  { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }
]));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it.each([true, false])('rejects duplicate IDs across streamed tool-call indexes (strict arguments: %s)', async strictToolArgs => {
  const tool_calls = [0, 1].map(index => ({ index, id: 'duplicate', type: 'function', function: { name: 'read', arguments: '{}' } }));
  const response = streamResponse(sse([{ choices: [{ index: 0, delta: { tool_calls }, finish_reason: 'tool_calls' }] }]));
  const failure = vi.fn();
  await expect(readOpenAiStream(response, undefined, AbortSignal.timeout(1000), { failure, strictToolArgs })).rejects.toThrow();
  expect(failure).toHaveBeenCalledWith('response_tools');
});

it('assembles native tool arguments across UTF-8 and SSE chunk boundaries', async () => {
  const body = sse([
    { model: MODEL, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'ready', arguments: '{"ok":' } }] }, finish_reason: null }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"✓"}' } }] }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
    { choices: [], usage: { prompt_tokens: 21, completion_tokens: 6 } }
  ]);
  const bytes = new TextEncoder().encode(body);
  const response = new Response(new ReadableStream({
    start(controller) {
      for (const byte of bytes) controller.enqueue(new Uint8Array([byte]));
      controller.close();
    }
  }), { headers: { 'Content-Type': 'text/event-stream' } });
  await expect(readOpenAiStream(response, MODEL, AbortSignal.timeout(2000))).resolves.toEqual({
    text: '',
    calls: [{ id: 'call_1', type: 'function', function: { name: 'ready', arguments: '{"ok":"✓"}' } }],
    inputTokens: 21,
    outputTokens: 6
  });
});

it.each([
  sse(frames(), false),
  sse(frames().slice(0, 1)),
  sse([{ model: 'paid-model', choices: [{ index: 0, delta: { content: 'Wrong' }, finish_reason: 'stop' }] }]),
  sse([...frames(), { error: { message: 'synthetic secret error' } }]),
  sse([{ model: MODEL, choices: [{ index: 0, delta: { content: 'No' }, finish_reason: 'content_filter' }] }])
])('rejects truncated, mismatched and failed SSE', async body => {
  const progress = vi.fn();
  await expect(readOpenAiStream(streamResponse(body), MODEL, AbortSignal.timeout(2000), {
    failure: () => {}, progress
  })).rejects.toBeDefined();
  if (body.includes('paid-model')) expect(progress).not.toHaveBeenCalled();
});

it('aborts a stalled SSE reader', async () => {
  const controller = new AbortController();
  const response = new Response(new ReadableStream(), { headers: { 'Content-Type': 'text/event-stream' } });
  const pending = readOpenAiStream(response, MODEL, controller.signal);
  controller.abort();
  await expect(pending).rejects.toBeDefined();
});

it('reports meaningful reasoning, content and tool fragments, excluding heartbeats and role-only events', async () => {
  const progress = vi.fn();
  const body = ': heartbeat\n\n' + sse([
    { model: MODEL, choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] },
    { choices: [{ index: 0, delta: { reasoning_content: 'Working through the question' }, finish_reason: null }] },
    { choices: [{ index: 0, delta: { content: 'Answer' }, finish_reason: null }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'ready', arguments: '{}' } }] }, finish_reason: null }] },
    { choices: [{ index: 0, delta: { content: '', reasoning_content: '' }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }
  ]);
  const observe = { failure: vi.fn(), cleanup: vi.fn(), progress };
  await expect(readOpenAiStream(streamResponse(body), MODEL, AbortSignal.timeout(1000), observe))
    .resolves.toMatchObject({ text: 'Answer', calls: [{ id: 'call_1' }] });
  expect(progress).toHaveBeenCalledTimes(3);
});

it.each(['length', 'tool_calls'] as const)('handles incomplete function JSON with finish %s', async finish => {
  const response = streamResponse(sse([{
    model: MODEL,
    choices: [{
      index: 0,
      delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'write_file', arguments: '{"path":' } }] },
      finish_reason: finish
    }]
  }]));
  const reply = readOpenAiStream(response, MODEL, AbortSignal.timeout(2000));
  if (finish === 'length') await expect(reply).resolves.toEqual({ text: '', finishReason: 'length' });
  else await expect(reply).rejects.toBeDefined();
});

it('preserves streamed prose with a billing heading and no account notice', async () => {
  const text = '# Add credits to continue\n\nTo top up, open the billing settings.';
  const response = streamResponse(sse([
    { model: MODEL, choices: [{ index: 0, delta: { content: text }, finish_reason: 'stop' }] }
  ]));
  const onText = vi.fn();
  await expect(readOpenAiStream(response, MODEL, AbortSignal.timeout(1000), {
    text: onText, failure: vi.fn(), cleanup: vi.fn()
  })).resolves.toMatchObject({ text });
  expect(onText).toHaveBeenCalledExactlyOnceWith(text);
});

it('records a content-free ending for a streamed reply and refuses an unknown stream finish', async () => {
  const stream = (finish: string) => new Response(sse([
    { model: MODEL, choices: [{ index: 0, delta: { content: 'Hello' }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: finish }] },
    { choices: [], usage: { prompt_tokens: 3, completion_tokens: 4, completion_tokens_details: { reasoning_tokens: 2 } } }
  ]), { headers: { 'Content-Type': 'text/event-stream' } });
  const stopped = await readOpenAiStream(stream('stop'), MODEL, AbortSignal.timeout(2000));
  expect(endingOf(stopped)).toEqual({ finish: 'stop', providerFinish: 'stop', toolCalls: false, reasoningTokens: 2 });
  expect(stopped).toEqual({ text: 'Hello', inputTokens: 3, outputTokens: 4 });
  await expect(readOpenAiStream(stream('PRIVATE_REASON'), MODEL, AbortSignal.timeout(2000))).rejects.toBeDefined();
});

it('reports safe streamCause sub-causes for non-SSE headers, post-DONE payloads, upstream error events and invalid terminal finishes', async () => {
  const captureCause = async (response: Response, allowAnyFinishReason = false) => {
    const failure = vi.fn();
    await expect(readOpenAiStream(response, MODEL, AbortSignal.timeout(2000), {
      failure, cleanup: () => {}, allowAnyFinishReason
    })).rejects.toBeDefined();
    return failure.mock.calls[0];
  };

  expect(await captureCause(new Response('not sse', { headers: { 'Content-Type': 'application/json' } })))
    .toEqual(['stream_format', 'expected_sse']);

  for (const postDone of [
    { model: MODEL, choices: [{ index: 0, delta: { content: 'late' }, finish_reason: null }] },
    [1, 2, 3],
    { model: MODEL, choices: [{ index: 0, delta: { reasoning_content: 'late thought' }, finish_reason: null }] },
    { model: MODEL, choices: [{ index: 0, delta: {}, finish_reason: 1 }] },
    { model: MODEL, choices: [], usage: { prompt_tokens: 10, completion_tokens: 2 } }
  ]) {
    expect(await captureCause(streamResponse(
      sse([{ model: MODEL, choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] }])
      + `data: ${JSON.stringify(postDone)}\n\n`
    ))).toEqual(['stream_format', 'post_done_event']);
  }

  expect(await captureCause(streamResponse(
    sse([{ model: MODEL, choices: [{ index: 0, delta: { content: 'partial' }, finish_reason: null }] }, { error: { message: 'PRIVATE_ERROR' } }])
  ))).toEqual(['stream_format', 'error_event']);

  for (const badFinish of ['error', 'cancelled', 'canceled', '', '   ', { bad: true }, 1, true]) {
    expect(await captureCause(streamResponse(
      sse([{ model: MODEL, choices: [{ index: 0, delta: { content: 'partial' }, finish_reason: badFinish }] }])
    ), true)).toEqual(['stream_format', 'invalid_finish_reason']);
  }
});

it('aborts a stalled stream that emitted only a single reasoning chunk when the reasoning-only timer fires', async () => {
  expect(MAX_REASONING_ONLY_MS).toBe(60000);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const cancel = vi.fn(), failure = vi.fn(), cleanup = vi.fn();
  const reading = Promise.withResolvers<void>();
  let clock = 0;
  const response = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(sse([{
        model: MODEL,
        choices: [{ index: 0, delta: { reasoning: 'Initial thought' }, finish_reason: null }]
      }], false)));
    },
    pull: () => reading.resolve(),
    cancel
  }), { headers: { 'Content-Type': 'text/event-stream' } });
  const pending = readOpenAiStream(response, MODEL, new AbortController().signal, {
    failure, cleanup, maxReasoningOnlyMs: 60, now: () => clock
  }).catch(err => err);
  await reading.promise;
  clock = 60;
  await vi.advanceTimersByTimeAsync(60);
  const error = await pending;
  expect(error).toBeInstanceOf(SourceError);
  expect(error).toMatchObject({ code: 'timeout', diagnostics: { failureReason: 'deadline' } });
  expect(canReplay(error as SourceError)).toBe(true);
  expect(failure).toHaveBeenCalledWith('deadline');
  expect(cancel).toHaveBeenCalledOnce();
  expect(cleanup).not.toHaveBeenCalled();
});

it.each(['content', 'tool_calls'] as const)('allows reasoning that transitions to visible %s before maxReasoningOnlyMs to finish past the cap', async mode => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  let clock = 0;
  const response = new Response(new ReadableStream({
    start(controller) {
      const push = (chunks: unknown[], done = false) => controller.enqueue(new TextEncoder().encode(sse(chunks, done)));
      push([{ model: MODEL, choices: [{ index: 0, delta: { reasoning_content: 'Planning...' }, finish_reason: null }] }]);
      setTimeout(() => {
        clock = 25;
        if (mode === 'content') {
          push([{ choices: [{ index: 0, delta: { content: 'Answer ' }, finish_reason: null }] }]);
          setTimeout(() => {
            clock = 115;
            push([{ choices: [{ index: 0, delta: { content: 'complete.' }, finish_reason: 'stop' }] }], true);
            controller.close();
          }, 90);
        } else {
          push([{ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'ready', arguments: '{' } }] }, finish_reason: null }] }]);
          setTimeout(() => {
            clock = 115;
            push([{ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '}' } }] }, finish_reason: 'tool_calls' }] }], true);
            controller.close();
          }, 90);
        }
      }, 25);
    }
  }), { headers: { 'Content-Type': 'text/event-stream' } });
  const pending = readOpenAiStream(response, MODEL, new AbortController().signal, {
    failure: vi.fn(), cleanup: vi.fn(), maxReasoningOnlyMs: 70, now: () => clock
  });
  await vi.advanceTimersByTimeAsync(115);
  const reply = await pending;
  if (mode === 'content') expect(reply).toMatchObject({ text: 'Answer complete.' });
  else expect(reply).toMatchObject({ calls: [{ id: 'call_1', function: { name: 'ready', arguments: '{}' } }] });
});

it('keeps the reasoning-only deadline armed after an index-only or empty tool fragment', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  let tick: ReturnType<typeof setInterval> | undefined;
  let clock = 0;
  const cancel = vi.fn(() => clearInterval(tick));
  const failure = vi.fn(), cleanup = vi.fn();
  const response = new Response(new ReadableStream({
    start(controller) {
      const push = (chunks: unknown[]) => controller.enqueue(new TextEncoder().encode(sse(chunks, false)));
      push([
        { model: MODEL, choices: [{ index: 0, delta: { tool_calls: [{ index: 0 }] }, finish_reason: null }] },
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, type: 'function', function: { name: '', arguments: '   ' } }] }, finish_reason: null }] }
      ]);
      let step = 0;
      tick = setInterval(() => {
        step++;
        clock += 15;
        push([{ choices: [{ index: 0, delta: { reasoning_content: `still thinking ${step}` }, finish_reason: null }] }]);
      }, 15);
    },
    cancel
  }), { headers: { 'Content-Type': 'text/event-stream' } });
  try {
    const pending = readOpenAiStream(response, MODEL, new AbortController().signal, {
      failure, cleanup, maxReasoningOnlyMs: 75, now: () => clock
    }).catch(err => err);
    await vi.advanceTimersByTimeAsync(90);
    const error = await pending;
    expect(error).toBeInstanceOf(SourceError);
    expect(error).toMatchObject({ code: 'timeout', diagnostics: { failureReason: 'deadline' } });
    expect(canReplay(error as SourceError)).toBe(true);
    expect(failure).toHaveBeenCalledWith('deadline');
    expect(cancel).toHaveBeenCalledOnce();
    expect(cleanup).not.toHaveBeenCalled();
  } finally {
    clearInterval(tick);
  }
});

it('preserves streamed reasoning_content and reasoning on Completion and omits reasoning when absent or empty', async () => {
  const withReasoningContent = await readOpenAiStream(streamResponse(sse([
    { model: MODEL, choices: [{ index: 0, delta: { reasoning_content: 'First ' }, finish_reason: null }] },
    { choices: [{ index: 0, delta: { reasoning_content: 'step.' }, finish_reason: null }] },
    { choices: [{ index: 0, delta: { content: 'Done.' }, finish_reason: 'stop' }] },
    { choices: [], usage: { prompt_tokens: 10, completion_tokens: 8, completion_tokens_details: { reasoning_tokens: 5 } } }
  ])), MODEL, AbortSignal.timeout(2000));
  expect(withReasoningContent).toEqual({ text: 'Done.', reasoning: 'First step.', inputTokens: 10, outputTokens: 8 });
  expect(endingOf(withReasoningContent)?.reasoningTokens).toBe(5);

  const withAltFieldAndTools = await readOpenAiStream(streamResponse(sse([
    { model: MODEL, choices: [{ index: 0, delta: { reasoning_content: '', reasoning: 'Check file.' }, finish_reason: null }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_r1', type: 'function', function: { name: 'ready', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] }
  ])), MODEL, AbortSignal.timeout(2000));
  expect(withAltFieldAndTools).toEqual({
    text: '',
    reasoning: 'Check file.',
    calls: [{ id: 'call_r1', type: 'function', function: { name: 'ready', arguments: '{}' } }]
  });

  const withoutReasoning = await readOpenAiStream(streamResponse(sse([
    { model: MODEL, choices: [{ index: 0, delta: { reasoning_content: '', content: 'Plain' }, finish_reason: 'stop' }] }
  ])), MODEL, AbortSignal.timeout(2000));
  expect(withoutReasoning).toEqual({ text: 'Plain' });
  expect(withoutReasoning).not.toHaveProperty('reasoning');

  const truncatedWithReasoning = await readOpenAiStream(streamResponse(sse([
    { model: MODEL, choices: [{ index: 0, delta: { reasoning_content: 'Half thought' }, finish_reason: null }] },
    { choices: [{ index: 0, delta: { content: 'Partial' }, finish_reason: 'length' }] }
  ])), MODEL, AbortSignal.timeout(2000));
  expect(truncatedWithReasoning).toEqual({ text: 'Partial', reasoning: 'Half thought', finishReason: 'length' });
});

it('defers liveness acceptance while buffering a possible quota notice and accepts once real non-quota output arrives', async () => {
  const controller = new AbortController();
  const accept = vi.fn();
  const activity = vi.fn();
  const hooks = { caller: controller.signal, awaitAcceptance: vi.fn(), accept, activity };

  const quotaErr = await withProviderLiveness(hooks, () =>
    readOpenAiStream(billingStream(), MODEL, controller.signal)
  ).catch(error => error);
  expect(quotaErr).toBeInstanceOf(SourceError);
  expect(quotaErr).toMatchObject({ code: 'quota', diagnostics: { httpStatus: 200, failureReason: 'completion_billing' } });
  expect(accept).not.toHaveBeenCalled();

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const encoder = new TextEncoder();
  const proseStream = new Response(new ReadableStream<Uint8Array>({
    start(streamController) {
      streamController.enqueue(encoder.encode(sse([
        { model: MODEL, choices: [{ index: 0, delta: { content: '# Add credits' }, finish_reason: null }] }
      ], false)));
      setTimeout(() => {
        expect(accept).not.toHaveBeenCalled();
        streamController.enqueue(encoder.encode(sse([
          { choices: [{ index: 0, delta: { content: ' helper: returns the current credit balance.' }, finish_reason: null }] }
        ], false)));
      }, 10);
      setTimeout(() => {
        streamController.enqueue(encoder.encode(sse([
          { choices: [{ index: 0, delta: { content: ' Done.' }, finish_reason: 'stop' }] }
        ])));
        streamController.close();
      }, 40);
    }
  }), { headers: { 'Content-Type': 'text/event-stream' } });

  const pending = withProviderLiveness(hooks, () =>
    readOpenAiStream(proseStream, MODEL, controller.signal)
  );
  await vi.advanceTimersByTimeAsync(10);
  expect(accept).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(30);
  await expect(pending).resolves.toMatchObject({
    text: '# Add credits helper: returns the current credit balance. Done.'
  });
  expect(accept).toHaveBeenCalledTimes(1);
  expect(activity).toHaveBeenCalled();
});

it('marks pre-output post-200 SSE busy/quota error_event frames replay-safe without poisoning routing', async () => {
  const controller = new AbortController();
  const busyError = await readOpenAiStream(streamResponse(sse([
    { error: { code: 'upstream_busy', retry_after_s: 12, message: 'PRIVATE_BUSY' } }
  ], false)), MODEL, controller.signal).catch(error => error);
  expect(busyError).toBeInstanceOf(SourceError);
  expect(busyError).toMatchObject({
    code: 'quota',
    retryAfter: 12,
    replay: 'safe',
    diagnostics: { httpStatus: 200, failureReason: 'stream_format', streamCause: 'error_event' }
  });
  expect(canReplay(busyError as SourceError)).toBe(true);
});
