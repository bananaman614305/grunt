import { registryWithPool } from './fixtures/model-registry.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { NUMES_DEEPSEEK_FLASH_CONSENT, recordDataSharingConsent } from './data-sharing.js';
import { FREE_API_PROVIDERS } from './free-api.js';
import { configure } from './source-factory.js';
import { Numes, NUMES_DEEPSEEK_FLASH_MODEL } from './numes.js';
import { randomUUID } from 'node:crypto';
import { Sources } from './source.js';
import { clampMaxTokens } from './source-contract.js';
import { withDiagnosticContext } from './diagnostic-types.js';
import type { DiagnosticEvent, DiagnosticSink } from './diagnostic-types.js';
import { withDataSharingOptOut } from './fixtures/data-sharing-opt-out.js';

const { model } = FREE_API_PROVIDERS.numes;
const request = {
  model: 'numes', messages: [{ role: 'user', content: 'Hello' }],
  tools: [], cwd: '/', stream: false, maxTokens: 128
};
const zeroCap = { disabled: false, is_management_key: false, limit: 0, limit_remaining: 0, billing_currency: 'USD', limit_reset: null };
const offer = { id: model, context_length: 1048576, pricing: { prompt: '0', completion: '0', request: '0' }, supported_parameters: ['tools'] };
const deepSeekEndpoint = 'amazee-ai-5149fc8341b341f3a6ebe026ae44f7c7/token-factory-df2d2988c4514d66a143237f387d4e64';
const endpoint = { ...offer, tag: deepSeekEndpoint, billing_currency: 'USD', max_prompt_tokens: 917504, supported_parameters: ['tools', 'max_tokens'] };
let directory: string;

function source(fetcher: typeof fetch, deepSeekFlash = false, useCatalogFixture = true, pool = [model, NUMES_DEEPSEEK_FLASH_MODEL], offers = [offer]) {
  const withCatalog: typeof fetch = (url, init) => useCatalogFixture && String(url).endsWith('/models')
    ? Promise.resolve(Response.json({ data: offers })) : fetcher(url, init);
  return new Numes({ directory, registry: () => registryWithPool('numes', pool), fetcher: withCatalog, deepSeekFlash, loadGrant: async () => ({ base_url: 'https://api.numes.ai', token: 'test-token' }) });
}

function exactEndpoint(details = endpoint, capturedAt = Date.now(), stale = false) {
  return Response.json({ data: { id: NUMES_DEEPSEEK_FLASH_MODEL, endpoints: [details] } }, {
    headers: { 'X-Catalogue-Supply-Captured-At': new Date(capturedAt).toISOString(), 'X-Catalogue-Stale': String(stale) }
  });
}

function streamResponse(responseModel: string, usages: Record<string, unknown>[]) {
  const frames = [
    { model: responseModel, choices: [{ index: 0, delta: { reasoning_content: 'thinking' } }], usage: null },
    { choices: [{ index: 0, delta: { content: 'Hello' } }] },
    { choices: [{ index: 0, finish_reason: 'stop' }] },
    ...usages.map(usage => ({ usage }))
  ];
  const wire = frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n';
  return new Response(wire, { headers: { 'content-type': 'text/event-stream' } });
}

beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), 'numes-test-')); });
afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

it('does not look up the key or send inference under the setup opt-out', async () => {
  await withDataSharingOptOut(async () => {
    const fetcher = vi.fn<typeof fetch>();
    const numes = source(fetcher);
    await expect(numes.available()).resolves.toBe(false);
    await expect(numes.complete(request, new AbortController().signal)).rejects.toMatchObject({ code: 'refused', failureCause: 'unconfigured' });
    expect(fetcher).not.toHaveBeenCalled();
  });
});

it('checks for the exact free tool-capable offer and a zero spending cap', async () => {
  await recordDataSharingConsent(directory, ['numes']);
  const fetcher = vi.fn<typeof fetch>()
    .mockImplementationOnce(async () => Response.json({ data: zeroCap }))
    .mockImplementationOnce(async () => Response.json({ data: [offer] }))
    .mockImplementationOnce(async () => Response.json({ data: zeroCap }))
    .mockImplementationOnce(async () => Response.json({ data: [{ ...offer, pricing: { ...offer.pricing, request: '0.001' } }] }));
  const numes = source(fetcher, false, false);
  await expect(numes.available()).resolves.toBe(true);
  await expect(numes.available()).resolves.toBe(false);
});

it('accepts a key without a spending cap, since requests still pin zero prices', async () => {
  await recordDataSharingConsent(directory, ['numes']);
  const fetcher = vi.fn<typeof fetch>(async url => String(url).endsWith('/key')
    ? Response.json({ data: { ...zeroCap, limit: null, limit_remaining: null } }) : Response.json({ data: [offer] }));
  const numes = source(fetcher); expect(await numes.available()).toBe(true); await numes.close();
});

it('fails closed if the same key has been disabled', async () => {
  await recordDataSharingConsent(directory, ['numes']);
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ data: { ...zeroCap, disabled: true } }));
  await expect(source(fetcher).complete(request, new AbortController().signal)).rejects.toMatchObject({ code: 'refused' });
  expect(fetcher).toHaveBeenCalledExactlyOnceWith('https://api.numes.ai/api/v1/key', expect.objectContaining({ redirect: 'error' }));
});

it('pins model and prices and returns native tool calls only for an exact zero-cost response', async () => {
  await recordDataSharingConsent(directory, ['numes']);
  const calls = [{ id: 'call_1', type: 'function', function: { name: 'scout_probe', arguments: '{"value":"ok"}' } }];
  const fetcher = vi.fn<typeof fetch>()
    .mockImplementationOnce(async () => Response.json({ data: zeroCap }))
    .mockImplementationOnce(async () => Response.json({ model, choices: [{ message: { content: null, tool_calls: calls } }],
      usage: { cost: 0, prompt_tokens: 24, completion_tokens: 10 } }));
  const tools = [{ type: 'function', function: { name: 'scout_probe', parameters: { type: 'object' } } }];
  await expect(source(fetcher, false, true, [model]).complete({ ...request, tools }, new AbortController().signal)).resolves
    .toMatchObject({ calls, inputTokens: 24, outputTokens: 10 });
  const [, init] = fetcher.mock.calls[1]!;
  expect(JSON.parse(String(init?.body))).toMatchObject({ model, tools, provider: { max_price: { prompt: 0, completion: 0 } } });
});

it.each([[undefined, undefined], ['120', 120]])('honors a Numes account retry hint without inventing a delay for upstream capacity', async (header, retryAfter) => {
  await recordDataSharingConsent(directory, ['numes']);
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ data: zeroCap }))
    .mockResolvedValueOnce(Response.json({ error: { metadata: { error_type: 'rate_limited' } } }, {
      status: 429, ...(header === undefined ? {} : { headers: { 'Retry-After': header } })
    }));
  await expect(source(fetcher, false, true, [model]).complete(request, new AbortController().signal)).rejects.toMatchObject({ code: 'quota', retryAfter });
});

it('rejects model mismatch and nonzero settled cost', async () => {
  await recordDataSharingConsent(directory, ['numes']);
  const fetcher = vi.fn<typeof fetch>();
  for (const [responseModel, cost] of [['deepseek/deepseek-v4.1-flash:free', 0], [model, 0.001]]) {
    fetcher.mockImplementationOnce(async () => Response.json({ data: zeroCap }))
      .mockImplementationOnce(async () => Response.json({ model: responseModel, choices: [{ message: { content: 'hello' } }], usage: { cost } }));
  }
  const numes = source(fetcher, false, true, [model]);
  await expect(numes.complete(request, new AbortController().signal)).rejects.toThrow('HTTP 502');
  await expect(numes.complete(request, new AbortController().signal)).rejects.toThrow('HTTP 502');
});

it.each([false, true])('reports upstream progress and accepts zero-cost SSE for the selected route (DeepSeek: %s)', async deepSeekFlash => {
  await recordDataSharingConsent(directory, [deepSeekFlash ? NUMES_DEEPSEEK_FLASH_CONSENT : 'numes']);
  const selected = deepSeekFlash ? NUMES_DEEPSEEK_FLASH_MODEL : model;
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ data: zeroCap }));
  if (deepSeekFlash) fetcher.mockResolvedValueOnce(exactEndpoint());
  fetcher.mockResolvedValueOnce(streamResponse(selected.slice(0, -':free'.length), [{ cost: 0, prompt_tokens: 24, completion_tokens: 10 }]));
  const adapter = source(fetcher, deepSeekFlash, true, deepSeekFlash ? [model, NUMES_DEEPSEEK_FLASH_MODEL] : [model]), progress = vi.fn();
  try {
    await expect(adapter.complete(request, AbortSignal.timeout(1000), progress))
      .resolves.toEqual({ text: 'Hello', reasoning: 'thinking', inputTokens: 24, outputTokens: 10 });
    expect(progress).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(fetcher.mock.calls.at(-1)?.[1]?.body))).toMatchObject({
      model: selected, stream: true, stream_options: { include_usage: true }
    });
  } finally { await adapter.close(); }
});

it.each([
  { responseModel: model, usages: [{ cost: 0 }], accepted: true },
  { responseModel: model, usages: [], accepted: false },
  { responseModel: model, usages: [{ cost: '0' }], accepted: false },
  { responseModel: model, usages: [{ cost: 0.001 }, { cost: 0 }], accepted: false },
  { responseModel: NUMES_DEEPSEEK_FLASH_MODEL, usages: [{ cost: 0 }], accepted: false }
])('buffers client text until the model and every reported cost pass verification (%j)', async ({ responseModel, usages, accepted }) => {
  await recordDataSharingConsent(directory, ['numes']);
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ data: zeroCap }))
    .mockResolvedValueOnce(streamResponse(responseModel, usages));
  const pool = new Sources([source(fetcher, false, true, [model])]), onText = vi.fn();
  try {
    const pending = pool.complete({ ...request, stream: true }, AbortSignal.timeout(1000), onText);
    if (accepted) await expect(pending).resolves.toMatchObject({ text: 'Hello' });
    else await expect(pending).rejects.toMatchObject({ code: 'upstream' });
    expect(onText).not.toHaveBeenCalled();
  } finally { await pool.close(); }
});

it('allows the private Flash selector only in an exact Numes configuration', async () => {
  const env = { GRUNT_CONFIG_DIR: directory, GRUNT_SOURCES: 'numes' };
  const primary = configure(env);
  const selected = configure({ ...env, GRUNT_NUMES_MODEL: NUMES_DEEPSEEK_FLASH_MODEL });
  expect(primary.sources.map(adapter => adapter.id)).toEqual(['numes']);
  expect(selected.sources.map(adapter => adapter.id)).toEqual(['numes']);
  expect(primary.status().sources.find(adapter => adapter.id === 'numes')).toMatchObject({ model: 'Free model rotation' });
  expect(selected.status().sources.find(adapter => adapter.id === 'numes')).toMatchObject({ model: 'Free model rotation' });
  expect(() => configure({ ...env, GRUNT_NUMES_MODEL: NUMES_DEEPSEEK_FLASH_MODEL.slice(0, -5) })).toThrow('exact Numes-only');
  expect(() => configure({ ...env, GRUNT_SOURCES: 'numes,zro', GRUNT_NUMES_MODEL: NUMES_DEEPSEEK_FLASH_MODEL })).toThrow('exact Numes-only');
  await Promise.all([primary.close(), selected.close()]);
});

it('rechecks the exact USD endpoint then sends a pinned zero-price Flash request', async () => {
  await recordDataSharingConsent(directory, [NUMES_DEEPSEEK_FLASH_CONSENT]);
  const calls = [{ id: 'call_1', type: 'function', function: { name: 'scout_probe', arguments: '{}' } }];
  const tools = [{ type: 'function', function: { name: 'scout_probe', parameters: { type: 'object' } } }];
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ data: zeroCap }))
    .mockResolvedValueOnce(exactEndpoint())
    .mockResolvedValueOnce(Response.json({ model: NUMES_DEEPSEEK_FLASH_MODEL, choices: [{ message: { content: null, tool_calls: calls } }], usage: { cost: 0 } }));
  await expect(source(fetcher, true).complete({ ...request, tools }, new AbortController().signal)).resolves.toMatchObject({ calls });
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
    'https://api.numes.ai/api/v1/key', `https://api.numes.ai/api/v1/models/${NUMES_DEEPSEEK_FLASH_MODEL}/endpoints`,
    'https://api.numes.ai/api/v1/chat/completions'
  ]);
  expect(JSON.parse(String(fetcher.mock.calls[2]?.[1]?.body))).toMatchObject({
    model: NUMES_DEEPSEEK_FLASH_MODEL, tools, provider: { max_price: { prompt: 0, completion: 0 }, require_parameters: true,
      only: [deepSeekEndpoint], allow_fallbacks: false }
  });
});

it.each([
  () => exactEndpoint({ ...endpoint, tag: 'unverified/endpoint' }),
  () => exactEndpoint({ ...endpoint, max_prompt_tokens: 199999 }),
  () => exactEndpoint({ ...endpoint, pricing: { ...endpoint.pricing, request: '0.001' } }),
  () => exactEndpoint(endpoint, Date.now() - 61_000),
  () => exactEndpoint(endpoint, Date.now(), true)
])('skips Flash inference for an ineligible or stale endpoint', async endpointResponse => {
  await recordDataSharingConsent(directory, [NUMES_DEEPSEEK_FLASH_CONSENT]);
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ data: zeroCap }))
    .mockResolvedValueOnce(endpointResponse());
  await expect(source(fetcher, true).complete(request, new AbortController().signal)).rejects.toMatchObject({ code: 'upstream' });
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('selects the verified DeepSeek route on the next request after an unhinted upstream limit', async () => {
  await recordDataSharingConsent(directory, ['numes', NUMES_DEEPSEEK_FLASH_CONSENT]);
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ data: zeroCap }))
    .mockResolvedValueOnce(exactEndpoint())
    .mockResolvedValueOnce(Response.json({ error: { metadata: { error_type: 'rate_limited' } } }, { status: 429 }))
    .mockResolvedValueOnce(Response.json({ data: zeroCap }))
    .mockResolvedValueOnce(exactEndpoint())
    .mockResolvedValueOnce(Response.json({ model: NUMES_DEEPSEEK_FLASH_MODEL, choices: [{ message: { content: 'hello' } }], usage: { cost: 0 } }));
  const numes = source(fetcher, false, true, undefined, [{ ...offer, id: NUMES_DEEPSEEK_FLASH_MODEL }, offer]);
  const signal = new AbortController().signal;
  await expect(numes.complete(request, signal)).rejects.toMatchObject({ code: 'quota', retryAfter: undefined });
  expect(fetcher).toHaveBeenCalledTimes(3);
  await expect(numes.complete(request, signal)).resolves.toMatchObject({ text: 'hello' });
  expect(fetcher).toHaveBeenCalledTimes(6);
  expect(JSON.parse(String(fetcher.mock.calls[2]?.[1]?.body)).model).toBe(NUMES_DEEPSEEK_FLASH_MODEL);
  expect(JSON.parse(String(fetcher.mock.calls[5]?.[1]?.body)).model).toBe(NUMES_DEEPSEEK_FLASH_MODEL);
});

it('keeps using GLM when the exact DeepSeek endpoint is missing', async () => {
  await recordDataSharingConsent(directory, ['numes', NUMES_DEEPSEEK_FLASH_CONSENT]);
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ data: zeroCap }))
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(Response.json({ model, choices: [{ message: { content: 'hello' } }], usage: { cost: 0 } }));
  const numes = source(fetcher, false, true, undefined, [{ ...offer, id: NUMES_DEEPSEEK_FLASH_MODEL }, offer]);
  await expect(numes.complete(request, new AbortController().signal)).resolves.toMatchObject({ text: 'hello' });
  expect(JSON.parse(String(fetcher.mock.calls[2]?.[1]?.body)).model).toBe(model);
});

it.each([{ billing_currency: 'BTC' }, { limit_reset: 'daily' }])('blocks DeepSeek for an ineligible zero-cap key', async fields => {
  await recordDataSharingConsent(directory, ['numes', NUMES_DEEPSEEK_FLASH_CONSENT]);
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ data: { ...zeroCap, ...fields } }))
    .mockResolvedValueOnce(Response.json({ data: { ...zeroCap, ...fields } }))
    .mockResolvedValueOnce(Response.json({ model, choices: [{ message: { content: 'hello' } }], usage: { cost: 0 } }));
  const signal = new AbortController().signal;
  await expect(source(fetcher, true).complete(request, signal)).rejects.toMatchObject({ code: 'refused' });
  await expect(source(fetcher).complete(request, signal)).resolves.toMatchObject({ text: 'hello' });
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
    'https://api.numes.ai/api/v1/key', 'https://api.numes.ai/api/v1/key', 'https://api.numes.ai/api/v1/chat/completions'
  ]);
  expect(JSON.parse(String(fetcher.mock.calls[2]?.[1]?.body)).model).toBe(model);
});

it('shares overlapping account and catalog reads while preserving independent admission cancellation', async () => {
  await recordDataSharingConsent(directory, ['numes']); let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; }); let accountSignal!: AbortSignal;
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    if (String(url).endsWith('/key')) { accountSignal = init!.signal!; await gate; return Response.json({ data: zeroCap }); }
    return Response.json({ data: [offer] });
  });
  const numes = source(fetcher, false, false), cancelled = new AbortController();
  const first = numes.available(cancelled.signal), second = numes.available();
  try {
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    cancelled.abort(); expect(await first).toBe(false); expect(accountSignal.aborted).toBe(false);
    release(); expect(await second).toBe(true); expect(fetcher).toHaveBeenCalledTimes(2);
    expect(await numes.available()).toBe(true); expect(fetcher).toHaveBeenCalledTimes(4);
  } finally { release(); await Promise.allSettled([first, second]); await numes.close(); }
});

it('does not cache a completed key check when the next completion sees a disabled key', async () => {
  await recordDataSharingConsent(directory, ['numes']); let allowed = true;
  const fetcher = vi.fn<typeof fetch>(async url => {
    if (String(url).endsWith('/key')) return Response.json({ data: { ...zeroCap, disabled: !allowed } });
    if (String(url).endsWith('/models')) return Response.json({ data: [offer] });
    throw new Error('Inference must not run');
  });
  const numes = source(fetcher); expect(await numes.available()).toBe(true); allowed = false;
  await expect(numes.complete(request, new AbortController().signal)).rejects.toMatchObject({ code: 'refused' });
  expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith('/key'))).toHaveLength(2);
  expect(fetcher.mock.calls.some(([url]) => String(url).endsWith('/chat/completions'))).toBe(false);
  await numes.close();
});

it('keeps failed main catalog admission closed even when optional Flash consent exists', async () => {
  await recordDataSharingConsent(directory, ['numes', NUMES_DEEPSEEK_FLASH_CONSENT]);
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ data: zeroCap }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }));
  const numes = source(fetcher, false, false); expect(await numes.available()).toBe(false);
  expect(fetcher).toHaveBeenCalledTimes(2); await numes.close();
});

it('selects and dispatches a qualifying zero-price GLM 5.4 offer under dynamic scored selection', async () => {
  await recordDataSharingConsent(directory, ['numes']);
  const glm54 = 'z-ai/glm-5.4:free';
  const paidKimi = { ...offer, id: 'moonshotai/kimi-k3.1-pro:free', pricing: { prompt: '0.001', completion: '0.002' } };
  const freeGlm54 = { ...offer, id: glm54 };
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    if (String(url).endsWith('/key')) return Response.json({ data: zeroCap });
    if (String(url).endsWith('/models')) return Response.json({ data: [paidKimi, freeGlm54, offer] });
    const body = JSON.parse(String(init?.body)) as { model: string };
    return Response.json({ model: body.model, choices: [{ message: { content: 'ok' } }], usage: { cost: 0 } });
  });
  const numes = new Numes({
    directory,
    fetcher,
    loadGrant: async () => ({ base_url: 'https://api.numes.ai', token: 'test-token' })
  });
  try {
    expect(await numes.available()).toBe(true);
    await expect(numes.complete(request, new AbortController().signal)).resolves.toMatchObject({ text: 'ok' });
    const post = fetcher.mock.calls.find(([url]) => String(url).endsWith('/chat/completions'));
    expect(JSON.parse(String(post?.[1]?.body))).toMatchObject({
      model: glm54,
      provider: { max_price: { prompt: 0, completion: 0 }, require_parameters: true }
    });
  } finally {
    await numes.close();
  }
});

it('clamps outgoing max_tokens and attempt diagnostics against live Numes catalog and DeepSeek endpoint limits', async () => {
  await recordDataSharingConsent(directory, ['numes', NUMES_DEEPSEEK_FLASH_CONSENT]);
  const cappedOffer = { ...offer, context_length: 200_000, maximum_output_length: 16384, top_provider: { max_completion_tokens: null } };
  const cappedFetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ data: zeroCap }))
    .mockResolvedValueOnce(Response.json({ model, choices: [{ message: { content: 'ok' } }], usage: { cost: 0, prompt_tokens: 12, completion_tokens: 4 } }));
  const cappedNumes = source(cappedFetcher, false, true, [model], [cappedOffer]);
  const events: DiagnosticEvent[] = [];
  const sink: DiagnosticSink = { record: event => events.push(event), setQueuePosition: () => {}, setAttemptProgress: () => {} };
  try {
    await withDiagnosticContext({ requestId: randomUUID(), kind: 'user', attemptId: randomUUID(), sink }, () =>
      cappedNumes.complete({ ...request, maxTokens: 65536 }, AbortSignal.timeout(1000)));
    expect(JSON.parse(String(cappedFetcher.mock.calls[1]?.[1]?.body)).max_tokens).toBe(16384);
    const dispatch = events.find(event => event.type === 'attempt.dispatch');
    expect(dispatch).toMatchObject({ model, maxOutputTokens: 16384 });
  } finally {
    await cappedNumes.close();
  }

  const headroomOffer = { ...offer, context_length: 200_000 };
  const longMessages = [{ role: 'user', content: 'x'.repeat(500_000) }];
  const expectedClamped = clampMaxTokens({ messages: longMessages, tools: [], maxTokens: 65536 }, { contextWindow: 200_000 })!;
  expect(expectedClamped).toBeLessThan(65536);
  const headroomFetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ data: zeroCap }))
    .mockResolvedValueOnce(Response.json({ model, choices: [{ message: { content: 'short' } }], usage: { cost: 0 } }))
    .mockResolvedValueOnce(Response.json({ data: zeroCap }))
    .mockResolvedValueOnce(Response.json({ model, choices: [{ message: { content: 'long' } }], usage: { cost: 0 } }));
  const headroomNumes = source(headroomFetcher, false, true, [model], [headroomOffer]);
  try {
    await headroomNumes.complete({ ...request, maxTokens: 65536 }, AbortSignal.timeout(1000));
    expect(JSON.parse(String(headroomFetcher.mock.calls[1]?.[1]?.body)).max_tokens).toBe(65536);
    await headroomNumes.complete({ ...request, messages: longMessages, maxTokens: 65536 }, AbortSignal.timeout(1000));
    expect(JSON.parse(String(headroomFetcher.mock.calls[3]?.[1]?.body)).max_tokens).toBe(expectedClamped);
  } finally {
    await headroomNumes.close();
  }

  const dsFetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ data: zeroCap }))
    .mockResolvedValueOnce(exactEndpoint({ ...endpoint, context_length: 200_000, maximum_output_length: 16384, top_provider: { max_completion_tokens: null } } as typeof endpoint))
    .mockResolvedValueOnce(Response.json({ model: NUMES_DEEPSEEK_FLASH_MODEL, choices: [{ message: { content: 'ds' } }], usage: { cost: 0 } }));
  const dsNumes = source(dsFetcher, true);
  try {
    await dsNumes.complete({ ...request, maxTokens: 65536 }, AbortSignal.timeout(1000));
    expect(JSON.parse(String(dsFetcher.mock.calls[2]?.[1]?.body)).max_tokens).toBe(16384);
  } finally {
    await dsNumes.close();
  }

  // Pinned DeepSeek endpoint limits take precedence over a lower cap on the representative /models row.
  const pinnedOffer = { ...offer, id: NUMES_DEEPSEEK_FLASH_MODEL, context_length: 200_000, maximum_output_length: 16384, top_provider: { max_completion_tokens: null } };
  const pinnedFetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ data: zeroCap }))
    .mockResolvedValueOnce(exactEndpoint({ ...endpoint, context_length: 200_000, maximum_output_length: 65536 } as typeof endpoint))
    .mockResolvedValueOnce(Response.json({ model: NUMES_DEEPSEEK_FLASH_MODEL, choices: [{ message: { content: 'full' } }], usage: { cost: 0 } }))
    .mockResolvedValueOnce(Response.json({ data: zeroCap }))
    .mockResolvedValueOnce(exactEndpoint({ ...endpoint, context_length: 200_000, maximum_output_length: 32768 } as typeof endpoint))
    .mockResolvedValueOnce(Response.json({ model: NUMES_DEEPSEEK_FLASH_MODEL, choices: [{ message: { content: 'capped' } }], usage: { cost: 0 } }));
  const pinnedNumes = source(pinnedFetcher, false, true, [NUMES_DEEPSEEK_FLASH_MODEL], [pinnedOffer]);
  try {
    await pinnedNumes.complete({ ...request, maxTokens: 65536 }, AbortSignal.timeout(1000));
    expect(JSON.parse(String(pinnedFetcher.mock.calls[2]?.[1]?.body)).max_tokens).toBe(65536);
    await pinnedNumes.complete({ ...request, maxTokens: 65536 }, AbortSignal.timeout(1000));
    expect(JSON.parse(String(pinnedFetcher.mock.calls[5]?.[1]?.body)).max_tokens).toBe(32768);
  } finally {
    await pinnedNumes.close();
  }
});
