import { registryWithPool } from './fixtures/model-registry.js';
import { dispatchGate } from '../model-gate.js';
import { admittedModels } from '../registry.js';
import { preferredLiveModel } from './model-catalog.js';
import { afterEach, expect, it, vi } from 'vitest';
import { OpenCode, DEFAULT_OPENCODE_MODELS } from './opencode.js';
import type { ModelRequest } from './source.js';
import { idleEvents, opencodeCatalog } from './fixtures/opencode-events.js';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const request = (text: string, first?: string): ModelRequest => ({ model: 'opencode', messages: [...(first ? [{ role: 'user', content: first }, { role: 'assistant', content: 'hello' }] : []), { role: 'user', content: text }], tools: [], cwd: '/tmp', stream: false });
const signal = () => AbortSignal.timeout(2000);
function backend(reply: (model: string) => Response = model => Response.json({ parts: [{ type: 'text', text: model }] })) {
  const calls: { session: string; model: string; text: string }[] = [];
  let sessions = 0;
  const fetcher: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path === '/event') return idleEvents();
    if (path === '/session') return Response.json({ id: `ses_${++sessions}` });
    if (path.endsWith('/abort')) return Response.json(true);
    if (path.endsWith('/message')) {
      const body = JSON.parse(String(init?.body));
      const session = path.split('/')[2]!;
      calls.push({ session, model: body.model.modelID, text: body.parts[0].text });
      return reply(body.model.modelID);
    }
    throw new Error('Unexpected OpenCode call');
  };
  return { calls, fetcher };
}

it('skips an absent preference before inference and sends only the latest user text in a fresh worker session', async () => {
  const fake = backend();
  const catalogFetcher = vi.fn(async () => opencodeCatalog(['listed-free', 'another-free']));
  const driver = new OpenCode({ url: 'http://127.0.0.1:4096', fetcher: fake.fetcher, catalogFetcher, registry: () => registryWithPool('opencode', ['missing-free', 'listed-free']) });
  try {
    expect(await driver.available()).toBe(true);
    await driver.complete(request('one'), signal());
    expect(fake.calls).toHaveLength(1);
    await driver.complete(request('follow-up', 'one'), signal());
    expect(catalogFetcher).toHaveBeenCalledOnce();
    expect(fake.calls.map(call => call.model)).toEqual(['listed-free', 'listed-free']);
    expect(fake.calls[1]?.session).not.toBe(fake.calls[0]?.session);
    expect(fake.calls[1]?.text).toBe('follow-up');
  } finally { await driver.close(); }
});

it('reports OpenCode step usage once, including cached input and reasoning output', async () => {
  const final = { input: 20, output: 3, cache: { read: 5, write: 2 }, reasoning: 7 };
  const fake = backend(() => Response.json({
    info: { tokens: final },
    parts: [
      { type: 'step-finish', tokens: { input: 100, output: 4, cache: { read: 10, write: 6 }, reasoning: 8 } },
      { type: 'text', text: 'ok' },
      { type: 'step-finish', tokens: final }
    ]
  }));
  const driver = new OpenCode({ url: 'http://127.0.0.1:4096', fetcher: fake.fetcher });
  try {
    await expect(driver.complete(request('hello'), signal())).resolves.toEqual({ text: 'ok', inputTokens: 143, cachedInputTokens: 15, outputTokens: 22 });
  } finally { await driver.close(); }
});

it('treats multi-step cachedInputTokens as unknown when any step omits cache.read instead of using the last step', async () => {
  const final = { input: 20, output: 3, cache: { read: 5, write: 2 }, reasoning: 7 };
  const fake = backend(() => Response.json({
    info: { tokens: final },
    parts: [
      { type: 'step-finish', tokens: { input: 100, output: 4, cache: { write: 6 }, reasoning: 8 } },
      { type: 'text', text: 'ok' },
      { type: 'step-finish', tokens: final }
    ]
  }));
  const driver = new OpenCode({ url: 'http://127.0.0.1:4096', fetcher: fake.fetcher });
  try {
    const reply = await driver.complete(request('hello'), signal());
    expect(reply).toEqual({ text: 'ok', inputTokens: 133, outputTokens: 22 });
    expect(reply).not.toHaveProperty('cachedInputTokens');
  } finally { await driver.close(); }
});

it.each([
  [{ input: 0, output: 0 }, { inputTokens: 0, outputTokens: 0 }],
  [{ input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, {}],
  [{ total: 0, input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 }],
  [{ input: 70, output: -1 }, { inputTokens: 70 }],
  [{ output: 58, reasoning: 17 }, { outputTokens: 75 }],
  [undefined, {}],
])('uses assistant usage for older replies without step usage (%j)', async (tokens, expected) => {
  const fake = backend(() => Response.json({ info: { tokens }, parts: [{ type: 'text', text: 'ok' }] }));
  const driver = new OpenCode({ url: 'http://127.0.0.1:4096', fetcher: fake.fetcher });
  try {
    await expect(driver.complete(request('hello'), signal())).resolves.toEqual({ text: 'ok', ...expected });
  } finally { await driver.close(); }
});

it.each([401, 403, 404, 500])('surfaces a worker HTTP error without retrying the prompt (%i)', async status => {
  const fake = backend(() => new Response(null, { status }));
  const driver = new OpenCode({ url: 'http://127.0.0.1:4096', fetcher: fake.fetcher });
  try {
    await expect(driver.complete(request('hello'), signal())).rejects.toMatchObject({ code: status === 401 ? 'logged_out' : status === 403 ? 'refused' : 'upstream' });
    expect(fake.calls).toHaveLength(1);
  } finally { await driver.close(); }
});

it.each([
  { name: 'ProviderModelNotFoundError' },
  { name: 'APIError', data: { statusCode: 404 } },
  { name: 'APIError', data: { code: 'model_not_found' } }
])('refreshes once and tries only a listed replacement on model-not-found (%j)', async error => {
  const [removed, preferred] = ['old-free', 'new-free'];
  const fake = backend(model => model === removed
    ? Response.json({ info: { error } })
    : Response.json({ parts: [{ type: 'text', text: model }] }));
  const catalogFetcher = vi.fn()
    .mockImplementationOnce(async () => opencodeCatalog([removed, preferred]))
    .mockImplementationOnce(async () => opencodeCatalog(['catalog-first', preferred]));
  const driver = new OpenCode({ url: 'http://127.0.0.1:4096', fetcher: fake.fetcher, catalogFetcher, registry: () => registryWithPool('opencode', ['old-free', 'new-free']) });
  try {
    await expect(driver.complete(request('hello'), signal())).resolves.toMatchObject({ text: preferred });
    expect(catalogFetcher).toHaveBeenCalledTimes(2);
    expect(fake.calls.map(call => call.model)).toEqual([removed, preferred]);
    expect(fake.calls[0]?.session).not.toBe(fake.calls[1]?.session);
  } finally { await driver.close(); }
});

it('recovers when a rejected model disappears and is later listed again', async () => {
  const [preferred, replacement] = ['old-free', 'new-free'];
  let offered: readonly string[] = [preferred];
  const rejected = new Set<string>([preferred]);
  const fake = backend(model => rejected.has(model)
    ? Response.json({ info: { error: { name: 'ProviderModelNotFoundError' } } })
    : Response.json({ parts: [{ type: 'text', text: model }] }));
  const catalogFetcher = vi.fn(async () => opencodeCatalog(offered));
  const driver = new OpenCode({ url: 'http://127.0.0.1:4096', fetcher: fake.fetcher, catalogFetcher, registry: () => registryWithPool('opencode', ['old-free', 'new-free']) });
  try {
    await expect(driver.complete(request('before replacement'), signal())).rejects.toMatchObject({ code: 'refused' });
    expect(await driver.available()).toBe(false);
    expect(fake.calls.map(call => call.model)).toEqual([preferred]);

    offered = [replacement];
    expect(await driver.available()).toBe(true);
    await expect(driver.complete(request('with replacement'), signal())).resolves.toMatchObject({ text: replacement });

    offered = [preferred];
    rejected.delete(preferred);
    rejected.add(replacement);
    await expect(driver.complete(request('after relisting'), signal())).resolves.toMatchObject({ text: preferred });
    expect(fake.calls.map(call => call.model)).toEqual([preferred, replacement, replacement, preferred]);
  } finally { await driver.close(); }
});

it('refuses when only unvetted free models are live', async () => {
  const fake = backend();
  const catalogFetcher = async () => opencodeCatalog(['seaglass-alpha-free', 'flint-40b-free']);
  const driver = new OpenCode({ url: 'http://127.0.0.1:4096', fetcher: fake.fetcher, catalogFetcher });
  try {
    expect(await driver.available()).toBe(false);
    await expect(driver.complete(request('hello'), signal())).rejects.toMatchObject({ code: 'refused' });
    expect(fake.calls).toEqual([]);
  } finally { await driver.close(); }
});

it('leaves model selection empty when every live ID is outside the preference list', () => {
  expect(preferredLiveModel('opencode', DEFAULT_OPENCODE_MODELS, ['flint-40b-free'])).toBeUndefined();
});

it('uses the context the OpenCode catalog publishes on both sides of the 128K floor', async () => {
  const fake = backend();
  const limits: Record<string, number> = { 'small-free': 127999, 'large-free': 128000 };
  const catalogFetcher = vi.fn(async () => Response.json({ opencode: { id: 'opencode', models: Object.fromEntries(Object.entries(limits)
    .map(([id, context]) => [id, { id, cost: { input: 0, output: 0 }, limit: { context, output: 32768 } }])) } }));
  const registry = registryWithPool('opencode', ['small-free', 'large-free']);
  const driver = new OpenCode({ url: 'http://127.0.0.1:4096', fetcher: fake.fetcher, catalogFetcher, registry: () => registry });
  try {
    expect(await driver.available()).toBe(true);
    await driver.complete(request('one'), signal());
    expect(fake.calls.map(call => call.model)).toEqual(['large-free']);
    // The served value decides the grade: the smaller model is rejected, the larger stays routable.
    expect(admittedModels('opencode', registry)).toEqual(['large-free']);
  } finally { await driver.close(); }
});

it('keeps mixed OpenCode routes on admitted models in vanilla and samples experimental models when enabled', async () => {
  const fake = backend();
  const catalogFetcher = vi.fn(async () => opencodeCatalog(['deepseek-v4.1-flash-free', 'big-pickle']));
  const driver = new OpenCode({ url: 'http://127.0.0.1:4096', fetcher: fake.fetcher, catalogFetcher });
  try {
    // Vanilla automatic dispatch only ever chooses the benchmark-admitted model.
    await dispatchGate.run({ allowExperimental: false }, () => driver.complete(request('vanilla'), signal()));
    // Experimental automatic dispatch with pickOrder samples across both admitted and trial models.
    await dispatchGate.run({
      allowExperimental: true,
      pickOrder: models => [...models.slice(1), models[0]!]
    }, () => driver.complete(request('experimental-trial'), signal()));
    await dispatchGate.run({
      allowExperimental: true,
      pickOrder: models => models
    }, () => driver.complete(request('experimental-admitted'), signal()));
    expect(fake.calls.map(call => call.model)).toEqual([
      'deepseek-v4.1-flash-free',
      'big-pickle',
      'deepseek-v4.1-flash-free'
    ]);
  } finally { await driver.close(); }
});
