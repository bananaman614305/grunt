import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createLocalApp } from './api.js';
import { recordDataSharingConsent } from './data-sharing.js';
import { configure } from './source-factory.js';
import { writePrivateProviderGrant } from './provider-grant.js';
import { bundledDeclarativeEntry, DeclarativeApi } from './declarative-api.js';
import { MAX_BENCH_SECONDS } from './routing-history.js';
import { mockDeclarativeFetch } from './fixtures/declarative-transport.js';
import { withDataSharingOptOut } from './fixtures/data-sharing-opt-out.js';

const darusAdapter = bundledDeclarativeEntry('darus')!;
const DARUS_HOST = 'gtw.ai.id';
const DARUS_MODEL = 'gtw/deepseek-deepseek-v4.1-flash-gatewayai-FREE';

const now = Date.parse('2026-11-20T04:00:00Z');
let directory: string;
const grant = { base_url: `https://${DARUS_HOST}`, token: 'synthetic-key' };
const offer = () => ({ id: DARUS_MODEL, free: true, owned_by: 'GatewayAI' });
const status = () => ({ eligible: true, day: '2026-11-20', allowance: 10000000, used: 0, remaining: 10000000, balance: 0,
  protectBalance: true, multiplier: 1, tier: { key: 'FREE', tpd: 10000000, minBalance: 0 } });
const request = () => ({ model: 'darus', messages: [{ role: 'user', content: 'Synthetic hello' }], tools: [], cwd: directory, stream: false });
const response = () => ({ model: DARUS_MODEL, choices: [{ message: { content: 'Hello' }, finish_reason: 'stop' }], usage: { prompt_tokens: 201100, completion_tokens: 2 } });
function transport(account: unknown = status(), model: unknown = offer(), answer: unknown = response()) {
  return vi.fn<typeof fetch>(async url => String(url).endsWith('/v1/tpd') ? Response.json({ status: account })
    : String(url).endsWith('/v1/models') ? Response.json({ data: [model] }) : Response.json(answer));
}
const source = (fetcher: typeof fetch, access = grant) => new DeclarativeApi('darus', { adapter: () => darusAdapter, directory, fetcher, now: () => now, loadGrant: async () => access });
beforeEach(async () => { vi.spyOn(Date, 'now').mockReturnValue(now); directory = await mkdtemp(join(tmpdir(), 'darus-test-')); });
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllGlobals(); await rm(directory, { recursive: true, force: true }); });

it('does not send account metadata or prompts under the setup opt-out', async () => {
  await withDataSharingOptOut(async () => {
    const fetcher = transport();
    await expect(source(fetcher).complete(request(), AbortSignal.timeout(2000))).rejects.toMatchObject({ code: 'refused' });
    expect(fetcher).not.toHaveBeenCalled();
  });
});
it('pins the free route and protects a nonempty wallet without drawing credit', async () => {
  await recordDataSharingConsent(directory, ['darus']);
  const fetcher = transport({ ...status(), balance: 9000000 });
  await expect(source(fetcher).complete(request(), AbortSignal.timeout(2000))).resolves.toEqual({ text: 'Hello', inputTokens: 201100, outputTokens: 2 });
  expect(fetcher.mock.calls.map(([url]) => String(url).split('/').at(-1))).toEqual(['models', 'tpd', 'completions']);
  const body = JSON.parse(String(fetcher.mock.calls.at(-1)![1]?.body));
  expect(body).toMatchObject({ model: DARUS_MODEL, stream: false });
  expect(body).not.toHaveProperty('max_tokens');
  expect(body).not.toHaveProperty('stream_options');
  expect(fetcher.mock.calls.some(([url]) => /check.?in|reward|wallet|topup/i.test(String(url)))).toBe(false);
});
it.each([
  { protectBalance: false }, { protectBalance: undefined }, { eligible: false }, { eligible: undefined },
  { day: '2026-11-19' }, { tier: { key: 'PAID', tpd: 10000000, minBalance: 0 } },
  { tier: { key: 'FREE', tpd: 10000000, minBalance: 1 } }, { allowance: 20000000 }, { used: -1 },
  { remaining: 20000000 }, { remaining: '10000000' }, { multiplier: 2 }, { balance: null }
])('refuses unsafe, stale or inconsistent entitlement before inference: %j', async patch => {
  await recordDataSharingConsent(directory, ['darus']);
  const fetcher = transport({ ...status(), ...patch });
  await expect(source(fetcher).complete(request(), AbortSignal.timeout(2000))).rejects.toMatchObject({ code: 'refused' });
  expect(fetcher.mock.calls).toHaveLength(2);
});
it('reports known daily exhaustion until the next UTC midnight, preserving window metadata', async () => {
  await recordDataSharingConsent(directory, ['darus']);
  const fetcher = transport({ ...status(), used: 10000000, remaining: 0 }), adapter = source(fetcher);
  await expect(adapter.complete(request(), AbortSignal.timeout(2000))).rejects.toMatchObject({ code: 'quota', retryAfter: 72000 });
  expect(adapter.quotaWindow()).toEqual({ startedAt: Date.parse('2026-11-20T00:00:00Z'), resetAt: Date.parse('2026-11-21T00:00:00Z') });
  expect(fetcher.mock.calls).toHaveLength(2);
});
it('shows the daily refill time in status while routing benches the exhausted counter briefly', async () => {
  await recordDataSharingConsent(directory, ['darus']);
  await writePrivateProviderGrant('darus', grant, directory);
  const fetcher = transport({ ...status(), used: 10000000, remaining: 0 });
  mockDeclarativeFetch(fetcher);
  const sources = configure({ GRUNT_CONFIG_DIR: directory, GRUNT_SOURCES: 'darus' });
  try {
    // The daily counter is the source's own reading: status shows the refill, routing benches briefly.
    await expect(sources.complete({ ...request(), model: 'grunt' }, AbortSignal.timeout(2000))).rejects.toMatchObject({ code: 'quota', retryAfter: MAX_BENCH_SECONDS });
    const row = sources.status().sources.find(row => row.id === 'darus');
    expect(row).toMatchObject({ state: 'limited', errorCode: 'quota', quotaWindow: { resetAt: Date.parse('2026-11-21T00:00:00Z') } });
    expect(row!.retryAt).toBeLessThan(Date.parse('2026-11-21T00:00:00Z'));
    // The admission read and the request's own preflight read; no completion is sent.
    expect(fetcher.mock.calls).toHaveLength(4);
    expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith('/v1/chat/completions'))).toHaveLength(0);
  } finally { await sources.close(); }
});
it('defers an oversized request until refill without spending the small remaining allowance', async () => {
  await recordDataSharingConsent(directory, ['darus']);
  const fetcher = transport({ ...status(), used: 9999990, remaining: 10 });
  await expect(source(fetcher).complete(request(), AbortSignal.timeout(2000))).rejects.toMatchObject({ code: 'quota', retryAfter: 72000 });
  expect(fetcher.mock.calls).toHaveLength(2);
});
it.each(['X-Darus-Model-Failover', 'X-GatewayAI-Model-Failover'])('refuses %s even if the body repeats the requested alias', async header => {
  await recordDataSharingConsent(directory, ['darus']);
  const normal = transport(), fetcher: typeof fetch = async (url, init) => String(url).endsWith('/chat/completions')
    ? Response.json(response(), { headers: { [header]: 'another-model' } }) : normal(url, init);
  await expect(source(fetcher).complete(request(), AbortSignal.timeout(2000))).rejects.toMatchObject({ code: 'refused' });
});
it.each([
  { ...offer(), free: false },
  { ...offer(), id: DARUS_MODEL.replace('-FREE', ''), pricing: { prompt: 0.1 } },
  { ...offer(), id: 'gtw/deepseek-v4-pro-0813-FREE' },
  { ...offer(), owned_by: 'Darus Gateway' }
])('rejects a changed free model catalog: %j', async model => {
  await recordDataSharingConsent(directory, ['darus']);
  const fetcher = transport(status(), model);
  expect(await source(fetcher).available()).toBe(false);
  expect(fetcher.mock.calls.every(([input]) => !String(input).endsWith('/chat/completions'))).toBe(true);
});

it.each([
  'darus/deepseek-v4.1-flash-1017-FREE',
  'gtw/deepseek-v4.1-flash-1017-eco-FREE',
  'gtw/glm-5.3-flash-gatewayai-FREE',
  DARUS_MODEL
])('dispatches the live Darus catalog ID %s without a registry change', async model => {
  const fetcher = transport(status(), { ...offer(), id: model }, { ...response(), model });
  await expect(source(fetcher).complete(request(), AbortSignal.timeout(2000))).resolves.toMatchObject({ text: 'Hello' });
  expect(JSON.parse(String(fetcher.mock.calls.at(-1)?.[1]?.body)).model).toBe(model);
});
it.each(['https://example.test', 'https://gateway.darusalfatah.id'])('refuses the grant origin %s without sending credentials', async base_url => {
  await recordDataSharingConsent(directory, ['darus']);
  const fetcher = transport();
  expect(await source(fetcher, { ...grant, base_url }).available()).toBe(false);
  expect(fetcher).not.toHaveBeenCalled();
});
it('assembles native SSE function fragments and usage, without executing a tool', async () => {
  await recordDataSharingConsent(directory, ['darus']);
  const chunks = [
    { model: DARUS_MODEL, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'scout_probe', arguments: '{"nonce":' } }] }, finish_reason: null }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"test"}' } }] }, finish_reason: 'tool_calls' }] },
    { choices: [], usage: { prompt_tokens: 52, completion_tokens: 9 } }
  ];
  const normal = transport(), fetcher: typeof fetch = async (url, init) => String(url).endsWith('/chat/completions')
    ? new Response(chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } }) : normal(url, init);
  await expect(source(fetcher).complete({ ...request(), tools: [{ type: 'function', function: { name: 'scout_probe', parameters: { type: 'object' } } }] }, AbortSignal.timeout(2000))).resolves.toEqual({
    text: '', calls: [{ id: 'c1', type: 'function', function: { name: 'scout_probe', arguments: '{"nonce":"test"}' } }], inputTokens: 52, outputTokens: 9
  });
});
it('returns a native JSON tool call with exact model attribution and usage', async () => {
  await recordDataSharingConsent(directory, ['darus']);
  const calls = [{ id: 'c1', type: 'function', function: { name: 'scout_probe', arguments: '{"nonce":"test"}' } }];
  const fetcher = transport(status(), offer(), { model: DARUS_MODEL,
    choices: [{ message: { content: null, tool_calls: calls }, finish_reason: 'tool_calls' }],
    usage: { prompt_tokens: 52, completion_tokens: 9 } });
  await expect(source(fetcher).complete({ ...request(), tools: [{ type: 'function', function: { name: 'scout_probe', parameters: { type: 'object' } } }] }, AbortSignal.timeout(2000))).resolves.toEqual({
    text: '', calls, inputTokens: 52, outputTokens: 9
  });
  expect(JSON.parse(String(fetcher.mock.calls.at(-1)![1]?.body))).toMatchObject({ model: DARUS_MODEL, stream: false });
});
it.each([
  { ...response(), model: 'paid-model' },
  { model: DARUS_MODEL, choices: [{ message: { content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'probe', arguments: '{broken' } }] }, finish_reason: 'tool_calls' }] },
  { ...response(), choices: [{ message: { content: 'partial' }, finish_reason: null }] }
])('rejects changed model identities and malformed/truncated completions', async answer => {
  await recordDataSharingConsent(directory, ['darus']);
  await expect(source(transport(status(), offer(), answer)).complete(request(), AbortSignal.timeout(2000))).rejects.toMatchObject({ code: 'upstream' });
});
it('cancels a pending response body and never returns partial output', async () => {
  await recordDataSharingConsent(directory, ['darus']);
  let cancelled = false;
  const normal = transport(), controller = new AbortController();
  const fetcher: typeof fetch = async (url, init) => String(url).endsWith('/chat/completions')
    ? new Response(new ReadableStream({ cancel() { cancelled = true; } }), { headers: { 'content-type': 'text/event-stream' } }) : normal(url, init);
  const work = source(fetcher).complete(request(), controller.signal);
  await vi.waitFor(() => expect(normal.mock.calls).toHaveLength(2));
  await new Promise(resolve => setTimeout(resolve, 0));
  controller.abort();
  await expect(work).rejects.toBeDefined();
  expect(cancelled).toBe(true);
});
it('routes requests through the exact GatewayAI model and rechecks Protect Balance after success', async () => {
  await recordDataSharingConsent(directory, ['darus']);
  await writePrivateProviderGrant('darus', grant, directory);
  let protectBalance = true;
  const normal = transport();
  const fetcher = vi.fn<typeof fetch>(async (url, init) => String(url).endsWith('/v1/tpd')
    ? Response.json({ status: { ...status(), balance: 9000000, protectBalance } }) : normal(url, init));
  mockDeclarativeFetch(fetcher);
  const sources = configure({ GRUNT_CONFIG_DIR: directory, GRUNT_SOURCES: 'darus' });
  const app = createLocalApp(sources, { cwd: directory });
  const chat = () => app.request('http://127.0.0.1:8788/v1/chat/completions', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'grunt', messages: request().messages })
  });
  try {
    const result = await chat();
    expect(result.status).toBe(200);
    expect(result.headers.get('x-grunt-source')).toBe('darus');
    expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual(expect.arrayContaining([
      'https://gtw.ai.id/v1/models', 'https://gtw.ai.id/v1/tpd'
    ]));
    for (const [url, init] of fetcher.mock.calls) {
      expect(new URL(String(url)).origin).toBe('https://gtw.ai.id');
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer synthetic-key');
      expect(init?.redirect).toBe('error');
    }
    const completion = fetcher.mock.calls.filter(([url]) => String(url).endsWith('/v1/chat/completions'));
    expect(completion).toHaveLength(1);
    expect(JSON.parse(String(completion[0]?.[1]?.body))).toMatchObject({ model: DARUS_MODEL });
    protectBalance = false;
    const after = fetcher.mock.calls.length;
    expect((await chat()).status).toBe(429);
    expect(fetcher.mock.calls.slice(after).map(([url]) => String(url))).toContain('https://gtw.ai.id/v1/tpd');
    expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith('/v1/chat/completions'))).toHaveLength(1);
  } finally { await sources.close(); }
});
it('routes GatewayAI free GLM when DeepSeek is paid-only and classifies an empty admitted catalog as offer_ended', async () => {
  await recordDataSharingConsent(directory, ['darus']);
  await writePrivateProviderGrant('darus', grant, directory);
  const glmModel = 'gtw/glm-5.3-flash-gatewayai-FREE';
  let models: unknown[] = [
    { id: DARUS_MODEL, free: false, owned_by: 'GatewayAI' },
    { id: glmModel, free: true, owned_by: 'GatewayAI' }
  ];
  const fetcher = vi.fn<typeof fetch>(async url => String(url).endsWith('/v1/tpd')
    ? Response.json({ status: status() })
    : String(url).endsWith('/v1/models')
      ? Response.json({ data: models })
      : Response.json({ ...response(), model: glmModel }));
  mockDeclarativeFetch(fetcher);
  const sources = configure({ GRUNT_CONFIG_DIR: directory, GRUNT_SOURCES: 'darus' });
  const app = createLocalApp(sources, { cwd: directory });
  try {
    const ok = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'grunt', messages: request().messages })
    });
    expect(ok.status).toBe(200);
    expect(ok.headers.get('x-grunt-source')).toBe('darus');
    const completion = fetcher.mock.calls.find(([url]) => String(url).endsWith('/v1/chat/completions'));
    expect(JSON.parse(String(completion?.[1]?.body))).toMatchObject({ model: glmModel });
  } finally { await sources.close(); }

  models = [{ id: DARUS_MODEL, free: false, owned_by: 'GatewayAI' }];
  const emptySources = configure({ GRUNT_CONFIG_DIR: directory, GRUNT_SOURCES: 'darus' });
  const emptyApp = createLocalApp(emptySources, { cwd: directory });
  try {
    const emptyRes = await emptyApp.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'grunt', messages: request().messages })
    });
    expect(emptyRes.status).toBe(429);
    const row = emptySources.status().sources.find(entry => entry.id === 'darus')!;
    expect(row).toMatchObject({ state: 'unavailable', errorCode: 'refused', failureCause: 'offer_ended' });
    expect(row.detail).toContain('free offer ended');
    expect(emptySources.needsSignup('darus')).toBe(false);
  } finally { await emptySources.close(); }
});
