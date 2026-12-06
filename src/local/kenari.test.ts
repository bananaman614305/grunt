import { historicalRegistry } from './fixtures/declarative-transport.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createLocalApp } from './api.js';
import { recordDataSharingConsent } from './data-sharing.js';
import { DeclarativeApi } from './declarative-api.js';
import { migratedAdapter } from './fixtures/declarative-transport.js';
import { Sources } from './source.js';
import { withDataSharingOptOut } from './fixtures/data-sharing-opt-out.js';

const adapter = migratedAdapter('kenari');
const KENARI_FREE_MODEL = adapter.model;

let directory: string;
const grant = { base_url: 'https://trusty-squire-api.fly.dev/v1/egress/g_test-kenari', token: 'synthetic' };
const request = { model: 'kenari', messages: [{ role: 'user', content: 'Hello' }], tools: [], cwd: '/', stream: false };
const offer = { id: KENARI_FREE_MODEL, context_length: 1_024_000, pricing: { free: true }, tool_call: true };
const catalog = () => Response.json({ data: [offer] });
const source = (fetcher: typeof fetch) => new DeclarativeApi('kenari', { adapter: () => adapter, registry: historicalRegistry, directory, fetcher, loadGrant: async () => grant });

beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), 'kenari-test-')); });
afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

it('does not make any request under the setup opt-out', async () => {
  await withDataSharingOptOut(async () => {
    const fetcher = vi.fn<typeof fetch>();
    const kenari = source(fetcher);
    await expect(kenari.available()).resolves.toBe(false);
    await expect(kenari.complete(request, new AbortController().signal)).rejects.toMatchObject({ code: 'refused' });
    expect(fetcher).not.toHaveBeenCalled();
  });
});

it('does not treat the public catalogue as evidence that a revoked key is installed', async () => {
  await recordDataSharingConsent(directory, ['kenari']);
  const fetcher = vi.fn<typeof fetch>(async () => new Response(null, { status: 401 }));
  await expect(source(fetcher).available()).resolves.toBe(false);
  expect(fetcher).toHaveBeenCalledExactlyOnceWith(`${grant.base_url}/v1/usage`, expect.objectContaining({ redirect: 'error' }));
});

it('uses only the exact free route and returns its native tools through Grunt', async () => {
  await recordDataSharingConsent(directory, ['kenari']);
  const calls = [{ id: 'test-call', type: 'function', function: { name: 'scout_probe', arguments: '{"value":"hello"}' } }];
  const fetcher = vi.fn<typeof fetch>()
    .mockImplementationOnce(async () => catalog())
    .mockImplementationOnce(async () => Response.json({ model: KENARI_FREE_MODEL,
      choices: [{ message: { content: null, tool_calls: calls } }], usage: { prompt_tokens: 12, completion_tokens: 9 } }));
  const sources = new Sources([source(fetcher)]);
  try {
    const result = await createLocalApp(sources).request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
        ...request, tools: [{ type: 'function', function: { name: 'scout_probe', parameters: { type: 'object' } } }]
      })
    });
    expect(result.status).toBe(200);
    expect(result.headers.get('x-grunt-source')).toBe('kenari');
    expect(await result.json()).toMatchObject({ choices: [{ message: { tool_calls: calls } }] });
    const [url, init] = fetcher.mock.calls[1]!;
    expect(url).toBe(`${grant.base_url}/v1/chat/completions`);
    expect(JSON.parse(String(init?.body))).toMatchObject({ model: KENARI_FREE_MODEL, stream: true, stream_options: { include_usage: true } });
    expect(JSON.parse(String(init?.body))).not.toHaveProperty('max_tokens');
    expect(init?.redirect).toBe('error');
  } finally { await sources.close(); }
});

it.each([KENARI_FREE_MODEL, KENARI_FREE_MODEL.slice(0, -5)])('verifies the exact free SSE model before forwarding text (%s)', async model => {
  await recordDataSharingConsent(directory, ['kenari']);
  const frames = [{ model, choices: [{ index: 0, delta: { content: 'Hello' }, finish_reason: 'stop' }] }, { usage: { completion_tokens: 1 } }];
  const wire = frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n';
  const fetcher = vi.fn<typeof fetch>().mockImplementationOnce(async () => catalog())
    .mockResolvedValueOnce(new Response(wire, { headers: { 'content-type': 'text/event-stream' } }));
  const pool = new Sources([source(fetcher)]), onText = vi.fn();
  try {
    const pending = pool.complete({ ...request, stream: true }, AbortSignal.timeout(1000), onText);
    if (model === KENARI_FREE_MODEL) {
      await expect(pending).resolves.toMatchObject({ text: 'Hello', outputTokens: 1 });
      expect(onText).toHaveBeenCalledExactlyOnceWith('kenari', 'Hello');
    } else {
      await expect(pending).rejects.toMatchObject({ code: 'upstream' });
      expect(onText).not.toHaveBeenCalled();
    }
  } finally { await pool.close(); }
});

it('stops before inference if the catalog no longer marks the model free', async () => {
  await recordDataSharingConsent(directory, ['kenari']);
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({ data: [{ ...offer, pricing: { free: false } }] }));
  await expect(source(fetcher).complete(request, new AbortController().signal)).rejects.toMatchObject({ code: 'refused' });
  expect(fetcher).toHaveBeenCalledOnce();
});

it('retains the quota delay and does not retry inside the adapter', async () => {
  await recordDataSharingConsent(directory, ['kenari']);
  const fetcher = vi.fn<typeof fetch>().mockImplementationOnce(async () => catalog())
    .mockImplementationOnce(async () => new Response(null, { status: 429, headers: { 'Retry-After': '25' } }));
  await expect(source(fetcher).complete(request, new AbortController().signal)).rejects.toMatchObject({ code: 'quota', retryAfter: 25 });
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it.each([['free_quota_daily', undefined], ['free_quota_rpm', undefined]])(
  'returns an unhinted quota error (%s)', async (code, retryAfter) => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-11-19T23:55:00Z'));
    try {
      await recordDataSharingConsent(directory, ['kenari']);
      const fetcher = vi.fn<typeof fetch>().mockImplementationOnce(async () => catalog())
        .mockImplementationOnce(async () => Response.json({ error: { code } }, { status: 429 }));
      await expect(source(fetcher).complete(request, new AbortController().signal)).rejects.toMatchObject({ code: 'quota', retryAfter });
    } finally { vi.restoreAllMocks(); }
  }
);

it('falls through from a registered Kenari quota error to another free source', async () => {
  await recordDataSharingConsent(directory, ['kenari']);
  const fetcher = vi.fn<typeof fetch>(async url => String(url).endsWith('/v1/chat/completions')
    ? new Response(null, { status: 429, headers: { 'Retry-After': '25' } })
    : String(url).endsWith('/v1/usage') ? Response.json({ object: 'usage.summary' }) : catalog());
  const fallback = { id: 'kilo', supportsFunctionTools: true,
    available: async () => true, complete: vi.fn(async () => ({ text: 'fallback reply' })) };
  const registry = { ...historicalRegistry(), adapters: ['kenari', 'kilo'].map(id => ({
    ...historicalRegistry().adapters.find(adapter => adapter.id === id)!, tier: 'stable' as const, fit: 'possible' as const, weight: 0.5
  })) };
  const sources = new Sources([source(fetcher), fallback], { registry: () => registry, experimentalModels: true, random: () => 0 });
  try {
    // Exercise the admitted provider's quota failover, independent of admission latency.
    await sources.models();
    expect(await sources.complete({ ...request, model: 'grunt' }, new AbortController().signal)).toEqual({ text: 'fallback reply' });
    expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith('/v1/chat/completions'))).toHaveLength(1);
    expect(fallback.complete).toHaveBeenCalledOnce();
  } finally { await sources.close(); }
});

it('rejects replies that report the paid model ID', async () => {
  await recordDataSharingConsent(directory, ['kenari']);
  const fetcher = vi.fn<typeof fetch>().mockImplementationOnce(async () => catalog())
    .mockImplementationOnce(async () => Response.json({ model: KENARI_FREE_MODEL.slice(0, -5),
      choices: [{ message: { content: 'unexpected model' } }] }));
  await expect(source(fetcher).complete(request, new AbortController().signal)).rejects.toMatchObject({ code: 'upstream' });
});
