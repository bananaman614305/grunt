import { DeclarativeApi } from './declarative-api.js';
import { ZRO_DEEPSEEK } from './fixtures/compatible-api.js';
import { chmod, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createLocalApp } from './api.js';
import { SourceError, Sources, endingOf } from './source.js';
import { FreeApi, FREE_API_PROVIDERS, readFreeApiGrant } from './free-api.js';
import { isDeepSeekV41Model } from './model-catalog.js';
import type { FreeApiProvider } from './free-api.js';
import { MIN_CLAMPED_MAX_TOKENS, clampMaxTokens, estimatedInputTokens, extractCatalogTokenLimits } from './source-contract.js';
import type { ModelRequest } from './source-contract.js';
import { RegistrySource } from './registry-source.js';
import { DiagnosticsStore } from './diagnostics.js';
import { bundledRegistry } from '../registry.js';

const locations: string[] = [];
const grant = { base_url: 'https://grant.test/egress/provider', token: 'synthetic-private-grant' };
const request = { model: 'zro', messages: [{ role: 'user', content: 'hello' }], tools: [], cwd: '/tmp', stream: false };
async function directory() { const path = await mkdtemp(join(tmpdir(), 'grunt-free-api-')); locations.push(path); return path; }
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(locations.splice(0).map(path => rm(path, { recursive: true, force: true }))); });

it('uses the idle watchdog after progress on a buffered FreeApi call', async () => {
  const frame = { choices: [{ index: 0, delta: { content: 'Hello' } }] };
  const cancelled = vi.fn(), onText = vi.fn();
  const source = new FreeApi('nous', { loadGrant: async () => grant, fetcher: async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`)); },
    cancel: cancelled
  }), { headers: { 'content-type': 'text/event-stream' } }) });
  const pool = new Sources([source], undefined, new Set(), 50);
  try {
    await expect(pool.complete({ ...request, model: 'nous' }, AbortSignal.timeout(500), onText)).rejects.toMatchObject({
      code: 'timeout', replay: 'safe', message: expect.stringContaining('was silent')
    });
    expect(cancelled).toHaveBeenCalledOnce();
    expect(onText).not.toHaveBeenCalled();
  } finally { await pool.close(); }
});

it('fails over a buffered inference body timeout through the fixed registry chain (LIV-1)', async () => {
  let cancelled = false;
  const source = new FreeApi('zro', { loadGrant: async () => grant, fetcher: async (_url, init) =>
    new Response(new ReadableStream({
      start(stream) {
        stream.enqueue(new TextEncoder().encode('{"choices":['));
        init!.signal!.addEventListener('abort', () => { cancelled = true; stream.error(init!.signal!.reason); }, { once: true });
      }
    })) });
  const backup = vi.fn(async () => {
    expect(cancelled).toBe(true);
    return { text: 'backup' };
  });
  const pool = new Sources([new RegistrySource(source, () => bundledRegistry),
    { id: 'backup', supportsFunctionTools: true, available: async () => true, complete: backup }], undefined, new Set(), 60);
  try {
    const input = { ...request, model: 'grunt', stream: true, tools: [{ type: 'function', function: { name: 'save', parameters: {} } }] };
    await expect(pool.complete(input, AbortSignal.timeout(1000))).resolves.toEqual({ text: 'backup' });
    expect(backup).toHaveBeenCalledOnce();
  } finally { await pool.close(); }
});

it.each(Object.keys(FREE_API_PROVIDERS) as FreeApiProvider[])('pins %s to its exact provider model and endpoint through Grunt', async provider => {
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({ model: FREE_API_PROVIDERS[provider].model,
    choices: [{ message: { content: 'Hello from the selected provider', tool_calls: [] } }], usage: { prompt_tokens: 210050, completion_tokens: 8 } }));
  const source = new FreeApi(provider, { loadGrant: async () => grant, fetcher });
  const response = await createLocalApp(new Sources([source])).request('http://127.0.0.1:8788/v1/chat/completions', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: provider, messages: request.messages, max_tokens: 90000,
      tools: [{ type: 'function', function: { name: 'read', parameters: { type: 'object' } } }] })
  });
  expect(response.status).toBe(200); expect(response.headers.get('x-grunt-source')).toBe(provider);
  expect((await response.json()).usage.prompt_tokens).toBe(210050);
  expect(fetcher).toHaveBeenCalledOnce();
  const [url, init] = fetcher.mock.calls[0]!;
  expect(url).toBe(`${grant.base_url}${FREE_API_PROVIDERS[provider].prefix}/chat/completions`);
  expect(init?.redirect).toBe('error');
  expect(JSON.parse(String(init?.body))).toMatchObject({ model: FREE_API_PROVIDERS[provider].model, max_tokens: 90000,
    stream: true, stream_options: { include_usage: true },
    tools: [{ type: 'function', function: { name: 'read' } }] });
  await source.close();
});

it.each([null, ''])('returns an upstream error without exposing Zro reasoning when content is %j', async content => {
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({ model: ZRO_DEEPSEEK,
    choices: [{ finish_reason: 'length', message: { content, reasoning_content: 'Synthetic hidden reasoning' } }],
    usage: { prompt_tokens: 20, completion_tokens: 4096, completion_tokens_details: { reasoning_tokens: 4096 } } }));
  const source = new DeclarativeApi('zro', { loadGrant: async () => ({ ...grant, free_account_verified: true, verified_at: '2026-11-24T00:00:00Z' }), fetcher });
  const app = createLocalApp(new Sources([source]));
  const response = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'grunt', messages: request.messages, max_tokens: 65536, stream: true, stream_options: { include_usage: true } })
  });
  expect(response.status).toBe(503);
  const wire = await response.text();
  expect(JSON.parse(wire)).toMatchObject({ error: { code: 'upstream' } });
  expect(wire).not.toContain('Synthetic hidden reasoning');
  expect(fetcher).toHaveBeenCalledOnce();
  expect(JSON.parse(String(fetcher.mock.calls[0]![1]?.body)).max_tokens).toBe(65536);
  await source.close();
});

it.each(Object.keys(FREE_API_PROVIDERS) as FreeApiProvider[])('lets %s choose its budget and reports an unfinished tool call', async provider => {
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({ choices: [{ finish_reason: 'max_tokens',
    message: { content: 'Starting work', tool_calls: [{ function: { arguments: '{"path":' } }] } }] }));
  const source = new FreeApi(provider, { loadGrant: async () => grant, fetcher });
  const app = createLocalApp(new Sources([source]));
  const response = await app.request('http://127.0.0.1:8788/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: provider, messages: request.messages, stream: true }) });
  expect(response.status).toBe(200);
  const stream = await response.text();
  expect(stream).toContain('"finish_reason":"length"');
  expect(stream).toContain('Starting work');
  expect(stream).not.toContain('tool_calls');
  expect(JSON.parse(String(fetcher.mock.calls[0]![1]?.body))).not.toHaveProperty('max_tokens');
  await source.close();
});

it('rejects unknown providers and arbitrary model requests before any HTTP call', async () => {
  expect(() => new FreeApi('../private' as FreeApiProvider)).toThrow('Unsupported free API provider');
  const fetcher = vi.fn<typeof fetch>();
  const source = new FreeApi('zro', { loadGrant: async () => grant, fetcher });
  await expect(source.complete({ ...request, model: 'paid-model' }, AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'upstream' });
  await expect(source.complete({ ...request, tools: [{ type: 'web_search' }] }, AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'upstream' });
  expect(fetcher).not.toHaveBeenCalled();
});

it.each([[401, 'logged_out'], [402, 'quota'], [403, 'refused'], [429, 'quota'], [503, 'upstream']] as const)('does not retry or fall back after HTTP %s', async (status, code) => {
  const fetcher = vi.fn<typeof fetch>(async () => new Response('secret upstream payload', { status, headers: { 'Retry-After': '23' } }));
  const source = new FreeApi('zro', { loadGrant: async () => grant, fetcher });
  await expect(source.complete(request, AbortSignal.timeout(1000))).rejects.toMatchObject({ code, retryAfter: 23, message: `zro returned HTTP ${status}` });
  expect(fetcher).toHaveBeenCalledOnce();
});

it('reads only an owned private regular grant file and refuses symlinks or broad permissions', async () => {
  const location = await directory(), path = join(location, 'zro.json');
  await writeFile(path, JSON.stringify(grant), { mode: 0o600 });
  expect(await readFreeApiGrant('zro', location)).toEqual(grant);
  const source = new FreeApi('zro', { directory: location });
  expect(await source.available()).toBe(true);
  await writeFile(path, JSON.stringify(grant) + ' '.repeat(1024 * 1024));
  await expect(readFreeApiGrant('zro', location)).rejects.toThrow('Unsafe');
  await writeFile(path, JSON.stringify(grant));
  await chmod(path, 0o644);
  await expect(readFreeApiGrant('zro', location)).rejects.toThrow('Unsafe');
  expect(await source.available()).toBe(false);
  await rm(path);
  const actual = join(location, 'actual.json'); await writeFile(actual, JSON.stringify(grant), { mode: 0o600 });
  await symlink(actual, path);
  await expect(readFreeApiGrant('zro', location)).rejects.toThrow();
});

it.each(['http://grant.test', 'https://user:pass@grant.test', 'https://grant.test/?token=secret', 'https://grant.test/#secret', 'not-a-url'])('does not call unsafe grant endpoint %s', async base_url => {
  const fetcher = vi.fn<typeof fetch>(), source = new FreeApi('zro', { loadGrant: async () => ({ ...grant, base_url }), fetcher });
  expect(await source.available()).toBe(false);
  await expect(source.complete(request, AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'logged_out', message: 'zro access is not configured' });
  expect(fetcher).not.toHaveBeenCalled();
});

it('preserves caller cancellation and never sends an already cancelled request', async () => {
  const controller = new AbortController(); controller.abort();
  const fetcher = vi.fn<typeof fetch>(), source = new FreeApi('zro', { loadGrant: async () => grant, fetcher });
  await expect(source.complete(request, controller.signal)).rejects.toThrow();
  expect(fetcher).not.toHaveBeenCalled();
});

it('distinguishes timeout and shutdown from generic transport failure without leaking errors', async () => {
  const fetcher = vi.fn<typeof fetch>((_url, init) => new Promise((_resolve, reject) => {
    if (init?.signal?.aborted) reject(new Error('secret transport details'));
    else init?.signal?.addEventListener('abort', () => reject(new Error('secret transport details')), { once: true });
  }));
  const timed = new FreeApi('zro', { loadGrant: async () => grant, fetcher, timeout: 10 });
  await expect(timed.complete(request, new AbortController().signal)).rejects.toMatchObject({ code: 'timeout', message: 'zro endpoint is unavailable' });
  const closed = new FreeApi('zro', { loadGrant: async () => grant, fetcher }); await closed.close();
  await expect(closed.complete(request, new AbortController().signal)).rejects.toMatchObject({ code: 'cancelled', message: 'Free API probe closed' });
});

it.each([
  ['an undici socket class', 'SocketError', 'SocketError'],
  ['a plain Error', 'Error', 'Error'],
  ['a secret set as the class name', 'SyntheticPrivateGrantLeakedError', 'other']
] as const)('keeps a fixed label for %s in the request log without the error message', async (_label, causeName, recorded) => {
  const cause = Object.assign(new Error(`other side closed ${grant.base_url} Bearer ${grant.token}`), { code: 'ECONNRESET' });
  cause.name = causeName;
  const fetcher = vi.fn<typeof fetch>(async () => { throw new TypeError(`fetch failed ${grant.token}`, { cause }); });
  const store = await DiagnosticsStore.open({ directory: await directory() });
  const sources = new Sources([new FreeApi('zro', { loadGrant: async () => grant, fetcher })]); sources.setDiagnostics(store);
  const app = createLocalApp(sources);
  try {
    const response = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request)
    });
    expect(response.status).toBe(503);
    const body = await response.text();
    expect(JSON.parse(body)).toMatchObject({ error: { code: 'upstream', message: 'zro endpoint is unavailable' } });
    const events = (await store.trace(response.headers.get('X-Grunt-Request-Id')!)).events;
    expect(events.find(row => row.type === 'transport.finish')).toMatchObject({ errorName: recorded, networkCode: 'ECONNRESET' });
    expect(events.find(row => row.type === 'attempt.finish')).toMatchObject({ errorCode: 'upstream', errorName: recorded, networkCode: 'ECONNRESET' });
    const observed = await (await app.request('http://127.0.0.1:8788/v1/observe')).text();
    expect(`${body}${JSON.stringify(events)}${observed}`).not.toMatch(/synthetic-private-grant|SyntheticPrivateGrant|grant\.test|other side closed|Bearer/);
  } finally { await sources.close(); await store.close(); }
});

it.each(['timeout', 'shutdown', 'caller'] as const)('preserves %s cancellation after headers while reading the response body', async phase => {
  let started!: () => void;
  const bodyStarted = new Promise<void>(resolve => { started = resolve; });
  const fetcher = vi.fn<typeof fetch>(async (_url, init) => new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason), { once: true });
    },
    pull() { started(); return new Promise<void>(() => {}); }
  }, { highWaterMark: 0 }), { headers: { 'Content-Type': 'application/json' } }));
  const source = new FreeApi('zro', { loadGrant: async () => grant, fetcher, timeout: phase === 'timeout' ? 25 : 1000 });
  const caller = new AbortController(), pending = source.complete(request, caller.signal);
  await bodyStarted;
  if (phase === 'shutdown') await source.close();
  if (phase === 'caller') caller.abort(new Error('caller cancellation fixture'));
  if (phase === 'caller') await expect(pending).rejects.toThrow('caller cancellation fixture');
  else await expect(pending).rejects.toMatchObject({ code: phase === 'timeout' ? 'timeout' : 'cancelled',
    message: phase === 'timeout' ? 'zro endpoint is unavailable' : 'Free API probe closed' });
  expect(fetcher).toHaveBeenCalledOnce();
});

it.each(['deepseek-v4.1-flash', 'DeepSeek-V4.1-Flash', 'deepseek/deepseek-v4.1-flash',
  'deepseek-ai/DeepSeek-V4.1-Flash', 'free/deepseek-v4.1-flash',
  'deepseek-v4.1-flash-1017', 'deepseek/deepseek-v4.1-flash-1017', 'deepseek-v4.1-flash-free',
  'deepseek-v4.1-flash:free', 'deepseek-flash'])('recognizes documented V4.1 identity %s', model => {
  expect(isDeepSeekV41Model(model)).toBe(true);
});

it.each([undefined, null, '', 'deepseek-v4-flash', 'deepseek-v3.2', 'unrelated-model',
  'deepseek-ai/DeepSeek-V4-Flash', 'free/deepseek-v3.2',
  'deepseek-v4.1-flash-custom', 'other/deepseek-v4.1-flash', { model: 'deepseek-v4.1-flash' }])('does not verify missing or different model identity %s', model => {
  expect(isDeepSeekV41Model(model)).toBe(false);
});

it.each([{ choices: [] }, { choices: [{ message: { content: null, tool_calls: [] } }] }, { choices: [{ message: { content: 'hello', tool_calls: [{ type: 'other' }] } }] }])('rejects malformed provider completions', async body => {
  const source = new FreeApi('zro', { loadGrant: async () => grant, fetcher: async () => Response.json(body) });
  await expect(source.complete(request, AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'upstream', message: 'zro returned an invalid completion' });
});

it('preserves function calls and refuses explicit provider refusals', async () => {
  const call = { id: 'call-test', type: 'function', function: { name: 'read', arguments: '{}' } };
  const source = new FreeApi('zro', { loadGrant: async () => grant, fetcher: async () => Response.json({ choices: [{ message: { content: null, tool_calls: [call] } }] }) });
  expect(await source.complete(request, AbortSignal.timeout(1000))).toMatchObject({ text: '', calls: [call] });
  const refusal = new FreeApi('zro', { loadGrant: async () => grant, fetcher: async () => Response.json({ choices: [{ message: { refusal: 'private provider reason' } }] }) });
  await expect(refusal.complete(request, AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'refused', message: 'zro refused the request' });
});

it('records a content-free ending on a free-API reply', async () => {
  const reply = { choices: [{ finish_reason: 'PRIVATE_NEW_REASON', message: { content: 'hi' } }], usage: { prompt_tokens: 3, completion_tokens: 2, completion_tokens_details: { reasoning_tokens: 1 } } };
  const source = new FreeApi('zro', { loadGrant: async () => grant, fetcher: async () => Response.json(reply) });
  const result = await source.complete(request, AbortSignal.timeout(1000));
  expect(result).toEqual({ text: 'hi', inputTokens: 3, outputTokens: 2 });
  expect(endingOf(result)).toEqual({ finish: 'other', toolCalls: false, reasoningTokens: 1 });
});

it('keeps an actively progressing SSE stream alive past the initial connect timeout and reports stream timeout accurately on stall', async () => {
  const encoder = new TextEncoder();
  const active = new FreeApi('cloudflare', {
    endpoint: { model: '@cf/google/gemma-4-26b-a4b-it', path: '/v1/chat/completions' },
    loadGrant: async () => grant,
    timeout: 60,
    fetcher: async () => new Response(new ReadableStream<Uint8Array>({
      async start(controller) {
        for (const chunk of ['part-1 ', 'part-2 ', 'part-3 ', 'part-4']) {
          await new Promise(resolve => setTimeout(resolve, 35));
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ model: '@cf/google/gemma-4-26b-a4b-it', choices: [{ index: 0, delta: { content: chunk }, finish_reason: null }] })}\n\n`));
        }
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ model: '@cf/google/gemma-4-26b-a4b-it', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`));
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      }
    }), { headers: { 'content-type': 'text/event-stream' } })
  });
  await expect(active.complete({ ...request, model: 'cloudflare', stream: true }, AbortSignal.timeout(2000)))
    .resolves.toMatchObject({ text: 'part-1 part-2 part-3 part-4' });
  await active.close();

  const stalled = new FreeApi('cloudflare', {
    endpoint: { model: '@cf/google/gemma-4-26b-a4b-it', path: '/v1/chat/completions' },
    loadGrant: async () => grant,
    timeout: 45,
    fetcher: async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ model: '@cf/google/gemma-4-26b-a4b-it', choices: [{ index: 0, delta: { content: 'partial' }, finish_reason: null }] })}\n\n`));
      }
    }), { headers: { 'content-type': 'text/event-stream' } })
  });
  await expect(stalled.complete({ ...request, model: 'cloudflare', stream: true }, AbortSignal.timeout(2000)))
    .rejects.toMatchObject({ code: 'timeout', message: 'cloudflare stream timed out', diagnostics: { httpStatus: 200, failureReason: 'deadline' } });
  await stalled.close();
});

it('does not advertise streaming progress capabilities when allowStream is false', () => {
  const nonStreaming = new FreeApi('gemini', { allowStream: false });
  expect(nonStreaming.reportsOutput).toBe(false);
  expect(nonStreaming.reportsProgress).toBe(false);
  const streaming = new FreeApi('cloudflare', { endpoint: { model: '@cf/google/gemma-4-26b-a4b-it', path: '/v1/chat/completions' } });
  expect(streaming.reportsOutput).toBe(true);
  expect(streaming.reportsProgress).toBe(true);
});

it('clamps outgoing max_tokens in FreeApi against known contextWindow and maxOutputTokens with a safe positive floor', async () => {
  const sentMaxTokens: Array<number | undefined> = [];
  const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
    const parsed = JSON.parse(String(init?.body)) as { max_tokens?: number };
    sentMaxTokens.push(parsed.max_tokens);
    return Response.json({
      model: FREE_API_PROVIDERS.zro.model,
      choices: [{ message: { content: 'ok' } }],
      usage: { prompt_tokens: 100, completion_tokens: 4 }
    });
  });

  // Per-call limits: contextWindow 128000, maxOutputTokens 32768.
  const bounded = new FreeApi('zro', { loadGrant: async () => grant, fetcher });
  const limits = { contextWindow: 128000, maxOutputTokens: 32768 };
  const complete = (clamped: ModelRequest) => bounded.completeWithGrant(clamped, AbortSignal.timeout(1000), grant, undefined, limits);
  try {
    // 1) Small prompt with maxTokens 65536 clamps to modelMaxOutput (32768).
    await complete({ ...request, maxTokens: 65536 });
    expect(sentMaxTokens.at(-1)).toBe(32768);

    // 2) Smaller maxTokens (4096) stays untouched.
    await complete({ ...request, maxTokens: 4096 });
    expect(sentMaxTokens.at(-1)).toBe(4096);

    // 3) Omitted maxTokens stays omitted.
    await complete({ ...request });
    expect(sentMaxTokens.at(-1)).toBeUndefined();

    // 4) Large ~105k-token prompt with maxTokens 65536 clamps to remaining context headroom (~23k < 32768).
    const largePrompt = 'const value = 42;\n'.repeat(17500); // 315,000 bytes -> ~105,006 estimated tokens
    const largeRequest = { ...request, messages: [{ role: 'user', content: largePrompt }], maxTokens: 65536 };
    const expectedHeadroom = 128000 - estimatedInputTokens(largeRequest);
    expect(expectedHeadroom).toBeGreaterThan(10000);
    expect(expectedHeadroom).toBeLessThan(32768);
    await complete(largeRequest);
    expect(sentMaxTokens.at(-1)).toBe(expectedHeadroom);

    // 5) Near-boundary positive headroom (< 256) is preserved verbatim, never overridden up to 256.
    const nearBoundaryPrompt = 'a'.repeat((128000 - 106) * 3); // estimatedInputTokens = 127900 -> remaining = 100
    const nearBoundaryRequest = { ...request, messages: [{ role: 'user', content: nearBoundaryPrompt }], maxTokens: 65536 };
    expect(128000 - estimatedInputTokens(nearBoundaryRequest)).toBe(100);
    await complete(nearBoundaryRequest);
    expect(sentMaxTokens.at(-1)).toBe(100);

    // 6) Over-estimate at or past the context ceiling falls back to the safe positive floor, never <= 0.
    const hugePrompt = 'function f() { return 1; }\n'.repeat(16000); // 432,000 bytes -> ~144k estimated tokens > 128k
    await complete({ ...request, messages: [{ role: 'user', content: hugePrompt }], maxTokens: 65536 });
    expect(sentMaxTokens.at(-1)).toBe(MIN_CLAMPED_MAX_TOKENS);

    // 7) Tiny explicit maxTokens below floor is never raised.
    await complete({ ...request, messages: [{ role: 'user', content: hugePrompt }], maxTokens: 64 });
    expect(sentMaxTokens.at(-1)).toBe(64);
  } finally {
    await bounded.close();
  }

  // Per-call limits on completeWithGrant clamp even when the FreeApi instance itself has no static limits.
  const dynamic = new FreeApi('zro', { loadGrant: async () => grant, fetcher });
  try {
    await dynamic.completeWithGrant({ ...request, maxTokens: 65536 }, AbortSignal.timeout(1000), grant, undefined, { maxOutputTokens: 16384 });
    expect(sentMaxTokens.at(-1)).toBe(16384);
    await dynamic.completeWithGrant({ ...request, maxTokens: 65536 }, AbortSignal.timeout(1000), grant);
    expect(sentMaxTokens.at(-1)).toBe(65536);
  } finally {
    await dynamic.close();
  }
});

it('extracts catalog token limits and clamps maxTokens consistently across edge cases', () => {
  expect(extractCatalogTokenLimits(undefined)).toBeUndefined();
  expect(extractCatalogTokenLimits({ id: 'plain' })).toBeUndefined();
  expect(extractCatalogTokenLimits({ context_length: '131072', max_output_tokens: 32768 })).toEqual({
    contextWindow: 131072,
    maxOutputTokens: 32768
  });
  expect(extractCatalogTokenLimits({ context_window: 204096, top_provider: { max_completion_tokens: 16384 } })).toEqual({
    contextWindow: 204096,
    maxOutputTokens: 16384
  });

  const base = { messages: [{ role: 'user', content: 'x'.repeat(300_000) }], tools: [] };
  const baseEst = estimatedInputTokens(base);
  expect(clampMaxTokens({ ...base, maxTokens: 65536 }, undefined)).toBe(65536);
  expect(clampMaxTokens({ ...base, maxTokens: undefined }, { contextWindow: 128000, maxOutputTokens: 16384 })).toBeUndefined();
  expect(clampMaxTokens({ ...base, maxTokens: 65536 }, { contextWindow: 128000, maxOutputTokens: 65536 })).toBe(128000 - baseEst);
  expect(clampMaxTokens({ ...base, maxTokens: 65536 }, { contextWindow: 128000, maxOutputTokens: 16384 })).toBe(16384);
  expect(clampMaxTokens({ ...base, maxTokens: 65536 }, { contextWindow: baseEst + 100 })).toBe(100);
  expect(clampMaxTokens({ ...base, maxTokens: 65536 }, { contextWindow: baseEst + 1 })).toBe(1);
  expect(clampMaxTokens({ ...base, maxTokens: 65536 }, { contextWindow: baseEst })).toBe(MIN_CLAMPED_MAX_TOKENS);
  expect(clampMaxTokens({ ...base, maxTokens: 65536 }, { contextWindow: 64000, maxOutputTokens: 128 })).toBe(128);
});

it('forwards required and named tool_choice upstream on FreeApi and omits it for auto or empty tools', async () => {
  const sent: Record<string, unknown>[] = [];
  const call = { id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } };
  const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    sent.push(body);
    return Response.json({
      model: FREE_API_PROVIDERS.zro.model,
      choices: [{ finish_reason: body.tool_choice ? 'tool_calls' : 'stop', message: body.tool_choice ? { content: null, tool_calls: [call] } : { content: 'ok' } }],
      usage: { prompt_tokens: 10, completion_tokens: 5 }
    });
  });
  const source = new FreeApi('zro', { loadGrant: async () => grant, fetcher });
  const app = createLocalApp(new Sources([source]));
  const tools = [{ type: 'function' as const, function: { name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } } } } }];
  try {
    for (const [choice, expected] of [
      ['required', 'required'],
      [{ type: 'function', function: { name: 'read_file' } }, { type: 'function', function: { name: 'read_file' } }],
      ['auto', undefined]
    ] as const) {
      const res = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'zro', messages: request.messages, tools, tool_choice: choice })
      });
      expect(res.status).toBe(200);
      if (expected === undefined) expect(sent.at(-1)).not.toHaveProperty('tool_choice');
      else expect(sent.at(-1)?.tool_choice).toEqual(expected);
    }
    await source.complete({ ...request, tools: [], expectedFunctionCall: { name: 'read_file' } }, AbortSignal.timeout(1000));
    expect(sent.at(-1)).not.toHaveProperty('tool_choice');
  } finally {
    await source.close();
  }
});

it('normalizes stop finish_reason to tool_calls whenever preserveFinish returns tool calls across constrained and auto choices', async () => {
  const call = { id: 'call_forced', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } };
  const tools = [{ type: 'function' as const, function: { name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } } } } }];
  const sseBody = [
    `data: ${JSON.stringify({ model: FREE_API_PROVIDERS.zro.model, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: call.id, type: 'function', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } }] }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ model: FREE_API_PROVIDERS.zro.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\n`,
    'data: [DONE]\n\n'
  ].join('');
  for (const mode of ['sse', 'json'] as const) {
    for (const [choice, expectedFinish] of [
      [{ type: 'function', function: { name: 'read_file' } }, 'tool_calls'],
      ['required', 'tool_calls'],
      ['auto', 'tool_calls']
    ] as const) {
      const fetcher = vi.fn<typeof fetch>(async () => mode === 'sse'
        ? new Response(sseBody, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
        : Response.json({ model: FREE_API_PROVIDERS.zro.model, choices: [{ finish_reason: 'stop', message: { content: null, tool_calls: [call] } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
      const source = new FreeApi('zro', { loadGrant: async () => grant, fetcher, preserveFinish: true });
      const app = createLocalApp(new Sources([source]));
      try {
        const res = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'zro', messages: request.messages, tools, tool_choice: choice })
        });
        expect(res.status).toBe(200);
        const body = await res.json() as { choices: [{ finish_reason: string; message: { tool_calls: unknown[] } }] };
        expect(body.choices[0].finish_reason).toBe(expectedFinish);
        expect(body.choices[0].message.tool_calls).toHaveLength(1);
      } finally {
        await source.close();
      }
    }
  }
});

it('surfaces upstream HTTP 400 and 422 tool_choice rejections on FreeApi without retrying unconstrained', async () => {
  const tools = [{ type: 'function' as const, function: { name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } } } } }];
  for (const status of [400, 422] as const) {
    for (const choice of ['required', { type: 'function', function: { name: 'read_file' } }] as const) {
      const sent: Record<string, unknown>[] = [];
      const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
        sent.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return Response.json({ error: { message: 'unsupported tool_choice' } }, { status });
      });
      const source = new FreeApi('zro', { loadGrant: async () => grant, fetcher });
      const app = createLocalApp(new Sources([source]));
      try {
        const res = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'zro', messages: request.messages, tools, tool_choice: choice })
        });
        expect(res.status).toBe(503);
        const body = await res.json() as { error: { code: string; message: string } };
        expect(body.error.code).toBe('upstream');
        expect(body.error.message).toContain(`HTTP ${status}`);
        expect(sent).toHaveLength(1);
        expect(sent[0]?.tool_choice).toEqual(choice);
      } finally {
        await source.close();
      }
    }
  }
});

// The standalone FreeApi contract stays as it was before the shared HTTP runner.
it('checks JSON usage once and accepts the verified reply', async () => {
  const verifyUsage = vi.fn((usage: Record<string, unknown>) => usage.prompt_tokens === 3);
  const source = new FreeApi('zro', { loadGrant: async () => grant, verifyUsage,
    fetcher: async () => Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'hi' } }], usage: { prompt_tokens: 3, completion_tokens: 2 } }) });
  await expect(source.complete(request, AbortSignal.timeout(1000))).resolves.toMatchObject({ text: 'hi' });
  expect(verifyUsage).toHaveBeenCalledOnce();
});

it.each([
  ['a tool_calls finish without a message', () => Response.json({ choices: [{ finish_reason: 'tool_calls' }] }), {}, { code: 'upstream', message: 'zro returned an invalid completion' }],
  ['a different model', () => Response.json({ model: 'other', choices: [{ message: { content: 'hi' } }] }), { expectedModel: 'expected' }, { code: 'upstream', message: 'zro returned a different model' }],
  ['a provider stream error event', () => new Response([
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '' }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ error: { type: 'server_error', code: 'upstream_stream_error', message: 'PRIVATE' } })}\n\n`
  ].join(''), { headers: { 'content-type': 'text/event-stream' } }), {}, { code: 'upstream', message: 'zro returned an invalid completion', diagnostics: undefined }],
  ['a refusal raised by the transport', () => { throw new SourceError('refused', 'transport refused'); }, {}, { code: 'upstream', message: 'zro endpoint is unavailable' }]
] as const)('keeps the standalone failure for %s', async (_label, reply, options, expected) => {
  const source = new FreeApi('zro', { loadGrant: async () => grant, fetcher: async () => reply(), ...options });
  await expect(source.complete(request, AbortSignal.timeout(1000))).rejects.toMatchObject(expected);
});

it('accepts a JSON reply larger than the shared route limit', async () => {
  const content = 'x'.repeat(5 * 1024 * 1024);
  const source = new FreeApi('zro', { loadGrant: async () => grant, fetcher: async () => Response.json({ choices: [{ finish_reason: 'stop', message: { content } }] }) });
  expect((await source.complete(request, AbortSignal.timeout(5000))).text).toHaveLength(content.length);
});

it('reports a response timeout after headers without diagnostics', async () => {
  const source = new FreeApi('zro', { loadGrant: async () => grant, timeout: 25,
    fetcher: async (_url, init) => new Response(new ReadableStream<Uint8Array>({
      start(controller) { init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason), { once: true }); }
    }), { headers: { 'Content-Type': 'application/json' } }) });
  const error = await source.complete(request, new AbortController().signal).catch(failure => failure);
  expect(error).toMatchObject({ code: 'timeout', message: 'zro endpoint is unavailable' });
  expect(error.diagnostics).toBeUndefined();
});

it.each(['caller', 'shutdown', 'timeout'] as const)('returns no reply when the %s stops the attempt while a JSON body is still arriving', async phase => {
  // The body ignores the abort signal, so only an abort-aware read can stop it.
  const body = () => new Response(new ReadableStream<Uint8Array>({
    async start(controller) {
      await new Promise(resolve => setTimeout(resolve, 60));
      controller.enqueue(new TextEncoder().encode(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: 'late' } }] })));
      controller.close();
    }
  }), { headers: { 'Content-Type': 'application/json' } });
  const source = new FreeApi('zro', { loadGrant: async () => grant, fetcher: async () => body(), timeout: phase === 'timeout' ? 20 : 1000 });
  const caller = new AbortController();
  const pending = source.complete(request, caller.signal);
  await new Promise(resolve => setTimeout(resolve, 10));
  if (phase === 'caller') caller.abort(new Error('caller cancellation fixture'));
  if (phase === 'shutdown') await source.close();
  if (phase === 'caller') await expect(pending).rejects.toThrow('caller cancellation fixture');
  else await expect(pending).rejects.toMatchObject(phase === 'shutdown'
    ? { code: 'cancelled', message: 'Free API probe closed' }
    : { code: 'timeout', message: 'zro endpoint is unavailable' });
});

it.each([
  ['a content_filter finish without a message', { choices: [{ finish_reason: 'content_filter' }] }, false, 'zro refused the request'],
  ['a top-level policy error', { model: 'other', error: { code: 'content_policy_violation' } }, true, 'zro refused the prompt']
] as const)('keeps the explicit refusal for %s', async (_label, reply, failingVerifier, message) => {
  const verifyModel = failingVerifier ? vi.fn(() => { throw new Error('verifier must not decide a refusal'); }) : undefined;
  const source = new FreeApi('zro', { loadGrant: async () => grant, ...(verifyModel ? { verifyModel } : {}), fetcher: async () => Response.json(reply) });
  await expect(source.complete(request, AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'refused', message });
});

it('accepts a JSON reply that starts with a UTF-8 byte order mark', async () => {
  const body = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: 'hi' } }] }))]);
  const source = new FreeApi('zro', { loadGrant: async () => grant, fetcher: async () => new Response(body, { headers: { 'Content-Type': 'application/json' } }) });
  await expect(source.complete(request, AbortSignal.timeout(1000))).resolves.toMatchObject({ text: 'hi' });
});
