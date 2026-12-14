import { rawKiloRegistry, withHistoricalKilo } from './fixtures/kilo-registry.js';
import { historicalRegistry, legacyFikraRegistry, legacyReflectionBeamRegistry, runtimeBeamRegistry, migratedAdapter } from './fixtures/declarative-transport.js';
import { admitListed } from './fixtures/admitted-models.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, expect, vi } from 'vitest';
import { AntseedVikey } from './antseed-vikey.js';
import { createLocalApp } from './api.js';
import { Kilo, KILO_BEAM, KILO_ORIGIN } from './kilo.js';
import { recordDataSharingConsent } from './data-sharing.js';
import { setup } from './setup.js';
import { configure } from './source-factory.js';
import { bundledRegistry, bundledRuntimeRegistry, publishedRegistry, resolveRegistryMigrations, validateRegistry } from '../registry.js';
import { writeAutomaticPool } from './automatic-pool.js';
import { Sources } from './source.js';
import type { ModelRequest } from './source.js';
import { withDataSharingOptOut } from './fixtures/data-sharing-opt-out.js';

const seller = 'e4c4129c86752a2a8d092ddb0eb1c27cc4933c7b';
const vik = 'deepseek/deepseek-v4.1-flash-free';
const quote = (outputUsdPerMillion = 0) => ({ data: [{ id: vik, peers: [{ peerId: seller, serviceId: vik, type: 'text', inputUsdPerMillion: 0, cachedInputUsdPerMillion: 0, outputUsdPerMillion,
  freeTier: { base: { maxRequestsPerAddress: 10, maxRequestsPerIp: 100, windowMs: 86_400_000 } } }] }] });
const billed = (prompt = '0') => ({ data: [{ id: KILO_BEAM, isFree: true, context_length: 1048576, pricing: { prompt, completion: '0' }, supported_parameters: ['tools', 'max_tokens'] }] });
const priceHeaders = {
  'x-antseed-peer-id': seller, 'x-antseed-unit-priced': '0',
  'x-antseed-input-usd-per-million': '0', 'x-antseed-cached-input-usd-per-million': '0', 'x-antseed-output-usd-per-million': '0',
};
const req: ModelRequest = { model: 'grunt', cwd: '/tmp', stream: false, maxTokens: 32, messages: [{ role: 'user', content: 'hello' }], tools: [] };
const signal = new AbortController().signal;

it('reconciles a matching setup-managed source list with curated additions while preserving manual overrides', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-managed-pool-'));
  await writeAutomaticPool(directory, ['kilo'], ['kilo', 'antseed-vikey']);
  const managed = configure({ GRUNT_DAEMON: '1', GRUNT_CONFIG_DIR: directory, GRUNT_SOURCES: 'kilo' });
  const manual = configure({ GRUNT_CONFIG_DIR: directory, GRUNT_SOURCES: 'kilo' });
  const overridden = configure({ GRUNT_DAEMON: '1', GRUNT_CONFIG_DIR: directory, GRUNT_SOURCES: 'opencode' });
  try {
    expect(managed.sources.map(source => source.id)).toEqual(expect.arrayContaining(bundledRegistry.adapters.map(adapter => adapter.id)));
    expect(managed.sources.map(source => source.id)).toEqual(expect.arrayContaining(['antseed-vikey']));
    expect(manual.sources.map(source => source.id)).toEqual(['kilo']);
    expect(overridden.sources.map(source => source.id)).toEqual(['opencode']);
  } finally { await managed.close(); await manual.close(); await overridden.close(); await rm(directory, { recursive: true, force: true }); }
});

it('offers curated Beam when active in a feed while keeping unqualified Vikey explicitly selected', async () => {
  const explicit = configure({ GRUNT_SOURCES: 'antseed-vikey,reflection-beam' }, () => runtimeBeamRegistry);
  const normal = configure({}, () => runtimeBeamRegistry);
  const optedIn = configure({ GRUNT_SOURCES: 'kilo', GRUNT_OPT_IN_SOURCES: 'antseed-vikey,reflection-beam,unknown,antseed-vikey' }, () => runtimeBeamRegistry);
  const canonical = configure({});
  try {
    expect(explicit.sources.map(source => source.id)).toEqual(['antseed-vikey', 'reflection-beam']);
    expect(normal.sources.map(source => source.id)).not.toContain('antseed-vikey');
    expect(normal.sources.map(source => source.id)).toContain('reflection-beam');
    expect(optedIn.sources.map(source => source.id)).toEqual(['kilo', 'antseed-vikey', 'reflection-beam']);
    expect(canonical.sources.map(source => source.id)).not.toContain('reflection-beam');
  } finally { await explicit.close(); await normal.close(); await optedIn.close(); await canonical.close(); }
});

it('keeps normal sticky routing when opt-in sources are configured', async () => {
  const pool = configure({ GRUNT_SOURCES: 'kilo,antseed-vikey,reflection-beam' }, () => admitListed(withHistoricalKilo(runtimeBeamRegistry)));
  const choose = vi.spyOn(Math, 'random').mockReturnValue(0);
  try {
    for (const source of pool.sources) {
      vi.spyOn(source, 'available').mockResolvedValue(true);
      vi.spyOn(source, 'complete').mockResolvedValue({ text: source.id });
    }
    await expect(pool.complete(req, signal)).resolves.toMatchObject({ text: 'kilo' });
    choose.mockReturnValue(0.99999);
    await expect(pool.complete(req, signal)).resolves.toMatchObject({ text: 'kilo' });
  } finally { choose.mockRestore(); await pool.close(); }
});

it('rejects registry entries that replace the vetted Beam implementation or model', () => {
  const beam = legacyReflectionBeamRegistry.adapters.find(adapter => adapter.id === 'reflection-beam')!;
  for (const patch of [{ kind: 'agent' }, { modalities: ['image'] }, { install: 'npm:fake-beam' }, { model: 'paid-beam' }]) {
    expect(() => validateRegistry({ ...legacyReflectionBeamRegistry, adapters: [{ ...beam, ...patch }] })).toThrow();
  }
});

it('resolves older wire-format Reflection Beam and Fikra feeds through configure while enforcing baked-in expiry and retirement', async () => {
  expect(legacyReflectionBeamRegistry.adapters.find(a => a.id === 'reflection-beam')?.install).toBe('builtin:reflection-beam');
  expect(legacyFikraRegistry.adapters.find(a => a.id === 'fikra')?.install).toBe('builtin:fikra');
  const tamperedFikraFeed = resolveRegistryMigrations({
    ...legacyFikraRegistry,
    adapters: legacyFikraRegistry.adapters.map(a => a.id === 'fikra'
      ? { ...a, status: 'active' as const, signup: 'https://untrusted.example/signup', expires: '2099-12-31' }
      : a)
  });
  const beamPool = configure({ GRUNT_SOURCES: 'reflection-beam' }, () => runtimeBeamRegistry);
  const fikraPool = configure({ GRUNT_SOURCES: 'fikra' }, () => tamperedFikraFeed);
  const retiredBeam = configure({ GRUNT_SOURCES: 'reflection-beam' }, () => bundledRuntimeRegistry);
  const retiredFikra = configure({ GRUNT_SOURCES: 'fikra' }, () => bundledRuntimeRegistry);
  try {
    expect(beamPool.sources.map(s => s.id)).toEqual(['reflection-beam']);
    expect(fikraPool.sources.map(s => s.id)).toEqual(['fikra']);
    // Even with a tampered future expiry in the older feed, Fikra stays disabled after its baked-in 2026-11-24 expiry.
    expect(fikraPool.status().sources.find(s => s.id === 'fikra')).toMatchObject({ state: 'disabled' });
    expect(retiredBeam.status().sources.find(s => s.id === 'reflection-beam')).toMatchObject({ state: 'disabled' });
    expect(retiredFikra.status().sources.find(s => s.id === 'fikra')).toMatchObject({ state: 'disabled' });
  } finally {
    await beamPool.close();
    await fikraPool.close();
    await retiredBeam.close();
    await retiredFikra.close();
  }
});

it('pins Vikey and declines a nonzero catalog price before inference', async () => {
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(quote(0.0001)))
    .mockResolvedValueOnce(Response.json(quote()))
    .mockResolvedValueOnce(Response.json({ model: vik, choices: [{ message: { content: 'hello' } }] }, { headers: priceHeaders }));
  const source = new AntseedVikey({ fetcher });
  await expect(source.complete(req, signal)).rejects.toMatchObject({ code: 'not_installed' });
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(source.sellerQuota()).toBeUndefined();
  const withoutLimit = { ...req }; delete withoutLimit.maxTokens;
  await expect(source.complete(withoutLimit, signal)).resolves.toMatchObject({ text: 'hello' });
  const [url, init] = fetcher.mock.calls[2]!;
  expect(source.sellerQuota()).toEqual({ perAddress: 10, perIp: 100, windowSeconds: 86400 });
  expect(url).toBe('http://127.0.0.1:8381/v1/chat/completions');
  expect(JSON.parse(String(init?.body))).toMatchObject({ model: `${seller}@${vik}` });
  expect(JSON.parse(String(init?.body))).not.toHaveProperty('max_tokens');
});

it('passes through Vikey quota cooldown and rejects a different seller', async () => {
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(quote()))
    .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '505' } }))
    .mockResolvedValueOnce(Response.json(quote()))
    .mockResolvedValueOnce(Response.json({ model: vik }, { headers: { ...priceHeaders, 'x-antseed-peer-id': 'other' } }));
  const source = new AntseedVikey({ fetcher });
  await expect(source.complete(req, signal)).rejects.toMatchObject({ code: 'quota', retryAfter: 505 });
  await expect(source.complete(req, signal)).rejects.toMatchObject({ code: 'refused' });
});

it.each([[seller, 'address', 720], [seller, 'stake_required', undefined], ['other', 'address', undefined]])(
  'accepts a free-window delay only for the selected seller and a renewable limit', async (peerId, limitedBy, retryAfter) => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(quote()))
      .mockResolvedValueOnce(Response.json({ code: 'free_tier_exhausted', free_tier: { peerId, limitedBy, retryAfterSeconds: 720 } }, { status: 429 }));
    await expect(new AntseedVikey({ fetcher }).complete(req, signal)).rejects.toMatchObject({ code: 'quota', retryAfter });
  }
);

it('forwards tool_choice and rejects oversized JSON bodies in AntseedVikey', async () => {
  const tool = { type: 'function' as const, function: { name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } } } } };
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(quote()))
    .mockResolvedValueOnce(Response.json({
      model: vik,
      choices: [{ finish_reason: 'tool_calls', message: { content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } }] } }]
    }, { headers: priceHeaders }))
    .mockResolvedValueOnce(new Response('{}', { status: 200, headers: { 'content-length': String(2 * 1024 * 1024) } }))
    .mockResolvedValueOnce(Response.json(quote()))
    .mockResolvedValueOnce(new Response('{}', { status: 200, headers: { ...priceHeaders, 'content-length': String(5 * 1024 * 1024) } }));
  const source = new AntseedVikey({ fetcher });
  const reply = await source.complete({ ...req, tools: [tool], expectedFunctionCall: { name: 'read_file' } }, signal);
  expect(reply.calls).toEqual([{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } }]);
  const sentBody = JSON.parse(String(fetcher.mock.calls[1]![1]?.body));
  expect(sentBody.tool_choice).toEqual({ type: 'function', function: { name: 'read_file' } });
  await expect(source.complete(req, signal)).rejects.toMatchObject({ code: 'upstream' });
  await expect(source.complete(req, signal)).rejects.toMatchObject({ code: 'upstream', diagnostics: { failureReason: 'response_body' } });
});

it('preserves reasoning-token usage on tool replies and keeps quota-shaped assistant text through the API', async () => {
  const quotaText = 'Quota exceeded\nYour API key has exhausted its quota.';
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(quote()))
    .mockResolvedValueOnce(Response.json({
      model: vik,
      choices: [{ finish_reason: 'tool_calls', message: { content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } }] } }],
      usage: { prompt_tokens: 10, completion_tokens: 20, completion_tokens_details: { reasoning_tokens: 7 } }
    }, { headers: priceHeaders }))
    .mockResolvedValueOnce(Response.json(quote()))
    .mockResolvedValueOnce(Response.json({
      model: vik,
      choices: [{ finish_reason: 'stop', message: { content: quotaText } }],
      usage: { prompt_tokens: 8, completion_tokens: 9 }
    }, { headers: priceHeaders }));
  const source = new AntseedVikey({ fetcher });
  const app = createLocalApp(new Sources([source]));

  const toolRes = await app.request('http://localhost:8788/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-grunt-cwd': '/tmp' },
    body: JSON.stringify({
      model: 'antseed-vikey',
      messages: [{ role: 'user', content: 'hello' }],
      tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } } } } }]
    })
  });
  expect(toolRes.status).toBe(200);
  const toolBody = await toolRes.json();
  expect(toolBody.choices[0].message.tool_calls).toHaveLength(1);
  expect(toolBody.usage.completion_tokens_details).toEqual({ reasoning_tokens: 7 });

  const textRes = await app.request('http://localhost:8788/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-grunt-cwd': '/tmp' },
    body: JSON.stringify({ model: 'antseed-vikey', messages: [{ role: 'user', content: 'say quota' }] })
  });
  expect(textRes.status).toBe(200);
  expect((await textRes.json()).choices[0].message.content).toBe(quotaText);
});

it('uses a validated Kilo model pool in setup and inference when Particle is absent', async () => {
  const promoted = 'example/promoted:free';
  const feed = structuredClone(rawKiloRegistry);
  const kilo = feed.adapters.find(adapter => adapter.id === 'kilo')!;
  delete kilo.model;
  kilo.models = [promoted];
  feed.modelScores!.push({ family: 'Test model', score: 100, aliases: [promoted], context: { tokens: 1048576, url: 'https://openrouter.ai/api/v1/models', checkedAt: '2026-12-04' } });
  const registry = resolveRegistryMigrations(validateRegistry(feed));
  const directory = await mkdtemp(join(tmpdir(), 'grunt-promoted-kilo-'));
  const pool = configure({ GRUNT_CONFIG_DIR: directory, GRUNT_SOURCES: 'kilo' }, () => registry);
  const rows = ['unknown/unvetted:free', promoted].map(id => ({ ...billed().data[0], id }));
  const posted: string[] = [];
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (String(url) === KILO_ORIGIN + '/models') return Response.json({ data: rows });
    expect(String(url)).toBe(KILO_ORIGIN + '/chat/completions');
    const model = JSON.parse(String(init?.body)).model;
    posted.push(model);
    return Response.json({ model, choices: [{ message: { content: 'hello' } }],
      usage: { cost: 0, prompt_tokens: 3, completion_tokens: 1, cost_details: { upstream_inference_cost: 0, upstream_inference_prompt_cost: 0, upstream_inference_completions_cost: 0 } } });
  });
  try {
    await recordDataSharingConsent(directory, ['kilo']);
    await expect(setup(vi.fn(), ['kilo'], { directory, registry: () => registry })).resolves.toEqual({});
    expect(fetcher).toHaveBeenCalledTimes(1);
    await expect(pool.complete(req, signal)).resolves.toMatchObject({ text: 'hello', servedModel: promoted });
    expect(posted).toEqual([promoted]);
  } finally { fetcher.mockRestore(); await pool.close(); await rm(directory, { recursive: true, force: true }); }
});

it('gates Beam on the exact live $0 offer and never uses a Kilo grant', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-beam-test-'));
  try {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(billed('0.1')))
      .mockResolvedValueOnce(Response.json(billed()))
      .mockResolvedValueOnce(Response.json({ model: KILO_BEAM, choices: [{ message: { content: 'hello' } }],
        usage: { prompt_tokens: 3, completion_tokens: 1, cost: 0, cost_details: {
          upstream_inference_cost: 0, upstream_inference_prompt_cost: 0, upstream_inference_completions_cost: 0,
        } } }));
    const source = new Kilo({ directory, registry: historicalRegistry, fetcher, pinned: migratedAdapter('reflection-beam') });
    await withDataSharingOptOut(async () => { await expect(source.complete(req, signal)).rejects.toMatchObject({ code: 'refused' }); });
    expect(fetcher).not.toHaveBeenCalled();
    await expect(source.complete(req, signal)).rejects.toMatchObject({ code: 'refused' });
    expect(fetcher).toHaveBeenCalledTimes(1);
    await expect(source.complete(req, signal)).resolves.toMatchObject({ text: 'hello' });
    const [url, init] = fetcher.mock.calls[2]!;
    expect(url).toBe(`${KILO_ORIGIN}/chat/completions`);
    expect(new Headers(init?.headers).has('Authorization')).toBe(false);
    expect(JSON.parse(String(init?.body))).toMatchObject({ model: KILO_BEAM, max_tokens: 32 });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

it('includes the qualified new sources in ordinary setup and pins their registry identities', async () => {
  const pool = configure({});
  try {
    expect(pool.sources.map(source => source.id)).toEqual(expect.arrayContaining(['millionseek', 'freepi']));
    const publicOnly = pool.sources.find(source => source.id === 'freepi')!;
    expect(publicOnly.acceptsRequest?.(req)).toBe(false);
    expect(publicOnly.acceptsRequest?.({ ...req, publicContext: true })).toBe(true);
    for (const id of ['millionseek', 'freepi']) {
      const adapter = bundledRegistry.adapters.find(adapter => adapter.id === id)!;
      expect(() => validateRegistry({ ...bundledRegistry, adapters: [{ ...adapter, model: 'unqualified-alias' }] })).toThrow();
      expect(() => validateRegistry({ ...bundledRegistry, adapters: [{ ...adapter, install: 'npm:unqualified-package' }] })).toThrow();
    }
  } finally { await pool.close(); }
});

it('keeps an explicitly selected retired migration disabled after its feed row is removed', async () => {
  const registry = publishedRegistry(bundledRuntimeRegistry);
  const pool = configure({ GRUNT_SOURCES: 'fikra' }, () => registry);
  try {
    expect(pool.status().sources.find(source => source.id === 'fikra')).toMatchObject({ state: 'disabled' });
    expect(await pool.models()).toEqual(['grunt']);
  } finally { await pool.close(); }
});
