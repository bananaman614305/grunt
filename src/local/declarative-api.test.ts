import { historicalKilo, legacyKiloRegistry } from './fixtures/kilo-registry.js';
import { createLocalApp } from './api.js';
import { createServer, request as httpRequest } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DECLARATIVE_OPENAI_INSTALL, bundledRegistry, bundledRuntimeRegistry, declarativeErrors, localOptInAdapters } from '../registry.js';
import type { DeclarativeAdapter, Registry } from '../registry.js';
import { approveDataSharing, declarativeDataSharingPolicy, recordDataSharingConsent } from './data-sharing.js';
import {
  DECLARATIVE_STORE_LABEL,
  DeclarativeApi,
  bundledDeclarativeEntry,
  createPublicHttpsFetcher,
  declarativeSquireStore,
  declarativeTransport,
  setupAccountPath,
  setupDeclarativeApi
} from './declarative-api.js';
import { isDeclarativeAllowedHost, matchesDeclarativeModel } from './declarative-quirks.js';
import { DiagnosticsStore } from './diagnostics.js';
import { withDiagnosticContext } from './diagnostic-types.js';
import type { DiagnosticEvent } from './diagnostic-types.js';
import { RegistrySource } from './registry-source.js';
import { isUsageZeroCost } from './http-completion.js';
import { isPublicResolvedAddress } from './ip-safety.js';
import { isCatalogOfferZeroPrice, servesEnoughContext } from './model-catalog.js';
import { dispatchGate, forgetServedContexts, SERVED_CONTEXT_TTL_MS, servedContext } from '../model-gate.js';
import { setupFallbacks } from './fallback-setup.js';
import { configure } from './source-factory.js';
import { readDeclarativeProviderGrant, writeDeclarativeProviderGrant } from './provider-grant.js';
import { RefusalSource, readProviderRefusal } from './provider-refusal.js';
import { squireStore } from './setup.js';
import { SourceError, Sources, canReplay } from './source.js';
import type { ModelRequest, Tool } from './source.js';
import { MIN_CLAMPED_MAX_TOKENS, estimatedInputTokens } from './source-contract.js';
import { withDataSharingOptOut } from './fixtures/data-sharing-opt-out.js';

const NOW = Date.parse('2026-11-25T12:00:00Z');
const PROMO_HOST = 'api.promo.example';
const PROMO_ORIGIN = `https://${PROMO_HOST}`;
const PROMO_MODEL = 'deepseek-v4.1-flash:free';

function promoAdapter(overrides: Partial<DeclarativeAdapter> = {}): DeclarativeAdapter {
  return {
    id: 'promo-free',
    kind: 'model',
    tier: 'experimental',
    weight: 0.05,
    modalities: ['text'],
    install: DECLARATIVE_OPENAI_INSTALL,
    model: PROMO_MODEL,
    signup: 'https://promo.example/signup',
    hints: "On /signup press 'Continue with Google'. On /keys press 'Create key', type grunt, press 'Copy'.",
    expires: '2026-12-31',
    declarative: {
      baseUrl: PROMO_ORIGIN,
      apiPath: '/v1/chat/completions',
      modelsEndpoint: '/v1/models',
      zeroPriceCheck: 'models_catalog',
      disclosure: 'Prompts and tool context pass through Promo API and its upstream inference host.',
      policyVersion: '2026-11-25',
      policyUrl: 'https://promo.example/privacy',
      name: 'Promo Free',
      minContextLength: 65536
    },
    ...overrides
  };
}

function withoutCatalog(overrides: Partial<DeclarativeAdapter['declarative']> = {}) {
  const { modelsEndpoint: _endpoint, ...config } = promoAdapter().declarative;
  return { ...config, zeroPriceCheck: 'none' as const, ...overrides };
}

let directory: string;
const servers: (() => Promise<void>)[] = [];

const nativeFetch = globalThis.fetch;

async function startSyntheticServer(handler: (req: IncomingMessage, res: ServerResponse, body: string) => void) {
  const seen: { url: string; method: string; auth: string | null }[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(Buffer.from(chunk)));
    req.on('end', () => handler(req, res, Buffer.concat(chunks).toString('utf8')));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP address');
  const port = address.port;
  servers.push(() => new Promise(resolve => server.close(() => resolve())));

  // Assert exact HTTPS origin pinning before forwarding to the local synthetic test server.
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    seen.push({ url: url.href, method: init?.method ?? 'GET', auth: headers.get('authorization') });
    if (url.origin !== PROMO_ORIGIN && url.origin !== 'https://trusty-squire-api.fly.dev') {
      throw new Error(`Unexpected outbound origin: ${url.origin}`);
    }
    const targetPath = url.origin === 'https://trusty-squire-api.fly.dev'
      ? url.pathname.replace(/^\/v1\/egress\/g_[A-Za-z0-9_-]+/, '')
      : url.pathname;
    return nativeFetch(`http://127.0.0.1:${port}${targetPath}${url.search}`, init);
  };
  return { fetcher, seen, port };
}

const sampleTool: Tool = {
  type: 'function',
  function: { name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }
};

const sampleRequest = (model = 'promo-free', tools: Tool[] = []): ModelRequest => ({
  model,
  messages: [{ role: 'user', content: 'Hello promo' }],
  tools,
  cwd: directory,
  stream: false
});

it.each(['tools', 'quota', 'fallback', 'cost', 'paid catalog', 'missing catalog', 'duplicate catalog', 'short context',
  'missing guard', 'altered guard', 'duplicate guard', 'different pin', 'missing request row', 'duplicate request row',
  'ambiguous request alias', 'short request context', 'request output limit', 'request context limit', 'wrong response model'])
  ('serves BazaarLink tools or fails closed on %s through the local API', async scenario => {
    forgetServedContexts();
    const entry = structuredClone(bundledDeclarativeEntry('bazaarlink')!);
    expect(entry).toBeDefined();
    const invalidGuard = ['missing guard', 'altered guard', 'duplicate guard', 'different pin'].includes(scenario);
    if (scenario === 'missing guard') delete entry.declarative.requestHeaders;
    if (scenario === 'altered guard') entry.declarative.requestHeaders = { 'x-free-fallback': 'true' };
    if (scenario === 'duplicate guard') entry.declarative.requestHeaders = { 'x-free-fallback': 'false', 'X-Free-Fallback': 'true' };
    if (scenario === 'different pin') entry.model = 'z-ai/glm-5.4';
    const registry = { ...bundledRegistry, adapters: [entry] };
    await approve(entry);
    let posts = 0;
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toMatch(/^https:\/\/api\.bazaarlink\.ai\/v1\//);
      if (String(url).endsWith('/models')) {
        const row = { id: 'deepseek/deepseek-flash-free:free', context_length: scenario === 'short context' ? 65536 : 1048576,
          max_output_tokens: scenario === 'request context limit' ? 200000 : 8192,
          pricing: { prompt: scenario === 'paid catalog' ? '0.1' : '0', completion: '0' } };
        const requestRow = { id: 'deepseek-flash-free', aliases: [entry.model],
          context_length: scenario === 'short request context' ? 65536 : scenario === 'request context limit' ? 131072 : 1048576,
          max_output_tokens: scenario === 'request output limit' ? 1024 : 200000,
          pricing: { prompt: '0.1', completion: '0.2' } };
        return Response.json({ data: [
          ...(scenario === 'missing request row' ? [] : [requestRow]),
          ...(scenario === 'duplicate request row' ? [requestRow] : []),
          ...(scenario === 'ambiguous request alias' ? [{ ...requestRow, id: 'other-model' }] : []),
          { id: 'z-ai/glm-5.4', pricing: { prompt: '0', completion: '0' } },
          ...(scenario === 'missing catalog' ? [] : [row]),
          ...(scenario === 'duplicate catalog' ? [row] : [])
        ] });
      }
      posts++;
      const headers = new Headers(init?.headers);
      expect(headers.get('x-free-fallback')).toBe('false');
      expect(headers.get('authorization')).toBe('Bearer synthetic-bazaarlink-key');
      const body = JSON.parse(String(init?.body));
      expect(body.model).toBe('deepseek/deepseek-flash-free');
      expect(body.tools).toEqual([sampleTool]);
      if (scenario === 'request output limit') expect(body.max_tokens).toBe(1024);
      if (scenario === 'request context limit') {
        expect(body.max_tokens).toBeLessThan(131072);
        expect(body.max_tokens).toBeGreaterThan(128000);
      }
      if (scenario === 'quota') return Response.json({ error: { code: 'rate_limit_exceeded' } }, { status: 429, headers: { 'retry-after': '7' } });
      return new Response(`data: ${JSON.stringify({ model: scenario === 'wrong response model' ? 'deepseek-flash' : entry.model,
        choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_free', type: 'function', function: { name: 'read_file', arguments: '{"path":"README.md"}' } }] }, finish_reason: 'tool_calls' }],
        usage: { prompt_tokens: 10, completion_tokens: 5, cost: scenario === 'cost' ? 0.01 : 0 }
      })}\n\ndata: [DONE]\n\n`, { headers: {
        'content-type': 'text/event-stream', ...(scenario === 'fallback' ? { 'x-bl-free-fallback': 'daily' } : {}),
        ...(scenario === 'wrong response model' ? { 'x-orca-route': 'model=deepseek/deepseek-flash-free;fallback=0' } : {})
      } });
    });
    const source = new DeclarativeApi(entry.id, { directory, adapter: () => entry, registry: () => registry,
      fetcher, now: () => Date.parse('2026-12-14T20:00:00Z'),
      loadGrant: async () => ({ base_url: entry.declarative.baseUrl, token: 'synthetic-bazaarlink-key' }) });
    const pool = new Sources([source], { registry: () => registry });
    const app = createLocalApp(pool);
    try {
      const response = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'grunt', messages: [{ role: 'user', content: 'Read README.md' }], tools: [sampleTool],
          ...(['request context limit', 'request output limit'].includes(scenario) ? { max_tokens: 200000 } : {}) })
      });
      const body = await response.json();
      if (['tools', 'request output limit', 'request context limit'].includes(scenario)) {
        expect(response.status).toBe(200);
        expect(body.choices[0].message.tool_calls[0].function).toEqual({ name: 'read_file', arguments: '{"path":"README.md"}' });
        expect(response.headers.get('x-grunt-model')).toBe(entry.model);
      } else {
        expect(response.status).toBeGreaterThanOrEqual(400);
        expect(body.choices).toBeUndefined();
      }
      if (scenario === 'quota') expect(response.status).toBe(429);
      const noRequest = ['missing request row', 'duplicate request row', 'ambiguous request alias', 'short request context'].includes(scenario);
      expect(posts).toBe(invalidGuard || noRequest || scenario.includes('catalog') || scenario === 'short context' ? 0 : 1);
    } finally { await pool.close(); forgetServedContexts(); }
  });

it('renders one BazaarLink signup key name in both the goal and form facts', async () => {
  const { signupPlanner } = await import('./fixtures/signup-planner.js');
  const entry = bundledDeclarativeEntry('bazaarlink')!;
  await approve(entry);
  const registry = { ...bundledRegistry, adapters: [entry] };
  const fixture = await signupPlanner({ directory, registry: () => registry });
  const signup = vi.spyOn(fixture.squire, 'signup');
  try {
    await expect(setupDeclarativeApi(entry, { directory, registry: () => registry, background: false, notify() {},
      squire: { credentials: { list: async () => [] }, signup: fixture.squire.signup.bind(fixture.squire) } as never
    })).rejects.toThrow();
    expect(signup).toHaveBeenCalledWith(entry.id, entry.signup, expect.any(String), {
      model: entry.model, key_name: 'Grunt Free'
    });
    const prompt = String(fixture.requests[0]?.messages[0]?.content);
    expect(prompt).toContain('Reuse or create one key named Grunt Free.');
    expect(prompt).not.toContain('named with the supplied key_name');
    expect(prompt).toContain('API Keys dashboard');
    expect(prompt).toContain('Copy');
  } finally { await fixture.close(); }
});

async function approve(adapter: DeclarativeAdapter) {
  await recordDataSharingConsent(directory, [adapter.id], [declarativeDataSharingPolicy(adapter)]);
}

beforeEach(async () => {
  vi.spyOn(Date, 'now').mockReturnValue(NOW);
  directory = await mkdtemp(join(tmpdir(), 'grunt-declarative-'));
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  while (servers.length) await servers.pop()!();
  await rm(directory, { recursive: true, force: true });
});

const naraAccountScenarios = ['ready', 'available', 'held', 'spendable', 'usd_equivalent', 'plan', 'models', 'missing-credit', 'null-credit'] as const;
function naraAccount(scenario: string) {
  const credit: Record<string, unknown> = {
    available: '0.000000000', held: '0.000000000', spendable: '0.000000000', usd_equivalent: '0.00'
  };
  if (Object.hasOwn(credit, scenario)) credit[scenario] = '0.01';
  if (scenario === 'missing-credit') delete credit.spendable;
  if (scenario === 'null-credit') credit.spendable = null;
  return { account: { plan: scenario === 'plan' ? 'paid' : 'free' }, credit,
    models: scenario === 'models' ? ['glm-5.4'] : ['glm-5.3-flash-free'] };
}

it.each([...naraAccountScenarios, 'quota', 'payment', 'nonzero-usage', 'paid-request'] as const)(
  'dispatches only the fixed NaraRouter free model without opening the PAYG catalog (%s)', async scenario => {
    const adapter = bundledDeclarativeEntry('nararouter')!;
    expect(adapter).toBeDefined();
    await approve(adapter);
    const calls: string[] = [];
    const account = naraAccount(scenario);
    let accountReads = 0;
    const fetcher = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      expect(new URL(url).origin).toBe('https://router.bynara.id');
      if (url.endsWith('/v1/me')) {
        accountReads++;
        expect(init?.method).toBe('GET');
        return Response.json(account);
      }
      expect(url).toBe('https://router.bynara.id/v1/chat/completions');
      const body = JSON.parse(String(init?.body));
      calls.push(body.model);
      expect(body.model).toBe('glm-5.3-flash-free');
      expect(body.tools).toEqual([sampleTool]);
      if (scenario === 'quota' || scenario === 'payment') return Response.json({
        error: { type: scenario === 'quota' ? 'rate_limited' : 'insufficient_balance' }
      }, { status: scenario === 'quota' ? 429 : 402 });
      return new Response([
        { model: body.model, choices: [{ index: 0, delta: { content: 'READY.' }, finish_reason: 'stop' }] },
        { choices: [], usage: { prompt_tokens: 4, completion_tokens: 2, total_cost: scenario === 'nonzero-usage' ? 0.01 : 0 } }
      ].map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n', {
        headers: { 'Content-Type': 'text/event-stream' }
      });
    });
    const source = new DeclarativeApi(adapter.id, {
      directory, adapter: () => adapter, fetcher, now: () => Date.parse('2026-12-14T12:00:00Z'),
      loadGrant: async () => ({ base_url: adapter.declarative.baseUrl, token: 'synthetic-nararouter-key' })
    });
    try {
      const completion = dispatchGate.run({ automatic: true }, () => source.complete(
        sampleRequest(scenario === 'paid-request' ? 'glm-5.4' : 'grunt', [sampleTool]), AbortSignal.timeout(2000)
      ));
      if (scenario === 'ready') await expect(completion).resolves.toMatchObject({ text: 'READY.' });
      else await expect(completion).rejects.toMatchObject({
        code: scenario === 'quota' || scenario === 'payment' ? 'quota' : 'refused'
      });
      expect(calls).toEqual(['ready', 'quota', 'payment', 'nonzero-usage'].includes(scenario) ? ['glm-5.3-flash-free'] : []);
      expect(accountReads).toBe(scenario === 'paid-request' ? 0 : 1);
      if (scenario === 'ready') {
        account.credit.available = '1';
        await expect(source.complete(sampleRequest('grunt', [sampleTool]), AbortSignal.timeout(2000)))
          .rejects.toMatchObject({ code: 'refused' });
        expect(accountReads).toBe(2);
        expect(calls).toEqual(['glm-5.3-flash-free']);
      }
    } finally { await source.close(); }
  }
);

it.each([
  ...['captured', 'installed'].flatMap(mode => naraAccountScenarios.map(scenario => ({ mode, scenario }))),
  ...['captured', 'vaulted', 'installed'].flatMap(mode => ['payment-required', 'rate-limited', 'timeout'].map(scenario => ({ mode, scenario })))
])(
  'verifies NaraRouter zero credit before accepting a $mode key ($scenario)', async ({ mode, scenario }) => {
    const adapter = bundledDeclarativeEntry('nararouter')!;
    await approve(adapter);
    const grant = { base_url: adapter.declarative.baseUrl, token: 'synthetic-nara-setup-key' };
    if (mode === 'installed') await writeDeclarativeProviderGrant(adapter.id, grant, directory);
    let captured = false;
    const squire = {
      signup: vi.fn(async () => { captured = true; }),
      call: vi.fn(async () => ({ credentials: captured || mode === 'vaulted' || mode === 'installed' && scenario !== 'timeout' ? [{
        service: adapter.id, label: DECLARATIVE_STORE_LABEL, reference: 'vault://nara-synthetic',
        allowed_hosts: ['router.bynara.id'], field_names: ['api_key'], auth_strategy: 'api_key'
      }] : [] })),
      credentials: { list: vi.fn(async () => []), grant: vi.fn(async () => grant) },
      runs: { start: vi.fn(), get: vi.fn() }
    };
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toBe('https://router.bynara.id/v1/me');
      expect(init?.method).toBe('GET');
      if (scenario === 'timeout') throw new SourceError('timeout', 'Synthetic account timeout');
      if (scenario === 'payment-required' || scenario === 'rate-limited') return Response.json({
        error: { type: scenario === 'payment-required' ? 'payment_required' : 'rate_limited' }
      }, { status: scenario === 'payment-required' ? 402 : 429 });
      return Response.json(naraAccount(scenario));
    });
    const notify = vi.fn();
    const setup = setupDeclarativeApi(adapter, {
      directory, squire, fetcher, notify, background: mode === 'vaulted',
      now: () => Date.parse('2026-12-14T12:00:00Z')
    });
    if (scenario === 'ready') {
      await expect(setup).resolves.toBe(mode === 'installed' ? 'reused' : undefined);
      expect(await readDeclarativeProviderGrant(adapter.id, directory)).toEqual(grant);
    } else {
      await expect(setup).rejects.toBeInstanceOf(Error);
      if (mode !== 'installed') await expect(readDeclarativeProviderGrant(adapter.id, directory)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(notify).not.toHaveBeenCalledWith(expect.stringMatching(/connected|reused/));
    }
    expect(fetcher).toHaveBeenCalled();
    expect(fetcher.mock.calls.every(([url, init]) => String(url) === 'https://router.bynara.id/v1/me' && init?.method === 'GET')).toBe(true);
    expect(squire.signup).toHaveBeenCalledTimes(mode === 'captured' ? 1 : 0);
  }
);

it.each(['consent_required', 'data_consent_required', 'free_consent_required'])('keeps setup available after a provider returns %s', async code => {
  const adapter = promoAdapter({ declarative: withoutCatalog() });
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({
    error: { code, message: 'Give consent for the upstream provider.' }
  }, { status: 403 }));
  const source = new RefusalSource(new DeclarativeApi(adapter.id, {
    directory, adapter: () => adapter, fetcher,
    loadGrant: async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic-consent-key' })
  }), directory);
  try {
    await expect(source.complete(sampleRequest(), AbortSignal.timeout(1000)))
      .rejects.toMatchObject({ code: 'refused', failureCause: 'unconfigured', diagnostics: { httpStatus: 403 } });
    expect(fetcher).toHaveBeenCalledOnce();
    expect(await readProviderRefusal(directory, adapter.id)).toBeUndefined();
    expect(source.accountParked()).toBeUndefined();
  } finally { await source.close(); }
});

it.each([PROMO_MODEL, 'deepseek-v4.1-flash-free'])('serves verified zero-price text and tools when only %s is live', async liveModel => {
  const adapter = promoAdapter();
  adapter.models = [PROMO_MODEL, 'deepseek-v4.1-flash-free'];
  adapter.declarative.catalog = { equals: { owned_by: 'promo' } };
  await approve(adapter);
  const { fetcher, seen } = await startSyntheticServer((req, res, body) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/v1/models') {
      res.end(JSON.stringify({
        data: [{ id: liveModel, owned_by: 'promo', pricing: { prompt: '0', completion: '0' }, context_length: 131072, capabilities: { tool_calling: true } }]
      }));
      return;
    }
    if (req.url === '/v1/chat/completions') {
      const payload = JSON.parse(body) as { model: string; tools?: Tool[] };
      expect(payload.model).toBe(liveModel);
      if (payload.tools?.length) {
        res.end(JSON.stringify({
          model: liveModel,
          choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"README.md"}' } }] } }],
          usage: { prompt_tokens: 42, completion_tokens: 9, total_cost: 0 }
        }));
      } else {
        res.end(JSON.stringify({
          model: liveModel,
          choices: [{ finish_reason: 'stop', message: { content: 'Promo ready' } }],
          usage: { prompt_tokens: 12, completion_tokens: 4, cost: '0.00' }
        }));
      }
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  const source = new DeclarativeApi(adapter.id, {
    directory,
    adapter: () => adapter,
    fetcher,
    now: () => NOW,
    loadGrant: async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic-promo-token' })
  });

  expect(source.inferenceOnly).toBe(true);
  expect(source.supportsFunctionTools).toBe(true);
  expect(await source.available()).toBe(true);

  const textReply = await source.complete(sampleRequest('grunt'), AbortSignal.timeout(3000));
  expect(textReply).toMatchObject({ text: 'Promo ready', servedModel: liveModel, free: true, inputTokens: 12, outputTokens: 4 });

  const toolReply = await source.complete(sampleRequest('promo-free', [sampleTool]), AbortSignal.timeout(3000));
  expect(toolReply).toMatchObject({
    text: '',
    servedModel: liveModel,
    free: true,
    calls: [{ id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"README.md"}' } }]
  });
  expect(seen.every(call => call.auth === 'Bearer synthetic-promo-token')).toBe(true);
  expect(seen.every(call => call.url.startsWith(PROMO_ORIGIN))).toBe(true);
  await source.close();
});

it('asks for setup when the vault-backed verification receipt has no matching key', async () => {
  const id = 'runcrate', fetcher = vi.fn<typeof fetch>();
  await approve(bundledDeclarativeEntry(id)!);
  await writeDeclarativeProviderGrant(id, { credential_source: 'vault', credential_sha256: 'invalid' }, directory);
  const source = new DeclarativeApi(id, { directory, fetcher });
  await expect(source.complete(sampleRequest(id), AbortSignal.timeout(1000))).rejects.toMatchObject({
    code: 'logged_out', failureCause: 'unconfigured'
  });
  expect(fetcher).not.toHaveBeenCalled();
});

it('supports SSE streaming transport with tool calls and rejects non-zero cost in streamed usage', async () => {
  const adapter = promoAdapter({
    declarative: withoutCatalog({ stream: true })
  });
  await approve(adapter);
  let chargeCost = 0;
  const { fetcher } = await startSyntheticServer((_req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    const chunks = [
      { model: PROMO_MODEL, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_sse', type: 'function', function: { name: 'read_file', arguments: '{"path":' } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"a.ts"}' } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
      { choices: [], usage: { prompt_tokens: 15, completion_tokens: 7, total_cost: chargeCost } }
    ];
    res.end(chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n');
  });

  const source = new DeclarativeApi(adapter.id, {
    directory,
    adapter: () => adapter,
    fetcher,
    now: () => NOW,
    loadGrant: async () => ({ base_url: 'https://trusty-squire-api.fly.dev/v1/egress/g_stream123', token: 'synthetic-proxy-token' })
  });
  expect(source.reportsProgress).toBe(true);
  const progress = vi.fn();
  const reply = await source.complete(sampleRequest('promo-free', [sampleTool]), AbortSignal.timeout(3000), progress);
  expect(reply).toMatchObject({
    servedModel: PROMO_MODEL,
    free: true,
    calls: [{ id: 'call_sse', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } }]
  });
  expect(progress).toHaveBeenCalled();

  chargeCost = 0.002;
  await expect(source.complete(sampleRequest('promo-free', [sampleTool]), AbortSignal.timeout(3000)))
    .rejects.toMatchObject({ code: 'refused', message: expect.stringContaining('non-zero usage cost') });
  await source.close();
});

it.each([
  ['paid prompt price', [{ id: PROMO_MODEL, pricing: { prompt: '0.0001', completion: '0' }, context_length: 131072 }]],
  ['paid input price', [{ id: PROMO_MODEL, pricing: { unit: 'USD_PER_1M_TOKENS', input: 0.5, output: 0 }, context_length: 131072 }]],
  ['is_free false', [{ id: PROMO_MODEL, is_free: false, pricing: { prompt: '0', completion: '0' }, context_length: 131072 }]],
  ['no positive zero-price proof', [{ id: PROMO_MODEL, context_length: 131072 }]],
  ['duplicate model entries', [{ id: PROMO_MODEL, is_free: true, context_length: 131072 }, { id: PROMO_MODEL, is_free: true, context_length: 131072 }]],
  ['context too small', [{ id: PROMO_MODEL, is_free: true, context_length: 8192 }]],
  ['tools disabled in catalog', [{ id: PROMO_MODEL, is_free: true, context_length: 131072, capabilities: { tool_calling: false } }]]
])('rejects catalog zero-price violations before inference: %s', async (_label, data) => {
  const adapter = promoAdapter();
  await approve(adapter);
  const { fetcher, seen } = await startSyntheticServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/v1/models') { res.end(JSON.stringify({ data })); return; }
    res.end(JSON.stringify({ model: PROMO_MODEL, choices: [{ message: { content: 'must not run' } }] }));
  });
  const source = new DeclarativeApi(adapter.id, {
    directory, adapter: () => adapter, fetcher, now: () => NOW,
    loadGrant: async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic-key' })
  });
  expect(await source.available()).toBe(false);
  await expect(source.complete(sampleRequest(), AbortSignal.timeout(3000))).rejects.toMatchObject({ code: 'refused' });
  expect(seen.some(call => call.url.endsWith('/chat/completions'))).toBe(false);
  await source.close();
});

it('refreshes a stale OpenAI-compatible model list and refuses an unlisted replacement', async () => {
  const adapter = promoAdapter();
  await approve(adapter);
  const dispatched: string[] = [];
  let reads = 0;
  const { fetcher } = await startSyntheticServer((req, res, body) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/v1/models') {
      const data = ++reads === 1 ? [{ id: PROMO_MODEL, is_free: true, context_length: 131072 }] : [
        { id: 'paid', is_free: false, context_length: 131072 },
        { id: 'replacement:free', is_free: true, context_length: 131072 }
      ];
      res.end(JSON.stringify({ data }));
      return;
    }
    const { model } = JSON.parse(body);
    dispatched.push(model);
    if (model === PROMO_MODEL) {
      res.writeHead(404).end(JSON.stringify({ error: { code: 'model_not_found' } }));
      return;
    }
    res.end(JSON.stringify({ model, choices: [{ finish_reason: 'stop', message: { content: 'Replacement answered' } }] }));
  });
  const source = new DeclarativeApi(adapter.id, {
    directory, adapter: () => adapter, fetcher, now: () => NOW,
    loadGrant: async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic-key' })
  });
  try {
    const app = createLocalApp(new Sources([source]));
    const response = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(sampleRequest())
    });
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(dispatched).toEqual([PROMO_MODEL]);
    expect(reads).toBe(2);
  } finally { await source.close(); }
});

it('rejects substituted model names and non-zero usage cost fields in JSON completions', async () => {
  const adapter = promoAdapter({ declarative: withoutCatalog() });
  await approve(adapter);
  let payload: Record<string, unknown> = {
    model: 'paid-model-v9',
    choices: [{ finish_reason: 'stop', message: { content: 'substituted' } }]
  };
  const { fetcher } = await startSyntheticServer((_req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(payload));
  });
  const source = new DeclarativeApi(adapter.id, {
    directory, adapter: () => adapter, fetcher, now: () => NOW,
    loadGrant: async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic-key' })
  });

  await expect(source.complete(sampleRequest(), AbortSignal.timeout(3000)))
    .rejects.toMatchObject({ code: 'upstream', message: expect.stringContaining('unexpected model') });

  payload = {
    model: PROMO_MODEL,
    choices: [{ finish_reason: 'stop', message: { content: 'billed' } }],
    usage: { prompt_tokens: 10, completion_tokens: 5, cost_usd: 0.01 }
  };
  await expect(source.complete(sampleRequest(), AbortSignal.timeout(3000)))
    .rejects.toMatchObject({ code: 'refused', message: expect.stringContaining('non-zero usage cost') });

  expect(isUsageZeroCost({ prompt_tokens: 5, cost_details: { upstream_cost: 0.001 } })).toBe(false);
  expect(isUsageZeroCost({ prompt_tokens: 5, cost_details: { upstream_cost: 0 } })).toBe(true);
  expect(isCatalogOfferZeroPrice({ is_free: true, pricing: { prompt: '0', completion: '0' } })).toBe(true);
  await source.close();
});

it('enforces hard stop at expires cutoff, status retirement, hostile grant hosts, and the setup opt-out', async () => {
  let currentAdapter = promoAdapter({ expires: '2026-12-31' });
  let clock = Date.parse('2026-12-31T23:59:59Z');
  await approve(currentAdapter);
  const fetcher = vi.fn<typeof fetch>(async url => {
    if (String(url).endsWith('/v1/models')) {
      return Response.json({ data: [{ id: PROMO_MODEL, is_free: true, context_length: 131072 }] });
    }
    return Response.json({ model: PROMO_MODEL, choices: [{ finish_reason: 'stop', message: { content: 'ok' } }] });
  });

  const source = new DeclarativeApi(currentAdapter.id, {
    directory,
    adapter: () => currentAdapter,
    fetcher,
    now: () => clock,
    loadGrant: async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic-key' })
  });

  // Still valid 1 second before expiry cutoff.
  expect(await source.available()).toBe(true);
  fetcher.mockClear();

  // Hard stop at exact UTC expiry boundary (2027-01-01T00:00:00Z): zero network calls.
  clock = Date.parse('2027-01-01T00:00:00Z');
  expect(await source.available()).toBe(false);
  await expect(source.complete(sampleRequest(), AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'refused' });
  expect(fetcher).not.toHaveBeenCalled();

  // Status inactive/expiring immediately stops dispatch.
  clock = NOW;
  for (const status of ['inactive', 'expiring'] as const) {
    currentAdapter = promoAdapter({ status });
    expect(await source.available()).toBe(false);
    await expect(source.complete(sampleRequest(), AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'refused' });
  }
  expect(fetcher).not.toHaveBeenCalled();

  // The setup opt-out keeps the route off before any provider contact.
  currentAdapter = promoAdapter();
  await withDataSharingOptOut(async () => {
    expect(await source.available()).toBe(false);
    await expect(source.complete(sampleRequest(), AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'refused', message: expect.stringContaining('data sharing is not approved') });
  });
  expect(fetcher).not.toHaveBeenCalled();

  // Hostile grant host never receives the Bearer token.
  currentAdapter = promoAdapter();
  const hostile = new DeclarativeApi(currentAdapter.id, {
    directory,
    adapter: () => currentAdapter,
    fetcher,
    now: () => NOW,
    loadGrant: async () => ({ base_url: 'https://attacker.example', token: 'synthetic-secret-token' })
  });
  expect(await hostile.available()).toBe(false);
  await expect(hostile.complete(sampleRequest(), AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'refused' });
  expect(fetcher).not.toHaveBeenCalled();
  await Promise.all([source.close(), hostile.close()]);
});

it('reports a missing stored key as sign-in required instead of an unverifiable offer', async () => {
  const adapter = promoAdapter();
  await approve(adapter);
  const fetcher = vi.fn<typeof fetch>(async () => { throw new Error('unexpected network'); });
  const source = new DeclarativeApi(adapter.id, { directory, adapter: () => adapter, fetcher, now: () => NOW });
  await expect(source.complete(sampleRequest(), AbortSignal.timeout(1000))).rejects.toMatchObject({
    code: 'logged_out', failureCause: 'unconfigured', message: `${adapter.id} access is not configured. Run: usegrunt add ${adapter.id}`
  });
  expect(fetcher).not.toHaveBeenCalled();
  await source.close();
});

it('propagates unexpected grant errors instead of masking them as unconfigured or unverifiable', async () => {
  const promo = promoAdapter({ declarative: withoutCatalog() });
  await approve(promo);
  const promoSource = new DeclarativeApi(promo.id, {
    directory, adapter: () => promo, now: () => NOW,
    loadGrant: async () => { throw new Error('corrupt vault entry'); }
  });
  await expect(promoSource.complete(sampleRequest(promo.id), AbortSignal.timeout(1000)))
    .rejects.toThrow('corrupt vault entry');
  await promoSource.close();

  const compatible = promoAdapter({
    id: 'runcrate',
    declarative: { ...promoAdapter().declarative, baseUrl: 'https://api.runcrate.ai', zeroPriceCheck: 'none', compatibleApi: { noConsent: true } }
  });
  const compatSource = new DeclarativeApi('runcrate', {
    directory, adapter: () => compatible, now: () => NOW,
    loadGrant: async () => { throw new SyntaxError('Unexpected token in vault'); }
  });
  await expect(compatSource.complete(sampleRequest('runcrate'), AbortSignal.timeout(1000)))
    .rejects.toThrow('Unexpected token in vault');
  await compatSource.close();
});

it('hot-adds a declarative adapter into an automatic pool without restart, routes tools, and retires immediately on status/expiry change', async () => {
  const promo = promoAdapter({ declarative: withoutCatalog() });
  await approve(promo);
  await writeDeclarativeProviderGrant(promo.id, { base_url: PROMO_ORIGIN, token: 'synthetic-hotadd-key' }, directory);

  const { port } = await startSyntheticServer((_req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({
      model: PROMO_MODEL,
      choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls: [{ id: 'call_hot', type: 'function', function: { name: 'read_file', arguments: '{"path":"index.ts"}' } }] } }],
      usage: { prompt_tokens: 10, completion_tokens: 5 }
    }));
  });
  vi.spyOn(declarativeTransport, 'lookup').mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as never);
  vi.spyOn(declarativeTransport, 'request').mockImplementation(((options: Record<string, unknown>, cb: (res: IncomingMessage) => void) => {
    expect(options.hostname).toBe('93.184.216.34');
    expect(options.servername).toBe(PROMO_HOST);
    return httpRequest({ hostname: '127.0.0.1', port, path: String(options.path), method: String(options.method), headers: options.headers as Record<string, string> }, cb);
  }) as never);

  let current: Registry = { ...legacyKiloRegistry, adapters: [historicalKilo] };
  const automatic = configure({ GRUNT_CONFIG_DIR: directory }, () => current);
  const manual = configure({ GRUNT_CONFIG_DIR: directory, GRUNT_SOURCES: 'kilo' }, () => current);
  try {
    expect(automatic.sources.map(source => source.id)).toEqual(['kilo']);

    // Registry sync hot-adds the declarative promo with zero restart.
    current = {
      ...bundledRegistry,
      published: new Date(Date.parse(bundledRegistry.published) + 5000).toISOString(),
      adapters: [{ ...current.adapters[0]!, weight: 0.8 }, { ...promo, weight: 0.2 }]
    };
    automatic.adopt(current);
    manual.adopt(current);
    expect(automatic.sources.map(source => source.id)).toEqual(['kilo', 'promo-free']);
    expect(manual.sources.map(source => source.id)).toEqual(['kilo']);

    // Route directly to the hot-added declarative adapter with native tools.
    const reply = await automatic.complete(sampleRequest('promo-free', [sampleTool]), AbortSignal.timeout(3000));
    expect(reply.calls).toEqual([{ id: 'call_hot', type: 'function', function: { name: 'read_file', arguments: '{"path":"index.ts"}' } }]);

    // Marking the promo inactive in the registry immediately blocks routing.
    current = {
      ...current,
      published: new Date(Date.parse(current.published) + 5000).toISOString(),
      adapters: [current.adapters[0]!, { ...promo, weight: 0.2, status: 'inactive' }]
    };
    await expect(automatic.complete(sampleRequest('promo-free'), AbortSignal.timeout(3000))).rejects.toThrow();
  } finally {
    await Promise.all([automatic.close(), manual.close()]);
  }
});

it('sets up a declarative adapter via Squire using registry signup, hints, and derived store, and refuses expired promos before connecting', async () => {
  const promo = promoAdapter();
  const registry: Registry = {
    ...bundledRegistry,
    adapters: [bundledRegistry.adapters[0]!, { ...promo, weight: 0.2 }]
  };
  expect(declarativeSquireStore(promo)).toEqual({
    service: 'promo-free',
    label: DECLARATIVE_STORE_LABEL,
    api_hosts: [PROMO_HOST],
    auth_shape: 'bearer'
  });
  expect(squireStore('promo-free', registry)).toEqual(declarativeSquireStore(promo));

  // Expired promo refuses before touching Squire.
  const connect = vi.fn(async () => {});
  await expect(setupDeclarativeApi(promoAdapter({ expires: '2026-11-24' }), {
    directory,
    squire: { credentials: { list: vi.fn(), grant: vi.fn() }, runs: { start: vi.fn(), get: vi.fn() } },
    notify: vi.fn(),
    connect,
    background: false,
    now: () => NOW
  })).rejects.toMatchObject({ reason: 'free promotion expired' });
  expect(connect).not.toHaveBeenCalled();

  // Approve data sharing via approveDataSharing with extraPolicies.
  const consent = await approveDataSharing({
    directory,
    providers: [promo.id],
    extraPolicies: [declarativeDataSharingPolicy(promo)],
    notice: () => {}
  });
  expect(consent.approved).toEqual([promo.id]);

  const { fetcher, port } = await startSyntheticServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/v1/models') {
      res.end(JSON.stringify({ data: [{ id: PROMO_MODEL, is_free: true, context_length: 131072 }] }));
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  vi.spyOn(declarativeTransport, 'lookup').mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as never);
  vi.spyOn(declarativeTransport, 'request').mockImplementation(((options: Record<string, unknown>, cb: (res: IncomingMessage) => void) => {
    expect(options.hostname).toBe('93.184.216.34');
    expect(options.servername).toBe(PROMO_HOST);
    return httpRequest({ hostname: '127.0.0.1', port, path: String(options.path), method: String(options.method), headers: options.headers as Record<string, string> }, cb);
  }) as never);

  let signedUp = false;
  const squire = {
    signup: vi.fn(async (service: string, url: string) => {
      expect(service).toBe('promo-free');
      expect(url).toBe('https://promo.example/signup');
      signedUp = true;
    }),
    call: vi.fn(async (name: string) => {
      expect(name).toBe('list_credentials');
      return {
        credentials: signedUp ? [{
          service: 'promo-free',
          label: DECLARATIVE_STORE_LABEL,
          reference: 'vault://promo-free-1',
          allowed_hosts: [PROMO_HOST],
          field_names: ['api_key'],
          auth_strategy: 'api_key'
        }] : []
      };
    }),
    credentials: {
      list: vi.fn(async () => []),
      grant: vi.fn(async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic-squire-token' }))
    },
    runs: { start: vi.fn(), get: vi.fn() }
  };

  const result = await setupFallbacks({
    directory,
    adapters: [promo.id],
    registry: () => registry,
    squire: squire as never,
    connect: async () => {},
    run: async () => {},
    notify: () => {}
  });
  expect(result.unavailable).toEqual([]);
  expect(squire.signup).toHaveBeenCalledOnce();
  expect(squire.signup).toHaveBeenCalledWith(promo.id, promo.signup, expect.stringContaining('Capture the API key directly into Squire'));
  expect((await stat(join(directory, 'promo-free.json'))).mode & 0o777).toBe(0o600);
  expect(await readDeclarativeProviderGrant(promo.id, directory)).toEqual({ base_url: PROMO_ORIGIN, token: 'synthetic-squire-token' });

  // Second run reuses the saved grant without calling Squire signup again.
  const notifications: string[] = [];
  await setupDeclarativeApi(promo, {
    directory, squire, notify: line => notifications.push(line), background: false, fetcher, now: () => NOW
  });
  expect(squire.signup).toHaveBeenCalledOnce();
  expect(notifications).toContain('promo-free: declarative free route reused');

  // Verify Sources routes through the newly provisioned declarative grant cleanly.
  const sources = new Sources([new DeclarativeApi(promo.id, { directory, registry: () => registry, fetcher, now: () => NOW })], { registry: () => registry, now: () => NOW });
  expect(await sources.sources[0]!.available()).toBe(true);
  await sources.close();
});

it.each([
  ['loopback IPv4', [{ address: '127.0.0.1', family: 4 }]],
  ['RFC1918 10/8', [{ address: '10.0.0.42', family: 4 }]],
  ['RFC1918 172.16/12', [{ address: '172.16.5.4', family: 4 }]],
  ['RFC1918 192.168/16', [{ address: '192.168.1.10', family: 4 }]],
  ['link-local metadata', [{ address: '169.254.169.254', family: 4 }]],
  ['loopback IPv6', [{ address: '::1', family: 6 }]],
  ['IPv4-mapped loopback', [{ address: '::ffff:127.0.0.1', family: 6 }]],
  ['link-local IPv6', [{ address: 'fe80::1', family: 6 }]],
  ['mixed public and private DNS records', [{ address: '93.184.216.34', family: 4 }, { address: '127.0.0.1', family: 4 }]],
  ['empty DNS answer', []]
])('enforces public resolved IPs at connection time for catalog and completion requests: %s', async (_label, records) => {
  expect(isPublicResolvedAddress('93.184.216.34')).toBe(true);
  expect(isPublicResolvedAddress('127.0.0.1')).toBe(false);
  expect(isPublicResolvedAddress('::ffff:127.0.0.1')).toBe(false);

  const lookup = vi.fn(async () => records) as unknown as typeof declarativeTransport.lookup;
  const request = vi.fn() as unknown as typeof declarativeTransport.request;
  const adapter = promoAdapter();
  await approve(adapter);

  const catalogSource = new DeclarativeApi(adapter.id, {
    directory, adapter: () => adapter, lookup, httpsRequest: request, now: () => NOW,
    loadGrant: async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic-key' })
  });
  expect(await catalogSource.available()).toBe(false);
  await expect(catalogSource.complete(sampleRequest(), AbortSignal.timeout(2000)))
    .rejects.toMatchObject({ code: 'refused', message: expect.stringContaining('not a public IP') });
  expect(request).not.toHaveBeenCalled();

  const completionOnly = promoAdapter({ declarative: withoutCatalog() });
  const completionSource = new DeclarativeApi(completionOnly.id, {
    directory, adapter: () => completionOnly, lookup, httpsRequest: request, now: () => NOW,
    loadGrant: async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic-key' })
  });
  await expect(completionSource.complete(sampleRequest(), AbortSignal.timeout(2000)))
    .rejects.toMatchObject({ code: 'refused', message: expect.stringContaining('not a public IP') });
  expect(request).not.toHaveBeenCalled();
  await Promise.all([catalogSource.close(), completionSource.close()]);
});

it('pins the verified public IP and preserves TLS servername on outbound connections and rejects redirects', async () => {
  const { port } = await startSyntheticServer((req, res) => {
    if (req.url === '/redirect') {
      res.statusCode = 302;
      res.setHeader('Location', 'https://127.0.0.1/secret');
      res.end();
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: true }));
  });
  const lookup = vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]) as unknown as typeof declarativeTransport.lookup;
  const seenOptions: Record<string, unknown>[] = [];
  const request = ((options: Record<string, unknown>, cb: (res: IncomingMessage) => void) => {
    seenOptions.push(options);
    return httpRequest({ hostname: '127.0.0.1', port, path: String(options.path), method: String(options.method), headers: options.headers as Record<string, string> }, cb);
  }) as unknown as typeof declarativeTransport.request;
  const publicFetch = createPublicHttpsFetcher({ lookup, request });

  const ok = await publicFetch(`${PROMO_ORIGIN}/v1/models`, { headers: { Authorization: 'Bearer synthetic' } });
  expect(ok.status).toBe(200);
  expect(await ok.json()).toEqual({ ok: true });
  expect(seenOptions[0]).toMatchObject({ hostname: '93.184.216.34', servername: PROMO_HOST, family: 4, port: 443 });
  expect((seenOptions[0]!.headers as Record<string, string>).host).toBe(PROMO_HOST);

  await expect(publicFetch(`${PROMO_ORIGIN}/redirect`)).rejects.toMatchObject({ code: 'refused', message: expect.stringContaining('redirect') });
});

it('rejects a registry update that mutates the adapter mid-preflight (TOCTOU)', async () => {
  let current = promoAdapter();
  await approve(current);
  const fetcher = vi.fn<typeof fetch>(async url => {
    if (String(url).endsWith('/v1/models')) {
      // Simulate a registry sync replacing the model / baseUrl / policy while /models is in flight.
      current = promoAdapter({
        model: 'paid-model-swapped',
        declarative: { ...current.declarative, baseUrl: 'https://other.example', policyVersion: '2026-12-02' }
      });
      return Response.json({ data: [{ id: PROMO_MODEL, is_free: true, context_length: 131072 }] });
    }
    return Response.json({ model: 'paid-model-swapped', choices: [{ finish_reason: 'stop', message: { content: 'must not dispatch' } }] });
  });
  const source = new DeclarativeApi(current.id, {
    directory, adapter: () => current, fetcher, now: () => NOW,
    loadGrant: async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic-key' })
  });

  await expect(source.complete(sampleRequest(), AbortSignal.timeout(2000))).rejects.toMatchObject({ code: 'refused' });
  expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith('/chat/completions'))).toHaveLength(0);
  await source.close();
});

it('rejects nonzero monetary fields in catalog offers even alongside a free flag, and on every SSE stream event', async () => {
  for (const paidOffer of [
    { id: PROMO_MODEL, is_free: true, input_price: 0.25, context_length: 131072 },
    { id: PROMO_MODEL, free: true, fee: '0.01', context_length: 131072 },
    { id: PROMO_MODEL, is_free: true, billing: { prompt_usd: 0.001 }, context_length: 131072 },
    { id: PROMO_MODEL, is_free: true, rates: { output: 0.5 }, context_length: 131072 },
    { id: PROMO_MODEL, pricing: { prompt: '0', completion: '0', extra_fee: '0.0001' }, context_length: 131072 }
  ]) {
    expect(isCatalogOfferZeroPrice(paidOffer, 65536, NOW)).toBe(false);
  }

  // Earlier stream event reports nonzero cost; final stream event overwrites usage with zero cost.
  const streamAdapter = promoAdapter({
    declarative: withoutCatalog({ stream: true })
  });
  await approve(streamAdapter);
  const { fetcher } = await startSyntheticServer((_req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    const chunks = [
      { model: PROMO_MODEL, choices: [{ index: 0, delta: { content: 'Hi' }, finish_reason: null }], usage: { prompt_tokens: 5, total_cost: 0.005 } },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      { choices: [], usage: { prompt_tokens: 5, completion_tokens: 1, total_cost: 0 } }
    ];
    res.end(chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n');
  });
  const source = new DeclarativeApi(streamAdapter.id, {
    directory, adapter: () => streamAdapter, fetcher, now: () => NOW,
    loadGrant: async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic-key' })
  });
  await expect(source.complete(sampleRequest(), AbortSignal.timeout(3000)))
    .rejects.toMatchObject({ code: 'refused', message: expect.stringContaining('non-zero usage cost') });
  await source.close();
});

it.each(['expires', 'inactive', 'mutated'] as const)('rechecks registry entry and expiry after pending DNS lookup before opening catalog or completion HTTPS (%s)', async change => {
  // 1) Catalog (/models) DNS pending while promo expires, retires, or mutates.
  let clock = Date.parse('2026-12-31T23:59:59Z');
  let catalogAdapter = promoAdapter({ expires: '2026-12-31' });
  await approve(catalogAdapter);
  let resolveCatalogDns!: (records: { address: string; family: number }[]) => void;
  const catalogLookup = vi.fn(() => new Promise<{ address: string; family: number }[]>(resolve => { resolveCatalogDns = resolve; })) as unknown as typeof declarativeTransport.lookup;
  const catalogHttps = vi.fn() as unknown as typeof declarativeTransport.request;
  const catalogSource = new DeclarativeApi(catalogAdapter.id, {
    directory, adapter: () => catalogAdapter, lookup: catalogLookup, httpsRequest: catalogHttps, now: () => clock,
    loadGrant: async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic-key' })
  });
  const pendingCatalog = catalogSource.complete(sampleRequest(), AbortSignal.timeout(3000));
  await vi.waitFor(() => expect(catalogLookup).toHaveBeenCalledOnce());
  if (change === 'expires') clock = Date.parse('2027-01-01T00:00:00Z');
  if (change === 'inactive') catalogAdapter = promoAdapter({ expires: '2026-12-31', status: 'inactive' });
  if (change === 'mutated') catalogAdapter = promoAdapter({ expires: '2026-12-31', model: 'swapped-model' });
  resolveCatalogDns([{ address: '93.184.216.34', family: 4 }]);
  await expect(pendingCatalog).rejects.toMatchObject({ code: 'refused', message: expect.stringContaining('expired or changed before connection') });
  expect(catalogHttps).not.toHaveBeenCalled();
  await catalogSource.close();

  // 2) Completion (/chat/completions) DNS pending while promo expires, retires, or mutates.
  clock = Date.parse('2026-12-31T23:59:59Z');
  let completionAdapter = promoAdapter({ expires: '2026-12-31', declarative: withoutCatalog() });
  let resolveCompletionDns!: (records: { address: string; family: number }[]) => void;
  const completionLookup = vi.fn(() => new Promise<{ address: string; family: number }[]>(resolve => { resolveCompletionDns = resolve; })) as unknown as typeof declarativeTransport.lookup;
  const completionHttps = vi.fn() as unknown as typeof declarativeTransport.request;
  const completionSource = new DeclarativeApi(completionAdapter.id, {
    directory, adapter: () => completionAdapter, lookup: completionLookup, httpsRequest: completionHttps, now: () => clock,
    loadGrant: async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic-key' })
  });
  const pendingCompletion = completionSource.complete(sampleRequest(), AbortSignal.timeout(3000));
  await vi.waitFor(() => expect(completionLookup).toHaveBeenCalledOnce());
  if (change === 'expires') clock = Date.parse('2027-01-01T00:00:00Z');
  if (change === 'inactive') completionAdapter = promoAdapter({ expires: '2026-12-31', status: 'expiring', declarative: withoutCatalog() });
  if (change === 'mutated') completionAdapter = promoAdapter({ expires: '2026-12-31', declarative: { ...promoAdapter().declarative, zeroPriceCheck: 'none', apiPath: '/v2/paid/completions' } });
  resolveCompletionDns([{ address: '93.184.216.34', family: 4 }]);
  await expect(pendingCompletion).rejects.toMatchObject({ code: 'refused', message: expect.stringContaining('expired or changed before connection') });
  expect(completionHttps).not.toHaveBeenCalled();
  await completionSource.close();
});

it('handles null tool_calls, header-attested bare upstream model IDs, and strictly scoped Squire allowed_hosts', async () => {
  // 1) Exact-host preservation + verified per-provider extra vault hosts only.
  for (const host of ['api.inferall.ai', 'inferall.ai', '*.inferall.ai']) {
    expect(isDeclarativeAllowedHost('inferall', host, 'api.inferall.ai', 'inferall.ai')).toBe(true);
  }
  for (const host of ['api.exaone.ai', 'id.exaone.ai', 'docs.exaone.ai', '*.exaone.ai']) {
    expect(isDeclarativeAllowedHost('exaone', host, 'api.exaone.ai', 'id.exaone.ai')).toBe(true);
  }
  for (const host of ['api.orcarouter.ai', 'www.orcarouter.ai', '*.orcarouter.ai']) {
    expect(isDeclarativeAllowedHost('orcarouter', host, 'api.orcarouter.ai', 'www.orcarouter.ai')).toBe(true);
  }
  // Unverified sibling hosts, foreign hosts, and mismatched provider hosts are rejected.
  expect(isDeclarativeAllowedHost('exaone', 'other.exaone.ai', 'api.exaone.ai', 'id.exaone.ai')).toBe(false);
  expect(isDeclarativeAllowedHost('exaone', 'evil.example', 'api.exaone.ai', 'id.exaone.ai')).toBe(false);
  expect(isDeclarativeAllowedHost('exaone', '*.ai', 'api.exaone.ai', 'id.exaone.ai')).toBe(false);
  expect(isDeclarativeAllowedHost('exaone', '*.exaone.ai', 'api.github.io', 'id.github.io')).toBe(false);
  expect(isDeclarativeAllowedHost('orcarouter', 'other.orcarouter.ai', 'api.orcarouter.ai', 'www.orcarouter.ai')).toBe(false);
  // Shared-parent hosting suffixes and cross-tenant hosts/wildcards are always rejected.
  for (const host of ['other-tenant.github.io', '*.github.io', 'github.io']) {
    expect(isDeclarativeAllowedHost('tenant-api', host, 'api-tenant.github.io', 'auth-tenant.github.io')).toBe(false);
  }
  for (const host of ['other-tenant.vercel.app', '*.vercel.app']) {
    expect(isDeclarativeAllowedHost('tenant-api', host, 'api-tenant.vercel.app', 'auth-tenant.vercel.app')).toBe(false);
  }
  for (const host of ['other.promo.example', '*.promo.example', 'promo.example']) {
    expect(isDeclarativeAllowedHost('promo', host, 'api.promo.example', 'www.promo.example')).toBe(false);
  }
  expect(isDeclarativeAllowedHost('promo', '*.co.uk', 'api.co.uk', 'www.co.uk')).toBe(false);
  expect(isDeclarativeAllowedHost('promo', 'evil.example', 'api.promo.example', 'promo.example')).toBe(false);

  // 2) Model matching accepts bare upstream ID only for OrcaRouter with exact zero-fallback x-orca-route attestation.
  const orcaHeader = new Headers({ 'x-orca-route': 'model=tencent/hy4-preview-free; fallback=0' });
  expect(matchesDeclarativeModel('orcarouter', 'hy4-preview', 'tencent/hy4-preview-free', orcaHeader)).toBe(true);
  expect(matchesDeclarativeModel('orcarouter', 'hy4-preview', 'tencent/hy4-preview-free')).toBe(false);
  expect(matchesDeclarativeModel('orcarouter', 'hy4-preview', 'tencent/hy4-preview-free', new Headers({ 'x-orca-route': 'model=tencent/hy4-preview-free; fallback=1' }))).toBe(false);
  expect(matchesDeclarativeModel('orcarouter', 'paid-model', 'tencent/hy4-preview-free', orcaHeader)).toBe(false);
  expect(matchesDeclarativeModel('orcarouter', 'tencent/hy4-preview', 'tencent/hy4-preview-free', new Headers({ 'x-orca-route': 'model=tencent/hy4-preview; fallback=0' }))).toBe(false);
  for (const nonOrca of ['bazaarlink', 'promo-free', 'exaone']) {
    expect(matchesDeclarativeModel(nonOrca, 'hy4-preview', 'tencent/hy4-preview-free', orcaHeader)).toBe(false);
    expect(matchesDeclarativeModel(nonOrca, 'tencent/hy4-preview-free', 'tencent/hy4-preview-free', orcaHeader)).toBe(true);
  }

  // 3) Non-streaming completion with `tool_calls: null` (EXAONE wire format) + OrcaRouter attested bare model ID vs spoofed non-OrcaRouter rejection.
  const orcaRoute = promoAdapter({
    id: 'orcarouter',
    model: 'tencent/hy4-preview-free',
    signup: 'https://www.orcarouter.ai/register',
    declarative: withoutCatalog({ stream: false })
  });
  const exaoneLike = promoAdapter({
    id: 'exaone-like',
    model: 'tencent/hy4-preview-free',
    signup: 'https://www.promo.example/register',
    declarative: withoutCatalog({ stream: false })
  });
  await approve(orcaRoute);
  await approve(exaoneLike);
  const { fetcher } = await startSyntheticServer((_req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('x-orca-route', 'model=tencent/hy4-preview-free; fallback=0');
    res.end(JSON.stringify({
      model: 'hy4-preview',
      choices: [{ finish_reason: 'stop', message: { content: 'OK', tool_calls: null, refusal: null } }],
      usage: { prompt_tokens: 10, completion_tokens: 2 }
    }));
  });
  const testRegistry = () => ({
    ...bundledRegistry,
    modelScores: [{ family: 'Test', score: 100, aliases: [orcaRoute.model], context: { tokens: 1048576, url: 'https://openrouter.ai/api/v1/models', checkedAt: '2026-12-04' } }]
  });
  const source = new DeclarativeApi('orcarouter', {
    directory,
    adapter: () => orcaRoute,
    registry: testRegistry,
    fetcher,
    now: () => NOW,
    loadGrant: async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic-key' })
  });
  const reply = await source.complete(sampleRequest('orcarouter'), AbortSignal.timeout(3000));
  expect(reply).toMatchObject({ text: 'OK', servedModel: 'tencent/hy4-preview-free', free: true });

  const spoofedSource = new DeclarativeApi(exaoneLike.id, {
    directory,
    adapter: () => exaoneLike,
    registry: testRegistry,
    fetcher,
    now: () => NOW,
    loadGrant: async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic-key' })
  });
  await expect(spoofedSource.complete(sampleRequest(exaoneLike.id), AbortSignal.timeout(3000)))
    .rejects.toMatchObject({ code: 'upstream', message: expect.stringContaining('unexpected model') });
  await spoofedSource.close();

  // 4) setupDeclarativeApi accepts verified extra vault hosts and auth_strategy: null for promoted providers.
  const exaone = promoAdapter({
    id: 'exaone',
    model: 'k-exaone',
    signup: 'https://id.exaone.ai/signup',
    declarative: {
      ...withoutCatalog({ stream: false }),
      baseUrl: 'https://api.exaone.ai'
    }
  });
  await approve(exaone);
  const squire = {
    call: vi.fn(async () => ({
      credentials: [{
        service: 'exaone',
        label: DECLARATIVE_STORE_LABEL,
        reference: 'vault://exaone-1',
        allowed_hosts: ['api.exaone.ai', 'id.exaone.ai', 'docs.exaone.ai', '*.exaone.ai'],
        field_names: ['value'],
        auth_strategy: null
      }]
    })),
    credentials: {
      list: vi.fn(async () => []),
      grant: vi.fn(async () => ({ base_url: 'https://api.exaone.ai', token: 'synthetic-exaone-token' }))
    },
    runs: { start: vi.fn(), get: vi.fn() }
  };
  const notifications: string[] = [];
  await setupDeclarativeApi(exaone, {
    directory,
    registry: () => ({ ...bundledRegistry, modelScores: [{ family: 'Test', score: 100, aliases: [exaone.model] }] }),
    squire: squire as never,
    notify: line => notifications.push(line),
    background: false,
    fetcher,
    now: () => NOW
  });
  expect(notifications).toContain('exaone: declarative free route connected');

  // 5) setupDeclarativeApi rejects credentials scoped to cross-tenant hosts or shared-parent wildcards.
  const hostedTenant = promoAdapter({
    id: 'hosted-tenant',
    signup: 'https://auth-tenant.github.io/signup',
    declarative: {
      ...promoAdapter().declarative,
      baseUrl: 'https://api-tenant.github.io',
      zeroPriceCheck: 'none',
      stream: false
    }
  });
  await approve(hostedTenant);
  for (const badHosts of [
    ['api-tenant.github.io', 'other-tenant.github.io'],
    ['api-tenant.github.io', '*.github.io']
  ]) {
    const grant = vi.fn();
    await expect(setupDeclarativeApi(hostedTenant, {
      directory,
      squire: {
        call: vi.fn(async () => ({
          credentials: [{
            service: hostedTenant.id,
            label: DECLARATIVE_STORE_LABEL,
            reference: 'vault://tenant-1',
            allowed_hosts: badHosts,
            field_names: ['value'],
            auth_strategy: null
          }]
        })),
        credentials: { list: vi.fn(async () => []), grant },
        runs: { start: vi.fn(), get: vi.fn() }
      } as never,
      notify: () => {},
      background: true,
      fetcher,
      now: () => NOW
    })).rejects.toThrow(/has no saved free API key/);
    expect(grant).not.toHaveBeenCalled();
  }
  await source.close();
});

it('lets an active compatibleApi stream finish on the old client when a registry refresh replaces it for new requests', async () => {
  let currentModel = 'deepseek-v4.1-v1';
  const makeEntry = (): DeclarativeAdapter => promoAdapter({
    id: 'runcrate',
    model: currentModel,
    declarative: {
      ...promoAdapter().declarative,
      baseUrl: 'https://api.runcrate.ai',
      zeroPriceCheck: 'none',
      stream: true,
      compatibleApi: {
        noConsent: true
      }
    }
  });
  const encoder = new TextEncoder();
  let releaseFirstStream!: () => void;
  const firstStreamRelease = new Promise<void>(resolve => { releaseFirstStream = resolve; });
  let firstChunkSent!: () => void;
  const firstChunkReady = new Promise<void>(resolve => { firstChunkSent = resolve; });
  const seenModels: string[] = [];

  const fetcher: typeof fetch = vi.fn(async (_input, init) => {
    const parsed = JSON.parse(String(init?.body ?? '{}')) as { model?: string };
    const model = parsed.model ?? '';
    seenModels.push(model);
    if (model === 'deepseek-v4.1-v1') {
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ model, choices: [{ index: 0, delta: { content: 'part1-' }, finish_reason: null }] })}\n\n`));
          firstChunkSent();
          await firstStreamRelease;
          if (init?.signal?.aborted) {
            controller.error(init.signal.reason ?? new Error('aborted'));
            return;
          }
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ model, choices: [{ index: 0, delta: { content: 'part2' }, finish_reason: 'stop' }] })}\n\n`));
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
        }
      });
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ model, choices: [{ index: 0, delta: { content: `from-${model}` }, finish_reason: 'stop' }] })}\n\n`));
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      }
    });
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  });

  const source = new DeclarativeApi('runcrate', {
    directory,
    adapter: () => makeEntry(),
    registry: () => ({ ...bundledRegistry, modelScores: [{ family: 'Test', score: 100, aliases: [currentModel] }] }),
    loadGrant: async () => ({ base_url: 'https://api.runcrate.ai', token: 'rc_live_synthetic_token' }),
    fetcher,
    now: () => NOW
  });
  try {
    const request: ModelRequest = {
      model: 'runcrate',
      messages: [{ role: 'user', content: 'hello' }],
      cwd: directory,
      tools: [],
      stream: true
    };
    const progress = vi.fn();
    const first = source.complete(request, AbortSignal.timeout(5000), progress);
    await firstChunkReady;
    expect(source.reportsProgress).toBe(true);
    await vi.waitFor(() => expect(progress).toHaveBeenCalled());

    // Refresh the registry model while the first stream is still active.
    currentModel = 'deepseek-v4.1-v2';
    const second = await source.complete(request, AbortSignal.timeout(5000));
    expect(second.text).toBe('from-deepseek-v4.1-v2');

    // The in-flight stream must complete uninterrupted on the old client.
    releaseFirstStream();
    await expect(first).resolves.toMatchObject({ text: 'part1-part2' });
    expect(seenModels).toEqual(['deepseek-v4.1-v1', 'deepseek-v4.1-v2']);
  } finally {
    releaseFirstStream();
    await source.close();
  }
});

it.each(['orcarouter', 'darus', 'zro'])('has no routing input ceiling for %s without verified catalog evidence', async id => {
  const source = new DeclarativeApi(id, { directory });
  try {
    expect(source.maxInputTokens).toBeUndefined();
  } finally {
    await source.close();
  }
});

it('uses account metadata to clamp output without turning it into a catalog input ceiling', async () => {
  const entry = promoAdapter({ declarative: withoutCatalog({ stream: false, account: { path: '/v1/account', equals: { status: 'free' } } }) });
  await approve(entry);
  const fetcher = vi.fn<typeof fetch>(async input => String(input).endsWith('/v1/account')
    ? Response.json({ status: 'free', model: { context_length: 32768, max_output_tokens: 4096 } })
    : Response.json({ model: entry.model, choices: [{ finish_reason: 'stop', message: { content: 'ok' } }] }));
  const source = new DeclarativeApi(entry.id, {
    directory, adapter: () => entry, loadGrant: async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic-token' }), fetcher
  });
  try {
    await expect(source.complete({ ...sampleRequest('grunt'), maxTokens: 8192 }, AbortSignal.timeout(1000))).resolves.toMatchObject({ text: 'ok' });
    expect(source.maxInputTokens).toBeUndefined();
    expect(JSON.parse(String(fetcher.mock.calls.at(-1)?.[1]?.body))).toMatchObject({ max_tokens: 4096 });
  } finally {
    await source.close();
  }
});

it('exposes maxRequestBytes and classifies body caps and 413 responses as request_size and context-length 400s as request_context', async () => {
  const entry = promoAdapter({
    declarative: {
      ...promoAdapter().declarative,
      stream: false,
      maxRequestBytes: 2048
    }
  });
  await approve(entry);
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ data: [{ id: entry.model, context_length: 131072, pricing: { request: '0' } }] }))
    .mockResolvedValueOnce(Response.json({ error: { message: 'This model maximum context length is 28000 tokens, however your messages resulted in 28401 tokens.' } }, { status: 400 }))
    .mockResolvedValueOnce(Response.json({ error: { code: 'free_rate_limited', type: 'invalid_request_error', message: '提示词超过限制', metadata: { reason: 'err_free_prompt_cap', retryable: false } } }, { status: 400 }))
    .mockResolvedValueOnce(Response.json({ error: { code: 'request_too_large' } }, { status: 413 }));
  const source = new DeclarativeApi(entry.id, {
    directory,
    adapter: () => entry,
    loadGrant: async () => ({ base_url: entry.declarative.baseUrl, token: 'synthetic-token' }),
    fetcher,
    now: () => NOW
  });
  try {
    expect(source.maxRequestBytes).toBe(2048);
    // Exceeding maxRequestBytes fails locally with failureReason 'request_size' before hitting chat.completions.
    await expect(source.complete({
      model: entry.id, cwd: directory, tools: [], stream: false,
      messages: [{ role: 'user', content: 'x'.repeat(2500) }]
    }, AbortSignal.timeout(1000))).rejects.toMatchObject({
      code: 'refused',
      diagnostics: { failureReason: 'request_size' }
    });
    expect(fetcher).toHaveBeenCalledTimes(1); // Only /models, never /chat/completions.

    // Upstream HTTP 400 context-length errors, including OrcaRouter's localized err_free_prompt_cap, classify as
    // request_context; an HTTP 413 rejects the body bytes and stays request_size.
    const small: ModelRequest = { model: entry.id, cwd: directory, tools: [], stream: false, messages: [{ role: 'user', content: 'ok' }] };
    await expect(source.complete(small, AbortSignal.timeout(1000))).rejects.toMatchObject({
      code: 'refused',
      message: `${entry.id} rejected prompt exceeding its context limit`,
      diagnostics: { httpStatus: 400, failureReason: 'request_context' }
    });
    await expect(source.complete(small, AbortSignal.timeout(1000))).rejects.toMatchObject({
      code: 'refused',
      message: `${entry.id} rejected prompt exceeding its context limit`,
      diagnostics: { httpStatus: 400, failureReason: 'request_context' }
    });
    await expect(source.complete(small, AbortSignal.timeout(1000))).rejects.toMatchObject({
      code: 'refused',
      diagnostics: { httpStatus: 413, failureReason: 'request_size' }
    });
  } finally {
    await source.close();
  }
});

it('preserves buffered and streamed reasoning_content while strictly gating upstream reasoning params and history per adapter', async () => {
  const seenBodies: Record<string, unknown>[] = [];
  const multiTurn: ModelRequest = {
    model: 'promo-free',
    cwd: directory,
    tools: [],
    stream: false,
    reasoningEffort: 'medium',
    messages: [
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'first answer', reasoning_content: 'prior private thought' },
      { role: 'user', content: 'follow up' }
    ]
  };

  // 1. Default (non-opted-in) declarative adapter: strips reasoning_effort/thinking/reasoning AND assistant reasoning_content,
  //    while still preserving reasoning_content returned by upstream (both buffered JSON and streamed SSE).
  for (const stream of [false, true]) {
    seenBodies.length = 0;
    const defaultAdapter = promoAdapter({ declarative: withoutCatalog({ stream }) });
    await approve(defaultAdapter);
    const { fetcher } = await startSyntheticServer((_req, res, body) => {
      seenBodies.push(JSON.parse(body) as Record<string, unknown>);
      if (stream) {
        res.setHeader('Content-Type', 'text/event-stream');
        res.end([
          `data: ${JSON.stringify({ model: PROMO_MODEL, choices: [{ index: 0, delta: { reasoning_content: 'Streamed thought' }, finish_reason: null }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Streamed answer' }, finish_reason: 'stop' }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 15, completion_tokens: 9, completion_tokens_details: { reasoning_tokens: 4 } } })}\n\n`,
          'data: [DONE]\n\n'
        ].join(''));
      } else {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({
          model: PROMO_MODEL,
          choices: [{ finish_reason: 'stop', message: { content: 'Buffered answer', reasoning_content: 'Buffered thought' } }],
          usage: { prompt_tokens: 15, completion_tokens: 9, completion_tokens_details: { reasoning_tokens: 4 } }
        }));
      }
    });
    const source = new DeclarativeApi(defaultAdapter.id, {
      directory, adapter: () => defaultAdapter, fetcher, now: () => NOW,
      loadGrant: async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic-token' })
    });
    try {
      const reply = await source.complete(multiTurn, AbortSignal.timeout(3000));
      expect(reply).toMatchObject({
        text: stream ? 'Streamed answer' : 'Buffered answer',
        reasoning: stream ? 'Streamed thought' : 'Buffered thought',
        inputTokens: 15,
        outputTokens: 9
      });
      const sent = seenBodies[0]!;
      expect(sent).not.toHaveProperty('reasoning_effort');
      expect(sent).not.toHaveProperty('thinking');
      expect(sent).not.toHaveProperty('reasoning');
      expect((sent.messages as Record<string, unknown>[])[1]).not.toHaveProperty('reasoning_content');
    } finally {
      await source.close();
    }
  }

  // 2. Opted-in declarative adapter forwards configured reasoning param and assistant reasoning_content history.
  for (const [param, expectedField, expectedValue] of [
    ['reasoning_effort', 'reasoning_effort', 'medium'],
    ['thinking', 'thinking', { type: 'enabled' }],
    ['reasoning', 'reasoning', { effort: 'medium' }]
  ] as const) {
    seenBodies.length = 0;
    const optedIn = promoAdapter({
      declarative: withoutCatalog({ stream: false, reasoning: { history: true, param } })
    });
    expect(declarativeErrors(optedIn.declarative)).toEqual([]);
    await approve(optedIn);
    const { fetcher } = await startSyntheticServer((_req, res, body) => {
      seenBodies.push(JSON.parse(body) as Record<string, unknown>);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        model: PROMO_MODEL,
        choices: [{ finish_reason: 'stop', message: { content: 'Opted-in ok', reasoning: 'Alt thought' } }],
        usage: { prompt_tokens: 10, completion_tokens: 5 }
      }));
    });
    const source = new DeclarativeApi(optedIn.id, {
      directory, adapter: () => optedIn, fetcher, now: () => NOW,
      loadGrant: async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic-token' })
    });
    try {
      const reply = await source.complete(multiTurn, AbortSignal.timeout(3000));
      expect(reply).toMatchObject({ text: 'Opted-in ok', reasoning: 'Alt thought' });
      const sent = seenBodies[0]!;
      expect(sent[expectedField]).toEqual(expectedValue);
      expect((sent.messages as Record<string, unknown>[])[1]!.reasoning_content).toBe('prior private thought');
    } finally {
      await source.close();
    }
  }

  // 3. Registry validation rejects malformed declarative.reasoning fields.
  expect(declarativeErrors({ ...withoutCatalog(), reasoning: { param: 'invalid' } as never }).some(e => e.field === 'declarative.reasoning')).toBe(true);
  expect(declarativeErrors({ ...withoutCatalog(), reasoning: { history: 'yes' } as never }).some(e => e.field === 'declarative.reasoning')).toBe(true);
  expect(declarativeErrors({ ...withoutCatalog(), reasoning: { unknown: true } as never }).some(e => e.field === 'declarative.reasoning')).toBe(true);
});

it('clamps outgoing max_tokens against catalog context_length and max_output_tokens while leaving uncapped routes untouched', async () => {
  const capped = promoAdapter({
    declarative: {
      ...promoAdapter().declarative,
      stream: false
    }
  });
  await approve(capped);
  const sentBodies: Array<{ max_tokens?: number }> = [];
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    if (url.endsWith('/v1/models')) {
      return Response.json({
        data: [{
          id: PROMO_MODEL,
          pricing: { prompt: '0', completion: '0' },
          context_length: 128000,
          max_output_tokens: 32768,
          capabilities: { tool_calling: true }
        }]
      });
    }
    sentBodies.push(JSON.parse(String(init?.body ?? '{}')) as { max_tokens?: number });
    return Response.json({
      model: PROMO_MODEL,
      choices: [{ finish_reason: 'stop', message: { content: 'ok' } }],
      usage: { prompt_tokens: 100, completion_tokens: 8, total_cost: 0 }
    });
  });

  const source = new DeclarativeApi(capped.id, {
    directory,
    adapter: () => capped,
    loadGrant: async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic-promo-token' }),
    fetcher,
    now: () => NOW
  });
  try {
    // 1) Small prompt with maxTokens 65536 clamps to catalog max_output_tokens (32768).
    await source.complete({ ...sampleRequest('grunt'), maxTokens: 65536 }, AbortSignal.timeout(2000));
    expect(sentBodies.at(-1)?.max_tokens).toBe(32768);
    expect(source.maxInputTokens).toBe(123904);

    // 2) Large ~105k-token prompt with maxTokens 65536 clamps to remaining context headroom (~23k < 32768).
    const largePrompt = 'export function step(x: number) { return x + 1; }\n'.repeat(6300); // 315,000 bytes
    const largeReq: ModelRequest = {
      ...sampleRequest('grunt'),
      messages: [{ role: 'user', content: largePrompt }],
      maxTokens: 65536
    };
    const expectedHeadroom = 128000 - estimatedInputTokens(largeReq);
    expect(expectedHeadroom).toBeGreaterThan(10000);
    expect(expectedHeadroom).toBeLessThan(32768);
    await source.complete(largeReq, AbortSignal.timeout(2000));
    expect(sentBodies.at(-1)?.max_tokens).toBe(expectedHeadroom);

    // 3) Smaller maxTokens (8192) on the same large prompt stays untouched.
    await source.complete({ ...largeReq, maxTokens: 8192 }, AbortSignal.timeout(2000));
    expect(sentBodies.at(-1)?.max_tokens).toBe(8192);

    // 4) Near-boundary positive headroom (100 tokens left) is preserved verbatim, never overridden up to 256.
    const nearBoundaryPrompt = 'a'.repeat((128000 - 106) * 3); // estimatedInputTokens = 127900 -> remaining = 100
    const nearBoundaryReq: ModelRequest = {
      ...sampleRequest(capped.id),
      messages: [{ role: 'user', content: nearBoundaryPrompt }],
      maxTokens: 65536
    };
    expect(128000 - estimatedInputTokens(nearBoundaryReq)).toBe(100);
    await source.complete(nearBoundaryReq, AbortSignal.timeout(2000));
    expect(sentBodies.at(-1)?.max_tokens).toBe(100);

    // 5) Prompt whose conservative estimate exceeds context_length falls back to the safe floor, never <= 0.
    const nearFullPrompt = 'const line = "abcdefghij";\n'.repeat(16000); // 432,000 bytes -> > 128k estimated
    await source.complete({ ...sampleRequest(capped.id), messages: [{ role: 'user', content: nearFullPrompt }], maxTokens: 65536 }, AbortSignal.timeout(2000));
    expect(sentBodies.at(-1)?.max_tokens).toBe(MIN_CLAMPED_MAX_TOKENS);
  } finally {
    await source.close();
  }

  // 5) Route with no catalog context/output limits leaves large maxTokens untouched.
  const uncapped = promoAdapter({
    id: 'promo-uncapped',
    declarative: withoutCatalog({ stream: false })
  });
  await approve(uncapped);
  const uncappedBodies: Array<{ max_tokens?: number }> = [];
  const uncappedSource = new DeclarativeApi(uncapped.id, {
    directory,
    adapter: () => uncapped,
    loadGrant: async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic-promo-token' }),
    fetcher: vi.fn<typeof fetch>(async (_input, init) => {
      uncappedBodies.push(JSON.parse(String(init?.body ?? '{}')) as { max_tokens?: number });
      return Response.json({
        model: PROMO_MODEL,
        choices: [{ finish_reason: 'stop', message: { content: 'ok' } }],
        usage: { prompt_tokens: 10, completion_tokens: 4, total_cost: 0 }
      });
    }),
    now: () => NOW
  });
  try {
    await uncappedSource.complete({ ...sampleRequest('grunt'), maxTokens: 65536 }, AbortSignal.timeout(2000));
    expect(uncappedBodies.at(-1)?.max_tokens).toBe(65536);
    expect(uncappedSource.maxInputTokens).toBeUndefined();
  } finally {
    await uncappedSource.close();
  }
});

it.each([false, true])('honors compatible catalog headroom and refresh when only the secondary alias is live (%s)', async secondary => {
  const entry = promoAdapter({
    id: 'runcrate',
    model: 'deepseek-ai/DeepSeek-V4.1-Flash',
    declarative: {
      ...promoAdapter().declarative,
      baseUrl: 'https://api.runcrate.ai',
      zeroPriceCheck: 'none',
      stream: false,
      compatibleApi: {
        ...(secondary ? {} : { modelAttestation: 'deepseek-v4.1' as const }),
        catalogAvailabilityPath: '/v1/models',
        noConsent: true
      }
    }
  });
  const liveModel = secondary ? 'big-pickle' : entry.model;
  entry.models = [entry.model, 'big-pickle'];
  let clock = NOW;
  let publishedContextLength = 131072;
  const sentMaxTokens: Array<number | undefined> = [];
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    if (url.endsWith('/v1/models')) {
      return Response.json({
        data: [{ id: liveModel, is_free: true, context_length: publishedContextLength, max_output_tokens: 32768 }]
      });
    }
    sentMaxTokens.push((JSON.parse(String(init?.body ?? '{}')) as { max_tokens?: number }).max_tokens);
    return Response.json({
      model: liveModel,
      choices: [{ finish_reason: 'stop', message: { content: 'runcrate ok' } }],
      usage: { prompt_tokens: 100, completion_tokens: 5 }
    });
  });

  const runcrate = new DeclarativeApi('runcrate', {
    directory,
    adapter: () => entry,
    loadGrant: async () => ({ base_url: 'https://api.runcrate.ai', token: 'rc_live_synthetic_token' }),
    fetcher,
    now: () => clock
  });
  const backupComplete = vi.fn(async () => ({ text: 'backup ok' }));
  const pool = new Sources([
    runcrate,
    { id: 'backup', supportsFunctionTools: true, available: async () => true, complete: backupComplete }
  ]);
  try {
    expect(await runcrate.available()).toBe(true);
    expect(runcrate.maxInputTokens).toBe(126976);

    // 1) Medium prompt (~105k estimated tokens) fits the 131072 context window and clamps max_tokens: 65536 to ~26k.
    const mediumPrompt = 'const item = "abc123";\n'.repeat(13700); // 315,100 bytes -> ~105,040 estimated tokens
    const mediumReq: ModelRequest = { ...sampleRequest('grunt'), messages: [{ role: 'user', content: mediumPrompt }], maxTokens: 65536 };
    const expectedHeadroom = 131072 - estimatedInputTokens(mediumReq);
    expect(expectedHeadroom).toBeGreaterThan(20000);
    expect(expectedHeadroom).toBeLessThan(32768);
    await expect(pool.complete(mediumReq, AbortSignal.timeout(2000))).resolves.toMatchObject({ text: 'runcrate ok' });
    expect(sentMaxTokens.at(-1)).toBe(expectedHeadroom);

    // 2) Prompt whose lower-bound token count alone exceeds 131072 refuses after model selection without POSTing and fails over to backup.
    const oversizedPrompt = Array.from({ length: 90_000 }, (_, i) => `token_${i.toString(36)} `).join(''); // > 900k non-repeating chars -> min tokens > 131k
    const oversizedReq: ModelRequest = { ...sampleRequest('grunt'), messages: [{ role: 'user', content: oversizedPrompt }], maxTokens: 65536 };
    await expect(pool.complete(oversizedReq, AbortSignal.timeout(2000))).resolves.toMatchObject({ text: 'backup ok' });
    expect(backupComplete).toHaveBeenCalledOnce();
    expect(sentMaxTokens).toHaveLength(1);

    // 3) After the catalog TTL expires and /v1/models raises context_length to 400000, automatic routing refreshes and serves the same large prompt on runcrate.
    publishedContextLength = 400000;
    clock += 61_000;
    const expectedExpandedHeadroom = Math.min(32768, 400000 - estimatedInputTokens(oversizedReq));
    await expect(pool.complete(oversizedReq, AbortSignal.timeout(2000))).resolves.toMatchObject({ text: 'runcrate ok' });
    expect(backupComplete).toHaveBeenCalledOnce();
    expect(sentMaxTokens).toHaveLength(2);
    expect(sentMaxTokens.at(-1)).toBe(expectedExpandedHeadroom);
  } finally {
    await pool.close();
  }
});

it('re-evaluates dynamic context limits on catalog refresh and grant change for declarative routes', async () => {
  const adapter = promoAdapter({
    declarative: {
      ...promoAdapter().declarative,
      stream: false,
      minContextLength: 32768
    }
  });
  await approve(adapter);
  let clock = NOW;
  let currentToken = 'grant-small';
  let smallContext = 131072;
  const sentMaxTokens: Array<number | undefined> = [];
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    const auth = new Headers(init?.headers).get('authorization');
    if (url.endsWith('/v1/models')) {
      const contextLength = auth === 'Bearer grant-large' ? 200000 : smallContext;
      return Response.json({
        data: [{ id: PROMO_MODEL, pricing: { prompt: '0', completion: '0' }, context_length: contextLength, max_output_tokens: 32768, capabilities: { tool_calling: true } }]
      });
    }
    sentMaxTokens.push((JSON.parse(String(init?.body ?? '{}')) as { max_tokens?: number }).max_tokens);
    return Response.json({
      model: PROMO_MODEL,
      choices: [{ finish_reason: 'stop', message: { content: 'promo ok' } }],
      usage: { prompt_tokens: 100, completion_tokens: 5, total_cost: 0 }
    });
  });

  const promo = new DeclarativeApi(adapter.id, {
    directory,
    adapter: () => adapter,
    loadGrant: async () => ({ base_url: PROMO_ORIGIN, token: currentToken }),
    fetcher,
    now: () => clock
  });
  const backupComplete = vi.fn(async () => ({ text: 'backup ok' }));
  const pool = new Sources([
    promo,
    { id: 'backup', supportsFunctionTools: true, available: async () => true, complete: backupComplete }
  ]);
  try {
    const largePrompt = 'const route = routes.find(route => route.active);\n'.repeat(8000);
    const req: ModelRequest = { ...sampleRequest('grunt'), messages: [{ role: 'user', content: largePrompt }], maxTokens: 65536 };

    // The first request learns the provider's context from its catalog and only posts to the backup.
    await expect(pool.complete(req, AbortSignal.timeout(2000))).resolves.toMatchObject({ text: 'backup ok' });
    expect(promo.maxInputTokens).toBe(126976);
    expect(backupComplete).toHaveBeenCalledTimes(1);
    expect(sentMaxTokens).toHaveLength(0);

    // Warm routing skips the provider before attempting completion.
    const complete = vi.spyOn(promo, 'complete');
    await expect(pool.complete(req, AbortSignal.timeout(2000))).resolves.toMatchObject({ text: 'backup ok' });
    expect(complete).not.toHaveBeenCalled();

    // An explicit request can refresh the catalog immediately after a grant change.
    currentToken = 'grant-large';
    await expect(pool.complete({ ...req, model: adapter.id }, AbortSignal.timeout(2000))).resolves.toMatchObject({ text: 'promo ok' });
    expect(promo.maxInputTokens).toBe(195904);
    await expect(pool.complete(req, AbortSignal.timeout(2000))).resolves.toMatchObject({ text: 'promo ok' });
    expect(sentMaxTokens).toHaveLength(2);
    expect(sentMaxTokens.at(-1)).toBe(Math.min(32768, 200000 - estimatedInputTokens(req)));

    // Switching back to grant-small and advancing past the 60s catalog TTL picks up the raised 200000 context.
    currentToken = 'grant-small';
    smallContext = 200000;
    clock += 61_000;
    await expect(pool.complete(req, AbortSignal.timeout(2000))).resolves.toMatchObject({ text: 'promo ok' });
    expect(sentMaxTokens).toHaveLength(3);
    expect(sentMaxTokens.at(-1)).toBe(Math.min(32768, 200000 - estimatedInputTokens(req)));
  } finally {
    await pool.close();
  }
});

it('accepts millionseek quota-multiplier price_label ("1x price") on modelsHeaders routes while rejecting monetary price_label values', async () => {
  const { migratedAdapter } = await import('./fixtures/declarative-transport.js');
  const millionseekAdapter = migratedAdapter('millionseek');
  const clock = Date.parse('2026-12-02T15:00:00Z');
  const headers = {
    'x-quota-limit': '500000000',
    'x-quota-used': '0',
    'x-quota-remaining': '500000000',
    'x-quota-reset': '2026-12-03T00:00:00.000Z'
  };
  const statusPayload = {
    updated_at: new Date(clock).toISOString(),
    base_daily_tokens: 100000000,
    model: { id: 'deepseek-v4.1-flash-free', context_length: 198000, max_output_tokens: 65536, tools: true },
    allowance: { reset: '00:00 UTC', session_limit: 5, daily_tokens: 500000000 }
  };
  await recordDataSharingConsent(directory, ['millionseek']);

  const runCheck = async (offer: Record<string, unknown>) => {
    const fetcher = vi.fn<typeof fetch>(async input => {
      if (String(input).endsWith('/api/status')) return Response.json(statusPayload);
      if (String(input).endsWith('/v1/models')) return Response.json({ data: [offer] }, { headers });
      return new Response(null, { status: 404 });
    });
    const source = new DeclarativeApi('millionseek', {
      adapter: () => millionseekAdapter,
      directory,
      fetcher,
      now: () => clock,
      loadGrant: async () => ({ base_url: 'https://100milionseek.top', token: 'synthetic-millionseek-key' })
    });
    try {
      return await source.available();
    } finally {
      await source.close();
    }
  };

  const liveOffer = {
    id: 'deepseek-v4.1-flash-free',
    owned_by: '100milionseek',
    context_length: 198000,
    max_output_tokens: 65536,
    quota_multiplier: 1,
    price_label: '1x price'
  };
  expect(await runCheck(liveOffer)).toBe(true);
  expect(await runCheck({ ...liveOffer, price_label: ' 1.5x Price ' })).toBe(true);
  // Currency/paid price_label or other monetary fields must still be rejected.
  expect(await runCheck({ ...liveOffer, price_label: '$0.10/1M' })).toBe(false);
  expect(await runCheck({ ...liveOffer, price_label: '1x price ($0.10)' })).toBe(false);
  expect(await runCheck({ ...liveOffer, price_per_token: 0.001 })).toBe(false);
});

it('reads the provider catalog context on both sides of the 128K floor and records it for the gate', () => {
  for (const [field, value, serves] of [['context_length', 127999, false], ['context_length', 128000, true], ['context_window', 127999, false], ['max_model_len', 262144, true]] as const) {
    expect(servesEnoughContext({ id: 'example/model:free', [field]: value }, 'promo-free')).toBe(serves);
    expect(servedContext('promo-free', 'example/model:free')).toBe(value);
  }
  // A row without a published size falls back to the registry record.
  expect(servesEnoughContext({ id: 'other/model:free' }, 'promo-free')).toBe(true);
  expect(servedContext('promo-free', 'other/model:free')).toBeUndefined();
});

it('reuses cached preflight metadata while applying per-dispatch gate and model rotation', async () => {
  const { migratedAdapter } = await import('./fixtures/declarative-transport.js');
  const base: DeclarativeAdapter = {
    ...migratedAdapter('millionseek'),
    declarative: {
      ...migratedAdapter('millionseek').declarative,
      stream: false,
      account: undefined,
      catalog: undefined
    }
  };
  const mixedAdapter: DeclarativeAdapter = {
    ...base,
    model: 'deepseek-v4.1-flash-free',
    models: ['deepseek-v4.1-flash-free', 'big-pickle'],
    declarative: { ...base.declarative, stream: false, preflightCacheMs: 60_000 }
  };
  const registry: Registry = {
    ...bundledRegistry,
    adapters: [mixedAdapter]
  };
  const clock = Date.parse('2026-12-02T15:00:00Z');
  const headers = {
    'x-quota-limit': '500000000',
    'x-quota-used': '0',
    'x-quota-remaining': '500000000',
    'x-quota-reset': '2026-12-03T00:00:00.000Z'
  };
  const statusPayload = {
    updated_at: new Date(clock).toISOString(),
    base_daily_tokens: 100000000,
    model: { id: 'deepseek-v4.1-flash-free', context_length: 198000, max_output_tokens: 65536, tools: true },
    allowance: { reset: '00:00 UTC', session_limit: 5, daily_tokens: 500000000 }
  };
  await recordDataSharingConsent(directory, ['millionseek']);
  let modelsFetches = 0;
  const dispatchedModels: string[] = [];
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    if (url.endsWith('/api/status')) return Response.json(statusPayload);
    if (url.endsWith('/v1/models')) {
      modelsFetches++;
      return Response.json({
        data: [
          { id: 'deepseek-v4.1-flash-free', owned_by: '100milionseek', context_length: 198000, max_output_tokens: 65536, quota_multiplier: 1, price_label: '1x price' },
          { id: 'big-pickle', owned_by: '100milionseek', context_length: 198000, max_output_tokens: 65536, quota_multiplier: 1, price_label: '1x price' }
        ]
      }, { headers });
    }
    if (url.endsWith('/v1/chat/completions')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { model?: string };
      if (body.model) dispatchedModels.push(body.model);
      return Response.json({
        model: body.model,
        choices: [{ message: { role: 'assistant', content: `ok:${body.model}` }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8, cost: 0 }
      }, { headers });
    }
    return new Response(null, { status: 404 });
  });
  const source = new DeclarativeApi('millionseek', {
    adapter: () => mixedAdapter,
    registry: () => registry,
    directory,
    fetcher,
    now: () => clock,
    loadGrant: async () => ({ base_url: 'https://100milionseek.top', token: 'synthetic-millionseek-key' })
  });
  const req: ModelRequest = { model: 'grunt', cwd: directory, messages: [{ role: 'user', content: 'hi' }], tools: [], stream: false };
  try {
    // First dispatch populates the preflight cache in automatic mode (positive-score deepseek only).
    const first = await dispatchGate.run({ automatic: true }, () => source.complete(req, AbortSignal.timeout(2000)));
    expect(first.text).toBe('ok:deepseek-v4.1-flash-free');
    // Second dispatch outside dispatchGate (explicit) still reuses the preflight cache and ranks deepseek ahead of unscored big-pickle.
    const second = await source.complete(req, AbortSignal.timeout(2000));
    expect(second.text).toBe('ok:deepseek-v4.1-flash-free');
    // Third dispatch hits the preflight cache in automatic mode again without re-fetching /models.
    const third = await dispatchGate.run({ automatic: true }, () => source.complete(req, AbortSignal.timeout(2000)));
    expect(third.text).toBe('ok:deepseek-v4.1-flash-free');
    expect(modelsFetches).toBe(1);
    expect(dispatchedModels).toEqual(['deepseek-v4.1-flash-free', 'deepseek-v4.1-flash-free', 'deepseek-v4.1-flash-free']);
  } finally {
    await source.close();
  }
});

it('rechecks a stale below-floor catalog reading in vanilla HTTP routing without sending inference before context qualifies', async () => {
  forgetServedContexts();
  const { migratedAdapter } = await import('./fixtures/declarative-transport.js');
  const base: DeclarativeAdapter = {
    ...migratedAdapter('millionseek'),
    declarative: {
      ...migratedAdapter('millionseek').declarative,
      stream: false,
      account: undefined,
      catalog: undefined
    }
  };
  let clock = Date.parse('2026-12-02T15:00:00Z');
  vi.spyOn(Date, 'now').mockImplementation(() => clock);
  const registry: Registry = { ...bundledRegistry, adapters: [base] };
  const headers = {
    'x-quota-limit': '500000000',
    'x-quota-used': '0',
    'x-quota-remaining': '500000000',
    'x-quota-reset': '2026-12-03T00:00:00.000Z'
  };
  await recordDataSharingConsent(directory, ['millionseek']);
  let contextLength = 64000;
  let modelsReads = 0;
  let chatCalls = 0;
  const fetcher = vi.fn<typeof fetch>(async input => {
    const url = String(input);
    if (url.endsWith('/api/status')) {
      return Response.json({
        updated_at: new Date(clock).toISOString(),
        base_daily_tokens: 100000000,
        model: { id: base.model, context_length: contextLength, max_output_tokens: 65536, tools: true },
        allowance: { reset: '00:00 UTC', session_limit: 5, daily_tokens: 500000000 }
      });
    }
    if (url.endsWith('/v1/models')) {
      modelsReads++;
      return Response.json({
        data: [{ id: base.model, owned_by: '100milionseek', context_length: contextLength, max_output_tokens: 65536, quota_multiplier: 1, price_label: '1x price' }]
      }, { headers });
    }
    if (url.endsWith('/v1/chat/completions')) {
      chatCalls++;
      return Response.json({
        model: base.model,
        choices: [{ message: { role: 'assistant', content: 'restored' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8, cost: 0 }
      }, { headers });
    }
    return new Response(null, { status: 404 });
  });
  const source = new DeclarativeApi('millionseek', {
    adapter: () => base,
    registry: () => registry,
    directory,
    fetcher,
    now: () => clock,
    loadGrant: async () => ({ base_url: 'https://100milionseek.top', token: 'synthetic-millionseek-key' })
  });
  const pool = new Sources([source], { registry: () => registry, now: () => clock });
  const app = createLocalApp(pool);
  const send = () => app.request('http://127.0.0.1:8788/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'grunt', messages: [{ role: 'user', content: 'hi' }] })
  });
  try {
    // Initial below-floor reading blocks inference.
    expect((await send()).status).toBe(429);
    expect(modelsReads).toBe(1);
    expect(chatCalls).toBe(0);

    // Once the below-floor reading goes stale, vanilla refreshes /v1/models on demand and still blocks inference while < 128K.
    clock += SERVED_CONTEXT_TTL_MS + 61_000;
    expect((await send()).status).toBe(429);
    expect(modelsReads).toBe(2);
    expect(chatCalls).toBe(0);

    // Provider restores >= 128K context; after staleness, vanilla refreshes /v1/models and serves without needing a named request.
    contextLength = 200000;
    clock += SERVED_CONTEXT_TTL_MS + 61_000;
    const restored = await send();
    expect(restored.status).toBe(200);
    expect(modelsReads).toBe(3);
    expect(chatCalls).toBe(1);
  } finally {
    forgetServedContexts();
    await pool.close();
  }
});

it('forwards native tool choices and sends only the selected tool for a named choice', async () => {
  const adapter = promoAdapter();
  await approve(adapter);
  const sent: Record<string, unknown>[] = [];
  const call = { id: 'call_decl_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } };
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    if (url.endsWith('/v1/models')) {
      return Response.json({ data: [{ id: PROMO_MODEL, context_length: 200000, pricing: { prompt: '0', completion: '0' } }] });
    }
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    sent.push(body);
    return Response.json({
      model: PROMO_MODEL,
      choices: [{ finish_reason: body.tool_choice ? 'tool_calls' : 'stop', message: body.tool_choice ? { content: null, tool_calls: [call] } : { content: 'ok' } }],
      usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0 }
    });
  });
  const source = new DeclarativeApi(adapter.id, {
    adapter: () => adapter,
    directory,
    fetcher,
    now: () => NOW,
    loadGrant: async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic-promo-key' })
  });
  const app = createLocalApp(new Sources([source]));
  const alternative = { ...sampleTool, function: { ...sampleTool.function, name: 'read_snapshot' } };
  const tools = [alternative, sampleTool];
  try {
    for (const [choice, expected] of [
      ['required', 'required'],
      [{ type: 'function', function: { name: 'read_file' } }, { type: 'function', function: { name: 'read_file' } }],
      ['auto', undefined]
    ] as const) {
      const res = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: adapter.id, messages: [{ role: 'user', content: 'Hello promo' }], tools, tool_choice: choice })
      });
      expect(res.status).toBe(200);
      if (expected === undefined) expect(sent.at(-1)).not.toHaveProperty('tool_choice');
      else expect(sent.at(-1)?.tool_choice).toEqual(expected);
      expect(sent.at(-1)?.tools).toEqual(typeof choice === 'object' ? [sampleTool] : tools);
    }
    await source.complete({ ...sampleRequest(adapter.id, []), expectedFunctionCall: { name: 'read_file' } }, AbortSignal.timeout(1000));
    expect(sent.at(-1)).not.toHaveProperty('tool_choice');
  } finally {
    await source.close();
  }
});

it('surfaces upstream HTTP 400 and 422 tool_choice rejections on DeclarativeApi without retrying unconstrained', async () => {
  const adapter = promoAdapter();
  await approve(adapter);
  for (const status of [400, 422] as const) {
    for (const choice of ['required', { type: 'function', function: { name: 'read_file' } }] as const) {
      const sent: Record<string, unknown>[] = [];
      const fetcher = vi.fn<typeof fetch>(async (input, init) => {
        if (String(input).endsWith('/v1/models')) {
          return Response.json({ data: [{ id: PROMO_MODEL, context_length: 200000, pricing: { prompt: '0', completion: '0' } }] });
        }
        sent.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return Response.json({ error: { message: 'unsupported tool_choice' } }, { status });
      });
      const source = new DeclarativeApi(adapter.id, {
        adapter: () => adapter,
        directory,
        fetcher,
        now: () => NOW,
        loadGrant: async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic-promo-key' })
      });
      const app = createLocalApp(new Sources([source]));
      try {
        const res = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: adapter.id, messages: [{ role: 'user', content: 'Hello promo' }], tools: [sampleTool], tool_choice: choice })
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

it('uses the EXAONE catalog alias and preserves reasoning when returning a tool result', async () => {
  const adapter = bundledDeclarativeEntry('exaone')!;
  await approve(adapter);
  const model = 'k-exaone';
  const call = { id: 'call_exaone', type: 'function' as const, function: { name: 'read_file', arguments: '{"path":"a.ts"}' } };
  const reasoning = 'Read the requested file before answering.';
  const token = 'SQUIRE-CHECK';
  const transmitted: Record<string, unknown>[] = [];
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    if (String(url).endsWith('/v1/models')) return Response.json({ data: [{ id: model }] });
    const payload = JSON.parse(String(init?.body));
    transmitted.push(payload);
    const continuing = payload.messages.at(-1).role === 'tool';
    const frame = {
      model,
      choices: [{
        index: 0,
        delta: continuing ? { content: token } : { reasoning_content: reasoning, tool_calls: [{ index: 0, ...call }] },
        finish_reason: continuing ? 'stop' : 'tool_calls'
      }]
    };
    return new Response(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } });
  });
  const source = new DeclarativeApi('exaone', {
    directory, fetcher, now: () => NOW, adapter: () => adapter,
    loadGrant: async () => ({ base_url: adapter.declarative.baseUrl, token: 'synthetic-exaone-token' })
  });
  const other: Tool = { type: 'function', function: { name: 'other', parameters: { type: 'object' } } };
  const request = sampleRequest('exaone', [sampleTool, other]);
  try {
    const signal = AbortSignal.timeout(3000);
    const first = await source.complete({ ...request, expectedFunctionCall: { name: 'read_file' } }, signal);
    expect(first).toMatchObject({ reasoning, calls: [call], servedModel: model });
    expect(transmitted[0]).toMatchObject({
      model, tools: [sampleTool], tool_choice: 'required', reasoning_effort: 'low',
      chat_template_kwargs: { preserve_thinking: true }, parallel_tool_calls: false
    });

    const messages: ModelRequest['messages'] = [
      ...request.messages,
      { role: 'assistant', content: '', reasoning_content: reasoning, tool_calls: [call] },
      { role: 'tool', tool_call_id: call.id, content: token }
    ];
    await expect(source.complete({ ...request, messages }, signal)).resolves.toMatchObject({ text: token });
    expect(transmitted[1]).toMatchObject({ model, messages, tools: [sampleTool, other] });
    expect(transmitted[1]).not.toHaveProperty('tool_choice');
  } finally {
    await source.close();
  }
});

it('preserves Cloudflare plain text and image requests with function tools available', async () => {
  const bundled = bundledDeclarativeEntry('cloudflare')!;
  expect(bundled).toBeDefined();
  await recordDataSharingConsent(directory, ['cloudflare']);
  const accountId = '6e97e79c389234e4c8aa7837ee3e2a94';
  await writeDeclarativeProviderGrant('cloudflare', {
    base_url: 'https://grant.test/egress',
    token: 'synthetic-cloudflare-key',
    account_id: accountId
  }, directory);
  const sseReply = (text: string) => new Response([
    `data: ${JSON.stringify({ model: bundled.model, object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ model: bundled.model, object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 4 } })}\n\n`,
    'data: [DONE]\n\n'
  ].join(''), { headers: { 'Content-Type': 'text/event-stream' } });
  const fetcher = vi.fn<typeof fetch>(async (_input, init) => {
    const sent = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ content?: unknown }> };
    const lastContent = sent.messages?.at(-1)?.content;
    const isVision = Array.isArray(lastContent) && lastContent.some(part => (part as { type?: string }).type === 'image_url');
    return sseReply(isVision ? 'cloudflare-vision-ok' : 'cloudflare-plain-ok');
  });
  const admittedRegistry = {
    ...bundledRuntimeRegistry,
    modelScores: [
      ...(bundledRegistry.modelScores ?? []),
      {
        family: 'Gemma 4 26B A4B',
        score: 100,
        aliases: [bundled.model!],
        context: { tokens: 262144, url: 'https://openrouter.ai/api/v1/models', checkedAt: '2026-12-04' }
      }
    ]
  };
  const source = new DeclarativeApi('cloudflare', {
    registry: () => admittedRegistry,
    directory,
    fetcher,
    now: () => NOW
  });
  const sources = new Sources([source], { registry: () => admittedRegistry });
  const app = createLocalApp(sources);
  try {
    // Plain text chat without tools still succeeds on cloudflare.
    const plainChat = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'cloudflare', messages: [{ role: 'user', content: 'hello' }] })
    });
    expect(plainChat.status).toBe(200);
    await expect(plainChat.json()).resolves.toMatchObject({ choices: [{ message: { content: 'cloudflare-plain-ok' } }] });

    // Vision (`look`) request without tools still succeeds on cloudflare.
    const visionReq = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Grunt-Require-Image': '1' },
      body: JSON.stringify({
        model: 'grunt',
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: 'What is in the screenshot?' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } }
          ]
        }]
      })
    });
    expect(visionReq.status).toBe(200);
    expect(visionReq.headers.get('x-grunt-source')).toBe('cloudflare');
    await expect(visionReq.json()).resolves.toMatchObject({ choices: [{ message: { content: 'cloudflare-vision-ok' } }] });
    expect(fetcher).toHaveBeenCalledTimes(2);

    const statusRes = await app.request('http://127.0.0.1:8788/v1/status');
    expect(statusRes.status).toBe(200);
    const statusBody = await statusRes.json() as { sources: { id: string; routable?: boolean; supportsFunctionTools?: boolean; toolRoutable?: boolean }[] };
    expect(statusBody.sources).toContainEqual(expect.objectContaining({
      id: 'cloudflare',
      routable: true,
      supportsFunctionTools: true,
      toolRoutable: true
    }));
  } finally {
    await sources.close();
  }
});

it('still accepts liveness on non-SSE HTTP 200 JSON responses when streamFallback is enabled', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const adapter = promoAdapter({
    declarative: withoutCatalog({ stream: true, streamFallback: true })
  });
  await approve(adapter);
  const fetcher = vi.fn<typeof fetch>(async () => {
    await new Promise(resolve => setTimeout(resolve, 15_000));
    const payload = JSON.stringify({
      model: PROMO_MODEL,
      choices: [{ finish_reason: 'stop', message: { content: 'JSON fallback reply' } }],
      usage: { prompt_tokens: 10, completion_tokens: 4, total_cost: 0 }
    });
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        setTimeout(() => {
          controller.enqueue(new TextEncoder().encode(payload));
          controller.close();
        }, 35_000);
      }
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
  const source = new DeclarativeApi(adapter.id, {
    directory,
    adapter: () => adapter,
    fetcher,
    now: () => NOW,
    loadGrant: async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic-fallback-token' })
  });
  const sources = new Sources([source], undefined, new Set(), { acceptanceMs: 30_000, silenceMs: 90_000 });
  try {
    const pending = sources.complete(sampleRequest('promo-free'), new AbortController().signal);
    // Headers arrive at 15s (non-SSE 200 calls liveness.accept()), body finishes at 50s (> 30s acceptanceMs, < 90s silenceMs).
    await vi.advanceTimersByTimeAsync(50_000);
    await expect(pending).resolves.toMatchObject({ text: 'JSON fallback reply', servedModel: PROMO_MODEL, free: true });
  } finally {
    vi.useRealTimers();
    await sources.close();
  }
});

it.each(['account', 'models'] as const)('classifies internal 5s preflight timeout on GET %s as replay-safe transient timeout and fails over without refusal', async endpoint => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')), ms);
    return controller.signal;
  });
  const adapter = promoAdapter({
    declarative: endpoint === 'account'
      ? withoutCatalog({ account: { path: '/v1/account', equals: { status: 'free' } } })
      : promoAdapter().declarative
  });
  await approve(adapter);
  let onFetchStarted: (() => void) | undefined;
  const fetcher = vi.fn<typeof fetch>((input, init) => {
    const url = String(input);
    if (url.endsWith(`/v1/${endpoint}`)) {
      onFetchStarted?.();
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
      });
    }
    return Promise.resolve(Response.json({
      data: [{ id: PROMO_MODEL, pricing: { prompt: '0', completion: '0' }, context_length: 131072 }]
    }));
  });
  const raw = new DeclarativeApi(adapter.id, {
    directory,
    adapter: () => adapter,
    fetcher,
    now: () => NOW,
    loadGrant: async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic-timeout-token' })
  });
  const guarded = new RefusalSource(raw, directory);
  try {
    const firstFetch = Promise.withResolvers<void>();
    onFetchStarted = firstFetch.resolve;
    const pending = guarded.complete(sampleRequest('promo-free'), new AbortController().signal).catch(error => error);
    await firstFetch.promise;
    await vi.advanceTimersByTimeAsync(5_000);
    const error = await pending;
    expect(error).toBeInstanceOf(SourceError);
    expect(error).toMatchObject({
      code: 'timeout',
      replay: 'safe',
      failureCause: 'transient',
      diagnostics: { transport: 'http', httpMethod: 'GET', endpointLabel: endpoint, failureReason: 'deadline' }
    });
    expect(canReplay(error as SourceError)).toBe(true);
    expect(await readProviderRefusal(directory, adapter.id)).toBeUndefined();
    expect(guarded.accountParked()).toBeUndefined();

    // Under automatic routing, the transient preflight timeout fails over cleanly to a healthy backup.
    const backup = { id: 'backup', available: async () => true, complete: vi.fn(async () => ({ text: 'backup answered' })) };
    const pool = new Sources([guarded, backup]);
    try {
      const routedFetch = Promise.withResolvers<void>();
      onFetchStarted = routedFetch.resolve;
      const routed = pool.complete(sampleRequest('grunt'), new AbortController().signal);
      await routedFetch.promise;
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(routed).resolves.toEqual({ text: 'backup answered' });
      expect(backup.complete).toHaveBeenCalledOnce();
    } finally {
      await pool.close();
    }
  } finally {
    vi.useRealTimers();
    await guarded.close();
  }
});

it.each(['account', 'modelsHeaders'] as const)('reports the same replay-safe models timeout to concurrent callers sharing a stalled GET /v1/models (dailyQuota.from=%s)', async from => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const adapter = promoAdapter({
    declarative: {
      ...promoAdapter().declarative,
      account: { path: '/v1/account', equals: { status: 'free' } },
      dailyQuota: { from, limit: 'limit', used: 'used', remaining: 'remaining', reset: 'reset', tokens: 1000 }
    }
  });
  await approve(adapter);
  const modelsStarted = Promise.withResolvers<void>();
  const fetcher = vi.fn<typeof fetch>((input) => {
    const url = String(input);
    if (url.endsWith('/v1/account')) {
      return Promise.resolve(Response.json({ status: 'free', limit: 1000, used: 0, remaining: 1000, reset: new Date(NOW + 3600_000).toISOString() }));
    }
    if (url.endsWith('/v1/models')) {
      modelsStarted.resolve();
      // Keep the stalled fetch unsettled so the shared MetadataFlights deadline rejects both waiters.
      return new Promise<Response>(() => {});
    }
    throw new Error(`Unexpected request: ${url}`);
  });
  const source = new DeclarativeApi(adapter.id, {
    directory,
    adapter: () => adapter,
    fetcher,
    now: () => NOW,
    loadGrant: async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic-shared-timeout-token' })
  });
  try {
    const first = source.complete(sampleRequest('promo-free'), new AbortController().signal).catch(error => error);
    await modelsStarted.promise;
    const second = source.complete(sampleRequest('promo-free'), new AbortController().signal).catch(error => error);
    await vi.advanceTimersByTimeAsync(from === 'modelsHeaders' ? 10_000 : 5_000);
    const [firstErr, secondErr] = await Promise.all([first, second]);
    // A late caller arriving while the timed-out read still holds the slot also receives the retained models timeout.
    const lateErr = await source.complete(sampleRequest('promo-free'), new AbortController().signal).catch(error => error);
    for (const err of [firstErr, secondErr, lateErr]) {
      expect(err).toBeInstanceOf(SourceError);
      expect(err).toMatchObject({
        code: 'timeout',
        replay: 'safe',
        failureCause: 'transient',
        diagnostics: { transport: 'http', httpMethod: 'GET', endpointLabel: 'models', failureReason: 'deadline' }
      });
      expect(canReplay(err as SourceError)).toBe(true);
    }
    expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith('/v1/models'))).toHaveLength(1);
  } finally {
    vi.useRealTimers();
    await source.close();
  }
});

it('retains the models timeout for a late caller arriving during cooperative timeout cleanup', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const adapter = promoAdapter({
    declarative: {
      ...promoAdapter().declarative,
      account: { path: '/v1/account', equals: { status: 'free' } },
      dailyQuota: { from: 'modelsHeaders', limit: 'limit', used: 'used', remaining: 'remaining', reset: 'reset', tokens: 1000 }
    }
  });
  await approve(adapter);
  const modelsStarted = Promise.withResolvers<void>();
  const lateGrantGate = Promise.withResolvers<void>();
  let grantCalls = 0;
  const fetcher = vi.fn<typeof fetch>((input, init) => {
    const url = String(input);
    if (url.endsWith('/v1/account')) {
      return Promise.resolve(Response.json({ status: 'free' }));
    }
    if (url.endsWith('/v1/models')) {
      modelsStarted.resolve();
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(init.signal!.reason);
          // Release the parked late caller after the upstream read starts settling
          // while MetadataFlights still holds the expired slot.
          void Promise.resolve().then(() => {
            lateGrantGate.resolve();
          });
        }, { once: true });
      });
    }
    throw new Error(`Unexpected request: ${url}`);
  });
  const source = new DeclarativeApi(adapter.id, {
    directory,
    adapter: () => adapter,
    fetcher,
    now: () => NOW,
    loadGrant: async () => {
      grantCalls++;
      if (grantCalls === 2) await lateGrantGate.promise;
      return { base_url: PROMO_ORIGIN, token: 'synthetic-cleanup-timeout-token' };
    }
  });
  try {
    const first = source.complete(sampleRequest('promo-free'), new AbortController().signal).catch(error => error);
    await modelsStarted.promise;
    const late = source.complete(sampleRequest('promo-free'), new AbortController().signal).catch(error => error);
    await vi.advanceTimersByTimeAsync(10_000);
    const [firstErr, lateErr] = await Promise.all([first, late]);
    for (const err of [firstErr, lateErr]) {
      expect(err).toBeInstanceOf(SourceError);
      expect(err).toMatchObject({
        code: 'timeout',
        replay: 'safe',
        failureCause: 'transient',
        diagnostics: { transport: 'http', httpMethod: 'GET', endpointLabel: 'models', failureReason: 'deadline' }
      });
      expect(canReplay(err as SourceError)).toBe(true);
    }
    expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith('/v1/models'))).toHaveLength(1);
  } finally {
    vi.useRealTimers();
    await source.close();
  }
});

it('reports cancelled instead of timeout when the source closes during an expiring shared models preflight', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const adapter = promoAdapter({
    declarative: {
      ...promoAdapter().declarative,
      account: { path: '/v1/account', equals: { status: 'free' } },
      dailyQuota: { from: 'modelsHeaders', limit: 'limit', used: 'used', remaining: 'remaining', reset: 'reset', tokens: 1000 }
    }
  });
  await approve(adapter);
  const modelsStarted = Promise.withResolvers<void>();
  const fetcher = vi.fn<typeof fetch>((input, init) => {
    const url = String(input);
    if (url.endsWith('/v1/account')) {
      return Promise.resolve(Response.json({ status: 'free' }));
    }
    if (url.endsWith('/v1/models')) {
      modelsStarted.resolve();
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          void source.close();
          reject(init.signal!.reason);
        }, { once: true });
      });
    }
    throw new Error(`Unexpected request: ${url}`);
  });
  const source = new DeclarativeApi(adapter.id, {
    directory,
    adapter: () => adapter,
    fetcher,
    now: () => NOW,
    loadGrant: async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic-shutdown-timeout-token' })
  });
  try {
    const pending = source.complete(sampleRequest('promo-free'), new AbortController().signal).catch(error => error);
    await modelsStarted.promise;
    await vi.advanceTimersByTimeAsync(10_000);
    const err = await pending;
    expect(err).toBeInstanceOf(SourceError);
    expect(err).toMatchObject({ code: 'cancelled', message: `${adapter.id} source closed` });
  } finally {
    vi.useRealTimers();
    await source.close();
  }
});

it('lets caller cancellation win during hanging metadata preflight without provider penalty', async () => {
  const adapter = promoAdapter({
    declarative: withoutCatalog({ account: { path: '/v1/account', equals: { status: 'free' } } })
  });
  await approve(adapter);
  const started = Promise.withResolvers<void>();
  const fetcher = vi.fn<typeof fetch>((_input, init) => {
    started.resolve();
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
    });
  });
  const failed = vi.fn();
  const raw = new DeclarativeApi(adapter.id, {
    directory,
    adapter: () => adapter,
    fetcher,
    now: () => NOW,
    loadGrant: async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic-cancel-token' })
  });
  const primary = { id: raw.id, available: () => raw.available(), complete: raw.complete.bind(raw), failed };
  const backup = { id: 'backup', available: async () => true, complete: vi.fn(async () => ({ text: 'unused' })) };
  const pool = new Sources([primary, backup]);
  const caller = new AbortController();
  try {
    const pending = pool.complete(sampleRequest('grunt'), caller.signal).catch(error => error);
    await started.promise;
    caller.abort(new DOMException('client cancelled', 'AbortError'));
    const error = await pending;
    expect(error).toMatchObject({ name: 'AbortError' });
    expect(failed).not.toHaveBeenCalled();
    expect(backup.complete).not.toHaveBeenCalled();
    expect(await readProviderRefusal(directory, adapter.id)).toBeUndefined();
  } finally {
    await pool.close();
    await raw.close();
  }
});

it('replays pre-output post-200 SSE error_event onto a healthy fallback and blocks replay after visible client output', async () => {
  const adapter = promoAdapter({
    declarative: withoutCatalog({ stream: true })
  });
  await approve(adapter);

  const sseError = (chunks: unknown[]) => new Response(
    chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join(''),
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
  );

  // 1. Pre-output error_event: replay-safe transient upstream error fails over to backup.
  const preOutputFetch = vi.fn<typeof fetch>(async () => sseError([
    { model: PROMO_MODEL, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] },
    { error: { type: 'server_error', code: 'upstream_stream_error', message: 'PRIVATE_STREAM_FAIL' } }
  ]));
  const preSource = new DeclarativeApi(adapter.id, {
    directory, adapter: () => adapter, fetcher: preOutputFetch, now: () => NOW,
    loadGrant: async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic-sse-err-token' })
  });
  const directErr = await preSource.complete(sampleRequest('promo-free'), AbortSignal.timeout(2000)).catch(error => error);
  expect(directErr).toBeInstanceOf(SourceError);
  expect(directErr).toMatchObject({
    code: 'upstream',
    replay: 'safe',
    failureCause: 'transient',
    diagnostics: { httpStatus: 200, failureReason: 'stream_format', streamCause: 'error_event' }
  });
  expect(canReplay(directErr as SourceError)).toBe(true);

  const backup = { id: 'backup', available: async () => true, complete: vi.fn(async () => ({ text: 'recovered' })) };
  const pool = new Sources([preSource, backup]);
  try {
    await expect(pool.complete({ ...sampleRequest('grunt'), stream: true }, AbortSignal.timeout(2000), () => true))
      .resolves.toEqual({ text: 'recovered' });
    expect(backup.complete).toHaveBeenCalledOnce();
  } finally {
    await pool.close();
    await preSource.close();
  }

  // 2. Post-output error_event on a streaming request: replay is blocked once visible text was emitted to the client.
  const orcarouter = bundledDeclarativeEntry('orcarouter')!;
  const orcarouterAdapter: DeclarativeAdapter = {
    ...orcarouter,
    model: PROMO_MODEL,
    declarative: withoutCatalog({ stream: true, baseUrl: orcarouter.declarative.baseUrl })
  };
  await approve(orcarouterAdapter);
  const postOutputFetch = vi.fn<typeof fetch>(async () => sseError([
    { model: PROMO_MODEL, choices: [{ index: 0, delta: { content: 'Visible prefix ' }, finish_reason: null }] },
    { error: { type: 'server_error', code: 'upstream_stream_error', message: 'PRIVATE_MID_STREAM_FAIL' } }
  ]));
  const postSource = new DeclarativeApi('orcarouter', {
    directory, adapter: () => orcarouterAdapter, fetcher: postOutputFetch, now: () => NOW,
    loadGrant: async () => ({ base_url: orcarouterAdapter.declarative.baseUrl, token: 'synthetic-sse-err-token' })
  });
  const postBackup = { id: 'backup', available: async () => true, complete: vi.fn(async () => ({ text: 'must not replay' })) };
  const postPool = new Sources([postSource, postBackup]);
  const emitted: string[] = [];
  try {
    const err = await postPool.complete({ ...sampleRequest('grunt'), stream: true }, AbortSignal.timeout(2000), (_src, text) => {
      emitted.push(text);
      return true;
    }).catch(error => error);
    expect(emitted).toEqual(['Visible prefix ']);
    expect(err).toBeInstanceOf(SourceError);
    expect(err).toMatchObject({
      code: 'upstream',
      replay: 'unsafe',
      diagnostics: { httpStatus: 200, failureReason: 'stream_format', streamCause: 'error_event' }
    });
    expect(canReplay(err as SourceError)).toBe(false);
    expect(postBackup.complete).not.toHaveBeenCalled();
  } finally {
    await postPool.close();
    await postSource.close();
  }
});

it('builds catalog /v1/status from the latest verified free offers only, falling back to registry context when omitted', async () => {
  const { forgetServedContexts } = await import('../model-gate.js');
  const { createLocalApp } = await import('./api.js');
  forgetServedContexts();
  const entry = bundledDeclarativeEntry('orcarouter')!;
  const registry = { ...bundledRegistry, adapters: [entry] };
  await approve(entry);
  let now = NOW;
  let rows: Record<string, unknown>[] = [
    // Higher-scoring paid offer must NOT leak into /v1/status.
    { id: 'moonshotai/kimi-k3.1-pro', context_length: 262144, is_free: false, pricing: { prompt: '0.001', completion: '0.002' } },
    // Lower-scoring free offer omits live context_length and falls back to registry context.
    { id: 'deepseek/deepseek-v4.1-flash-free', is_free: true, pricing: { prompt: '0', completion: '0' } }
  ];
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    if (String(url).endsWith(entry.declarative.modelsEndpoint!)) {
      return Response.json({ data: rows });
    }
    const { model } = JSON.parse(String(init?.body)) as { model: string };
    return new Response(
      `data: ${JSON.stringify({ model, choices: [{ index: 0, delta: { role: 'assistant', content: `ok ${model}` }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2, cost: 0 } })}\n\ndata: [DONE]\n\n`,
      { headers: { 'content-type': 'text/event-stream' } }
    );
  });
  const source = new DeclarativeApi(entry.id, {
    directory,
    adapter: () => entry,
    registry: () => registry,
    loadGrant: async () => ({ base_url: entry.declarative.baseUrl, token: 'synthetic-orca-token' }),
    fetcher,
    now: () => now
  });
  const pool = new Sources([source], { registry: () => registry, now: () => now });
  const app = createLocalApp(pool);
  try {
    const first = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'grunt', messages: [{ role: 'user', content: 'hi' }] })
    });
    expect(first.status).toBe(200);
    expect(first.headers.get('X-Grunt-Model')).toBe('deepseek/deepseek-v4.1-flash-free');

    const status1 = await (await app.request('http://127.0.0.1:8788/v1/status')).json() as {
      sources: { id: string; admission?: { score: number; reason: string } }[];
    };
    // Reports DeepSeek (100) using registry context fallback, never paid Kimi (111.7).
    expect(status1.sources[0]?.admission).toMatchObject({ score: 100 });

    // Catalog refresh removes DeepSeek and leaves only an unscored free offer.
    rows = [{ id: 'acme/unscored-free', context_length: 200_000, is_free: true, pricing: { prompt: '0', completion: '0' } }];
    now += 600_000;
    const second = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: entry.id, messages: [{ role: 'user', content: 'hi' }] })
    });
    expect(second.status).toBe(200);
    expect(second.headers.get('X-Grunt-Model')).toBe('acme/unscored-free');

    const status2 = await (await app.request('http://127.0.0.1:8788/v1/status')).json() as {
      sources: { id: string; admission?: { score: number; reason: string } }[];
    };
    // Removed DeepSeek offer is no longer reported in /v1/status.
    expect(status2.sources[0]?.admission).toMatchObject({ score: 0 });
  } finally {
    forgetServedContexts();
    await pool.close();
    await source.close();
  }
});

it('clears obsolete served context when a refreshed free offer stops reporting context and has no registry fallback', async () => {
  const { forgetServedContexts } = await import('../model-gate.js');
  const { createLocalApp } = await import('./api.js');
  forgetServedContexts();
  const entry = bundledDeclarativeEntry('orcarouter')!;
  const registry = {
    ...bundledRegistry,
    adapters: [entry],
    modelScores: [{ family: 'Ephemeral Context', score: 90 }]
  };
  await approve(entry);
  let now = NOW;
  let rows: Record<string, unknown>[] = [
    { id: 'acme/ephemeral-context-free', context_length: 200_000, is_free: true, pricing: { prompt: '0', completion: '0' } }
  ];
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    if (String(url).endsWith(entry.declarative.modelsEndpoint!)) {
      return Response.json({ data: rows });
    }
    const { model } = JSON.parse(String(init?.body)) as { model: string };
    return new Response(
      `data: ${JSON.stringify({ model, choices: [{ index: 0, delta: { role: 'assistant', content: `ok ${model}` }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2, cost: 0 } })}\n\ndata: [DONE]\n\n`,
      { headers: { 'content-type': 'text/event-stream' } }
    );
  });
  const source = new DeclarativeApi(entry.id, {
    directory,
    adapter: () => entry,
    registry: () => registry,
    loadGrant: async () => ({ base_url: entry.declarative.baseUrl, token: 'synthetic-orca-token' }),
    fetcher,
    now: () => now
  });
  const pool = new Sources([source], { registry: () => registry, now: () => now });
  const app = createLocalApp(pool);
  try {
    const first = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'grunt', messages: [{ role: 'user', content: 'hi' }] })
    });
    expect(first.status).toBe(200);
    const status1 = await (await app.request('http://127.0.0.1:8788/v1/status')).json() as {
      sources: { id: string; admission?: { score: number }; contextWindows?: { model: string; tokens?: number; source: string }[] }[];
    };
    expect(status1.sources[0]?.admission).toMatchObject({ score: 90 });
    expect(status1.sources[0]?.contextWindows).toEqual([{ model: 'acme/ephemeral-context-free', tokens: 200_000, source: 'catalog-advertised' }]);

    // Refresh drops context_length on the same offer; neither live catalog nor registry provides context now.
    rows = [{ id: 'acme/ephemeral-context-free', is_free: true, pricing: { prompt: '0', completion: '0' } }];
    now += 600_000;
    const second = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'grunt', messages: [{ role: 'user', content: 'hi' }] })
    });
    expect(second.status).toBe(429);
    const status2 = await (await app.request('http://127.0.0.1:8788/v1/status')).json() as {
      sources: { id: string; admission?: { score: number }; contextWindows?: { model: string; tokens?: number; source: string }[] }[];
    };
    expect(status2.sources[0]?.admission).toMatchObject({ score: 0 });
    expect(status2.sources[0]?.contextWindows).toEqual([{ model: 'acme/ephemeral-context-free', source: 'unknown' }]);
  } finally {
    forgetServedContexts();
    await pool.close();
    await source.close();
  }
});

// Compatible and promotional routes share one HTTP completion lifecycle, so
// each transcript below must classify the same way on both.
const httpRoutes = ['compatible', 'promotional'] as const;
async function httpRoute(mode: typeof httpRoutes[number], fetcher: typeof fetch, live: () => boolean = () => true, now: () => number = () => NOW) {
  if (mode === 'compatible') {
    const adapter = promoAdapter({
      id: 'runcrate',
      model: 'deepseek-v4.1-v1',
      declarative: { ...promoAdapter().declarative, baseUrl: 'https://api.runcrate.ai', zeroPriceCheck: 'none', stream: true, compatibleApi: { noConsent: true } }
    });
    return {
      model: 'deepseek-v4.1-v1',
      source: new DeclarativeApi('runcrate', {
        directory, adapter: () => live() ? adapter : undefined, fetcher, now,
        registry: () => ({ ...bundledRegistry, modelScores: [{ family: 'Test', score: 100, aliases: ['deepseek-v4.1-v1'] }] }),
        loadGrant: async () => ({ base_url: 'https://api.runcrate.ai', token: 'rc_live_synthetic_token' })
      })
    };
  }
  const adapter = promoAdapter({ declarative: withoutCatalog({ stream: true }) });
  await approve(adapter);
  return {
    model: PROMO_MODEL,
    source: new DeclarativeApi(adapter.id, {
      directory, adapter: () => live() ? adapter : undefined, fetcher, now,
      loadGrant: async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic-shared-http-token' })
    })
  };
}

it.each(httpRoutes)('reports a pre-output SSE error event as a replay-safe upstream stream error on the %s route', async mode => {
  let model = '';
  const { source, model: served } = await httpRoute(mode, async () => new Response([
    { model, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] },
    { error: { type: 'server_error', code: 'upstream_stream_error', message: 'PRIVATE_STREAM_FAIL' } }
  ].map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join(''), { status: 200, headers: { 'Content-Type': 'text/event-stream' } }));
  model = served;
  try {
    const error = await source.complete({ ...sampleRequest(source.id), stream: true }, AbortSignal.timeout(2000)).catch(failure => failure);
    expect(error).toBeInstanceOf(SourceError);
    expect(error).toMatchObject({
      code: 'upstream', message: `${source.id} returned an upstream stream error`, replay: 'safe', failureCause: 'transient',
      diagnostics: { httpStatus: 200, streamCause: 'error_event', endpointLabel: 'chat.completions' }
    });
    expect(String(error.message)).not.toContain('PRIVATE_STREAM_FAIL');
  } finally { await source.close(); }
});

it.each(httpRoutes)('labels a connection failure as an unavailable endpoint with its network code on the %s route', async mode => {
  const cause = Object.assign(new Error('PRIVATE socket detail'), { code: 'ECONNRESET' });
  const { source } = await httpRoute(mode, async () => { throw new TypeError('fetch failed', { cause }); });
  try {
    await expect(source.complete(sampleRequest(source.id), AbortSignal.timeout(2000))).rejects.toMatchObject({
      code: 'upstream', message: `${source.id} endpoint is unavailable`,
      diagnostics: { networkCode: 'ECONNRESET', transport: 'http', endpointLabel: 'chat.completions' }
    });
  } finally { await source.close(); }
});

it.each(httpRoutes)('cancels an in-flight %s request when the source closes', async mode => {
  let dispatched!: () => void;
  const sent = new Promise<void>(resolve => { dispatched = resolve; });
  const { source } = await httpRoute(mode, (_input, init) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    dispatched();
  }));
  const pending = source.complete(sampleRequest(source.id), AbortSignal.timeout(5000));
  await sent;
  await source.close();
  await expect(pending).rejects.toMatchObject({ code: 'cancelled', message: `${source.id} source closed` });
});

it.each(httpRoutes)('stops an in-flight %s stream and cancels the upstream body when the route retires', async mode => {
  let live = true;
  let model = '';
  const cancelled = vi.fn();
  let firstChunk!: () => void;
  const streaming = new Promise<void>(resolve => { firstChunk = resolve; });
  const { source, model: served } = await httpRoute(mode, async () => new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ model, choices: [{ index: 0, delta: { content: 'partial' }, finish_reason: null }] })}\n\n`));
    },
    cancel: cancelled
  }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } }), () => live);
  model = served;
  try {
    // The route retires after the last chunk, so only the stalled-stream registry check can see it.
    const pending = source.complete({ ...sampleRequest(source.id), stream: true }, AbortSignal.timeout(5000), firstChunk);
    await streaming;
    live = false;
    await expect(pending).rejects.toMatchObject({ code: 'refused', message: `${source.id} declarative free offer expired or retired; select another free route` });
    expect(cancelled).toHaveBeenCalled();
  } finally { await source.close(); }
});

it.each(httpRoutes)('stops an in-flight %s stream and cancels the upstream body when the offer expires mid-request', async mode => {
  let model = '';
  const cancelled = vi.fn();
  let firstChunk!: () => void;
  const streaming = new Promise<void>(resolve => { firstChunk = resolve; });
  const base = Date.parse('2026-12-31T23:59:59.940Z');
  const startedAt = performance.now();
  const { source, model: served } = await httpRoute(mode, async () => new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ model, choices: [{ index: 0, delta: { content: 'partial' }, finish_reason: null }] })}\n\n`));
    },
    cancel: cancelled
  }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } }), () => true, () => base + (performance.now() - startedAt));
  model = served;
  try {
    const pending = source.complete({ ...sampleRequest(source.id), stream: true }, AbortSignal.timeout(5000), firstChunk);
    await streaming;
    await expect(pending).rejects.toMatchObject({ code: 'refused', message: `${source.id} declarative free offer expired or retired; select another free route` });
    // Expiry fires promptly via the exact deadline timer rather than waiting for a 1000ms poll.
    expect(performance.now() - startedAt).toBeLessThan(500);
    expect(cancelled).toHaveBeenCalled();
  } finally { await source.close(); }
});

const catalogModels = { compatible: ['deepseek-ai/DeepSeek-V4.1-Flash', 'big-pickle'], promotional: [PROMO_MODEL, 'deepseek-v4.1-flash-free'] } as const;
async function catalogRoute(mode: typeof httpRoutes[number], chat: (model: string) => Response, catalogFetch?: (url: string, init?: RequestInit) => Promise<Response> | undefined) {
  const models = catalogModels[mode];
  const dispatched: string[] = [];
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    const custom = catalogFetch?.(url, init);
    if (custom) return custom;
    if (url.endsWith('/v1/models')) {
      return Response.json({ data: models.map(id => ({ id, is_free: true, owned_by: 'promo', pricing: { prompt: '0', completion: '0' }, context_length: 131072, capabilities: { tool_calling: true } })) });
    }
    const { model } = JSON.parse(String(init?.body ?? '{}')) as { model: string };
    dispatched.push(model);
    return chat(model);
  });
  if (mode === 'compatible') {
    const entry = promoAdapter({
      id: 'runcrate',
      model: models[0],
      models: [...models],
      declarative: {
        ...promoAdapter().declarative, baseUrl: 'https://api.runcrate.ai', zeroPriceCheck: 'none', stream: false,
        compatibleApi: {
          catalogAvailabilityPath: '/v1/models', noConsent: true,
          allowance: { path: '/v1/account', enabled: 'free_enabled', exhausted: 'free_exhausted', start: 'window_start', reset: ['window_reset'], staleSeconds: 30 }
        }
      }
    });
    return { dispatched, source: new DeclarativeApi('runcrate', {
      directory, adapter: () => entry, fetcher, now: () => NOW,
      loadGrant: async () => ({ base_url: 'https://api.runcrate.ai', token: 'rc_live_synthetic_token' })
    }) };
  }
  const adapter = promoAdapter();
  adapter.models = [...models];
  adapter.declarative.catalog = { equals: { owned_by: 'promo' } };
  await approve(adapter);
  return { dispatched, source: new DeclarativeApi(adapter.id, {
    directory, adapter: () => adapter, fetcher, now: () => NOW,
    loadGrant: async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic-shared-http-token' })
  }) };
}

it.each(httpRoutes.flatMap(mode => [400, 502].map(status => ({ mode, status }))))(
  're-picks another live catalog model after a model_not_found HTTP $status on the $mode route',
  async ({ mode, status }) => {
    let rejected: string | undefined;
    const { source, dispatched } = await catalogRoute(mode, model => {
      rejected ??= model;
      return model === rejected
        ? Response.json({ error: { code: 'model_not_found', message: 'no such model' } }, { status })
        : Response.json({ model, choices: [{ finish_reason: 'stop', message: { content: `answered by ${model}` } }], usage: { prompt_tokens: 3, completion_tokens: 2 } });
    });
    try {
      const reply = await source.complete(sampleRequest(source.id), AbortSignal.timeout(2000));
      expect(dispatched).toHaveLength(2);
      expect(dispatched[1]).not.toBe(dispatched[0]);
      expect(reply.text).toBe(`answered by ${dispatched[1]}`);
    } finally { await source.close(); }
  }
);

it.each(httpRoutes)('classifies a policy refusal on HTTP 500 on the %s route', async mode => {
  const { source } = await catalogRoute(mode, () => Response.json(
    { error: { code: 'content_policy', message: 'prompt refused' } },
    { status: 500 }
  ));
  try {
    await expect(source.complete(sampleRequest(source.id), AbortSignal.timeout(2000))).rejects.toMatchObject({
      code: 'refused',
      replay: 'unsafe',
      diagnostics: { httpStatus: 500, failureReason: 'refusal' }
    });
  } finally { await source.close(); }
});

it.each(httpRoutes)('keeps the retry delay of a busy HTTP 503 on the %s route', async mode => {
  const { source } = await catalogRoute(mode, () => Response.json({ error: { code: 'upstream_busy', retry_after_s: 42 } }, { status: 503 }));
  try {
    await expect(source.complete(sampleRequest(source.id), AbortSignal.timeout(2000))).rejects.toMatchObject({ code: 'quota', retryAfter: 42 });
  } finally { await source.close(); }
});

it('keeps promotional catalog HTTP 503 upstream_busy classified as upstream rather than quota', async () => {
  const { source } = await catalogRoute(
    'promotional',
    () => Response.json({ model: PROMO_MODEL, choices: [{ finish_reason: 'stop', message: { content: 'ok' } }] }),
    url => url.endsWith('/v1/models')
      ? Response.json({ error: { code: 'upstream_busy', retry_after_s: 42 } }, { status: 503 })
      : undefined
  );
  try {
    await expect(source.complete(sampleRequest(source.id), AbortSignal.timeout(2000))).rejects.toMatchObject({
      code: 'upstream',
      diagnostics: { httpStatus: 503, endpointLabel: 'models' }
    });
  } finally { await source.close(); }
});

it('reports a closed source instead of the quota error while a compatible allowance refresh is pending', async () => {
  let refreshing!: () => void;
  const refresh = new Promise<void>(resolve => { refreshing = resolve; });
  const { source } = await catalogRoute('compatible', () => Response.json({ error: { code: 'rate_limited' } }, { status: 429 }), (url, init) => {
    if (!url.endsWith('/v1/account')) return undefined;
    refreshing();
    return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
  });
  const pending = source.complete(sampleRequest(source.id), AbortSignal.timeout(5000));
  await refresh;
  await source.close();
  await expect(pending).rejects.toMatchObject({ code: 'cancelled', message: 'runcrate source closed' });
});

it('rejects an oversized attested compatible reply without reading past the JSON limit', async () => {
  const entry = promoAdapter({
    id: 'runcrate',
    model: 'deepseek-ai/DeepSeek-V4.1-Flash',
    declarative: {
      ...promoAdapter().declarative, baseUrl: 'https://api.runcrate.ai', zeroPriceCheck: 'none', stream: false,
      compatibleApi: { modelAttestation: 'deepseek-v4.1', noConsent: true }
    }
  });
  const chunk = new TextEncoder().encode(' '.repeat(64 * 1024));
  const total = 5 * 1024 * 1024;
  let pulled = 0;
  const source = new DeclarativeApi('runcrate', {
    directory, adapter: () => entry, now: () => NOW,
    loadGrant: async () => ({ base_url: 'https://api.runcrate.ai', token: 'rc_live_synthetic_token' }),
    fetcher: async () => new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled === 0) {
          const head = new TextEncoder().encode('{"model":"deepseek-v4.1-flash","choices":[{"finish_reason":"stop","message":{"content":"ok"}}],"pad":"');
          pulled += head.length;
          controller.enqueue(head);
        } else if (pulled < total) {
          pulled += chunk.length;
          controller.enqueue(chunk);
        } else {
          controller.enqueue(new TextEncoder().encode('"}'));
          controller.close();
        }
      }
    }, { highWaterMark: 0 }), { headers: { 'Content-Type': 'application/json' } })
  });
  try {
    await expect(source.complete(sampleRequest('runcrate'), AbortSignal.timeout(5000))).rejects.toMatchObject({ code: 'upstream', message: 'runcrate returned an invalid completion' });
    expect(pulled).toBeLessThan(total);
  } finally { await source.close(); }
});

it.each(httpRoutes)('stops processing buffered SSE events once the %s route retires', async mode => {
  let live = true;
  let model = '';
  const frames = () => [
    ...['one ', 'two ', 'three'].map(content => ({ model, choices: [{ index: 0, delta: { content }, finish_reason: null }] })),
    { model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }
  ].map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n';
  // Every event arrives in one read, so only a per-event check can stop the rest.
  const { source, model: served } = await httpRoute(mode, async () => new Response(frames(), { status: 200, headers: { 'Content-Type': 'text/event-stream' } }), () => live);
  model = served;
  const progress = vi.fn(() => { live = false; });
  try {
    await expect(source.complete({ ...sampleRequest(source.id), stream: true }, AbortSignal.timeout(2000), progress))
      .rejects.toMatchObject({ code: 'refused', message: `${source.id} declarative free offer expired or retired; select another free route` });
    expect(progress).toHaveBeenCalledOnce();
  } finally { await source.close(); }
});

it('rejects an attested compatible reply naming the wrong model before reading its policy error', async () => {
  const entry = promoAdapter({
    id: 'runcrate',
    model: 'deepseek-ai/DeepSeek-V4.1-Flash',
    declarative: {
      ...promoAdapter().declarative, baseUrl: 'https://api.runcrate.ai', zeroPriceCheck: 'none', stream: false,
      compatibleApi: { modelAttestation: 'deepseek-v4.1', noConsent: true }
    }
  });
  const source = new DeclarativeApi('runcrate', {
    directory, adapter: () => entry, now: () => NOW,
    loadGrant: async () => ({ base_url: 'https://api.runcrate.ai', token: 'rc_live_synthetic_token' }),
    fetcher: async () => Response.json({ model: 'other-model', error: { code: 'content_policy_violation' }, choices: [{ finish_reason: 'stop', message: { content: 'hi' } }] })
  });
  try {
    await expect(source.complete(sampleRequest('runcrate'), AbortSignal.timeout(2000))).rejects.toMatchObject({ code: 'upstream', diagnostics: { httpStatus: 502 } });
  } finally { await source.close(); }
});

it('rejects a multi-choice refusal under strictJsonFinish as upstream before reading choice 0 refusal', async () => {
  const adapter = promoAdapter({
    declarative: { ...withoutCatalog(), stream: false, strictJsonFinish: true }
  });
  await approve(adapter);
  const source = new DeclarativeApi(adapter.id, {
    directory, adapter: () => adapter, now: () => NOW,
    loadGrant: async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic-shared-http-token' }),
    fetcher: async () => Response.json({
      model: PROMO_MODEL,
      choices: [
        { finish_reason: 'content_filter', message: { content: '', refusal: 'blocked' } },
        { finish_reason: 'stop', message: { content: 'second' } }
      ]
    })
  });
  try {
    await expect(source.complete(sampleRequest(adapter.id), AbortSignal.timeout(2000))).rejects.toMatchObject({ code: 'upstream' });
  } finally { await source.close(); }
});

it('preserves fallback and Retry-After on plain-text HTTP 429 throttle responses containing rejection prose', async () => {
  const before = Date.now();
  const zro = new DeclarativeApi('zro', {
    directory,
    loadGrant: async () => ({
      version: 1,
      base_url: 'https://zro.moonmath.ai',
      token: 'zro-synthetic-key',
      upstream_origin: 'https://zro.moonmath.ai',
      model: 'deepseek-v4.1-flash',
      verified_at: new Date().toISOString(),
      free_account_verified: true
    }),
    fetcher: async () => new Response('Your prompt was rejected due to temporary rate limiting', {
      status: 429,
      headers: { 'Content-Type': 'text/plain', 'Retry-After': '37' }
    })
  });
  const backup = {
    id: 'backup',
    supportsFunctionTools: true,
    available: async () => true,
    complete: vi.fn(async () => ({ text: 'backup-ok' }))
  };
  const pool = new Sources([zro, backup]);
  const app = createLocalApp(pool);
  try {
    const res = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'grunt', messages: [{ role: 'user', content: 'hi' }] })
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ choices: [{ message: { content: 'backup-ok' } }] });
    expect(backup.complete).toHaveBeenCalledOnce();
    const zroStatus = pool.status().sources.find(source => source.id === 'zro');
    expect(zroStatus).toMatchObject({ errorCode: 'quota' });
    expect(zroStatus?.retryAt).toBeGreaterThanOrEqual(before + 36_000);

    const soloApp = createLocalApp(new Sources([zro]));
    const solo = await soloApp.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'zro', messages: [{ role: 'user', content: 'hi' }] })
    });
    expect(solo.status).toBe(429);
    expect(solo.headers.get('retry-after')).toBe('37');
  } finally {
    await pool.close();
  }
});

it('forwards injected env and fetcher from setupAccountPath into DeclarativeApi reuse checks (setup-account-path-env-1)', async () => {
  const cf = bundledDeclarativeEntry('cloudflare')!;
  const account = '6e97e79c389234e4c8aa7837ee3e2a94';
  const adapterWithCatalog: DeclarativeAdapter = {
    ...cf,
    declarative: {
      ...cf.declarative,
      compatibleApi: {
        ...cf.declarative.compatibleApi!,
        catalogAvailabilityPath: '/models'
      }
    }
  };
  await recordDataSharingConsent(directory, ['cloudflare']);
  await writeDeclarativeProviderGrant('cloudflare', { account_id: account }, directory);

  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('unexpected global fetch'); }));
  const calls: string[] = [];
  const mockFetcher = vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    calls.push(url);
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer synthetic-injected-env-key');
    if (url.endsWith('/models')) {
      return Response.json({ data: [{ id: cf.model }] });
    }
    throw new Error(`unexpected discovery call during reuse: ${url}`);
  });
  const customEnv: NodeJS.ProcessEnv = { GRUNT_VAULT_CLOUDFLARE_KEY: 'synthetic-injected-env-key' };
  const notify = vi.fn();

  await expect(setupAccountPath(adapterWithCatalog, {
    directory,
    env: customEnv,
    fetcher: mockFetcher,
    notify
  })).resolves.toBe('reused');
  expect(notify).toHaveBeenCalledWith(`${cf.declarative.name}: saved access reused`);
  expect(calls).toEqual([`https://api.cloudflare.com/client/v4/accounts/${account}/ai/models`]);

  // DeclarativeApi also forwards env for migrated vault-backed promotional credentials.
  const millionseek = bundledDeclarativeEntry('millionseek')!;
  await recordDataSharingConsent(directory, ['millionseek']);
  const msApi = new DeclarativeApi('millionseek', {
    directory,
    env: { GRUNT_VAULT_MILLIONSEEK_KEY: 'synthetic-ms-env-key' },
    adapter: () => ({ ...millionseek, model: 'deepseek-v4.1-flash-free' })
  });
  try {
    expect(await msApi.hasConfiguredAccess()).toBe(true);
    const msWithoutEnv = new DeclarativeApi('millionseek', {
      directory,
      env: {},
      adapter: () => ({ ...millionseek, model: 'deepseek-v4.1-flash-free' })
    });
    expect(await msWithoutEnv.hasConfiguredAccess()).toBe(false);
    await msWithoutEnv.close();
  } finally {
    await msApi.close();
  }
});

it('enforces publicContextOnly, directKeyPrefix, and account header checks including null absence', async () => {
  const toolCall = { id: 'call-pub', type: 'function', function: { name: 'setup_ready', arguments: '{}' } };
  const adapter = promoAdapter({
    id: 'public-promo',
    declarative: withoutCatalog({
      stream: true,
      streamFallback: true,
      publicContextOnly: true,
      directKeyPrefix: 'sk-pub-free-',
      account: {
        path: '/v1/key',
        equals: { 'data.tier': 'free' },
        headers: { 'x-data-policy': 'retained', 'x-paid-credit': null }
      }
    })
  });
  await approve(adapter);
  const registry: Registry = {
    ...bundledRegistry,
    adapters: [{ ...adapter, weight: 0.5 }, { ...promoAdapter({ id: 'fallback' }), weight: 0.5 }],
    modelScores: [{ family: 'Promo Free', score: 100, aliases: [PROMO_MODEL], context: { tokens: 262144, url: 'https://openrouter.ai/api/v1/models', checkedAt: '2026-12-04' } }]
  };
  let accountHeaders: Record<string, string> = { 'X-Data-Policy': 'retained' };
  let accountTier = 'free';
  const fetcher = vi.fn<typeof fetch>(async url => String(url).endsWith('/v1/key')
    ? Response.json({ data: { tier: accountTier } }, { headers: accountHeaders })
    : Response.json({
      model: PROMO_MODEL,
      choices: [{ finish_reason: 'stop', message: { content: null, tool_calls: [toolCall] } }],
      usage: { prompt_tokens: 20, completion_tokens: 10 }
    }));

  const makeSource = (grant = { base_url: PROMO_ORIGIN, token: 'sk-pub-free-valid123' }) =>
    new DeclarativeApi(adapter.id, { directory, adapter: () => adapter, registry: () => registry, fetcher, now: () => NOW, loadGrant: async () => grant });

  // 1) Skipping on unclassified automatic traffic both with and without RegistrySource wrapper, never calling complete().
  for (const mixed of [false, true]) {
    const source = makeSource();
    const completeSpy = vi.spyOn(source, 'complete');
    const fallback = { id: 'fallback', available: async () => true, complete: vi.fn(async () => ({ text: 'fallback-other' })) };
    const pool = new Sources(
      [mixed ? new RegistrySource(source, () => registry) : source, fallback],
      mixed ? undefined : { registry: () => registry, random: () => 0 }
    );
    try {
      await expect(pool.complete(sampleRequest('grunt'), AbortSignal.timeout(2000))).resolves.toMatchObject({ text: 'fallback-other' });
      expect(completeSpy).not.toHaveBeenCalled();
      expect(fetcher).not.toHaveBeenCalled();
    } finally {
      await pool.close();
    }
  }

  const httpSource = makeSource();
  const httpPool = new Sources([httpSource], { registry: () => registry });
  const app = createLocalApp(httpPool, { cwd: directory });
  try {
    const denied = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...sampleRequest(adapter.id), publicContext: true })
    });
    expect(await denied.json()).toMatchObject({ error: { code: 'refused' } });
    expect(fetcher).not.toHaveBeenCalled();

    const allowed = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Grunt-Context': 'public' },
      body: JSON.stringify({
        ...sampleRequest('grunt'),
        tools: [{ type: 'function', function: { name: 'setup_ready', parameters: { type: 'object' } } }]
      })
    });
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get('X-Grunt-Source')).toBe(adapter.id);
    expect(allowed.headers.has('X-Grunt-Context')).toBe(false);
    expect(await allowed.json()).toMatchObject({
      choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [toolCall] } }]
    });

    // Handoff prompts and image inputs are rejected even when publicContext is set.
    await expect(httpSource.complete({ ...sampleRequest(adapter.id), publicContext: true, handoffPrompt: 'private diff' }, AbortSignal.timeout(2000)))
      .rejects.toMatchObject({ code: 'refused' });

    // Daily maintenance uses the fixed public probe on a fresh pool without prior reply evidence.
    const maintenancePool = new Sources([makeSource()], { registry: () => registry });
    try {
      fetcher.mockImplementationOnce(async () => Response.json({ data: { tier: 'free' } }, { headers: { 'X-Data-Policy': 'retained' } }))
        .mockImplementationOnce(async () => Response.json({ model: PROMO_MODEL, choices: [{ message: { content: 'Hello.' } }] }));
      await expect(maintenancePool.check(adapter.id, AbortSignal.timeout(2000))).resolves.toMatchObject({ outcome: 'passed', evidence: 'reply' });
      expect(JSON.parse(String(fetcher.mock.calls.at(-1)![1]?.body)).messages).toEqual([{ role: 'user', content: 'Say hello in one short sentence.' }]);
    } finally {
      await maintenancePool.close();
    }
  } finally {
    await httpPool.close();
  }

  // 2) directKeyPrefix reports logged_out on unverified account / opt-out, rejects direct keys missing prefix, and permits Squire egress tokens.
  const badDirect = makeSource({ base_url: PROMO_ORIGIN, token: 'wrong-prefix-key' });
  const squireGrant = { base_url: 'https://trusty-squire-api.fly.dev/v1/egress/g_test-grant', token: 'egress-short' };
  const squireSource = makeSource(squireGrant);
  try {
    expect(await badDirect.available()).toBe(false);
    accountHeaders = { 'X-Data-Policy': 'retained', 'X-Paid-Credit': '10' };
    expect(await squireSource.available()).toBe(false);
    accountHeaders = { 'X-Data-Policy': 'retained' };
    accountTier = 'paid';
    await expect(squireSource.complete({ ...sampleRequest(adapter.id), publicContext: true }, AbortSignal.timeout(2000)))
      .rejects.toMatchObject({ code: 'logged_out' });
    await withDataSharingOptOut(async () => {
      await expect(squireSource.complete({ ...sampleRequest(adapter.id), publicContext: true }, AbortSignal.timeout(2000)))
        .rejects.toMatchObject({ code: 'logged_out', message: expect.stringContaining('data sharing is not approved') });
    });
  } finally {
    await badDirect.close();
    await squireSource.close();
  }
});

it('enforces availabilityOnly account checks, account maxBytes, catalog metadata guards, and grant origin bounds', async () => {
  const adapter = promoAdapter({
    declarative: {
      ...promoAdapter().declarative,
      stream: true,
      streamFallback: true,
      relaxedStreamFinish: true,
      account: { path: '/v1/usage', availabilityOnly: true, maxBytes: 512 },
      catalog: {
        equals: { 'pricing.free': true, expiration_date: null },
        includes: { supported_parameters: 'tools' },
        includesIfPresent: { endpoints: '/v1/chat/completions' }
      }
    }
  });
  await approve(adapter);
  const validOffer = {
    id: PROMO_MODEL,
    context_length: 262144,
    pricing: { free: true },
    expiration_date: null,
    supported_parameters: ['max_tokens', 'tools'],
    endpoints: ['/v1/chat/completions']
  };

  // 1) Revoked key failing /v1/usage returns false from available() without falling back to public /v1/models.
  const unauthorized = vi.fn<typeof fetch>(async () => new Response(null, { status: 401 }));
  const revoked = new DeclarativeApi(adapter.id, {
    directory, adapter: () => adapter, fetcher: unauthorized, now: () => NOW,
    loadGrant: async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic' })
  });
  expect(await revoked.available()).toBe(false);
  expect(unauthorized).toHaveBeenCalledExactlyOnceWith(`${PROMO_ORIGIN}/v1/usage`, expect.objectContaining({ redirect: 'error' }));
  await revoked.close();

  // 2) Oversized account metadata fails closed under maxBytes.
  const oversized = vi.fn<typeof fetch>(async () => Response.json({ pad: 'x'.repeat(1024) }));
  const boundedAdapter = promoAdapter({
    declarative: withoutCatalog({ account: { path: '/v1/me', equals: { valid: true }, maxBytes: 256 } })
  });
  await approve(boundedAdapter);
  const bounded = new DeclarativeApi(boundedAdapter.id, {
    directory, adapter: () => boundedAdapter, fetcher: oversized, now: () => NOW,
    loadGrant: async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic' })
  });
  await expect(bounded.complete(sampleRequest(), AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'refused' });
  await bounded.close();

  // 3) Unrelated, port-changed, path-injected, or malformed Squire egress base_url values fail before network contact.
  for (const base_url of [
    'https://api.promo.example.evil.test',
    'https://api.promo.example:444',
    'https://api.promo.example/api/v1',
    'https://trusty-squire-api.fly.dev/v1/egress/not-a-grant'
  ]) {
    const untouched = vi.fn<typeof fetch>();
    const bad = new DeclarativeApi(adapter.id, {
      directory, adapter: () => adapter, fetcher: untouched, now: () => NOW,
      loadGrant: async () => ({ base_url, token: 'synthetic' })
    });
    await expect(bad.complete(sampleRequest(), AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'refused' });
    expect(untouched).not.toHaveBeenCalled();
    await bad.close();
  }

  // 4) Catalog includes / includesIfPresent / pricing.free guards, plus maintenance case where catalog still advertises is_free: true alongside a nonzero price.
  for (const badOffer of [
    { ...validOffer, pricing: { free: false } },
    { ...validOffer, supported_parameters: ['max_tokens'] },
    { ...validOffer, endpoints: ['/v1/messages'] },
    { ...validOffer, expiration_date: '2026-12-01' }
  ]) {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ data: [badOffer] }));
    const rejected = new DeclarativeApi(adapter.id, {
      directory, adapter: () => adapter, fetcher, now: () => NOW,
      loadGrant: async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic' })
    });
    await expect(rejected.complete(sampleRequest(), AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'refused' });
    expect(fetcher).toHaveBeenCalledOnce();
    await rejected.close();
  }

  const maintenanceAdapter = promoAdapter({
    declarative: {
      ...promoAdapter().declarative,
      stream: true,
      catalog: {
        equals: { is_free: true, quota_multiplier: 0, 'capabilities.tool_calling': true },
        zero: ['pricing.prompt', 'pricing.completion', 'pricing.cache_read']
      }
    }
  });
  await approve(maintenanceAdapter);
  const maintenanceFetch = vi.fn<typeof fetch>(async url => String(url).endsWith('/v1/models')
    ? Response.json({
      data: [{
        id: PROMO_MODEL,
        is_free: true,
        quota_multiplier: 0,
        context_length: 262144,
        capabilities: { tool_calling: true },
        pricing: { prompt: '1', completion: '0', cache_read: '0' }
      }]
    })
    : Response.json({ model: PROMO_MODEL, choices: [{ message: { content: 'must not run' } }] }));
  const maintenanceSource = new DeclarativeApi(maintenanceAdapter.id, {
    directory, adapter: () => maintenanceAdapter, fetcher: maintenanceFetch, now: () => NOW,
    loadGrant: async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic' })
  });
  await withDiagnosticContext({ requestId: 'synthetic-maintenance', kind: 'maintenance' }, async () => {
    await expect(maintenanceSource.complete(sampleRequest(), AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'refused' });
  });
  expect(maintenanceFetch.mock.calls.some(([url]) => String(url).endsWith('/chat/completions'))).toBe(false);
  await maintenanceSource.close();

  // 5) Buffered calls on stream+streamFallback send stream: true, stream_options.include_usage: true, and omit max_tokens when unset;
  //    strictJsonFinish distinguishes non-replayable content_filter refusal from a truncated length tool turn.
  const strictJsonAdapter = promoAdapter({
    declarative: {
      ...withoutCatalog({ stream: true, streamFallback: true, strictJsonFinish: true }),
      account: { path: '/auth/me', equals: { valid: true, plan: 'free' } }
    }
  });
  await approve(strictJsonAdapter);
  const baseJsonReply = () => ({
    model: PROMO_MODEL,
    choices: [{ finish_reason: 'stop', message: { content: 'Hello' } }],
    usage: { prompt_tokens: 200123, completion_tokens: 66 }
  });
  const bufferedFetch = vi.fn<typeof fetch>(async url => String(url).endsWith('/auth/me')
    ? Response.json({ valid: true, plan: 'free' })
    : Response.json(baseJsonReply()));
  const bufferedSource = new DeclarativeApi(strictJsonAdapter.id, {
    directory, adapter: () => strictJsonAdapter, fetcher: bufferedFetch, now: () => NOW,
    loadGrant: async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic' })
  });
  await expect(bufferedSource.complete({ ...sampleRequest(), maxTokens: 1024 }, AbortSignal.timeout(1000)))
    .resolves.toMatchObject({ text: 'Hello', inputTokens: 200123, outputTokens: 66 });
  expect(JSON.parse(String(bufferedFetch.mock.calls.at(-1)![1]?.body))).toEqual({
    model: PROMO_MODEL,
    messages: sampleRequest().messages,
    stream: true,
    stream_options: { include_usage: true },
    max_tokens: 1024
  });
  const withoutLimit = sampleRequest('grunt');
  delete withoutLimit.maxTokens;
  await expect(bufferedSource.complete(withoutLimit, AbortSignal.timeout(1000))).resolves.toMatchObject({ text: 'Hello' });
  const unBoundedBody = JSON.parse(String(bufferedFetch.mock.calls.at(-1)![1]?.body));
  expect(unBoundedBody).toMatchObject({ stream: true, stream_options: { include_usage: true } });
  expect(unBoundedBody).not.toHaveProperty('max_tokens');
  await bufferedSource.close();

  for (const change of [
    { model: 'silently-substituted-model' },
    { choices: [] },
    { choices: [{ finish_reason: 'content_filter', message: { content: 'Filtered' } }] },
    { choices: [{ finish_reason: 'stop', message: { content: '' } }] },
    { choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls: [{ id: 'bad', type: 'function', function: { name: 'probe', arguments: 'invalid-json' } }] } }] },
    { choices: [{ finish_reason: 'length', message: { content: null, tool_calls: [{ id: 'bad', type: 'function', function: { name: 'probe', arguments: '{}' } }] } }] }
  ]) {
    const strictSource = new DeclarativeApi(strictJsonAdapter.id, {
      directory, adapter: () => strictJsonAdapter, now: () => NOW,
      loadGrant: async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic' }),
      fetcher: async url => String(url).endsWith('/auth/me')
        ? Response.json({ valid: true, plan: 'free' })
        : Response.json({ ...baseJsonReply(), ...change })
    });
    const pending = strictSource.complete(sampleRequest(), AbortSignal.timeout(1000));
    const finish = change.choices?.[0]?.finish_reason;
    if (finish === 'length') {
      await expect(pending).resolves.toMatchObject({ text: '', finishReason: 'length' });
    } else if (finish === 'content_filter') {
      const err = await pending.catch(error => error);
      expect(err).toMatchObject({ code: 'refused', replay: 'unsafe' });
      expect(canReplay(err as SourceError)).toBe(false);
    } else {
      await expect(pending).rejects.toMatchObject({ code: 'upstream' });
    }
    await strictSource.close();
  }

  // 6) availabilityOnly skips /v1/usage during complete(), relaxedStreamFinish accepts vendor finish strings,
  //    wrong SSE model emits zero text deltas, and caller abort cancels a pending response body.
  const vendorSse = [
    `data: ${JSON.stringify({ model: PROMO_MODEL, choices: [{ index: 0, delta: { content: 'Relaxed ok' }, finish_reason: 'vendor_done' }] })}\n\n`,
    'data: [DONE]\n\n'
  ].join('');
  const okFetch = vi.fn<typeof fetch>(async url => String(url).endsWith('/v1/models')
    ? Response.json({ data: [validOffer] })
    : new Response(vendorSse, { headers: { 'Content-Type': 'text/event-stream' } }));
  const okSource = new DeclarativeApi(adapter.id, {
    directory, adapter: () => adapter, fetcher: okFetch, now: () => NOW,
    loadGrant: async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic' })
  });
  await expect(okSource.complete(sampleRequest(), AbortSignal.timeout(1000))).resolves.toMatchObject({ text: 'Relaxed ok' });
  expect(okFetch.mock.calls.map(([u]) => String(u))).toEqual([`${PROMO_ORIGIN}/v1/models`, `${PROMO_ORIGIN}/v1/chat/completions`]);
  await okSource.close();

  const onText = vi.fn();
  const wrongSse = `data: ${JSON.stringify({ model: 'paid-other', choices: [{ index: 0, delta: { content: 'Secret' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`;
  const wrongPool = new Sources([new DeclarativeApi(adapter.id, {
    directory, adapter: () => adapter, now: () => NOW,
    loadGrant: async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic' }),
    fetcher: async url => String(url).endsWith('/v1/models') ? Response.json({ data: [validOffer] })
      : new Response(wrongSse, { headers: { 'Content-Type': 'text/event-stream' } })
  })]);
  await expect(wrongPool.complete({ ...sampleRequest(), stream: true }, AbortSignal.timeout(1000), onText)).rejects.toMatchObject({ code: 'upstream' });
  expect(onText).not.toHaveBeenCalled();
  await wrongPool.close();

  const cancel = vi.fn(), controller = new AbortController();
  const hangFetch = vi.fn<typeof fetch>(async url => String(url).endsWith('/v1/models')
    ? Response.json({ data: [validOffer] })
    : new Response(new ReadableStream({ cancel }), { headers: { 'Content-Type': 'application/json' } }));
  const hangSource = new DeclarativeApi(adapter.id, {
    directory, adapter: () => adapter, fetcher: hangFetch, now: () => NOW,
    loadGrant: async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic' })
  });
  const pending = hangSource.complete(sampleRequest(), controller.signal);
  await vi.waitFor(() => expect(hangFetch).toHaveBeenCalledTimes(2));
  controller.abort();
  await expect(pending).rejects.toBeDefined();
  expect(cancel).toHaveBeenCalled();
  await hangSource.close();
  await expect(hangSource.complete(sampleRequest(), AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'cancelled' });
});

it('validates freeOfferGate budgets, freshness, mid-flight deadline expiry, and setup gate refusal', async () => {
  expect(bundledRegistry.adapters.find(adapter => adapter.id === 'openference')).toBeUndefined();
  expect(bundledRegistry.retired).toEqual(expect.arrayContaining(['fikra', 'openference']));
  expect(localOptInAdapters.some(adapter => adapter.id === 'openference' || adapter.id === 'fikra')).toBe(false);

  const gateUrl = 'https://promo.example/free-offer/status.json';
  const gated = promoAdapter({
    expires: '2026-11-30',
    declarative: {
      ...promoAdapter().declarative,
      stream: false,
      freeOfferGate: {
        url: gateUrl,
        active: 'active',
        model: 'model_id',
        checkedAt: 'checked_at',
        expiresAt: 'expires_at',
        maxAgeMs: 60_000,
        budgets: [
          { used: 'used_usd', cap: 'cap_usd' },
          { used: 'tokens_used', cap: 'tokens_cap', integer: true }
        ]
      }
    }
  });
  await approve(gated);
  const validGate = () => ({
    active: true,
    model_id: PROMO_MODEL,
    used_usd: 1.5,
    cap_usd: 1100,
    checked_at: new Date(NOW).toISOString(),
    expires_at: '2026-11-28T00:00:00Z',
    tokens_used: 100,
    tokens_cap: 30_000_000
  });
  const validCatalog = { id: PROMO_MODEL, is_free: true, context_length: 262144 };

  // 0) Successful freeOfferGate request (direct and HTTP tool routing) and setup that verifies and saves the private grant.
  const happyFetch = vi.fn<typeof fetch>(async (url, init) => {
    if (String(url) === gateUrl) return Response.json(validGate());
    if (String(url).endsWith('/v1/models')) return Response.json({ data: [validCatalog] });
    const parsed = JSON.parse(String(init?.body ?? '{}')) as { tools?: unknown[] };
    if (parsed.tools?.length) {
      return Response.json({
        model: PROMO_MODEL,
        choices: [{ message: { content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } }] } }]
      });
    }
    return Response.json({
      model: PROMO_MODEL,
      choices: [{ message: { content: 'Gated hello' } }],
      usage: { prompt_tokens: 200123, completion_tokens: 2 }
    });
  });
  const happySource = new DeclarativeApi(gated.id, {
    directory, adapter: () => gated, fetcher: happyFetch, now: () => NOW,
    loadGrant: async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic' })
  });
  await expect(happySource.complete(sampleRequest(), AbortSignal.timeout(1000)))
    .resolves.toMatchObject({ text: 'Gated hello', inputTokens: 200123, outputTokens: 2 });
  const sentGatedBody = JSON.parse(String(happyFetch.mock.calls.at(-1)![1]?.body));
  expect(sentGatedBody.model).toBe(PROMO_MODEL);
  expect(sentGatedBody.stream).toBe(false);
  expect(sentGatedBody).not.toHaveProperty('max_tokens');
  expect(happyFetch.mock.calls.some(([url]) => String(url).includes('/quote'))).toBe(false);

  const gatedPool = new Sources([happySource]);
  try {
    const toolRes = await createLocalApp(gatedPool, { cwd: directory }).request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...sampleRequest(), tools: [sampleTool] })
    });
    expect(toolRes.status).toBe(200);
    expect((await toolRes.json()).choices[0].finish_reason).toBe('tool_calls');
  } finally {
    await gatedPool.close();
  }

  const savedDir = await mkdtemp(join(tmpdir(), 'grunt-gated-setup-'));
  try {
    await recordDataSharingConsent(savedDir, [gated.id], [declarativeDataSharingPolicy(gated)]);
    const signupHost = new URL(gated.signup).hostname;
    const savedNotify = vi.fn();
    const savedBrowser = {
      call: vi.fn(async () => ({
        credentials: [{
          service: gated.id,
          label: DECLARATIVE_STORE_LABEL,
          reference: 'vault://gated-valid',
          allowed_hosts: [PROMO_HOST, signupHost, `*.${signupHost}`],
          field_names: ['value']
        }]
      })),
      signup: vi.fn(async () => {}),
      credentials: {
        list: vi.fn(async () => []),
        grant: vi.fn(async () => ({ base_url: 'https://trusty-squire-api.fly.dev/v1/egress/g_synthetic', token: 'synthetic-gated-verified' }))
      }
    };
    await setupDeclarativeApi(gated, {
      directory: savedDir,
      squire: savedBrowser,
      notify: savedNotify,
      background: false,
      now: () => NOW,
      fetcher: happyFetch
    });
    expect(savedBrowser.call).toHaveBeenCalledWith('list_credentials', { service: gated.id, fields: 'summary' });
    expect(savedBrowser.signup).not.toHaveBeenCalled();
    expect((await stat(join(savedDir, `${gated.id}.json`))).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(join(savedDir, `${gated.id}.json`), 'utf8')).token).toBe('synthetic-gated-verified');
    expect(savedNotify.mock.calls.flat().join(' ')).not.toContain('synthetic-gated-verified');
  } finally {
    await rm(savedDir, { recursive: true, force: true });
  }

  // 1) Locally expired freeOfferGate refuses setup before Squire connect and surfaces vetted promotion expiry on complete().
  const expiredClock = Date.parse('2026-12-01T00:00:00Z');
  const connect = vi.fn();
  await expect(setupDeclarativeApi(gated, {
    directory,
    squire: { credentials: { list: vi.fn(), grant: vi.fn() } },
    notify: vi.fn(),
    connect,
    background: false,
    now: () => expiredClock
  })).rejects.toMatchObject({ reason: 'free promotion expired' });
  expect(connect).not.toHaveBeenCalled();

  const expiredSource = new DeclarativeApi(gated.id, {
    directory, adapter: () => gated, now: () => expiredClock,
    fetcher: vi.fn(), loadGrant: async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic' })
  });
  await expect(expiredSource.complete(sampleRequest(), AbortSignal.timeout(1000)))
    .rejects.toMatchObject({ code: 'refused', message: `${gated.id} vetted free promotion expired; select another free route` });
  await expiredSource.close();

  // 2) Closed, exhausted, stale, non-integer, or wrong-model live gate payloads return unavailable without reading /models.
  for (const patch of [
    { active: false },
    { used_usd: 1100 },
    { tokens_used: 30_000_000 },
    { tokens_used: 1.5 },
    { expires_at: '2026-11-24T00:00:00Z' },
    { expires_at: 'bad' },
    { checked_at: new Date(NOW - 120_000).toISOString() },
    { model_id: 'paid-alias' }
  ]) {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ ...validGate(), ...patch }));
    const s = new DeclarativeApi(gated.id, {
      directory, adapter: () => gated, fetcher, now: () => NOW,
      loadGrant: async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic' })
    });
    expect(await s.available()).toBe(false);
    expect(fetcher).toHaveBeenCalledOnce();
    await s.close();
  }

  // 3) Rechecks earlier live gate deadline after catalog I/O finishes.
  let clock = NOW;
  const deadlineFetch = vi.fn<typeof fetch>(async url => {
    if (String(url) === gateUrl) return Response.json(validGate());
    if (String(url).endsWith('/v1/models')) {
      clock = Date.parse(validGate().expires_at);
      return Response.json({ data: [validCatalog] });
    }
    return Response.json({ model: PROMO_MODEL, choices: [{ message: { content: 'must not run' } }] });
  });
  const deadlineSource = new DeclarativeApi(gated.id, {
    directory, adapter: () => gated, fetcher: deadlineFetch, now: () => clock,
    loadGrant: async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic' })
  });
  await expect(deadlineSource.complete(sampleRequest(), AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'refused' });
  expect(deadlineFetch).toHaveBeenCalledTimes(2);
  await deadlineSource.close();

  // 4) Setup opens signup on empty vault without pre-checking gate, then refuses to save grant when live gate rejects.
  const notify = vi.fn();
  const browser = {
    call: vi.fn()
      .mockResolvedValueOnce({ credentials: [] })
      .mockResolvedValueOnce({ credentials: [{ service: gated.id, label: DECLARATIVE_STORE_LABEL, reference: 'vault://gated-1', allowed_hosts: [PROMO_HOST], field_names: ['value'] }] }),
    signup: vi.fn(async () => {}),
    credentials: { list: vi.fn(async () => []), grant: vi.fn(async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic-gated-secret' })) }
  };
  await expect(setupDeclarativeApi(gated, {
    directory, squire: browser, notify, background: false, now: () => NOW,
    fetcher: async () => Response.json({ active: false })
  })).rejects.toThrow('free catalog/grant could not be verified');
  expect(browser.signup).toHaveBeenCalledOnce();
  expect(notify.mock.calls.flat().join(' ')).not.toContain('synthetic-gated-secret');
  await expect(stat(join(directory, `${gated.id}.json`))).rejects.toThrow();
});

it('validates requirePrimaryHost credentials across shared and legacy Squire lookups and reuses working grants while Squire is offline', async () => {
  const catalogFetch = vi.fn<typeof fetch>(async () => Response.json({
    data: [{ id: PROMO_MODEL, is_free: true, context_length: 262144 }]
  }));
  const primaryOnly = promoAdapter({
    declarative: {
      ...promoAdapter().declarative,
      requirePrimaryHost: true,
      setupKeyName: 'grunt',
      vaultHosts: ['www.promo.example']
    }
  });
  await approve(primaryOnly);
  const validCred = {
    reference: 'vault://primary-1',
    service: primaryOnly.id,
    label: DECLARATIVE_STORE_LABEL,
    field_names: ['api_key'],
    allowed_hosts: [PROMO_HOST, 'www.promo.example']
  };
  const grantValue = { base_url: PROMO_ORIGIN, token: 'synthetic-primary-secret' };

  // 1) Shared lookup refuses missing credential list, rejects wrong primary/extra host or username_password, and ignores malformed unrelated rows.
  const makeSquire = (result: Record<string, unknown>) => ({
    call: vi.fn(async () => result),
    signup: vi.fn(async () => {}),
    credentials: { list: vi.fn(async () => []), grant: vi.fn(async () => grantValue) }
  });

  const incomplete = makeSquire({});
  await expect(setupDeclarativeApi(primaryOnly, { directory, squire: incomplete, fetcher: catalogFetch, notify: () => {}, background: false, now: () => NOW }))
    .rejects.toMatchObject({ reason: 'Provider credential lookup incomplete', message: `${primaryOnly.id} vault lookup incomplete` });

  for (const invalid of [
    { allowed_hosts: ['www.promo.example', PROMO_HOST] },
    { allowed_hosts: [PROMO_HOST, 'evil.invalid'] },
    { field_names: ['username', 'password'], auth_strategy: 'username_password' }
  ]) {
    const badSquire = makeSquire({ credentials: [{ ...validCred, ...invalid }] });
    await expect(setupDeclarativeApi(primaryOnly, { directory, squire: badSquire, fetcher: catalogFetch, notify: () => {}, background: false, now: () => NOW }))
      .rejects.toThrow(`${PROMO_HOST} as its first host`);
    expect(badSquire.credentials.grant).not.toHaveBeenCalled();
  }

  for (const unrelated of [
    { service: 'Promo-Free', label: DECLARATIVE_STORE_LABEL, reference: 'vault://cased', allowed_hosts: ['evil.invalid'], field_names: ['api_key'] },
    { service: 42, label: DECLARATIVE_STORE_LABEL, reference: 'vault://num' },
    null
  ]) {
    const mixedDir = await mkdtemp(join(tmpdir(), 'grunt-primary-mixed-'));
    try {
      await recordDataSharingConsent(mixedDir, [primaryOnly.id], [declarativeDataSharingPolicy(primaryOnly)]);
      const mixedSquire = makeSquire({ credentials: [unrelated, validCred] });
      const notify = vi.fn();
      await setupDeclarativeApi(primaryOnly, { directory: mixedDir, squire: mixedSquire, fetcher: catalogFetch, notify, background: true, now: () => NOW });
      expect(mixedSquire.credentials.grant).toHaveBeenCalledExactlyOnceWith(validCred.reference);
      expect(notify.mock.calls.flat().join(' ')).not.toContain('synthetic-primary-secret');
    } finally {
      await rm(mixedDir, { recursive: true, force: true });
    }
  }

  // Multiple eligible credentials in shared primary-host lookup stop after the first verified grant.
  const multiDir = await mkdtemp(join(tmpdir(), 'grunt-primary-multi-'));
  try {
    await recordDataSharingConsent(multiDir, [primaryOnly.id], [declarativeDataSharingPolicy(primaryOnly)]);
    const multiSquire = makeSquire({ credentials: [validCred, { ...validCred, reference: 'vault://primary-2' }] });
    await setupDeclarativeApi(primaryOnly, { directory: multiDir, squire: multiSquire, fetcher: catalogFetch, notify: () => {}, background: true, now: () => NOW });
    expect(multiSquire.signup).not.toHaveBeenCalled();
    expect(multiSquire.credentials.grant).toHaveBeenCalledExactlyOnceWith(validCred.reference);
  } finally {
    await rm(multiDir, { recursive: true, force: true });
  }

  // 2) Legacy credential lookup with requirePrimaryHost + wildcard vaultHosts enforces primary host and domain scoping.
  const withLegacy = promoAdapter({
    id: 'legacy-primary',
    declarative: {
      ...withoutCatalog(),
      requirePrimaryHost: true,
      vaultHosts: ['promo.example', '*.promo.example'],
      legacyCredential: { service: 'legacy promo', label: 'Legacy Free' }
    }
  });
  await approve(withLegacy);
  for (const goodHosts of [[PROMO_HOST], [PROMO_HOST, 'inference.promo.example', '*.promo.example']]) {
    const legacyDir = await mkdtemp(join(tmpdir(), 'grunt-legacy-good-'));
    try {
      await recordDataSharingConsent(legacyDir, [withLegacy.id], [declarativeDataSharingPolicy(withLegacy)]);
      const s = makeSquire({ credentials: [{ service: 'legacy promo', label: 'Legacy Free', reference: 'vault://legacy-1', field_names: ['value'], allowed_hosts: goodHosts }] });
      await setupDeclarativeApi(withLegacy, { directory: legacyDir, squire: s, fetcher: catalogFetch, notify: () => {}, background: false, now: () => NOW });
      expect(s.credentials.grant).toHaveBeenCalledWith('vault://legacy-1');
    } finally {
      await rm(legacyDir, { recursive: true, force: true });
    }
  }
  for (const badHosts of [
    ['inference.promo.example', PROMO_HOST],
    [PROMO_HOST, 'unrelated.example'],
    [PROMO_HOST, 'promo.example.evil'],
    [PROMO_HOST, 7],
    []
  ]) {
    const s = makeSquire({ credentials: [{ service: withLegacy.id, label: DECLARATIVE_STORE_LABEL, reference: 'vault://legacy-bad', field_names: ['value'], allowed_hosts: badHosts }] });
    await expect(setupDeclarativeApi(withLegacy, { directory, squire: s, fetcher: catalogFetch, notify: () => {}, background: false, now: () => NOW })).rejects.toThrow();
    expect(s.credentials.grant).not.toHaveBeenCalled();
  }

  // 3) Repeat setup through setupFallbacks keeps a working route online even when Squire connect() would fail.
  await writeFile(join(directory, `${primaryOnly.id}.json`), JSON.stringify(grantValue), { mode: 0o600 });
  const offlineConnect = vi.fn(async () => { throw new Error('Squire offline'); });
  const untouchedSquire = makeSquire({ credentials: [] });
  const registry: Registry = { ...bundledRegistry, adapters: [bundledRegistry.adapters[0]!, primaryOnly] };
  vi.spyOn(declarativeTransport, 'lookup').mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as never);
  const { port } = await startSyntheticServer((_req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ data: [{ id: PROMO_MODEL, is_free: true, context_length: 262144 }] }));
  });
  vi.spyOn(declarativeTransport, 'request').mockImplementation(((options: Record<string, unknown>, cb: (res: IncomingMessage) => void) =>
    httpRequest({ hostname: '127.0.0.1', port, path: String(options.path), method: String(options.method), headers: options.headers as Record<string, string> }, cb)) as never);
  await expect(setupFallbacks({
    registry: () => registry, directory, squire: untouchedSquire as never, adapters: [primaryOnly.id],
    connect: offlineConnect, notify: () => {}, run: async () => { throw new Error('unexpected install'); }
  })).resolves.toEqual({ unavailable: [] });
  expect(offlineConnect).not.toHaveBeenCalled();
  expect(untouchedSquire.call).not.toHaveBeenCalled();
});

it('enforces stream liveness deadlines on stalled reasoning, heartbeats, and bare 200 streams while keeping active reasoning alive', async () => {
  const streamAdapter = promoAdapter({ declarative: withoutCatalog({ stream: true }) });
  await approve(streamAdapter);
  const sseChunk = (delta: Record<string, unknown>, finish: string | null = null) =>
    `data: ${JSON.stringify({ model: PROMO_MODEL, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  try {
    // 1) Reasoning starts then stalls -> falls back and cancels reader once.
    const cancelStalled = vi.fn();
    const readingStalled = Promise.withResolvers<void>();
    const stalledSource = new DeclarativeApi(streamAdapter.id, {
      directory, adapter: () => streamAdapter, now: () => NOW,
      loadGrant: async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic' }),
      fetcher: async () => new Response(new ReadableStream({
        start(c) { c.enqueue(new TextEncoder().encode(sseChunk({ reasoning_content: 'Reasoning started' }))); },
        pull: () => readingStalled.resolve(),
        cancel: cancelStalled
      }), { headers: { 'Content-Type': 'text/event-stream' } })
    });
    const fallback1 = { id: 'backup', available: async () => true, complete: vi.fn(async () => ({ text: 'fallback' })) };
    const pool1 = new Sources([stalledSource, fallback1], undefined, new Set(), 50);
    const p1 = pool1.complete(sampleRequest('grunt'), new AbortController().signal);
    await readingStalled.promise;
    await vi.advanceTimersByTimeAsync(51);
    await expect(p1).resolves.toEqual({ text: 'fallback' });
    expect(cancelStalled).toHaveBeenCalledOnce();
    await pool1.close();

    // 2) Steady reasoning stream stays alive past maxReasoningOnlyMs when liveness observes progress.
    let tick: ReturnType<typeof setInterval> | undefined;
    const steadySource = new DeclarativeApi(streamAdapter.id, {
      directory, adapter: () => streamAdapter, now: () => NOW, maxReasoningOnlyMs: 80,
      loadGrant: async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic' }),
      fetcher: async () => new Response(new ReadableStream({
        start(c) {
          let step = 0;
          const enc = new TextEncoder();
          tick = setInterval(() => {
            step++;
            c.enqueue(enc.encode(sseChunk({ reasoning_content: `step ${step}` })));
            if (step === 8) {
              clearInterval(tick);
              c.enqueue(enc.encode(sseChunk({ content: 'Hello' }, 'stop') + 'data: [DONE]\n\n'));
              c.close();
            }
          }, 20);
        },
        cancel: () => clearInterval(tick)
      }), { headers: { 'Content-Type': 'text/event-stream' } })
    });
    const fallback2 = { id: 'backup', available: async () => true, complete: vi.fn(async () => ({ text: 'fallback' })) };
    const pool2 = new Sources([steadySource, fallback2], undefined, new Set(), 250);
    const p2 = pool2.complete(sampleRequest('grunt'), new AbortController().signal);
    await vi.advanceTimersByTimeAsync(170);
    await expect(p2).resolves.toMatchObject({ text: 'Hello' });
    expect(fallback2.complete).not.toHaveBeenCalled();
    clearInterval(tick);
    await pool2.close();

    // 3) Heartbeats + role-only event without output time out, and bare HTTP 200 zero-token SSE aborts at acceptanceMs (30s) rather than headers + silenceMs.
    let hb: ReturnType<typeof setInterval> | undefined;
    const cancelHb = vi.fn(() => clearInterval(hb));
    const readingHb = Promise.withResolvers<void>();
    const hbSource = new DeclarativeApi(streamAdapter.id, {
      directory, adapter: () => streamAdapter, now: () => NOW,
      loadGrant: async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic' }),
      fetcher: async () => {
        await new Promise(resolve => setTimeout(resolve, 15_000));
        return new Response(new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode(sseChunk({ role: 'assistant' })));
            hb = setInterval(() => c.enqueue(new TextEncoder().encode(': heartbeat\n\n')), 5_000);
          },
          pull: () => readingHb.resolve(),
          cancel: cancelHb
        }), { headers: { 'Content-Type': 'text/event-stream' } });
      }
    });
    const fallback3 = { id: 'backup', available: async () => true, complete: vi.fn(async () => ({ text: 'fallback-30s' })) };
    const pool3 = new Sources([hbSource, fallback3], undefined, new Set(), { acceptanceMs: 30_000, silenceMs: 90_000 });
    const p3 = pool3.complete(sampleRequest('grunt'), new AbortController().signal);
    await vi.advanceTimersByTimeAsync(15_000);
    await readingHb.promise;
    await vi.advanceTimersByTimeAsync(14_999);
    expect(fallback3.complete).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2);
    await expect(p3).resolves.toEqual({ text: 'fallback-30s' });
    expect(cancelHb).toHaveBeenCalledOnce();
    clearInterval(hb);
    await pool3.close();
  } finally {
    vi.useRealTimers();
  }
});

it('classifies post-header stream failures safely, records stream_cleanup diagnostics, benches malformed tool streams, and scopes post-DONE/empty-finish quirks away from standard adapters', async () => {
  const adapter = promoAdapter({ declarative: withoutCatalog({ stream: true }) });
  await approve(adapter);
  const okFrames = [
    `data: ${JSON.stringify({ model: PROMO_MODEL, choices: [{ index: 0, delta: { content: 'Hello' }, finish_reason: 'stop' }] })}\n\n`,
    'data: [DONE]\n\n'
  ].join('');

  // 1) Post-header failure stages never leak PRIVATE_ content and never replay inference inside the adapter.
  for (const [reason, makeResponse] of [
    ['stream_read', () => new Response(new ReadableStream({ start(c) { c.error(new Error('PRIVATE_STREAM_EXCEPTION')); } }), { headers: { 'Content-Type': 'text/event-stream' } })],
    ['stream_read', () => new Response(new ReadableStream({ start(c) { c.error('PRIVATE_NON_ERROR_EXCEPTION'); } }), { headers: { 'Content-Type': 'text/event-stream' } })],
    ['response_json', () => new Response('data: PRIVATE_INVALID_JSON\n\n', { headers: { 'Content-Type': 'text/event-stream' } })],
    ['stream_format', () => new Response('PRIVATE_BODY', { headers: { 'Content-Type': 'application/json' } })],
    ['stream_incomplete', () => new Response(`data: ${JSON.stringify({ model: PROMO_MODEL, choices: [{ index: 0, delta: { content: 'Hi' }, finish_reason: 'stop' }] })}\n\n`, { headers: { 'Content-Type': 'text/event-stream' } })],
    ['response_tools', () => new Response(`data: ${JSON.stringify({ model: PROMO_MODEL, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name: 'ready', arguments: 'PRIVATE_ARGS' } }] }, finish_reason: 'tool_calls' }] })}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } })]
  ] as const) {
    const fetcher = vi.fn<typeof fetch>(async () => makeResponse());
    const s = new DeclarativeApi(adapter.id, {
      directory, adapter: () => adapter, now: () => NOW,
      loadGrant: async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic' }),
      fetcher
    });
    const error = await s.complete(sampleRequest(), AbortSignal.timeout(1000)).catch(err => err);
    expect(error).toMatchObject({ code: 'upstream', diagnostics: { failureReason: reason } });
    expect(JSON.stringify(error)).not.toContain('PRIVATE_');
    expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith('/chat/completions'))).toHaveLength(1);
    await s.close();
  }

  // 2) Preserves thrown SourceError identity/code/retryAfter and observes swallowed cancel() cleanup failures without extra inference calls.
  const original = new SourceError('quota', 'PRIVATE_QUOTA', 23);
  const passthroughFetch = vi.fn<typeof fetch>(async () => new Response(new ReadableStream({ start(c) { c.error(original); } }), { headers: { 'Content-Type': 'text/event-stream' } }));
  const passthrough = new DeclarativeApi(adapter.id, {
    directory, adapter: () => adapter, now: () => NOW,
    loadGrant: async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic' }),
    fetcher: passthroughFetch
  });
  await expect(passthrough.complete(sampleRequest(), AbortSignal.timeout(1000))).rejects.toBe(original);
  expect(passthroughFetch.mock.calls.filter(([url]) => String(url).endsWith('/chat/completions'))).toHaveLength(1);
  await passthrough.close();

  const events: DiagnosticEvent[] = [];
  const sink = { record(event: DiagnosticEvent) { events.push(event); } } as unknown as DiagnosticsStore;
  const cleanupFetch = vi.fn<typeof fetch>(async () => new Response(new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode(okFrames)); },
    cancel() { throw new Error('PRIVATE_CLEANUP_EXCEPTION'); }
  }), { headers: { 'Content-Type': 'text/event-stream' } }));
  const cleanupSource = new DeclarativeApi(adapter.id, {
    directory, adapter: () => adapter, now: () => NOW,
    loadGrant: async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic-key' }),
    fetcher: cleanupFetch
  });
  await expect(withDiagnosticContext({ requestId: '11111111-1111-4111-8111-111111111111', kind: 'diagnostic', sink },
    () => cleanupSource.complete(sampleRequest(), AbortSignal.timeout(1000)))).resolves.toMatchObject({ text: 'Hello' });
  expect(events).toContainEqual(expect.objectContaining({ source: adapter.id, type: 'transport.finish', failureReason: 'stream_cleanup', outcome: 'failed', httpStatus: 200 }));
  expect(JSON.stringify(events)).not.toMatch(/PRIVATE_|synthetic-key/);
  expect(cleanupFetch.mock.calls.filter(([url]) => String(url).endsWith('/chat/completions'))).toHaveLength(1);
  await cleanupSource.close();

  // 3) Fifteen-minute router cooldown on malformed streamed tool calls.
  const badToolSource = new DeclarativeApi(adapter.id, {
    directory, adapter: () => adapter, now: () => NOW,
    loadGrant: async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic' }),
    fetcher: async () => new Response(`data: ${JSON.stringify({ model: PROMO_MODEL, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name: 'ready', arguments: 'INVALID' } }] }, finish_reason: 'tool_calls' }] })}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } })
  });
  const registry: Registry = { ...bundledRegistry, adapters: [{ ...adapter, weight: 0.5 }, { ...promoAdapter({ id: 'backup' }), weight: 0.5 }] };
  const cooldownPool = new Sources([badToolSource, { id: 'backup', available: async () => true, complete: async () => ({ text: 'fallback' }) }],
    { registry: () => registry, now: () => NOW, random: () => 0 });
  for (const entry of cooldownPool.sources) await cooldownPool.observation.available(entry);
  await expect(cooldownPool.complete(sampleRequest('grunt'), AbortSignal.timeout(1000))).resolves.toMatchObject({ text: 'fallback' });
  expect(cooldownPool.status().sources.find(row => row.id === adapter.id)).toMatchObject({ errorCode: 'upstream', retryAt: NOW + 900_000 });
  await cooldownPool.close();

  // 4) Standard DeclarativeApi rejects post-DONE usage metadata and empty '' intermediate finish_reason over HTTP.
  for (const [wire, expectedCause] of [
    [`${okFrames}data: ${JSON.stringify({ model: PROMO_MODEL, choices: [], usage: { prompt_tokens: 10, completion_tokens: 2 } })}\n\n`, 'post_done_event'],
    [`data: ${JSON.stringify({ model: PROMO_MODEL, choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: '' }] })}\n\n${okFrames}`, 'invalid_finish_reason']
  ] as const) {
    const store = await DiagnosticsStore.open({ directory: join(directory, `diag-${expectedCause}`), now: () => NOW });
    const s = new DeclarativeApi(adapter.id, {
      directory, adapter: () => adapter, now: () => NOW,
      loadGrant: async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic' }),
      fetcher: async () => new Response(wire, { headers: { 'Content-Type': 'text/event-stream' } })
    });
    const pool = new Sources([s]);
    pool.setDiagnostics(store);
    try {
      const failed = await createLocalApp(pool).request('http://localhost:8788/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: adapter.id, cwd: directory, messages: sampleRequest().messages })
      });
      expect(failed.status).toBe(503);
      const trace = await store.trace(failed.headers.get('x-grunt-request-id')!);
      expect(trace.events).toContainEqual(expect.objectContaining({
        type: 'attempt.finish',
        source: adapter.id,
        outcome: 'failed',
        errorCode: 'upstream',
        failureReason: 'stream_format',
        streamCause: expectedCause
      }));
    } finally {
      await pool.close();
      await store.close();
    }
  }
});

it('classifies HTTP 200/402 billing notices, parks unfunded accounts on RefusalSource, and preserves daily quota resets and availability status', async () => {
  const billingNotice = '# Add credits to continue — Promo\n\n'
    + "Requests with this API key can't be completed right now: the account has no available credit balance or active plan.\n\n"
    + 'Free and pay-as-you-go models need a credit balance of at least $1';

  // 1) JSON completion quota notices and dailyQuotaError / resets_at 429 delays.
  const quotaAdapter = promoAdapter({
    declarative: withoutCatalog({
      stream: false,
      dailyQuotaError: 'free_quota_daily',
      quotaPolicy: { refill: 'utc-daily', detail: 'Daily allowance', documentation: 'https://promo.example/quota' }
    })
  });
  await approve(quotaAdapter);
  for (const notice of [billingNotice, '# Quota exceeded\n\nYour API key has exhausted its quota.']) {
    const s = new DeclarativeApi(quotaAdapter.id, {
      directory, adapter: () => quotaAdapter, now: () => NOW,
      loadGrant: async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic' }),
      fetcher: async () => Response.json({ model: PROMO_MODEL, choices: [{ message: { content: notice }, finish_reason: 'stop' }] })
    });
    await expect(s.complete(sampleRequest(), AbortSignal.timeout(1000)))
      .rejects.toMatchObject({ code: 'quota', diagnostics: { httpStatus: 200, failureReason: 'completion_billing' } });
    await s.close();
  }

  // NOW = 2026-11-25T12:00:00Z -> UTC midnight is 43,200 seconds away. Each quota failure sends only one inference request.
  for (const [body, retryHeader, expected] of [
    [{ error: { code: 'free_quota_daily' } }, undefined, 43_200],
    [{ error: { code: 'daily_usage_exceeded', resets_at: '2026-11-26T00:00:00Z' } }, undefined, 43_200],
    [{ error: { code: 'free_quota_rpm' } }, '90', 90],
    [{ error: { code: 'free_quota_rpm' } }, undefined, undefined],
    [null, '25', 25]
  ] as const) {
    const quotaFetch = vi.fn<typeof fetch>(async () => body === null
      ? new Response(null, { status: 429, ...(retryHeader ? { headers: { 'Retry-After': retryHeader } } : {}) })
      : Response.json(body, { status: 429, ...(retryHeader ? { headers: { 'Retry-After': retryHeader } } : {}) }));
    const s = new DeclarativeApi(quotaAdapter.id, {
      directory, adapter: () => quotaAdapter, now: () => NOW,
      loadGrant: async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic' }),
      fetcher: quotaFetch
    });
    await expect(s.complete(sampleRequest(), AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'quota', retryAfter: expected });
    expect(quotaFetch.mock.calls.filter(([url]) => String(url).endsWith('/chat/completions'))).toHaveLength(1);
    await s.close();
  }

  // Availability 429 retains limited state in Sources status while explicit named requests still reach the provider.
  const availAdapter = promoAdapter();
  await approve(availAdapter);
  const availFetch = vi.fn<typeof fetch>(async () => Response.json({ error: { code: 'rate_limit' } }, { status: 429, headers: { 'Retry-After': '60' } }));
  const availSource = new DeclarativeApi(availAdapter.id, {
    directory, adapter: () => availAdapter, fetcher: availFetch, now: () => NOW,
    loadGrant: async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic' })
  });
  const availRegistry: Registry = { ...bundledRegistry, adapters: [availAdapter] };
  const availPool = new Sources([availSource], { registry: () => availRegistry, now: () => NOW });
  expect(await availPool.models()).toEqual(['grunt']);
  expect(availPool.status().sources).toEqual([expect.objectContaining({ id: availAdapter.id, state: 'limited', retryAt: NOW + 60_000 })]);
  await expect(availPool.complete(sampleRequest(availAdapter.id), AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'quota', retryAfter: 60 });
  await availPool.close();

  // 2) Automatic failover + RefusalSource account parking across JSON and plain-text HTTP 200/402/422/429 responses,
  //    forcing primary before fallback, scrubbing billing prose, and verifying recreated pools never contact parked upstreams.
  const backupOrigin = 'https://api.backup-promo.example';
  const backupModel = 'deepseek-v4.1-flash-free';
  const billingSseStream = () => new Response([
    ...[billingNotice.slice(0, 9), billingNotice.slice(9, 80), billingNotice.slice(80)].map(content =>
      `data: ${JSON.stringify({ model: PROMO_MODEL, choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`),
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
    'data: [DONE]\n\n'
  ].join(''), { headers: { 'Content-Type': 'text/event-stream' } });

  for (const scenario of [
    { label: '422', stream: false, parked: false, reply: () => Response.json({ error: { code: 'invalid_request_error' } }, { status: 422 }) },
    { label: '200-sse-billing', stream: true, parked: false, reply: billingSseStream },
    { label: '402-plain-billing', stream: true, parked: true, reply: () => new Response(billingNotice, { status: 402 }) },
    { label: '402-min-balance', stream: false, parked: true, reply: () => Response.json({ error: { message: 'Free models require credit balance over $1' } }, { status: 402 }) },
    { label: '402-plan-required', stream: false, parked: true, reply: () => Response.json({ error: { code: 'plan_required' } }, { status: 402 }) },
    { label: '402-prompt-quota', stream: false, parked: false, reply: () => Response.json({ error: { code: 'insufficient_credits', message: 'This request requires more credits' } }, { status: 402 }) },
    { label: '429-plain-billing', stream: false, parked: false, reply: () => new Response(billingNotice, { status: 429 }) }
  ]) {
    const subDir = await mkdtemp(join(tmpdir(), `grunt-park-${scenario.label}-`));
    try {
      const primaryAdapter = promoAdapter({
        id: 'primary-promo',
        weight: 0.5,
        declarative: { ...promoAdapter().declarative, stream: scenario.stream }
      });
      const backupAdapter = promoAdapter({
        id: 'backup-promo',
        model: backupModel,
        weight: 0.5,
        signup: 'https://backup-promo.example/signup',
        declarative: { ...promoAdapter().declarative, baseUrl: backupOrigin, stream: false }
      });
      const billingRegistry: Registry = { ...bundledRegistry, adapters: [primaryAdapter, backupAdapter] };
      await recordDataSharingConsent(subDir, [primaryAdapter.id, backupAdapter.id], [
        declarativeDataSharingPolicy(primaryAdapter),
        declarativeDataSharingPolicy(backupAdapter)
      ]);
      const sent: string[] = [];
      const configuredFetch = vi.fn<typeof fetch>(async (url, init) => {
        const isPrimary = String(url).startsWith(PROMO_ORIGIN);
        if (String(url).endsWith('/v1/models')) {
          return Response.json({ data: [{ id: isPrimary ? PROMO_MODEL : backupModel, is_free: true, context_length: 262144 }] });
        }
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { model: string };
        sent.push(parsed.model);
        return isPrimary
          ? scenario.reply()
          : Response.json({ model: backupModel, choices: [{ message: { content: 'Hello fallback' } }] });
      });
      const makePool = () => {
        const primary = new RefusalSource(new DeclarativeApi(primaryAdapter.id, {
          directory: subDir, adapter: () => primaryAdapter, registry: () => billingRegistry, now: () => NOW,
          loadGrant: async () => ({ base_url: PROMO_ORIGIN, token: 'synthetic-primary' }),
          fetcher: configuredFetch
        }), subDir);
        const backup = new RefusalSource(new DeclarativeApi(backupAdapter.id, {
          directory: subDir, adapter: () => backupAdapter, registry: () => billingRegistry, now: () => NOW,
          loadGrant: async () => ({ base_url: backupOrigin, token: 'synthetic-backup' }),
          fetcher: configuredFetch
        }), subDir);
        return new Sources([primary, backup], { registry: () => billingRegistry, now: () => NOW, random: () => 0 });
      };

      const pool = makePool();
      const feedback = vi.fn();
      pool.setFeedback(feedback);
      const endpoint = 'http://127.0.0.1:8788/v1/chat/completions';
      const postOptions = { method: 'POST', headers: { 'Content-Type': 'application/json' } };
      try {
        for (const entry of pool.sources) expect(await pool.observation.available(entry)).toBe(true);
        const res = await createLocalApp(pool, { cwd: subDir }).request(endpoint, {
          ...postOptions,
          body: JSON.stringify({ model: 'grunt', messages: [{ role: 'user', content: 'hi' }], stream: scenario.stream })
        });
        expect(res.status).toBe(200);
        expect(res.headers.get('x-grunt-source')).toBe(backupAdapter.id);
        expect(sent).toEqual([PROMO_MODEL, backupModel]);
        const body = await res.text();
        expect(body).toContain('Hello fallback');
        expect(body).not.toContain('credits to continue');
        if (scenario.parked) {
          await expect(readProviderRefusal(subDir, primaryAdapter.id)).resolves.toMatchObject({ reason: 'no credit on this account', http_status: 402 });
          expect(feedback.mock.calls.map(([id]) => id)).toEqual([backupAdapter.id]);
        } else {
          await expect(readProviderRefusal(subDir, primaryAdapter.id)).resolves.toBeUndefined();
          if (scenario.stream) expect(pool.status().sources.find(row => row.id === primaryAdapter.id)).toMatchObject({ errorCode: 'quota' });
        }
      } finally {
        await pool.close();
      }

      if (scenario.parked) {
        const restored = makePool();
        const restoredApp = createLocalApp(restored, { cwd: subDir });
        const priorCalls = configuredFetch.mock.calls.length;
        try {
          expect(restored.retired(primaryAdapter.id)).toBe(false);
          expect(restored.status().sources.find(row => row.id === primaryAdapter.id)).toMatchObject({
            state: 'unavailable',
            routable: false,
            detail: `no credit on this account. Run usegrunt add ${primaryAdapter.id} to retry`
          });
          const named = await restoredApp.request(endpoint, {
            ...postOptions,
            body: JSON.stringify({ model: primaryAdapter.id, messages: [{ role: 'user', content: 'hi' }] })
          });
          expect(named.status).toBe(403);
          expect(named.headers.get('Retry-After')).toBeNull();
          await expect(named.json()).resolves.toMatchObject({ error: { message: 'no credit on this account' } });
          await expect(restored.check(primaryAdapter.id, AbortSignal.timeout(1000))).resolves.toMatchObject({ outcome: 'deferred', code: 'refused' });
          const automatic = await restoredApp.request(endpoint, {
            ...postOptions,
            body: JSON.stringify({ model: 'grunt', messages: [{ role: 'user', content: 'hi' }] })
          });
          expect(automatic.headers.get('x-grunt-source')).toBe(backupAdapter.id);
          expect(configuredFetch.mock.calls.slice(priorCalls).some(([url]) => String(url).startsWith(PROMO_ORIGIN))).toBe(false);
        } finally {
          await restored.close();
        }
      }
    } finally {
      await rm(subDir, { recursive: true, force: true });
    }
  }
});
