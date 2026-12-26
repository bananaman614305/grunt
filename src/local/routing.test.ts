import { catalogModelOrder } from './model-catalog.js';
import { KILO_FIXTURE_MODEL, legacyKiloRegistry } from './fixtures/kilo-registry.js';
import { historicalAdapter, migratedAdapter } from './fixtures/declarative-transport.js';
import { admitListed } from './fixtures/admitted-models.js';
import { retryDisposition } from './api-codecs.js';
import { estimatedInputTokens } from './source-contract.js';
import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { emitStreamText, NO_TOOL_SOURCE, PoolExhaustedError, RequestError, Sources, replayTimeout, requestRefusal, SourceError } from './source.js';
import { COLD_POOL_PROBE_BUDGET_MS, StickyRouter } from './routing.js';
import { RETIRE_AFTER_FAILURES } from './routing-history.js';
import type { RoutingHistory } from './routing-history.js';
import { providerLiveness } from './provider-liveness.js';
import { AVAILABILITY_POSITIVE_MS, SourceStatus } from './source-status.js';
import type { ModelRequest, Source } from './source.js';
import { isDeclarativeAppAdapter, resolveRegistryMigrations, validateRegistry } from '../registry.js';
import { dispatchGate, forgetServedContexts, noteServedContext, SERVED_CONTEXT_TTL_MS } from '../model-gate.js';
import * as acp from './acp-client.js';
import * as sandbox from './app-sandbox.js';
import { diagnosticFetch, observeAttemptDispatch } from './diagnostic-types.js';
import { readOpenAiStream } from './openai-stream.js';
import { openCodeApp } from './opencode-app.js';
import { createLocalApp } from './api.js';
import { Kilo, KILO_ORIGIN } from './kilo.js';
import { recordDataSharingConsent } from './data-sharing.js';
import { RefusalSource } from './provider-refusal.js';
import { RegistrySource } from './registry-source.js';
// Router behavior is tested independently of the changing published pool.
const launchRegistry = admitListed({ ...legacyKiloRegistry, adapters: ['opencode', 'kilo'].map(id => ({
  ...legacyKiloRegistry.adapters.find(adapter => adapter.id === id)!
})) });

const request: ModelRequest = { model: 'grunt', messages: [{ role: 'user', content: 'Finish the task' }], cwd: '/tmp', tools: [], stream: false };
const source = (id: string): Source => ({ id, available: vi.fn(async () => true), complete: vi.fn(async () => ({ text: `${id} done` })) });
function routed(random = () => 0) { const a = source('opencode'), b = source('kilo'); return { a, b, sources: new Sources([a, b], { registry: () => launchRegistry, random }) }; }
const piTools = [{ type: 'function' as const, function: { name: 'read', parameters: {} } }];

it.each(['routed', 'fixed'] as const)('pins a Pi session to a positively scored route and switches on failure in the %s pool', async mode => {
  const registry = { ...legacyKiloRegistry, retired: [], adapters: [
    { ...historicalAdapter('kenari'), model: 'kenari-fixture-auto' },
    legacyKiloRegistry.adapters.find(adapter => adapter.id === 'zro')!
  ] };
  const unscored = { ...source('kenari'), supportsFunctionTools: true };
  const scored = { ...source('zro'), supportsFunctionTools: true };
  vi.mocked(scored.complete).mockImplementation(async () => ({ text: `scored ${Boolean(dispatchGate.getStore()?.automatic)}` }));
  const pool = new Sources([unscored, scored], mode === 'routed' ? { registry: () => registry } : undefined);
  if (mode === 'fixed') pool.setChainRegistry(() => registry);
  const signal = AbortSignal.timeout(5000);
  const input = { ...request, piSession: true as const, sessionId: 'pi-policy', tools: piTools };
  const continuation = { ...input, messages: [...input.messages, { role: 'assistant', content: 'Opening reply' }] };
  try {
    // Unscored kenari (score 0) is always skipped in automatic routing; zro (score 100) serves opening, continuation, and summary.
    expect((await pool.complete(input, signal)).text).toBe('scored true');
    expect((await pool.complete(continuation, signal)).text).toBe('scored true');
    expect((await pool.complete({ ...input, tools: [] }, signal)).text).toBe('scored true');
    expect(unscored.complete).not.toHaveBeenCalled();
    expect(scored.complete).toHaveBeenCalledTimes(3);
  } finally { await pool.close(); }
});

it.each(['fixed', 'weighted'] as const)('never falls through to an unscored unregistered source after a bound Pi route fails (%s)', async mode => {
  const registry = { ...legacyKiloRegistry, retired: [], adapters: [legacyKiloRegistry.adapters.find(adapter => adapter.id === 'zro')!] };
  const scored = { ...source('zro'), supportsFunctionTools: true };
  const codex = { ...source('codex'), supportsFunctionTools: true };
  vi.mocked(scored.complete)
    .mockResolvedValueOnce({ text: 'bound reply', servedModel: 'deepseek-v4.1-flash' })
    .mockRejectedValueOnce(new SourceError('upstream', 'zro transient failure'));
  const pool = mode === 'fixed'
    ? new Sources([scored, codex])
    : new Sources([scored, codex], { registry: () => registry, unrouted: new Set(['codex']) });
  if (mode === 'fixed') pool.setChainRegistry(() => registry);
  const signal = AbortSignal.timeout(5000);
  const input = { ...request, piSession: true as const, sessionId: `pi-no-codex-${mode}`, tools: piTools };
  try {
    expect((await pool.complete(input, signal)).text).toBe('bound reply');
    await expect(pool.complete({ ...input, messages: [...input.messages, { role: 'assistant', content: 'bound reply' }] }, signal)).rejects.toThrow();
    expect(codex.complete).not.toHaveBeenCalled();
  } finally { await pool.close(); }
});

it('fetches live catalog context before gating a scored catalog route, reports live status scores, and allows score-0 offers only on named HTTP requests', async () => {
  forgetServedContexts();
  const opencodeAdapter = legacyKiloRegistry.adapters.find(adapter => adapter.id === 'opencode')!;
  const noContextRegistry = {
    ...legacyKiloRegistry,
    retired: [],
    adapters: [opencodeAdapter],
    modelScores: [
      { family: 'Kimi K3.1 Pro', score: 111.7, context: { tokens: 262144, url: 'https://openrouter.ai/api/v1/models', checkedAt: '2026-12-13' } },
      { family: 'DeepSeek V4.1 Flash', score: 100 }
    ]
  };
  let liveOffers: { id: string; context: number }[] = [{ id: 'deepseek-v4.1-flash-free', context: 200_000 }];
  let catalogFetches = 0;
  const rawCatalogSource: Source = {
    id: 'opencode',
    available: vi.fn(async () => true),
    complete: vi.fn(async () => {
      catalogFetches++;
      for (const offer of liveOffers) noteServedContext('opencode', offer.id, offer.context);
      const selected = catalogModelOrder('opencode', liveOffers.map(offer => offer.id), noContextRegistry)[0];
      if (!selected) throw requestRefusal('No eligible live model', 'request_model');
      return { text: `served ${selected}`, servedModel: selected };
    })
  };
  const guarded = new RegistrySource(rawCatalogSource, () => noContextRegistry);
  const pool = new Sources([guarded], { registry: () => noContextRegistry });
  const app = createLocalApp(pool);
  try {
    // 1. Positively scored model with no registry context succeeds after fetching its live catalog.
    const autoScored = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'grunt', messages: [{ role: 'user', content: 'hi' }] })
    });
    expect(autoScored.status).toBe(200);
    expect(catalogFetches).toBe(1);
    expect(autoScored.headers.get('X-Grunt-Model')).toBe('deepseek-v4.1-flash-free');

    // 2. Status reports verified live DeepSeek score (100), not unseen Kimi (111.7).
    const status = await (await app.request('http://127.0.0.1:8788/v1/status')).json() as {
      sources: { id: string; admission?: { score: number; reason: string } }[];
    };
    expect(status.sources[0]?.admission).toEqual({ score: 100, reason: 'score 100' });

    // 3. With only a score-0 offer in the live catalog, named HTTP succeeds while automatic fails.
    forgetServedContexts();
    liveOffers = [{ id: 'unscored-free', context: 200_000 }];
    const namedUnscored = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'opencode', messages: [{ role: 'user', content: 'hi' }] })
    });
    expect(namedUnscored.status).toBe(200);
    expect(namedUnscored.headers.get('X-Grunt-Model')).toBe('unscored-free');

    const autoUnscored = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'grunt', messages: [{ role: 'user', content: 'hi' }] })
    });
    expect(autoUnscored.status).toBe(429);
  } finally {
    forgetServedContexts();
    await pool.close();
  }
});

it('skips a route temporarily after a live model gate miss and recovers once a scored model is offered', async () => {
  let now = 1000;
  const registry = { ...legacyKiloRegistry, retired: [], adapters: [legacyKiloRegistry.adapters.find(adapter => adapter.id === 'opencode')!] };
  const mixed = { ...source('opencode'), supportsFunctionTools: true };
  let scoredReady = false;
  vi.mocked(mixed.complete).mockImplementation(async () => {
    const models = catalogModelOrder('opencode', scoredReady ? ['deepseek-v4.1-flash-free', 'big-pickle'] : ['big-pickle'], registry);
    if (!models.length) throw requestRefusal('Scored model unavailable', 'request_model');
    return { text: models.join(' '), servedModel: models[0] };
  });
  const pool = new Sources([mixed], { registry: () => registry, now: () => now });
  const signal = AbortSignal.timeout(5000);
  const input = { ...request, piSession: true as const, sessionId: 'existing', tools: piTools };
  try {
    await pool.available(mixed);
    await expect(pool.complete(input, signal)).rejects.toBeInstanceOf(PoolExhaustedError);
    now += 61_000;
    scoredReady = true;
    expect((await pool.complete(input, signal)).text).toBe('deepseek-v4.1-flash-free');
  } finally { await pool.close(); }
});

it.each(['explicit', 'ambiguous', 'concurrent', 'concurrent-fallback', 'exhausted'] as const)('only an exhausted automatic routed pool tries the legacy fallback (%s)', async mode => {
  const primary = source('opencode'), legacy = source('legacy');
  const pool = new Sources([primary, legacy], { registry: () => launchRegistry, unrouted: new Set([legacy.id]) });
  const controller = new AbortController();
  try {
    if (mode === 'concurrent' || mode === 'concurrent-fallback') {
      const running = mode === 'concurrent' ? primary : legacy;
      if (running === legacy) vi.mocked(primary.complete).mockRejectedValueOnce(new SourceError('quota', 'reset later', 60));
      let finish!: () => void;
      vi.mocked(running.complete).mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ text: 'first' }); }));
      const first = pool.complete(request, controller.signal);
      await vi.waitFor(() => expect(running.complete).toHaveBeenCalledOnce());
      try {
        await expect(pool.complete(request, controller.signal)).rejects.toThrow('already running');
      } finally { finish(); await first; }
    } else {
      vi.mocked(primary.complete).mockRejectedValueOnce(mode === 'ambiguous' ? replayTimeout('ambiguous', false) : new SourceError('quota', 'reset later', 60));
      const input = mode === 'explicit' ? { ...request, model: primary.id } : request;
      if (mode === 'exhausted') await expect(pool.complete(input, controller.signal)).resolves.toEqual({ text: 'legacy done' });
      else await expect(pool.complete(input, controller.signal)).rejects.toMatchObject({ code: mode === 'explicit' ? 'quota' : 'timeout' });
    }
    expect(legacy.complete).toHaveBeenCalledTimes(mode === 'exhausted' || mode === 'concurrent-fallback' ? 1 : 0);
  } finally { await pool.close(); }
});

it.each(['healthy', 'ineligible', 'refused', 'not-installed', 'explicit'] as const)('handles a pool-local tool refusal with a legacy backup (%s, LIV-2)', async mode => {
  const primary = { ...source('kilo'), supportsFunctionTools: true };
  const legacy = { ...source('legacy'), supportsFunctionTools: mode !== 'ineligible' };
  vi.mocked(primary.complete).mockRejectedValue(requestRefusal('primary rejected schema locally', 'request_tool_schema'));
  if (mode === 'refused') vi.mocked(legacy.complete).mockRejectedValue(requestRefusal('legacy rejected schema locally'));
  if (mode === 'not-installed') vi.mocked(legacy.complete).mockRejectedValue(new SourceError('not_installed', 'legacy missing'));
  const sources = new Sources([primary, legacy], { registry: () => launchRegistry, unrouted: new Set([legacy.id]) });
  const input = { ...request, model: mode === 'explicit' ? primary.id : 'grunt', tools: piTools };
  try {
    const completion = sources.complete(input, AbortSignal.timeout(1000));
    if (mode === 'healthy') await expect(completion).resolves.toEqual({ text: 'legacy done' });
    else {
      await expect(completion).rejects.toBeInstanceOf(RequestError);
      await expect(completion).rejects.toThrow(/refused this conversation's tool definitions/);
    }
    expect(primary.complete).toHaveBeenCalledOnce();
    expect(legacy.complete).toHaveBeenCalledTimes(['healthy', 'refused', 'not-installed'].includes(mode) ? 1 : 0);
  } finally { await sources.close(); }
});

it('preserves the named tool in an explicit local request refusal', async () => {
  const opencode = { ...source('opencode'), supportsFunctionTools: true };
  const reason = 'opencode does not support tool "web_search"';
  vi.mocked(opencode.complete).mockRejectedValue(requestRefusal(reason));
  const sources = new Sources([opencode], { registry: () => launchRegistry });
  try {
    const completion = sources.complete({ ...request, model: 'opencode', tools: [{ type: 'web_search' }] }, AbortSignal.timeout(1000));
    await expect(completion).rejects.toBeInstanceOf(RequestError);
    await expect(completion).rejects.toThrow(reason);
  } finally { await sources.close(); }
});

it.each(['quota-first', 'refusal-first', 'routed-quota'] as const)('preserves the earliest quota hint through mixed exhaustion (%s)', async order => {
  const primary = { ...source('kilo'), supportsFunctionTools: true };
  const quota = { ...source('legacy-quota'), supportsFunctionTools: true };
  const refusal = { ...source('legacy-refusal'), supportsFunctionTools: true };
  vi.mocked(primary.complete).mockRejectedValue(order === 'routed-quota'
    ? new SourceError('quota', 'Routed quota', 30)
    : requestRefusal('Primary rejected tool schema locally', 'request_tool_schema'));
  vi.mocked(quota.complete).mockRejectedValue(new SourceError('quota', 'Legacy quota', 60));
  vi.mocked(refusal.complete).mockRejectedValue(requestRefusal('Legacy rejected tool schema locally', 'request_tool_schema'));
  const legacy = order === 'refusal-first' ? [refusal, quota] : [quota, refusal];
  const sources = new Sources([primary, ...legacy], { registry: () => launchRegistry, unrouted: new Set(legacy.map(item => item.id)), now: () => 1000 });
  try {
    const response = await createLocalApp(sources).request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...request, tools: piTools })
    });
    expect(response.status).toBe(429);
    expect(response.headers.get('Retry-After')).toBe(order === 'routed-quota' ? '30' : '60');
    expect((await response.json()).error.code).toBe('quota');
    for (const item of [primary, ...legacy]) expect(item.complete).toHaveBeenCalledOnce();
  } finally { await sources.close(); }
});
// An explicitly named source keeps Pi tools, even one that runs its own tools.
it.each([false, true])('honors an explicitly named native-tool agent with Pi tools (sticky=%s)', async sticky => {
  const nativeAgent = { ...source('opencode'), supportsFunctionTools: false };
  const fallback = { ...source('kilo'), supportsFunctionTools: true };
  const sources = new Sources([fallback, nativeAgent], sticky ? { registry: () => launchRegistry, random: () => 0 } : undefined);
  const input = { ...request, model: 'opencode', tools: piTools };
  expect(await sources.complete(input, AbortSignal.timeout(1000))).toEqual({ text: 'opencode done' });
  expect(nativeAgent.complete).toHaveBeenCalledWith(input, expect.any(AbortSignal), expect.any(Function), expect.any(Function));
  expect(fallback.complete).not.toHaveBeenCalled();
});
// Automatic selection with Pi tools only picks sources that return Pi's tool calls.
it.each([false, true])('skips native-tool agents for automatic requests with Pi tools (sticky=%s)', async sticky => {
  const nativeAgent = { ...source('opencode'), supportsFunctionTools: false };
  const fallback = { ...source('kilo'), supportsFunctionTools: true };
  const sources = new Sources([nativeAgent, fallback], sticky ? { registry: () => launchRegistry, random: () => 0 } : undefined);
  const input = { ...request, tools: piTools };
  expect(await sources.complete(input, AbortSignal.timeout(1000))).toEqual({ text: 'kilo done' });
  expect(nativeAgent.complete).not.toHaveBeenCalled();
  // Requests without tools still reach the native-tool agent.
  expect(await new Sources([nativeAgent], sticky ? { registry: () => launchRegistry } : undefined).complete(request, AbortSignal.timeout(1000))).toEqual({ text: 'opencode done' });
});
it.each([false, true])('reports a clear error when no tool-capable source exists (sticky=%s)', async sticky => {
  const nativeAgent = { ...source('opencode'), supportsFunctionTools: false };
  const unmarked = source('kilo');
  const sources = new Sources([nativeAgent, unmarked], sticky ? { registry: () => launchRegistry, random: () => 0 } : undefined);
  await expect(sources.complete({ ...request, tools: piTools }, AbortSignal.timeout(1000))).rejects.toMatchObject({
    message: `Grunt pool globally exhausted: ${NO_TOOL_SOURCE}.`
  });
  expect(nativeAgent.complete).not.toHaveBeenCalled();
  expect(unmarked.complete).not.toHaveBeenCalled();
});
it('moves a task bound to a native-tool agent once Pi attaches tools', async () => {
  const nativeAgent = { ...source('opencode'), supportsFunctionTools: false };
  const fallback = { ...source('kilo'), supportsFunctionTools: true };
  const sources = new Sources([nativeAgent, fallback], { registry: () => launchRegistry, random: () => 0 });
  expect(await sources.complete(request, AbortSignal.timeout(1000))).toEqual({ text: 'opencode done' });
  expect(await sources.complete({ ...request, tools: piTools }, AbortSignal.timeout(1000))).toEqual({ text: 'kilo done' });
  // The switch carries a handoff so the tool-capable source continues the task.
  expect(vi.mocked(fallback.complete).mock.calls[0][0].handoffPrompt).toBe('Finish the task');
});
afterEach(() => vi.restoreAllMocks());
it('sticky across tool results, retries and follow-up turns in the same conversation; draws again for a new conversation', async () => {
  const random = vi.fn().mockReturnValueOnce(0).mockReturnValue(0.99);
  const { a, b, sources } = routed(random);
  await sources.complete(request, AbortSignal.timeout(1000));
  await sources.complete({ ...request, messages: [...request.messages, { role: 'tool', content: 'result' }] }, AbortSignal.timeout(1000));
  await sources.complete({ ...request, messages: [...request.messages, { role: 'user', content: 'Follow up in same conversation' }] }, AbortSignal.timeout(1000));
  expect(a.complete).toHaveBeenCalledTimes(3); expect(b.complete).not.toHaveBeenCalled(); expect(random).toHaveBeenCalledOnce();
  await sources.complete({ ...request, messages: [{ role: 'user', content: 'Brand new conversation' }] }, AbortSignal.timeout(1000));
  expect(b.complete).toHaveBeenCalledOnce();
});
it.each([[0.49, 'opencode'], [0.5, 'kilo']] as const)('renormalizes equal launch weights at draw %s', async (draw, id) => {
  const { sources } = routed(() => draw);
  expect(await sources.complete(request, AbortSignal.timeout(1000))).toEqual({ text: `${id} done` });
});
it.each(['logged_out', 'not_installed'] as const)('clears a %s bar when a named request to the route succeeds', async code => {
  const { a, sources } = routed();
  vi.mocked(a.complete).mockRejectedValue(new SourceError(code, 'needs setup'));
  for (let i = 0; i < RETIRE_AFTER_FAILURES; i++) await sources.complete({ ...request, userMessages: [`sign-in ${i}`] }, AbortSignal.timeout(1000));
  vi.mocked(a.complete).mockResolvedValue({ text: 'signed in' });
  await expect(sources.complete({ ...request, model: 'opencode', userMessages: ['named'] }, AbortSignal.timeout(1000))).resolves.toEqual({ text: 'signed in' });
  await expect(sources.complete({ ...request, userMessages: ['automatic'] }, AbortSignal.timeout(1000))).resolves.toEqual({ text: 'signed in' });
  expect(a.complete).toHaveBeenCalledTimes(RETIRE_AFTER_FAILURES + 2);
});
it.each(['logged_out', 'not_installed'] as const)('bars %s after five consecutive sign-in failures until a successful health check', async code => {
  const { a, sources } = routed();
  vi.mocked(a.complete).mockRejectedValue(new SourceError(code, 'needs setup'));
  for (let i = 0; i < RETIRE_AFTER_FAILURES; i++) await sources.complete({ ...request, userMessages: [`sign-in ${i}`] }, AbortSignal.timeout(1000));
  expect(a.complete).toHaveBeenCalledTimes(RETIRE_AFTER_FAILURES);
  vi.mocked(a.complete).mockResolvedValue({ text: 'recovered' });
  await sources.complete({ ...request, userMessages: ['next'] }, AbortSignal.timeout(1000));
  expect(a.complete).toHaveBeenCalledTimes(RETIRE_AFTER_FAILURES);
  a.healthCheck = () => a.available();
  vi.mocked(a.available).mockResolvedValue(false);
  await sources.models();
  vi.mocked(a.available).mockResolvedValue(true);
  await sources.models();
  expect(await sources.complete({ ...request, userMessages: ['after check'] }, AbortSignal.timeout(1000))).toEqual({ text: 'recovered' });
});
it('does not replace a bound adapter when a later availability probe would fail', async () => {
  const { a, b, sources } = routed();
  await sources.complete(request, AbortSignal.timeout(1000));
  vi.mocked(a.available).mockResolvedValue(false);
  await sources.complete(request, AbortSignal.timeout(1000));
  expect(a.complete).toHaveBeenCalledTimes(2); expect(b.complete).not.toHaveBeenCalled();
});
it('disables an unlisted adapter without removing its installation', async () => {
  let registry = launchRegistry;
  const a = source('opencode'), b = source('kilo');
  const sources = new Sources([a, b], { registry: () => registry, random: () => 0 });
  await sources.complete(request, AbortSignal.timeout(1000));
  registry = { ...launchRegistry, adapters: [launchRegistry.adapters[1]!] };
  expect(await sources.complete(request, AbortSignal.timeout(1000))).toEqual({ text: 'kilo done' });
  expect(await sources.models()).not.toContain('opencode');
  expect(sources.sources).toContain(a);
});
it('switches only after 429, carries task and previous output, and bars until Retry-After', async () => {
  let now = 1000;
  const a = source('opencode'), b = source('kilo');
  vi.mocked(a.complete).mockResolvedValueOnce({ text: 'Made progress' }).mockRejectedValue(new SourceError('quota', 'quota', 120));
  const sources = new Sources([a, b], { registry: () => launchRegistry, random: () => 0, now: () => now });
  await sources.complete(request, AbortSignal.timeout(1000));
  await sources.complete(request, AbortSignal.timeout(1000));
  expect(vi.mocked(b.complete).mock.calls[0]![0]).toMatchObject({
    messages: request.messages, handoffPrompt: request.messages.at(-1)!.content
  });
  const next = { ...request, userMessages: ['another task'] };
  await sources.complete(next, AbortSignal.timeout(1000)); expect(a.complete).toHaveBeenCalledTimes(2);
  now += 120001;
  vi.mocked(a.complete).mockResolvedValue({ text: 'back' });
  await sources.complete({ ...request, userMessages: ['third task'] }, AbortSignal.timeout(1000)); expect(a.complete).toHaveBeenCalledTimes(3);
});
it.each(['upstream', 'timeout'] as const)('switches on the first %s failure and returns after the bar expires', async code => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
  const { a, b, sources } = routed();
  vi.mocked(a.complete).mockRejectedValue(code === 'timeout' ? replayTimeout('failed', true) : new SourceError(code, 'failed'));
  expect(await sources.complete(request, AbortSignal.timeout(1000))).toEqual({ text: 'kilo done' });
  expect(b.complete).toHaveBeenCalledTimes(1);
  vi.mocked(a.complete).mockResolvedValue({ text: 'restored' });
  expect(await sources.complete({ ...request, userMessages: ['before recovery'] }, AbortSignal.timeout(1000))).toEqual({ text: 'kilo done' });
  clock.mockReturnValue(1000 + 15 * 60 * 1000 + 1);
  expect(await sources.complete({ ...request, userMessages: ['after recovery'] }, AbortSignal.timeout(1000))).toEqual({ text: 'restored' });
});
it('fails over from a RunCrate 529 and honors its four-second retry hint on later requests', async () => {
  let now = 1000;
  const runcrate = source('runcrate'), kilo = source('kilo');
  vi.mocked(runcrate.complete).mockRejectedValueOnce(new SourceError('upstream', 'Unavailable', 4, undefined, { httpStatus: 529 }));
  const sources = new Sources([runcrate, kilo], { registry: () => admitListed(legacyKiloRegistry), random: () => 0, now: () => now });
  expect(await sources.complete(request, AbortSignal.timeout(1000))).toEqual({ text: 'kilo done' });
  expect(sources.status().sources[0]).toMatchObject({ id: 'runcrate', errorCode: 'upstream', state: 'error', retryAt: 5000 });
  now = 4999;
  expect(await sources.complete({ ...request, userMessages: ['before retry'] }, AbortSignal.timeout(1000))).toEqual({ text: 'kilo done' });
  expect(runcrate.complete).toHaveBeenCalledOnce();
  now = 5000;
  expect(await sources.complete({ ...request, userMessages: ['after retry'] }, AbortSignal.timeout(1000))).toEqual({ text: 'runcrate done' });
});
it('never returns to a failed source in the same request after its short cooldown expires', async () => {
  let now = 1000;
  const runcrate = source('runcrate'), zro = source('zro'), livekit = source('livekit');
  vi.mocked(runcrate.complete).mockRejectedValueOnce(new SourceError('upstream', 'Unavailable', 4, undefined, { httpStatus: 529 }));
  vi.mocked(zro.complete).mockImplementationOnce(async () => {
    now += 5000;
    throw new SourceError('upstream', 'Fallback failed');
  });
  const sources = new Sources([runcrate, zro, livekit], { registry: () => legacyKiloRegistry, random: () => 0, now: () => now });
  expect(await sources.complete(request, AbortSignal.timeout(1000))).toEqual({ text: 'livekit done' });
  expect(runcrate.complete).toHaveBeenCalledOnce();
  expect(zro.complete).toHaveBeenCalledOnce();
  expect(await sources.complete({ ...request, userMessages: ['new task'] }, AbortSignal.timeout(1000))).toEqual({ text: 'runcrate done' });
});
it.each([
  [503, 0, 1],
  [503, 7200, 900],
  [503, 172800, 900],
  [503, Infinity, 60],
  [503, -1, 60],
  [undefined, 4, 900],
  [400, 4, 900],
])('uses a bounded upstream retry delay for HTTP %s and hint %s', async (httpStatus, hint, expectedSeconds) => {
  const now = 1000;
  const runcrate = source('runcrate'), kilo = source('kilo');
  vi.mocked(runcrate.complete).mockRejectedValueOnce(new SourceError('upstream', 'Unavailable', hint, undefined, { httpStatus }));
  const sources = new Sources([runcrate, kilo], { registry: () => admitListed(legacyKiloRegistry), random: () => 0, now: () => now });
  await sources.complete(request, AbortSignal.timeout(1000));
  expect(sources.status().sources[0]).toMatchObject({ id: 'runcrate', state: 'error', retryAt: now + expectedSeconds * 1000 });
});
it('benches a source only briefly when its reply held an invalid function call', async () => {
  const now = 1000;
  const runcrate = source('runcrate'), kilo = source('kilo');
  vi.mocked(runcrate.complete).mockRejectedValueOnce(new SourceError('upstream', 'Invalid function calls', undefined, undefined, { httpStatus: 200, failureReason: 'response_tools' }));
  const sources = new Sources([runcrate, kilo], { registry: () => admitListed(legacyKiloRegistry), random: () => 0, now: () => now });
  await sources.complete(request, AbortSignal.timeout(1000));
  expect(sources.status().sources[0]).toMatchObject({ id: 'runcrate', state: 'error', retryAt: now + 30 * 1000 });
});
it('does not report another source cooldown and reaches an explicitly named source whose admission check says unavailable', async () => {
  const runcrate = source('runcrate'), kilo = source('kilo'), opencode = source('opencode');
  vi.mocked(runcrate.complete).mockRejectedValueOnce(new SourceError('upstream', 'Unavailable', 4, undefined, { httpStatus: 529 }));
  vi.mocked(opencode.available).mockResolvedValue(false);
  const sources = new Sources([runcrate, kilo, opencode], { registry: () => admitListed(legacyKiloRegistry), random: () => 0, now: () => 1000 });
  expect(await sources.complete(request, AbortSignal.timeout(1000))).toEqual({ text: 'kilo done' });
  await expect(sources.complete({ ...request, model: 'opencode', userMessages: ['explicit task'] }, AbortSignal.timeout(1000)))
    .resolves.toEqual({ text: 'opencode done' });
  expect(runcrate.complete).toHaveBeenCalledOnce();
});
it.each([[false, '4'], [true, '1']] as const)('reports the actionable retry after a RunCrate 529, slow fallback=%s', async (slowFallback, retryAfter) => {
  let now = 1000;
  const runcrate = source('runcrate'), kilo = source('kilo');
  vi.mocked(runcrate.complete).mockRejectedValueOnce(new SourceError('upstream', 'Unavailable', 4, undefined, { httpStatus: 529 }));
  vi.mocked(kilo.complete).mockImplementationOnce(async () => {
    now += 5000;
    throw new SourceError('upstream', 'Fallback failed');
  });
  const sources = new Sources(slowFallback ? [runcrate, kilo] : [runcrate],
    { registry: () => admitListed(legacyKiloRegistry), random: () => 0, now: () => now });
  const response = await createLocalApp(sources).request('http://localhost:8788/v1/chat/completions', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request)
  });
  expect(response.status).toBe(429);
  expect(response.headers.get('retry-after')).toBe(retryAfter);
  expect(runcrate.complete).toHaveBeenCalledOnce();
});
it('a refusal moves the request to the next source', async () => {
  const { a, b, sources } = routed();
  vi.mocked(a.complete).mockRejectedValue(new SourceError('refused', 'policy'));
  expect(await sources.complete(request, AbortSignal.timeout(1000))).toEqual({ text: 'kilo done' });
  expect(b.complete).toHaveBeenCalledTimes(1);
});
it('cancellation never switches', async () => {
  const { a, b, sources } = routed();
  vi.mocked(a.complete).mockRejectedValue(new SourceError('cancelled', 'stop'));
  await expect(sources.complete(request, AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'cancelled' });
  expect(b.complete).not.toHaveBeenCalled();
});
it.each([false, true])('returns HTTP 429 with earliest retry when all candidates run out (stream: %s)', async stream => {
  const { a, b, sources } = routed();
  vi.mocked(a.complete).mockRejectedValue(new SourceError('quota', 'quota', 30));
  vi.mocked(b.complete).mockRejectedValue(new SourceError('quota', 'quota', 90));
  const app = createLocalApp(sources);
  const response = await app.request('http://localhost:8788/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...request, stream }) });
  expect(response.status).toBe(429); expect(Number(response.headers.get('retry-after'))).toBeGreaterThan(0); expect(Number(response.headers.get('retry-after'))).toBeLessThanOrEqual(30);
});
it('substitutes fresh user images on text-only routes while keeping pixels for vision routes and requiring vision for system images', async () => {
  const { a, b, sources } = routed();
  const app = createLocalApp(sources);
  expect(sources.dispatchEligible(a.id, { ...request, requireImage: true })).toBe(false);
  expect(sources.dispatchEligible(b.id, { ...request, requireImage: true })).toBe(true);
  const imagePayload = { ...request, messages: [{ role: 'user', content: [{ type: 'text', text: 'describe' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }] }] };
  const systemImagePayload = { ...request, messages: [{ role: 'system', content: [{ type: 'text', text: 'ref' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }] }, { role: 'user', content: 'describe' }] };
  // First turn binds the task to text-only opencode (a).
  expect(await sources.complete(request, AbortSignal.timeout(1000))).toEqual({ text: 'opencode done' });
  expect(a.complete).toHaveBeenCalledTimes(1);
  // Second turn attaches a user image: text routing keeps bound opencode (a) with a note.
  const textFallback = await app.request('http://localhost:8788/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(imagePayload) });
  expect(textFallback.status).toBe(200);
  expect(a.complete).toHaveBeenCalledTimes(2);
  expect(vi.mocked(a.complete).mock.calls[1]![0].imageInput).toBeUndefined();
  expect(vi.mocked(a.complete).mock.calls[1]![0].messages).toEqual([{ role: 'user', content: 'describe\n[an image was not shown to you. Do not guess its contents; use the look tool if available, or say you cannot see it.]' }]);

  // Selecting an image-capable route (kilo) still delivers the original image pixels.
  const vision = await app.request('http://localhost:8788/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...imagePayload, model: 'kilo' }) });
  expect(vision.status).toBe(200);
  expect(b.complete).toHaveBeenCalledTimes(1);
  expect(vi.mocked(b.complete).mock.calls[0]![0]).toMatchObject({
    imageInput: true,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'describe' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }] }]
  });

  // A system image still requires an image-capable adapter (routed to kilo, or 400 with only text routes).
  const systemVision = await app.request('http://localhost:8788/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(systemImagePayload) });
  expect(systemVision.status).toBe(200);
  expect(b.complete).toHaveBeenCalledTimes(2);

  const textOnly = source('opencode'), textOnly2 = source('goedel');
  const textSources = new Sources([textOnly, textOnly2], { registry: () => legacyKiloRegistry, random: () => 0 });
  try {
    const userOk = await createLocalApp(textSources).request('http://localhost:8788/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(imagePayload) });
    expect(userOk.status).toBe(200);
    expect(vi.mocked(textOnly.complete).mock.calls[0]![0].imageInput).toBeUndefined();
    expect(vi.mocked(textOnly.complete).mock.calls[0]![0].messages).toEqual([{ role: 'user', content: 'describe\n[an image was not shown to you. Do not guess its contents; use the look tool if available, or say you cannot see it.]' }]);

    const blocked = await createLocalApp(textSources).request('http://localhost:8788/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(systemImagePayload) });
    expect(blocked.status).toBe(400);
    expect(textOnly.complete).toHaveBeenCalledTimes(1);
    expect(textOnly2.complete).not.toHaveBeenCalled();
  } finally { await textSources.close(); }
});
it('hands off the exact request without serializing the dirty working tree', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'grunt-handoff-'));
  try {
    const git = (...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
    git('init'); git('config', 'user.email', 'test@example.test'); git('config', 'user.name', 'Test');
    await writeFile(join(cwd, 'task.txt'), 'baseline\n'); git('add', '.'); git('commit', '-m', 'baseline');
    await writeFile(join(cwd, 'task.txt'), 'user edits\n');
    const before = git('status', '--porcelain'); const head = git('rev-parse', 'HEAD');
    const { a, b, sources } = routed();
    vi.mocked(a.complete).mockImplementation(async () => { await writeFile(join(cwd, 'task.txt'), 'user edits\nagent progress\n'); throw new SourceError('quota', 'quota'); });
    await sources.complete({ ...request, cwd }, AbortSignal.timeout(10000));
    expect(vi.mocked(b.complete).mock.calls[0]![0]).toMatchObject({
      messages: request.messages, handoffPrompt: request.messages.at(-1)!.content
    });
    expect(git('rev-parse', 'HEAD')).toBe(head); expect(git('stash', 'list')).toBe(''); expect(before).toContain('task.txt');
    expect(await readFile(join(cwd, 'task.txt'), 'utf8')).toContain('user edits');
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

it('hands off the user text after a quota reply with partial output', async () => {
  const driver = source('opencode');
  vi.mocked(driver.complete).mockRejectedValue(new SourceError('quota', 'quota', undefined, 'partial work survives', { httpStatus: 429 }));
  const next = source('kilo');
  const sources = new Sources([driver, next], { registry: () => launchRegistry, random: () => 0 });
  await sources.complete(request, AbortSignal.timeout(1000));
  expect(vi.mocked(next.complete).mock.calls[0]![0].handoffPrompt).toBe(request.messages.at(-1)!.content);
});

it('keeps login bars through an unhealthy models check', async () => {
  let signedIn = false;
  const messages: string[] = [];
  const driver = { ...source('opencode'), healthCheck: async () => signedIn };
  vi.mocked(driver.complete).mockImplementation(async input => {
    messages.push(input.userMessages?.at(-1) ?? '');
    if (!signedIn) throw new SourceError('logged_out', 'sign-in required', undefined, undefined, { httpStatus: 401 });
    return { text: 'ready' };
  });
  const sources = new Sources([driver, source('kilo')], { registry: () => launchRegistry, random: () => 0 });
  const run = (text: string) => sources.complete({ ...request, userMessages: [text] }, AbortSignal.timeout(2000));
  const tries = Array.from({ length: RETIRE_AFTER_FAILURES }, (_, i) => `try ${i}`);
  for (const text of tries) await run(text);
  await run('second');
  expect(messages.filter(m => tries.includes(m) || m === 'second')).toEqual(tries);
  await sources.models(); await run('third');
  expect(messages).not.toContain('third');
  signedIn = true;
  await sources.models();
  expect(await run('fourth')).toEqual({ text: 'ready' });
});
it('does not hand off a turn with partial output and an unsafe-replay quota failure', async () => {
  const failing: Source = {
    id: 'opencode',
    available: async () => true,
    complete: async () => {
      const error = new SourceError('quota', 'quota exhausted', undefined, 'CURRENT PARTIAL WORK');
      error.replay = 'unsafe';
      throw error;
    }
  };
  const next = source('kilo');
  const sources = new Sources([failing, next], { registry: () => launchRegistry, random: () => 0 });
  await sources.models();
  await expect(sources.complete(request, AbortSignal.timeout(2000)))
    .rejects.toMatchObject({ code: 'quota', output: 'CURRENT PARTIAL WORK', replay: 'unsafe' });
  expect(next.complete).not.toHaveBeenCalled();
});

it('includes vetted Kilo in experimental automatic routing and falls through after its quota', async () => {
  const kilo = source('kilo'), opencode = source('opencode');
  const sources = new Sources([opencode, kilo], { registry: () => legacyKiloRegistry, random: () => 0.99 });
  const input = { ...request, model: 'grunt' };
  expect(await sources.complete(input, AbortSignal.timeout(1000))).toEqual({ text: 'kilo done' });
  expect(await sources.models()).toContain('kilo');
  vi.mocked(kilo.complete).mockRejectedValue(new SourceError('quota', 'quota', 60));
  expect(await sources.complete(input, AbortSignal.timeout(1000))).toEqual({ text: 'opencode done' });
});
it('labels a first draw weighted and a later turn sticky', async () => {
  const decisions: { reason: string; skipped: boolean }[] = [];
  const a = source('opencode'), b = source('kilo');
  const router = new StickyRouter([a, b], { registry: () => launchRegistry, random: () => 0, observe: (_id, reason, skipped = false) => { decisions.push({ reason, skipped }); } });
  await router.complete(request, AbortSignal.timeout(1000));
  await router.complete({ ...request, messages: [...request.messages, { role: 'assistant', content: 'ok' }] }, AbortSignal.timeout(1000));
  expect(decisions).toEqual([
    { reason: 'weighted_draw', skipped: true }, { reason: 'weighted', skipped: false },
    { reason: 'sticky_binding', skipped: true }, { reason: 'sticky', skipped: false }
  ]);
});
// Harness subagent notifications arrive as new user-role messages. They report
// on the same task, so the orchestrator keeps its task, source and checkpoint.
const codexNote = '<subagent_notification>\n{"agent_path":"a1","status":{"completed":"done"}}\n</subagent_notification>';
const claudeNote = '<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n<summary>Agent finished</summary>\n</task-notification>';
it.each([['codex', codexNote], ['claude', claudeNote]])('keeps the task and source when a %s subagent notification arrives as a user turn', async (_name, note) => {
  const random = vi.fn().mockReturnValueOnce(0).mockReturnValue(0.99);
  const { a, b, sources } = routed(random);
  const first = { ...request, messages: [{ role: 'user', content: 'Orchestrate' }] };
  await sources.complete(first, AbortSignal.timeout(1000));
  const withNote = { ...first, messages: [...first.messages, { role: 'assistant', content: 'spawned' }, { role: 'user', content: note }] };
  await sources.complete(withNote, AbortSignal.timeout(1000));
  // A decoded request that lists the notification as user turns behaves alike.
  await sources.complete({ ...withNote, userMessages: ['Orchestrate', note, note] }, AbortSignal.timeout(1000));
  expect(a.complete).toHaveBeenCalledTimes(3); expect(b.complete).not.toHaveBeenCalled(); expect(random).toHaveBeenCalledOnce();
  // The model still sees the notification.
  expect(vi.mocked(a.complete).mock.calls[1][0].messages.at(-1)!.content).toBe(note);
  // A follow-up user turn in the same conversation stays pinned; a brand-new conversation draws again.
  await sources.complete({ ...withNote, messages: [...withNote.messages, { role: 'user', content: 'Follow up' }] }, AbortSignal.timeout(1000));
  expect(a.complete).toHaveBeenCalledTimes(4); expect(b.complete).not.toHaveBeenCalled();
  await sources.complete({ ...request, messages: [{ role: 'user', content: 'Next task' }] }, AbortSignal.timeout(1000));
  expect(b.complete).toHaveBeenCalledOnce();
});
it('keeps real user text mixed with a notification as a separate taskTurn while anchoring the conversation to its first turn', async () => {
  const { taskTurns } = await import('./harness.js');
  const base = { ...request, messages: [] as ModelRequest['messages'] };
  expect(taskTurns({ ...base, userMessages: ['Orchestrate', `${codexNote}\n`, `${claudeNote}\nNow also fix the tests`, `<system-reminder>x</system-reminder>\n${codexNote}`] }))
    .toEqual(['Orchestrate', 'Now also fix the tests']);
  expect(taskTurns({ ...base, messages: [{ role: 'user', content: 'Orchestrate' }, { role: 'user', content: codexNote }] })).toEqual(['Orchestrate']);
  const { a, b, sources } = routed(vi.fn().mockReturnValueOnce(0).mockReturnValue(0.99));
  await sources.complete({ ...request, userMessages: ['Orchestrate'] }, AbortSignal.timeout(1000));
  await sources.complete({ ...request, userMessages: ['Orchestrate', `${claudeNote}\nNow also fix the tests`] }, AbortSignal.timeout(1000));
  expect(a.complete).toHaveBeenCalledTimes(2); expect(b.complete).not.toHaveBeenCalled();
  await sources.complete({ ...request, userMessages: [`${claudeNote}\nNew independent conversation`] }, AbortSignal.timeout(1000));
  expect(b.complete).toHaveBeenCalledOnce();
});
// A client's unsupported tool type is a request problem, never source quota.
it.each([false, true])('rejects an unsupported tool type with 400 and records no source failure (sticky=%s)', async sticky => {
  const picky = (id: string) => {
    const complete = vi.fn(async (input: ModelRequest) => {
      if (input.tools.some(tool => tool.type !== 'function')) throw new SourceError('upstream', 'requires function tools');
      return { text: `${id} done` };
    });
    return { ...source(id), supportsFunctionTools: true, complete };
  };
  const a = picky('opencode'), b = picky('kilo');
  const sources = new Sources([a, b], sticky ? { registry: () => launchRegistry, random: () => 0 } : undefined);
  const app = createLocalApp(sources);
  const post = (tools: unknown[]) => app.request('http://localhost:8788/v1/responses', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'grunt', input: 'Do work', cwd: '/tmp', tools }) });
  const fn = { type: 'function', name: 'exec_command', parameters: { type: 'object' } };
  const response = await post([fn, { type: 'web_search', external_web_access: true }, { type: 'custom', name: 'apply_patch' }]);
  expect(response.status).toBe(400);
  const body = await response.json() as { error: { type: string; message: string } };
  expect(body.error.type).toBe('invalid_request_error');
  expect(body.error.message).toContain('web_search'); expect(body.error.message).toContain('custom');
  expect(response.headers.get('retry-after')).toBeNull();
  expect(a.complete).not.toHaveBeenCalled(); expect(b.complete).not.toHaveBeenCalled();
  // Nothing was put in cooldown: the next ordinary request is answered at once.
  expect((await post([fn])).status).toBe(200);
  expect(a.complete).toHaveBeenCalledOnce();
});

it('times out a silent primary sequentially, records failure, and falls back to a ready backup without parallel hedging', async () => {
  const primary = source('runcrate'), backup = source('zro');
  let primarySignal!: AbortSignal;
  vi.mocked(primary.complete).mockImplementationOnce((_request, signal) => {
    primarySignal = signal;
    return new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  });
  vi.mocked(backup.complete).mockImplementationOnce(async () => {
    // Sequential fallback only starts after primary was aborted.
    expect(primarySignal.aborted).toBe(true);
    return { text: 'backup' };
  });
  const pool = new Sources([primary, backup], { registry: () => legacyKiloRegistry, random: () => 0, attemptAcceptanceMs: 15 });
  try {
    expect(await pool.complete(request, AbortSignal.timeout(2000))).toEqual({ text: 'backup' });
    expect(primary.complete).toHaveBeenCalledOnce();
    expect(backup.complete).toHaveBeenCalledOnce();
    expect(pool.status().sources.find(s => s.id === primary.id)?.retryAt).toBeDefined();
  } finally { await pool.close(); }
});

it('commits visible stream text and disarms the pre-acceptance cap so slow streams finish without switching', async () => {
  const a = source('runcrate'), b = source('zro');
  vi.mocked(a.complete).mockImplementationOnce(async () => {
    emitStreamText('winner');
    await delay(50);
    return { text: 'winner' };
  });
  const pool = new Sources([a, b], { registry: () => legacyKiloRegistry, random: () => 0, attemptAcceptanceMs: 15 });
  const seen: string[] = [];
  try {
    const reply = await pool.complete({ ...request, stream: true }, AbortSignal.timeout(2000), (id, text) => { seen.push(id + '/' + text); });
    expect(reply).toEqual({ text: 'winner' });
    expect(seen).toEqual(['runcrate/winner']);
    expect(b.complete).not.toHaveBeenCalled();
  } finally { await pool.close(); }
});

it.each(['quota', 'upstream'] as const)('never forwards raw image pixels to an unregistered legacy fallback when kilo fails (%s)', async code => {
  const kilo = source('kilo'), legacy = source('legacy');
  vi.mocked(kilo.complete).mockRejectedValue(new SourceError(code, 'kilo retryable failure', code === 'quota' ? 60 : undefined));
  const pool = new Sources([kilo, legacy], { registry: () => legacyKiloRegistry, unrouted: new Set([legacy.id]), random: () => 0 });
  const systemImageRequest: ModelRequest = {
    ...request,
    imageInput: true,
    messages: [{ role: 'system', content: [{ type: 'text', text: 'describe' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }] }]
  };
  const userImageRequest: ModelRequest = {
    ...request,
    imageInput: true,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'describe' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }] }]
  };
  try {
    // A system image still requires vision and never falls back to an unregistered legacy route.
    await expect(pool.complete(systemImageRequest, AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'quota' });
    expect(kilo.complete).toHaveBeenCalledOnce();
    expect(legacy.complete).not.toHaveBeenCalled();

    // Naming the unregistered legacy adapter explicitly on a system image request is also blocked.
    await expect(pool.complete({ ...systemImageRequest, model: legacy.id }, AbortSignal.timeout(1000))).rejects.toBeInstanceOf(RequestError);
    expect(legacy.complete).not.toHaveBeenCalled();

    // A user image falls back to legacy as text only, never forwarding raw image pixels.
    await expect(pool.complete(userImageRequest, AbortSignal.timeout(1000))).resolves.toEqual({ text: 'legacy done' });
    expect(legacy.complete).toHaveBeenCalledOnce();
    expect(vi.mocked(legacy.complete).mock.calls[0]![0].imageInput).toBeUndefined();
    expect(vi.mocked(legacy.complete).mock.calls[0]![0].messages).toEqual([{ role: 'user', content: 'describe\n[an image was not shown to you. Do not guess its contents; use the look tool if available, or say you cannot see it.]' }]);
  } finally { await pool.close(); }
});

it('returns a vision-specific refusal without cooling down Kilo for text requests when no free vision model is in the catalog', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-kilo-vision-cooldown-'));
  await recordDataSharingConsent(directory, ['kilo']);
  const fetcher = vi.fn<typeof fetch>(async url => {
    if (String(url) === `${KILO_ORIGIN}/models`) {
      return Response.json({ data: [{
        id: KILO_FIXTURE_MODEL, isFree: true, pricing: { prompt: '0', completion: '0' },
        context_length: 1048576, supported_parameters: ['tools', 'max_tokens'],
        architecture: { input_modalities: ['text'] }
      }] });
    }
    return Response.json({
      model: KILO_FIXTURE_MODEL,
      choices: [{ message: { role: 'assistant', content: 'text still works' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 4, cost: 0, cost_details: { upstream_inference_cost: 0, upstream_inference_prompt_cost: 0, upstream_inference_completions_cost: 0 } }
    });
  });
  const kilo = new Kilo({ registry: () => legacyKiloRegistry, directory, fetcher, anonymous: () => true });
  const legacy = source('legacy');
  const pool = new Sources([kilo, legacy], { registry: () => legacyKiloRegistry, unrouted: new Set([legacy.id]), random: () => 0 });
  const systemImageRequest: ModelRequest = {
    ...request,
    cwd: directory,
    imageInput: true,
    messages: [{ role: 'system', content: [{ type: 'text', text: 'describe' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }] }]
  };
  try {
    const error = await pool.complete(systemImageRequest, AbortSignal.timeout(2000)).catch(e => e);
    expect(error).toBeInstanceOf(SourceError);
    expect(error).toMatchObject({ code: 'refused', diagnostics: { failureReason: 'request_body' } });
    expect(error.message).toMatch(/No Kilo :free model currently supports image input/);
    expect(legacy.complete).not.toHaveBeenCalled();
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0);

    // Kilo has no cooldown or failure status from the vision-catalog refusal.
    const route = pool.observationRoutes().find(row => row.id === 'kilo')!;
    expect(route.cooldown).toBeNull();
    expect(route.retired).toBe(false);
    expect(route.errorCode).toBeUndefined();

    // A subsequent text request immediately reaches Kilo and succeeds.
    await expect(pool.complete({ ...request, cwd: directory }, AbortSignal.timeout(2000))).resolves.toMatchObject({ text: 'text still works', servedModel: KILO_FIXTURE_MODEL });
    expect(legacy.complete).not.toHaveBeenCalled();
  } finally { await pool.close(); await rm(directory, { recursive: true, force: true }); }
});

it('recognizes registered declarative:app adapters as registered and listed routes', () => {
  const router = new StickyRouter([source('omi')], { registry: () => ({ ...legacyKiloRegistry, adapters: [historicalAdapter('omi')], retired: [] }) });
  expect(router.registered('omi')).toBe(true);
  expect(router.listed('omi')).toBe(true);
  expect(router.supportsInput('omi', false)).toBe(true);
  expect(router.supportsInput('omi', true)).toBe(false);
});

it('resets per-draw probe budgets after replay-safe failover attempts (GRUNT-FAILOVER-402)', async () => {
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const probeSettled: Promise<boolean>[] = [];
  const flushProbes = async () => {
    await new Promise(resolve => setImmediate(resolve));
    while (probeSettled.length) {
      await Promise.all(probeSettled.splice(0));
      await new Promise(resolve => setImmediate(resolve));
    }
  };
  const asyncToolSource = (id: string): Source => ({
    id,
    supportsFunctionTools: true,
    available: vi.fn(() => {
      const probe = new Promise<boolean>(resolve => setTimeout(() => resolve(true), 10));
      probeSettled.push(probe);
      return probe;
    }),
    complete: vi.fn(async () => ({ text: `${id} done` }))
  });
  const first = asyncToolSource('tokenharbor');
  const second = asyncToolSource('runcrate');
  const third = asyncToolSource('kilo');
  const threeRouteRegistry = admitListed({
    ...legacyKiloRegistry,
    adapters: ['tokenharbor', 'runcrate', 'kilo'].map(id => ({
      ...legacyKiloRegistry.adapters.find(adapter => adapter.id === id)!
    }))
  });
  const router = new StickyRouter([first, second, third], {
    registry: () => threeRouteRegistry,
    random: () => 0,
    // This test simulates two arbitrarily long mocked-clock timeouts (108s total) to verify
    // per-draw coldProbeEnds reset on the third failover attempt.
    failedAttemptBudgetMs: Infinity
  });
  try {
    // Warm up the first route so Attempt 1 starts with cached availability.
    await expect(router.complete({ ...request, tools: piTools }, AbortSignal.timeout(2000))).resolves.toEqual({ text: 'tokenharbor done' });
    // Let sibling warm-up probes settle under the initial clock before advancing mocked time.
    await flushProbes();

    // Attempt 1 times out past AVAILABILITY_POSITIVE_MS; Failover 1 initializes coldProbeEnds and picks runcrate.
    vi.mocked(first.complete).mockImplementationOnce(async () => {
      now += AVAILABILITY_POSITIVE_MS + COLD_POOL_PROBE_BUDGET_MS + 10_000;
      throw replayTimeout('First-output deadline elapsed', true);
    });
    // Attempt 2 also times out past AVAILABILITY_POSITIVE_MS and well past Failover 1's coldProbeEnds.
    vi.mocked(second.complete).mockImplementationOnce(async () => {
      // Let Failover 1's sibling probe settle under the pre-timeout clock so Attempt 2 expires its cache.
      await flushProbes();
      now += AVAILABILITY_POSITIVE_MS + COLD_POOL_PROBE_BUDGET_MS + 26_000;
      throw replayTimeout('Reasoning-only deadline elapsed', true);
    });

    now += 1000;
    const result = await router.complete(
      { ...request, messages: [...request.messages, { role: 'assistant', content: 'step 1' }, { role: 'user', content: 'step 2' }], tools: piTools },
      AbortSignal.timeout(2000)
    );
    expect(result).toEqual({ text: 'kilo done' });
    expect(first.complete).toHaveBeenCalledTimes(2);
    expect(second.complete).toHaveBeenCalledOnce();
    expect(third.complete).toHaveBeenCalledOnce();
    // Third route had to be freshly probed on Failover 2 after its cache expired during Attempt 2.
    expect(vi.mocked(third.available).mock.calls.length).toBeGreaterThanOrEqual(2);
  } finally {
    await router.close();
  }
});

// Reproduction recovery-deadline-1: checking_routes waits after a failed attempt spend the same recovery deadline.
const recoveryRegistry = (ids: string[]) => admitListed({
  ...legacyKiloRegistry,
  adapters: ids.map(id => ({ ...legacyKiloRegistry.adapters.find(adapter => adapter.id === id)! }))
});
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const failing = (id: string, probeMs: number, attempt: (signal: AbortSignal) => Promise<never>): Source => ({
  id,
  available: vi.fn(async () => { await delay(probeMs); return true; }),
  complete: vi.fn((_input, signal) => attempt(signal))
});
const failAfter = (ms: number) => async () => { await delay(ms); throw new SourceError('upstream', 'route failed'); };
const hang = (signal: AbortSignal) => new Promise<never>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));

it.each([
  // Fast failures between slow probes: the probe waits count toward the 1s deadline.
  { name: 'fast failures with slow probes', firstMs: 100, probeMs: 900, backup: failAfter(100) },
  // A 700ms first failure leaves 300ms, so a probe wait that ends at 1.3s cannot grant the backup a fresh window.
  { name: 'first-attempt time kept', firstMs: 700, probeMs: 1300, backup: hang }
])('ends recovery at one wall-clock deadline across attempts and probe waits ($name)', async ({ firstMs, probeMs, backup }) => {
  const ids = ['kilo', 'zro', 'tokenharbor', 'runcrate', 'livekit'];
  const sources = [
    failing(ids[0]!, 0, failAfter(firstMs)),
    ...ids.slice(1).map(id => failing(id, probeMs, backup))
  ];
  const router = new StickyRouter(sources, {
    registry: () => recoveryRegistry(ids),
    random: () => 0,
    failedAttemptBudgetMs: 1000,
    coldProbeBudgetMs: 6000
  });
  try {
    let failedAt = 0;
    vi.mocked(sources[0]!.complete).mockImplementationOnce(async () => {
      await delay(firstMs);
      failedAt = Date.now();
      throw new SourceError('upstream', 'route failed');
    });
    const error = await router.complete(request, AbortSignal.timeout(5000)).catch(e => e);
    const recovery = Date.now() - failedAt + firstMs;
    expect(error).toMatchObject({ code: 'timeout', replay: 'safe', diagnostics: { failureReason: 'deadline' } });
    expect(error.message).toContain('Failed-attempt recovery budget (1s) exhausted');
    expect(recovery).toBeLessThan(1200);
  } finally {
    await router.close();
  }
});

it('caps the busy-pool idle wait at the recovery deadline instead of waiting forever', async () => {
  const ids = ['kilo', 'zro', 'tokenharbor'];
  const first = failing('kilo', 0, failAfter(100));
  const busy = { ...source('zro'), available: vi.fn(async () => true) };
  const stalled: Source = { ...source('tokenharbor'), available: vi.fn((signal?: AbortSignal) => hang(signal ?? new AbortController().signal)) };
  const router = new StickyRouter([first, busy, stalled], {
    registry: () => recoveryRegistry(ids),
    random: () => 0,
    failedAttemptBudgetMs: 1000
  });
  let releaseBusy = () => {};
  vi.mocked(busy.complete).mockImplementationOnce(() => new Promise(resolve => { releaseBusy = () => resolve({ text: 'other task done' }); }));
  try {
    // Another task holds zro busy through an explicit request.
    const other = router.complete({ ...request, model: 'zro', messages: [{ role: 'user', content: 'Other task' }] }, AbortSignal.timeout(5000));
    await delay(10);
    const started = Date.now();
    const error = await router.complete(request, AbortSignal.timeout(4000)).catch(e => e);
    expect(error).toMatchObject({ code: 'timeout', replay: 'safe', diagnostics: { failureReason: 'deadline' } });
    expect(Date.now() - started).toBeLessThan(1500);
    expect(first.complete).toHaveBeenCalledOnce();
    releaseBusy();
    await expect(other).resolves.toEqual({ text: 'other task done' });
  } finally {
    releaseBusy();
    await router.close();
  }
});

const expectDeadline = (error: unknown) => expect(error).toMatchObject({ code: 'timeout', replay: 'safe', diagnostics: { failureReason: 'deadline' } });

it('does not dispatch a backup when route selection used up the recovery deadline', async () => {
  const ids = ['kilo', 'zro'];
  let clock = Date.now(), failed = false, advanced = false;
  const first = failing('kilo', 0, async () => { failed = true; throw new SourceError('upstream', 'route failed'); });
  // Selecting the backup after the failure takes past the 250ms deadline.
  const backup: Source = { ...source('zro'), acceptsRequest: () => {
    if (!failed) return false;
    if (!advanced) { advanced = true; clock += 1000; }
    return true;
  } };
  const router = new StickyRouter([first, backup], {
    registry: () => recoveryRegistry(ids),
    now: () => clock,
    random: () => 0,
    failedAttemptBudgetMs: 250
  });
  try {
    expectDeadline(await router.complete(request, AbortSignal.timeout(2000)).catch(e => e));
    expect(backup.complete).not.toHaveBeenCalled();
  } finally { await router.close(); }
});

it('rejects a reply that finishes after the recovery deadline when the timer runs late', async () => {
  const ids = ['kilo', 'zro'];
  const first = failing('kilo', 0, failAfter(0)), backup = source('zro');
  vi.mocked(backup.complete).mockImplementation(async () => {
    await delay(20);
    // Block the event loop past the deadline so the budget timer cannot run first.
    const until = Date.now() + 400;
    while (Date.now() < until) { /* busy */ }
    return { text: 'late' };
  });
  const router = new StickyRouter([first, backup], { registry: () => recoveryRegistry(ids), random: () => 0, failedAttemptBudgetMs: 250 });
  try {
    expectDeadline(await router.complete(request, AbortSignal.timeout(2000)).catch(e => e));
  } finally { await router.close(); }
});

it('returns at the recovery deadline while a failed retry is still being recorded', async () => {
  const ids = ['kilo', 'zro'];
  const first = failing('kilo', 0, failAfter(0)), backup = failing('zro', 0, failAfter(20));
  const router = new StickyRouter([first, backup], { registry: () => recoveryRegistry(ids), random: () => 0, failedAttemptBudgetMs: 250 });
  const record = router.recordFailure.bind(router);
  let written = false;
  vi.spyOn(router, 'recordFailure').mockImplementation(async (id, ...rest) => {
    // A slow routing-history write (another process holds the lock).
    if (id === 'zro') { await delay(800); written = true; }
    return record(id, ...rest);
  });
  try {
    const started = Date.now();
    expectDeadline(await router.complete(request, AbortSignal.timeout(2000)).catch(e => e));
    expect(Date.now() - started).toBeLessThan(600);
    expect(written).toBe(false);
    await vi.waitFor(() => expect(written).toBe(true), { timeout: 2000 });
  } finally { await router.close(); }
});

it('applies the remaining recovery deadline to the automatic unrouted fallback', async () => {
  const registry = { ...legacyKiloRegistry, retired: [], adapters: [legacyKiloRegistry.adapters.find(adapter => adapter.id === 'zro')!] };
  const routed = failing('zro', 0, failAfter(0));
  const unrouted = { ...source('codex'), complete: vi.fn(async (_input: ModelRequest, signal: AbortSignal) => {
    await Promise.race([delay(750), hang(signal)]);
    return { text: 'codex late' };
  }) };
  const pool = new Sources([routed, unrouted], { registry: () => registry, unrouted: new Set(['codex']), random: () => 0, failedAttemptBudgetMs: 250 });
  try {
    const started = Date.now();
    expectDeadline(await pool.complete(request, AbortSignal.timeout(2000)).catch(e => e));
    expect(Date.now() - started).toBeLessThan(600);
    expect(unrouted.complete).toHaveBeenCalledOnce();
  } finally { await pool.close(); }
});

const unroutedRegistry = { ...legacyKiloRegistry, retired: [], adapters: [legacyKiloRegistry.adapters.find(adapter => adapter.id === 'zro')!] };

// Runs routing work on a fake clock that advances only when timers are due, so the 250ms recovery
// deadline below measures logical time and machine load cannot move it.
const realSetImmediate = globalThis.setImmediate;
async function onFakeClock<T>(work: () => Promise<T>): Promise<{ result: T; elapsedMs: number }> {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  try {
    const started = Date.now();
    let settled = false;
    const running = work().finally(() => { settled = true; });
    // Routing yields real setImmediate turns between metadata reads; let them run before the clock moves.
    while (!settled) { await new Promise(resolve => realSetImmediate(resolve)); await vi.advanceTimersByTimeAsync(1); }
    return { result: await running, elapsedMs: Date.now() - started };
  } finally { vi.useRealTimers(); }
}
// Lets time pass without running timers, like a provider that blocks the event loop.
const blockFor = (ms: number) => vi.setSystemTime(Date.now() + ms);

// An in-memory routing history attached through Sources.setRoutingHistory. Each write for `id` waits
// until the test releases it, so a test can hold a health write past the recovery deadline.
function heldHistory(id: string) {
  let release!: () => void;
  const released = new Promise<void>(resolve => { release = resolve; });
  const writes = { performance: [] as boolean[], failures: 0, finished: 0 };
  const hold = async () => { await released; writes.finished++; };
  const history = {
    snapshot: async () => ({ performance: [], backoff: [] }),
    record: async (source: string, _profile: unknown, success: boolean) => {
      if (source === id) { writes.performance.push(success); if (!success) await hold(); }
      return [];
    },
    // Rejecting keeps Grunt's in-memory backoff, as when private storage is unavailable.
    failure: async (source: string) => {
      if (source === id) { writes.failures++; await hold(); }
      throw new Error('in-memory test history');
    },
    updateInputLimit: async () => {}, clear: async () => {}, recoverHolds: async () => {}, flush: async () => {}
  };
  return { history: history as unknown as RoutingHistory, writes, release };
}

it('applies the deadline again when the route that accepted fails, without waiting for its failure write', async () => {
  const primary: Source = { ...source('kilo'), complete: vi.fn(async () => {
    await delay(100);
    providerLiveness()?.accept();
    await delay(300);
    throw new SourceError('upstream', 'accepted route failed');
  }) };
  const backup: Source = source('zro');
  const store = heldHistory('kilo');
  const pool = new Sources([primary, backup], { registry: () => recoveryRegistry(['kilo', 'zro']), random: () => 0, failedAttemptBudgetMs: 250 });
  try {
    await pool.setRoutingHistory(store.history);
    await pool.available(backup);
    const { result, elapsedMs } = await onFakeClock(() => pool.complete(request, AbortSignal.timeout(3000)).catch(e => e));
    expectDeadline(result);
    expect(elapsedMs).toBeLessThan(700);
    expect(backup.complete).not.toHaveBeenCalled();
    // The reply did not wait for the failed attempt's health and failure writes, which land once released.
    expect(store.writes.finished).toBe(0);
    store.release();
    await vi.waitFor(() => expect(store.writes.failures).toBe(1));
  } finally { store.release(); await pool.close(); }
});

it('applies the deadline to the next unrouted provider after an accepted one fails', async () => {
  const routed = failing('zro', 0, failAfter(0));
  const accepting = { ...source('codex'), complete: vi.fn(async () => {
    await delay(50);
    providerLiveness()?.accept();
    await delay(350);
    throw new SourceError('upstream', 'accepted route failed');
  }) };
  const next = source('codex-next');
  const pool = new Sources([routed, accepting, next], { registry: () => unroutedRegistry, unrouted: new Set(['codex', 'codex-next']), random: () => 0, failedAttemptBudgetMs: 250 });
  try {
    expectDeadline((await onFakeClock(() => pool.complete(request, AbortSignal.timeout(2000)).catch(e => e))).result);
    expect(next.complete).not.toHaveBeenCalled();
  } finally { await pool.close(); }
});

it('never forwards unrouted stream text that arrives after the recovery deadline', async () => {
  const routed = failing('zro', 0, failAfter(0));
  const late = { ...source('codex'), complete: vi.fn(async () => {
    await delay(20);
    blockFor(400);
    emitStreamText('late chunk');
    return { text: 'late chunk' };
  }) };
  const pool = new Sources([routed, late], { registry: () => unroutedRegistry, unrouted: new Set(['codex']), random: () => 0, failedAttemptBudgetMs: 250 });
  const emitted: string[] = [];
  try {
    expectDeadline((await onFakeClock(() => pool.complete({ ...request, stream: true }, AbortSignal.timeout(2000), (_source, text) => { emitted.push(text); return true; }).catch(e => e))).result);
    expect(late.complete).toHaveBeenCalledOnce();
    expect(emitted).toEqual([]);
  } finally { await pool.close(); }
});

it('returns at the recovery deadline while unrouted native work cleans up, without allowing replay', async () => {
  const routed = failing('zro', 0, failAfter(0));
  let cleaned = false;
  let finishCleanup!: () => void;
  const cleanup = new Promise<void>(resolve => { finishCleanup = resolve; });
  const native = { ...source('codex'), complete: vi.fn((_input: ModelRequest, signal: AbortSignal, _output?: () => void, beforeNativeWork?: () => void) => {
    beforeNativeWork?.();
    return new Promise<never>((_resolve, reject) => signal.addEventListener('abort', () => {
      // Native cleanup outlasts the remaining budget; it ends only when the test releases it.
      void cleanup.then(() => { cleaned = true; reject(signal.reason); });
    }, { once: true }));
  }) };
  const pool = new Sources([routed, native], { registry: () => unroutedRegistry, unrouted: new Set(['codex']), random: () => 0, failedAttemptBudgetMs: 250 });
  try {
    const { result: error, elapsedMs } = await onFakeClock(() => pool.complete(request, AbortSignal.timeout(2000)).catch(e => e));
    expect(error).toMatchObject({ code: 'timeout', replay: 'unsafe', diagnostics: { failureReason: 'deadline' } });
    expect(elapsedMs).toBeLessThan(450);
    expect(cleaned).toBe(false);
    // The task stays reserved while the earlier native work cleans up.
    const blocked = await pool.complete(request, AbortSignal.timeout(2000)).catch(e => e);
    expect(blocked).toMatchObject({ code: 'upstream', diagnostics: { failureReason: 'task_cleanup' } });
    expect(retryDisposition(blocked, request)).toEqual({ retryable: false, reason: 'upstream' });
    expect(native.complete).toHaveBeenCalledOnce();
    finishCleanup();
    await vi.waitFor(() => expect(cleaned).toBe(true));
  } finally { finishCleanup(); await pool.close(); }
});

it('does not invoke a backup when a selection diagnostic used up the recovery deadline', async () => {
  let failed = false;
  const first = failing('kilo', 0, async () => { failed = true; throw new SourceError('upstream', 'route failed'); });
  const backup: Source = { ...source('zro'), acceptsRequest: () => failed };
  const router = new StickyRouter([first, backup], {
    registry: () => recoveryRegistry(['kilo', 'zro']),
    random: () => 0,
    failedAttemptBudgetMs: 250,
    // Recording the backup's selection takes past the deadline.
    observe: (id, reason) => { if (id === 'zro' && reason === 'fallback') blockFor(300); }
  });
  try {
    expectDeadline((await onFakeClock(() => router.complete(request, AbortSignal.timeout(2000)).catch(e => e))).result);
    expect(backup.complete).not.toHaveBeenCalled();
  } finally { await router.close(); }
});

it('ends acceptance before the health write when an accepted route fails after the deadline', async () => {
  const primary: Source = { ...source('kilo'), complete: vi.fn(async () => {
    await delay(50);
    providerLiveness()?.accept();
    await delay(300);
    throw new SourceError('upstream', 'accepted route failed');
  }) };
  const store = heldHistory('kilo');
  const pool = new Sources([primary], { registry: () => recoveryRegistry(['kilo']), random: () => 0, failedAttemptBudgetMs: 250 });
  try {
    await pool.setRoutingHistory(store.history);
    const { result, elapsedMs } = await onFakeClock(() => pool.complete(request, AbortSignal.timeout(3000)).catch(e => e));
    expectDeadline(result);
    expect(elapsedMs).toBeLessThan(700);
    // The failed attempt's health write is still held.
    expect(store.writes.performance).toContain(false);
    expect(store.writes.finished).toBe(0);
  } finally { store.release(); await pool.close(); }
});

it.each([
  { name: 'an empty reply', end: async (): Promise<{ text: string }> => ({ text: '' }), expected: { code: 'timeout', replay: 'safe', diagnostics: { failureReason: 'deadline' } } },
  { name: 'an unsafe-replay error', end: async (): Promise<{ text: string }> => {
    const failure = new SourceError('upstream', 'side effects started');
    failure.replay = 'unsafe';
    throw failure;
  }, expected: { code: 'upstream', replay: 'unsafe', message: 'side effects started' } }
])('ends unrouted acceptance after the deadline on $name and gives no later provider a turn', async ({ end, expected }) => {
  const routed = failing('zro', 0, failAfter(0));
  const accepting = { ...source('codex'), complete: vi.fn(async () => {
    await delay(50);
    providerLiveness()?.accept();
    await delay(350);
    return end();
  }) };
  const next = source('codex-next');
  const pool = new Sources([routed, accepting, next], { registry: () => unroutedRegistry, unrouted: new Set(['codex', 'codex-next']), random: () => 0, failedAttemptBudgetMs: 250 });
  try {
    expect((await onFakeClock(() => pool.complete(request, AbortSignal.timeout(2000)).catch(e => e))).result).toMatchObject(expected);
    expect(next.complete).not.toHaveBeenCalled();
  } finally { await pool.close(); }
});

it.each(['routed', 'unrouted'] as const)('keeps a %s provider\'s unsafe failure known before the deadline while its health write runs past it', async mode => {
  const unsafeFailure = () => {
    const failure = new SourceError('upstream', 'side effects started');
    failure.replay = 'unsafe';
    return failure;
  };
  const id = mode === 'routed' ? 'kilo' : 'codex';
  const accepting: Source = { ...source(id), complete: vi.fn(async () => {
    await delay(50);
    providerLiveness()?.accept();
    await delay(100);
    throw unsafeFailure();
  }) };
  const next = source('codex-next');
  const store = heldHistory(id);
  const pool = mode === 'routed'
    ? new Sources([accepting], { registry: () => recoveryRegistry(['kilo']), random: () => 0, failedAttemptBudgetMs: 250 })
    : new Sources([failing('zro', 0, failAfter(0)), accepting, next], { registry: () => unroutedRegistry, unrouted: new Set(['codex', 'codex-next']), random: () => 0, failedAttemptBudgetMs: 250 });
  try {
    await pool.setRoutingHistory(store.history);
    // The failure's health write is held past the 250ms deadline.
    const { result: error } = await onFakeClock(() => pool.complete(request, AbortSignal.timeout(3000)).catch(e => e));
    expect(error).toMatchObject({ code: 'upstream', replay: 'unsafe', message: 'side effects started' });
    expect(next.complete).not.toHaveBeenCalled();
    expect(store.writes.finished).toBe(0);
    // The known failure is still recorded once its write finishes. Only routed providers keep cooldowns in the router.
    store.release();
    await vi.waitFor(() => {
      expect(store.writes.performance).toContain(false);
      expect(store.writes.finished).toBeGreaterThan(0);
      expect(store.writes.failures).toBe(mode === 'routed' ? 1 : 0);
    });
  } finally { store.release(); await pool.close(); }
});

it('records a known failure once when its health write crosses the recovery deadline', async () => {
  const primary: Source = { ...source('kilo'), complete: vi.fn(async () => {
    await delay(150);
    const failure = new SourceError('upstream', 'side effects started');
    failure.replay = 'unsafe';
    throw failure;
  }) };
  const store = heldHistory('kilo');
  const pool = new Sources([primary], { registry: () => recoveryRegistry(['kilo']), random: () => 0, failedAttemptBudgetMs: 250 });
  try {
    await pool.setRoutingHistory(store.history);
    // The primary's failure write is held across the 250ms deadline.
    await onFakeClock(() => pool.complete(request, AbortSignal.timeout(3000)).catch(e => e));
    store.release();
    await vi.waitFor(() => expect(store.writes.failures).toBe(1));
    await pool.flushRoutingHistory();
    expect(store.writes.failures).toBe(1);
  } finally { store.release(); await pool.close(); }
});

it('tries a pending backup when the original cold-probe window ends, not a fresh window per retry', async () => {
  const ids = ['kilo', 'zro', 'tokenharbor'];
  const sources = [failing('kilo', 0, failAfter(200)), failing('zro', 0, failAfter(200))];
  const pending: Source = { ...source('tokenharbor'), available: vi.fn((signal?: AbortSignal) => hang(signal ?? new AbortController().signal)) };
  const router = new StickyRouter([...sources, pending], {
    registry: () => recoveryRegistry(ids),
    random: () => 0,
    failedAttemptBudgetMs: 5000,
    coldProbeBudgetMs: 400
  });
  try {
    const started = Date.now();
    let triedAt = 0;
    vi.mocked(pending.complete).mockImplementation(async () => { triedAt = Date.now(); return { text: 'backup done' }; });
    await expect(router.complete(request, AbortSignal.timeout(4000))).resolves.toEqual({ text: 'backup done' });
    // The window opened at the first draw ends near 400ms; a per-retry reset would wait until about 800ms.
    expect(triedAt - started).toBeLessThan(650);
  } finally { await router.close(); }
});

it('keeps a route whose admission check stalls eligible once the probe budget ends', async () => {
  const denied: Source = {
    id: 'opencode',
    supportsFunctionTools: true,
    available: vi.fn(() => new Promise<boolean>(resolve => setTimeout(() => resolve(false), 10))),
    complete: vi.fn(async () => ({ text: 'opencode done' }))
  };
  const hanging: Source = {
    id: 'kilo',
    supportsFunctionTools: true,
    available: vi.fn((signal?: AbortSignal) => new Promise<boolean>((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    })),
    complete: vi.fn(async () => ({ text: 'kilo done' }))
  };
  const router = new StickyRouter([denied, hanging], {
    registry: () => launchRegistry,
    coldProbeBudgetMs: 40
  });
  try {
    const started = Date.now();
    // A stalled check is metadata: after the budget the route is tried instead of failing the request.
    const result = await router.complete({ ...request, tools: piTools }, AbortSignal.timeout(2000));
    expect(Date.now() - started).toBeLessThan(1000);
    expect(result).toEqual({ text: 'kilo done' });
  } finally {
    await router.close();
  }

  // Once all probes actually settle negatively with none pending, the failure remains terminal.
  const allDenied = [
    { ...source('opencode'), supportsFunctionTools: true, available: vi.fn(async () => false) },
    { ...source('kilo'), supportsFunctionTools: true, available: vi.fn(async () => false) }
  ];
  const deadRouter = new StickyRouter(allDenied, {
    registry: () => launchRegistry,
    coldProbeBudgetMs: 40
  });
  try {
    const error = await deadRouter.complete({ ...request, tools: piTools }, AbortSignal.timeout(2000)).catch(e => e);
    expect(error).toBeInstanceOf(PoolExhaustedError);
    expect(error).toMatchObject({
      terminal: true,
      poolState: 'globally_exhausted'
    });
  } finally {
    await deadRouter.close();
  }
});

it('learns a route input ceiling after a context-length refusal and clears it on larger success', async () => {
  const primary = source('opencode'), backup = source('kilo');
  let limit = 20;
  vi.mocked(primary.complete).mockImplementation(async input => {
    if (estimatedInputTokens(input) <= limit) return { text: 'primary' };
    throw requestRefusal('too large', 'request_context');
  });
  const observe = vi.fn();
  const router = new StickyRouter([primary, backup], { registry: () => launchRegistry, random: () => 0, observe });
  const send = (sessionId: string, words: number, model = 'grunt') => router.complete({
    ...request, model, sessionId, messages: [{ role: 'user', content: 'alpha '.repeat(words) }]
  }, AbortSignal.timeout(2000));
  try {
    expect(await send('first', 20)).toEqual({ text: 'kilo done' });
    expect(primary.complete).toHaveBeenCalledOnce();
    expect(await send('second', 20)).toEqual({ text: 'kilo done' });
    expect(primary.complete).toHaveBeenCalledOnce();
    expect(observe).toHaveBeenCalledWith(primary.id, 'request_too_large', true);
    expect(router.cooldown(primary.id)).toBeUndefined();
    expect(await send('small', 5)).toEqual({ text: 'primary' });
    limit = 60;
    expect(await send('explicit', 25, primary.id)).toEqual({ text: 'primary' });
    expect(await send('recovered', 25)).toEqual({ text: 'primary' });
  } finally { await router.close(); }
});

it.each(['output cut', 'body size'] as const)('does not learn an input ceiling from a %s rejection and reports the actual cause', async mode => {
  // A reasoning model given a tiny max_tokens can spend it all before any text. A byte cap or
  // HTTP 413 rejects the serialized body. Neither says how many input tokens fit.
  const primary = source('opencode'), backup = source('kilo');
  let truncate = true;
  vi.mocked(primary.complete).mockImplementation(async () => {
    if (!truncate) return { text: 'primary' };
    if (mode === 'body size') throw requestRefusal('body too large', 'request_size');
    return { text: '', finishReason: 'length' };
  });
  const observe = vi.fn();
  const router = new StickyRouter([primary, backup], { registry: () => launchRegistry, random: () => 0, observe });
  const send = (sessionId: string, model = 'grunt') => router.complete({
    ...request, model, sessionId, maxTokens: 1, messages: [{ role: 'user', content: 'say hi' }]
  }, AbortSignal.timeout(2000));
  try {
    expect(await send('first')).toEqual({ text: 'kilo done' });
    expect(observe.mock.calls.some(([id, reason]) => id === primary.id && reason === 'request_too_large')).toBe(mode === 'body size');
    expect(router.cooldown(primary.id)).toBeUndefined();
    truncate = false;
    expect(await send('second')).toEqual({ text: 'primary' });
    expect(primary.complete).toHaveBeenCalledTimes(2);
  } finally { await router.close(); }
});

it('skips routes whose maxInputTokens or maxRequestBytes cannot fit the prompt pre-flight while routing large prompts known to fit', async () => {
  // A route with a published context window and a reserved output budget.
  const catalogLimited: Source = { ...source('runcrate'), supportsFunctionTools: true, maxInputTokens: 28672 };
  const full: Source = { ...source('beatapi'), supportsFunctionTools: true };
  const skippedEvents: { source: string; reason: string }[] = [];
  const poolRegistry = {
    ...legacyKiloRegistry,
    adapters: ['runcrate', 'beatapi'].map(id => ({ ...legacyKiloRegistry.adapters.find(adapter => adapter.id === id)! }))
  };
  const router = new StickyRouter([catalogLimited, full], {
    registry: () => poolRegistry,
    random: () => 0,
    observe: (id, reason, skipped) => { if (skipped) skippedEvents.push({ source: id, reason }); }
  });
  try {
    const oversized: ModelRequest = { ...request, messages: [{ role: 'user', content: 'const route = routes.find(route => route.active);\n'.repeat(2200) }], tools: piTools };
    await expect(router.complete(oversized, AbortSignal.timeout(1000))).resolves.toEqual({ text: 'beatapi done' });
    expect(full.complete).toHaveBeenCalledOnce();
    expect(catalogLimited.complete).not.toHaveBeenCalled();
    expect(skippedEvents).toContainEqual({ source: catalogLimited.id, reason: 'request_too_large' });
    expect(router.cooldown(catalogLimited.id)).toBeUndefined();

    const largeWordsThatFit: ModelRequest = { ...request, messages: [{ role: 'user', content: 'alpha '.repeat(13000) }], tools: piTools };
    await expect(router.complete(largeWordsThatFit, AbortSignal.timeout(1000))).resolves.toEqual({ text: 'runcrate done' });
    // Explicit routing never falsely rejects locally on the heuristic token estimate.
    await expect(router.complete({ ...oversized, model: catalogLimited.id }, AbortSignal.timeout(1000))).resolves.toEqual({ text: 'runcrate done' });
    expect(catalogLimited.complete).toHaveBeenCalledTimes(2);
  } finally {
    await router.close();
  }

  // Hard wire-body byte caps (maxRequestBytes) still reject locally on both automatic and explicit requests.
  const byteCapped: Source = { ...source('runcrate'), supportsFunctionTools: true, maxRequestBytes: 200 };
  const onlyByteCapped = new StickyRouter([byteCapped], { registry: () => poolRegistry, random: () => 0 });
  try {
    const overBytes: ModelRequest = { ...request, messages: [{ role: 'user', content: 'b'.repeat(500) }] };
    await expect(onlyByteCapped.complete({ ...overBytes, model: byteCapped.id }, AbortSignal.timeout(1000))).rejects.toBeInstanceOf(RequestError);
    await expect(onlyByteCapped.complete(overBytes, AbortSignal.timeout(1000))).rejects.toBeInstanceOf(RequestError);
    expect(byteCapped.complete).not.toHaveBeenCalled();
  } finally {
    await onlyByteCapped.close();
  }
});

it('fails over when a tool-capable route reports invalid tool calls and records only a tool-scoped cooldown', async () => {
  const now = 1000;
  const refusingRoute: Source = {
    id: 'kilo',
    supportsFunctionTools: true,
    available: vi.fn(async () => true),
    complete: vi.fn(async input => {
      if (input.tools.length) throw new SourceError('upstream', 'Kilo returned invalid tool calls', undefined, undefined, { httpStatus: 200, failureReason: 'response_tools' });
      return { text: 'kilo text ok' };
    })
  };
  const healthyRoute: Source = {
    id: 'numes',
    supportsFunctionTools: true,
    available: vi.fn(async () => true),
    complete: vi.fn(async input => input.tools.length > 0 ? {
      text: '',
      calls: [{ id: 'call_read', type: 'function', function: { name: 'read', arguments: '{"path":"src/app.ts"}' } }]
    } : { text: 'numes text ok' })
  };
  const routeRegistry = admitListed({
    ...legacyKiloRegistry,
    adapters: ['kilo', 'numes'].map(id => ({ ...legacyKiloRegistry.adapters.find(adapter => adapter.id === id)! }))
  });
  const sources = new Sources([refusingRoute, healthyRoute], {
    registry: () => routeRegistry,
    random: () => 0,
    now: () => now
  });
  const app = createLocalApp(sources);
  try {
    const response = await app.request('http://localhost:8788/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'grunt',
        stream: false,
        messages: [{ role: 'user', content: 'Implement and verify Milestone 2' }],
        tools: [{ type: 'function', function: { name: 'read', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } }]
      })
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('x-grunt-source')).toBe('numes');
    const body = await response.json() as { choices: { message: { content: string | null; tool_calls?: { function: { name: string; arguments: string } }[] } }[] };
    expect(body.choices[0]?.message.tool_calls).toHaveLength(1);
    expect(body.choices[0]?.message.tool_calls?.[0]?.function).toEqual({ name: 'read', arguments: '{"path":"src/app.ts"}' });
    expect(refusingRoute.complete).toHaveBeenCalledOnce();
    expect(healthyRoute.complete).toHaveBeenCalledOnce();

    // The refusal recorded a brief tool-scoped cooldown (30s) rather than a general outage:
    // a subsequent tool request skips kilo, while a text-only request still draws it.
    expect(sources.status().sources.find(row => row.id === 'kilo')).toMatchObject({ state: 'error', retryAt: now + 30 * 1000, toolRoutable: false });
    expect(sources.dispatchEligible('kilo', { ...request, tools: piTools })).toBe(false);
    expect(sources.dispatchEligible('kilo', request)).toBe(true);
    const nextTool = await sources.complete({ ...request, messages: [{ role: 'user', content: 'Another tool task' }], tools: piTools }, AbortSignal.timeout(1000));
    expect(nextTool.calls?.[0]?.function.name).toBe('read');
    expect(refusingRoute.complete).toHaveBeenCalledOnce();
    expect(healthyRoute.complete).toHaveBeenCalledTimes(2);

    const textTurn = await sources.complete({ ...request, messages: [{ role: 'user', content: 'Plain text question' }], tools: [] }, AbortSignal.timeout(1000));
    expect(textTurn).toEqual({ text: 'kilo text ok' });
    expect(refusingRoute.complete).toHaveBeenCalledTimes(2);
  } finally {
    await sources.close();
  }
});

it('carries preflight maxRequestBytes size-rejected route IDs on PoolExhaustedError when tool schemas exceed the byte cap', async () => {
  const byteCapped: Source = { ...source('kilo'), supportsFunctionTools: true, maxInputTokens: 128000, maxRequestBytes: 1024 };
  const cooling: Source = { ...source('zro'), supportsFunctionTools: true, maxInputTokens: 128000, maxRequestBytes: 1_048_576 };
  vi.mocked(cooling.complete).mockRejectedValue(new SourceError('quota', 'zro quota exhausted', 60));
  const router = new StickyRouter([byteCapped, cooling], {
    registry: () => ({
      ...legacyKiloRegistry,
      adapters: ['kilo', 'zro'].map(id => legacyKiloRegistry.adapters.find(adapter => adapter.id === id)!)
    }),
    random: () => 0
  });
  const bigTool = {
    type: 'function' as const,
    function: {
      name: 'inspect_workspace_state',
      description: 'Inspect project files. ' + 'schema detail '.repeat(85),
      parameters: { type: 'object', properties: { path: { type: 'string', description: 'Relative workspace path' } }, required: ['path'] }
    }
  };
  try {
    const err = await router.complete(
      { ...request, messages: [{ role: 'user', content: 'hi' }], tools: [bigTool] },
      AbortSignal.timeout(1000)
    ).catch(e => e);
    expect(err).toBeInstanceOf(PoolExhaustedError);
    expect((err as PoolExhaustedError).requestRefusedRoutes).toEqual(['kilo']);
    expect(byteCapped.complete).not.toHaveBeenCalled();
  } finally {
    await router.close();
  }
});

it('gates vanilla automatic routing to admitted models while explicit named requests still reach trial routes', async () => {
  const admitted = { ...source('zro'), supportsFunctionTools: true };
  const trial = { ...source('kilo'), supportsFunctionTools: true };
  const registry = {
    ...legacyKiloRegistry,
    adapters: [
      legacyKiloRegistry.adapters.find(adapter => adapter.id === 'zro')!,
      { ...legacyKiloRegistry.adapters.find(adapter => adapter.id === 'kilo')!, model: 'kilo-fixture-unscored:free' }
    ]
  };
  const pool = new Sources([admitted, trial], { registry: () => registry, random: () => 0.99 });
  try {
    // Vanilla automatic routing skips trial-only kilo even on high RNG draws.
    for (let i = 0; i < 10; i++) {
      const reply = await pool.complete({ ...request, sessionId: `vanilla-${i}`, tools: piTools }, AbortSignal.timeout(2000));
      expect(reply.text).toBe('zro done');
    }
    expect(trial.complete).not.toHaveBeenCalled();
    expect(pool.status().sources.find(row => row.id === 'kilo')?.admission).toMatchObject({
      score: 0,
      reason: expect.stringContaining('skipped in automatic routing')
    });
    // Explicit named request still reaches unscored kilo unaffected by the automatic gate.
    const named = await pool.complete({ ...request, model: 'kilo' }, AbortSignal.timeout(2000));
    expect(named.text).toBe('kilo done');
    expect(trial.complete).toHaveBeenCalledOnce();
  } finally { await pool.close(); }
});

it('gives positively scored routes equal Thompson footing even when decoded from legacy-weighted feeds', async () => {
  let clock = 100_000;
  const timed = (id: string): Source => ({
    id,
    supportsFunctionTools: true,
    available: vi.fn(async () => true),
    complete: vi.fn(async () => { clock += 4000; return { text: `${id} done`, outputTokens: 60 }; })
  });
  const established = timed('tokenharbor');
  const other = timed('kenari');
  const registry = validateRegistry({
    ...legacyKiloRegistry,
    retired: (legacyKiloRegistry.retired ?? []).filter(id => id !== 'kenari'),
    adapters: [
      { ...legacyKiloRegistry.adapters.find(adapter => adapter.id === 'tokenharbor')!, weight: 0.99 },
      { ...historicalAdapter('kenari'), model: 'deepseek-v4.1-flash', weight: 0.01 }
    ]
  });
  for (const adapter of registry.adapters) expect(adapter).not.toHaveProperty('weight');
  const draws = [0.15, 0.85, 0.25, 0.75, 0.35, 0.65, 0.45, 0.55, 0.2, 0.8, 0.3, 0.7, 0.4, 0.6, 0.1, 0.9, 0.25, 0.75, 0.35, 0.65];
  let index = 0;
  const pool = new Sources([established, other], {
    registry: () => registry,
    now: () => clock,
    random: () => draws[index++ % draws.length]!
  });
  try {
    const counts = { tokenharbor: 0, kenari: 0 };
    for (let i = 0; i < draws.length; i++) {
      const reply = await pool.complete({ ...request, sessionId: `draw-${i}`, tools: piTools }, AbortSignal.timeout(2000));
      if (reply.text.startsWith('tokenharbor')) counts.tokenharbor++;
      else counts.kenari++;
    }
    expect(counts.kenari).toBeGreaterThanOrEqual(7);
    expect(counts.tokenharbor).toBeGreaterThanOrEqual(7);
    expect(pool.status().sources.find(row => row.id === 'kenari')?.admission).toMatchObject({
      score: 100
    });
  } finally { await pool.close(); }
});

it('keeps a proven working route preferred over a zero-success failing route after a 2-hour idle gap', async () => {
  let clock = 100_000;
  let brokenShouldFail = true;
  const proven: Source = {
    id: 'tokenharbor',
    supportsFunctionTools: true,
    available: vi.fn(async () => true),
    complete: vi.fn(async () => { clock += 2000; return { text: 'tokenharbor ok', outputTokens: 60 }; })
  };
  const broken: Source = {
    id: 'runcrate',
    supportsFunctionTools: true,
    available: vi.fn(async () => true),
    complete: vi.fn(async () => {
      if (brokenShouldFail) throw new SourceError('upstream', '502 bad gateway');
      clock += 2000;
      return { text: 'runcrate ok', outputTokens: 60 };
    })
  };
  const registry = admitListed({
    ...legacyKiloRegistry,
    adapters: ['tokenharbor', 'runcrate'].map(id => ({ ...legacyKiloRegistry.adapters.find(adapter => adapter.id === id)! }))
  });
  let nextDraw = 0;
  const pool = new Sources([proven, broken], {
    registry: () => registry,
    now: () => clock,
    random: () => nextDraw
  });
  try {
    // Seed 4 successes on tokenharbor and 2 upstream failures on runcrate.
    for (let i = 0; i < 4; i++) {
      nextDraw = 0;
      await pool.complete({ ...request, sessionId: `warm-${i}`, tools: piTools }, AbortSignal.timeout(2000));
    }
    for (let i = 0; i < 2; i++) {
      await expect(pool.complete({ ...request, model: 'runcrate', sessionId: `fail-${i}`, tools: piTools }, AbortSignal.timeout(2000))).rejects.toThrow();
      clock += 20 * 60_000; // let cooldown expire
    }
    // 2-hour idle gap between coding sessions; runcrate is no longer cooled down or failing on call.
    clock += 2 * 60 * 60_000;
    brokenShouldFail = false;
    const counts = { tokenharbor: 0, runcrate: 0 };
    for (let i = 0; i < 20; i++) {
      nextDraw = (i + 0.5) / 20;
      const reply = await pool.complete({ ...request, sessionId: `post-gap-${i}`, tools: piTools }, AbortSignal.timeout(2000));
      if (reply.text.startsWith('tokenharbor')) counts.tokenharbor++;
      else counts.runcrate++;
    }
    expect(counts.tokenharbor).toBeGreaterThanOrEqual(15);
  } finally { await pool.close(); }
});

it('selects the highest positive-score model dynamically inside OpenCode while keeping unscored models explicit-only', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-opencode-routing-'));
  const adapter = resolveRegistryMigrations(legacyKiloRegistry).adapters.find(entry => entry.id === 'opencode');
  if (!isDeclarativeAppAdapter(adapter)) throw new Error('Missing OpenCode app migration');
  const registry = () => ({ ...legacyKiloRegistry, adapters: [adapter] });
  const catalog = {
    opencode: {
      id: 'opencode',
      models: {
        'deepseek-v4.1-flash-free': { id: 'deepseek-v4.1-flash-free', cost: { input: 0, output: 0 }, limit: { context: 1048576, output: 32768 } },
        'big-pickle': { id: 'big-pickle', cost: { input: 0, output: 0 }, limit: { context: 200000, output: 32768 } }
      }
    }
  };
  const served: string[] = [];
  vi.stubEnv('OPENCODE_AUTH_CONTENT', '{}');
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(catalog)));
  await sandbox.writeAppState(adapter.id, {
    version: 1, binaryRelPath: 'opencode', installedAt: '2026-12-06T00:00:00Z',
    installerFingerprint: sandbox.installerFingerprint(adapter.declarativeApp.installer)
  }, directory);
  vi.spyOn(sandbox, 'resolveInstalledBinary').mockResolvedValue('/app/pkg/opencode');
  vi.spyOn(sandbox, 'requireSandboxBackend').mockResolvedValue({ kind: 'bwrap', binary: 'bwrap' });
  vi.spyOn(sandbox, 'spawnSandboxed').mockResolvedValue({} as Awaited<ReturnType<typeof sandbox.spawnSandboxed>>);
  vi.spyOn(acp, 'openAcpClient').mockImplementation(async (_program, _args, options) => {
    await writeFile(join(options.cwd, '.grunt-opencode-ready'), '');
    return {
      notifications: [{ params: { sessionId: 'oc-session', update: {
        sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK' }
      } } }],
      async request(method, params) {
        if (method === 'session/new') return { sessionId: 'oc-session' };
        if (method === 'session/set_config_option') served.push(String(params.value));
        if (method === 'session/prompt') return { stopReason: 'end_turn' };
        return {};
      },
      async close() {}
    };
  });
  const pool = new Sources([openCodeApp(directory, undefined, registry)], { registry });
  try {
    await pool.complete({ ...request, sessionId: 'oc-v-1' }, AbortSignal.timeout(2000));
    await pool.complete({ ...request, sessionId: 'oc-v-2' }, AbortSignal.timeout(2000));
    expect(served).toEqual([
      'opencode/deepseek-v4.1-flash-free', 'opencode/deepseek-v4.1-flash-free'
    ]);
    expect(pool.status().sources.find(row => row.id === 'opencode')?.admission?.score).toBeGreaterThan(0);
  } finally {
    await pool.close();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await rm(directory, { recursive: true, force: true });
  }
});

it('combines Option A failure cooldowns with Thompson sampling once cooldowns expire', async () => {
  let clock = 100_000, drawIndex = 0;
  const flaky = { ...source('zro'), supportsFunctionTools: true };
  const steady = { ...source('runcrate'), supportsFunctionTools: true };
  const registry = {
    ...legacyKiloRegistry,
    adapters: ['zro', 'runcrate'].map(id => legacyKiloRegistry.adapters.find(adapter => adapter.id === id)!)
  };
  const pool = new Sources([flaky, steady], {
    registry: () => registry,
    now: () => clock,
    random: () => ((drawIndex++ % 20) + 0.5) / 20
  });
  try {
    // 503 with explicit 60s hint benches flaky during cooldown and records Thompson loss.
    vi.mocked(flaky.complete).mockRejectedValueOnce(new SourceError('upstream', 'busy', 60, undefined, { httpStatus: 503 }));
    const first = await pool.complete({ ...request, sessionId: 'opt-a-1', tools: piTools }, AbortSignal.timeout(2000));
    expect(first.text).toBe('runcrate done');
    // During the 60s bench, flaky is skipped completely.
    for (let i = 0; i < 4; i++) {
      const reply = await pool.complete({ ...request, sessionId: `opt-a-cool-${i}`, tools: piTools }, AbortSignal.timeout(2000));
      expect(reply.text).toBe('runcrate done');
    }
    expect(flaky.complete).toHaveBeenCalledTimes(1);
    // After cooldown expires, flaky re-enters the Thompson draw, with steady favored by its wins vs flaky's loss.
    clock += 61_000;
    const picks = { zro: 0, runcrate: 0 };
    for (let i = 0; i < 20; i++) {
      const reply = await pool.complete({ ...request, sessionId: `opt-a-post-${i}`, tools: piTools }, AbortSignal.timeout(2000));
      if (reply.text.startsWith('zro')) picks.zro++;
      else picks.runcrate++;
    }
    expect(picks.runcrate).toBeGreaterThan(picks.zro);
    expect(picks.zro).toBeGreaterThan(0);
  } finally { await pool.close(); }
});
it('resets the sign-in streak when the failure changes, so mixed or interrupted sign-in failures never bar a route', async () => {
  const { a, sources } = routed();
  const failures = ['logged_out', 'logged_out', 'logged_out', 'upstream', 'logged_out', 'not_installed', 'logged_out', 'logged_out', 'not_installed', 'logged_out', 'logged_out'] as const;
  for (const [i, code] of failures.entries()) {
    vi.mocked(a.complete).mockRejectedValueOnce(new SourceError(code, 'synthetic', undefined, undefined, code === 'upstream' ? { httpStatus: 500 } : undefined));
    // Named requests reach the route whatever its bench, so every failure is counted.
    await sources.complete({ ...request, model: 'opencode', userMessages: [`mixed ${i}`] }, AbortSignal.timeout(1000)).catch(() => {});
  }
  expect(a.complete).toHaveBeenCalledTimes(failures.length);
  // A bar shows as a cooldown with no end; the upstream failure's short bench has one.
  expect(sources.observationRoutes().find(row => row.id === 'opencode')?.cooldown?.until).not.toBeNull();
});
it('ends a sign-in streak when the provider refuses the account between otherwise identical sign-in failures', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-signin-refusal-'));
  try {
    const a = source('opencode'), b = source('kilo');
    const sources = new Sources([new RefusalSource(a, directory), b], { registry: () => launchRegistry, random: () => 0 });
    const failures = ['logged_out', 'logged_out', 'logged_out', 'logged_out', 'refused', 'logged_out', 'logged_out', 'logged_out', 'logged_out'] as const;
    for (const [i, code] of failures.entries()) {
      vi.mocked(a.complete).mockRejectedValueOnce(new SourceError(code, 'synthetic', undefined, undefined, code === 'refused' ? { httpStatus: 403 } : undefined));
      await sources.complete({ ...request, model: 'opencode', userMessages: [`streak ${i}`] }, AbortSignal.timeout(1000)).catch(() => {});
    }
    expect(a.complete).toHaveBeenCalledTimes(failures.length);
    // A bar shows as a cooldown with no end.
    expect(sources.observationRoutes().find(row => row.id === 'opencode')?.cooldown?.until).not.toBeNull();
    await sources.close();
  } finally { await rm(directory, { recursive: true, force: true }); }
});

it('rereads a below-floor catalog once its reading is stale and admits the route only if the new limit qualifies', async () => {
  forgetServedContexts();
  let limit = 64000;
  const start = Date.now();
  let clock = start;
  vi.spyOn(Date, 'now').mockImplementation(() => clock);
  const model = 'deepseek/deepseek-v4.1-flash-free';
  const zro = { ...legacyKiloRegistry.adapters.find(entry => entry.id === 'zro')!, model, models: [model] };
  const registry = { ...legacyKiloRegistry, adapters: [zro] };
  const catalogRoute: Source = {
    id: 'zro',
    inferenceOnly: true,
    available: async () => true,
    complete: vi.fn(async () => {
      noteServedContext('zro', model, limit);
      if (limit < 128000) throw new SourceError('refused', 'no model passed the gate', undefined, undefined, { failureReason: 'request_model' });
      observeAttemptDispatch({ model });
      return { text: 'zro', servedModel: model };
    })
  };
  const router = new StickyRouter([catalogRoute], { registry: () => registry, random: () => 0.5, now: () => clock });
  try {
    await expect(router.complete(request, AbortSignal.timeout(20_000))).rejects.toThrow();
    expect(vi.mocked(catalogRoute.complete)).toHaveBeenCalledTimes(1);
    // Still below the floor after the reading goes stale: the reread refuses again without inference.
    clock = start + SERVED_CONTEXT_TTL_MS + 61_000;
    await expect(router.complete({ ...request, sessionId: 'again' }, AbortSignal.timeout(20_000))).rejects.toThrow();
    expect(vi.mocked(catalogRoute.complete)).toHaveBeenCalledTimes(2);
    // The provider raises its limit; once the reading is stale the route is read again and serves.
    limit = 200000;
    clock += SERVED_CONTEXT_TTL_MS + 61_000;
    await expect(router.complete({ ...request, sessionId: 'raised' }, AbortSignal.timeout(20_000))).resolves.toEqual({ text: 'zro', servedModel: model });
    expect(router.routeAdmission('zro')?.score).toBeGreaterThan(0);
  } finally {
    forgetServedContexts();
    await router.close();
  }
});

it('clears a bad-tool-reply hold over HTTP once a newer text request succeeds on that route', async () => {
  let clock = 50_000;
  const zro: Source = {
    id: 'zro',
    supportsFunctionTools: true,
    inferenceOnly: true,
    available: vi.fn(async () => true),
    complete: vi.fn(async req => {
      clock += 100;
      return req.tools.length
        ? { text: '', calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{}' } }] }
        : { text: 'zro text' };
    })
  };
  const runcrate: Source = {
    id: 'runcrate',
    supportsFunctionTools: true,
    inferenceOnly: true,
    available: vi.fn(async () => true),
    complete: vi.fn(async req => {
      clock += 100;
      return req.tools.length
        ? { text: '', calls: [{ id: 'c2', type: 'function', function: { name: 'read', arguments: '{}' } }] }
        : { text: 'runcrate text' };
    })
  };
  const registry = {
    ...legacyKiloRegistry,
    adapters: ['zro', 'runcrate'].map(id => legacyKiloRegistry.adapters.find(adapter => adapter.id === id)!)
  };
  // Favor zro via deterministic draw once not held.
  const pool = new Sources([zro, runcrate], { registry: () => registry, now: () => clock, random: () => 0.01 });
  const app = createLocalApp(pool);
  const post = (body: Record<string, unknown>) => app.request('http://127.0.0.1:8788/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
  try {
    // 1) Zro fails a named tool call with response_tools (30s bad-tool-reply hold).
    vi.mocked(zro.complete).mockRejectedValueOnce(new SourceError('upstream', 'bad tool call', undefined, undefined, { httpStatus: 200, failureReason: 'response_tools' }));
    const failed = await post({
      model: 'zro',
      messages: [{ role: 'user', content: 'run read' }],
      tools: piTools
    });
    expect(failed.status).toBe(503);

    // 2) While held, an automatic tool call skips zro and routes to runcrate.
    const heldAuto = await post({
      model: 'grunt',
      messages: [{ role: 'user', content: 'run read' }],
      tools: piTools
    });
    expect(heldAuto.status).toBe(200);
    expect(heldAuto.headers.get('X-Grunt-Source')).toBe('runcrate');

    // 3) Zro answers a newer text request, clearing the bad-tool-reply hold.
    clock += 1000;
    const textReply = await post({
      model: 'zro',
      messages: [{ role: 'user', content: 'say hi' }]
    });
    expect(textReply.status).toBe(200);
    expect(textReply.headers.get('X-Grunt-Source')).toBe('zro');
    expect(pool.status().sources.find(row => row.id === 'zro')).toMatchObject({ toolRoutable: true });
    expect(pool.status().sources.find(row => row.id === 'zro')).not.toHaveProperty('toolRetryAt');

    // 4) Next automatic tool request can route to zro again (before 30s has elapsed).
    clock += 1000;
    const recoveredAuto = await post({
      model: 'grunt',
      messages: [{ role: 'user', content: 'run read again' }],
      tools: piTools
    });
    expect(recoveredAuto.status).toBe(200);
    expect(recoveredAuto.headers.get('X-Grunt-Source')).toBe('zro');
  } finally { await pool.close(); }
});

it('selects among eligible idle fallback backups with Thompson posterior rather than source order after a pre-acceptance timeout', async () => {
  const clock = 100_000;
  let releasePrimary!: () => void;
  const primaryStalled = new Promise<void>(resolve => { releasePrimary = resolve; });
  const primary: Source = {
    id: 'zro',
    inferenceOnly: true,
    available: async () => true,
    complete: vi.fn(async (_req, signal) => {
      await new Promise<void>(resolve => {
        signal.addEventListener('abort', () => resolve(), { once: true });
        void primaryStalled.then(resolve);
      });
      signal.throwIfAborted();
      return { text: 'zro' };
    })
  };
  const weakFirst: Source = {
    id: 'runcrate',
    inferenceOnly: true,
    available: async () => true,
    complete: vi.fn(async () => ({ text: 'runcrate' }))
  };
  const strongSecond: Source = {
    id: 'livekit',
    inferenceOnly: true,
    available: async () => true,
    complete: vi.fn(async () => ({ text: 'livekit' }))
  };
  const registry = {
    ...legacyKiloRegistry,
    adapters: ['zro', 'runcrate', 'livekit'].map(id => legacyKiloRegistry.adapters.find(adapter => adapter.id === id)!)
  };
  // Seed strong posterior for livekit (second backup in source order) and weak posterior for runcrate (first backup in source order).
  const pool = new Sources([primary, weakFirst, strongSecond], {
    registry: () => registry,
    now: () => clock,
    attemptAcceptanceMs: 15,
    random: () => 0.5,
    fleetPrior: id => id === 'zro'
      ? { alpha: 50, beta: 1, toolAlpha: 50, toolBeta: 1, distinctInstalls: 10, ttftP50Ms: 100, tpsP50: 100 }
      : id === 'runcrate'
        ? { alpha: 1, beta: 50, toolAlpha: 1, toolBeta: 50, distinctInstalls: 10, ttftP50Ms: 5000, tpsP50: 5 }
        : { alpha: 40, beta: 1, toolAlpha: 40, toolBeta: 1, distinctInstalls: 10, ttftP50Ms: 200, tpsP50: 80 }
  });
  try {
    // Prime availability cache for all three routes so backups are eligible idle candidates.
    await Promise.all([pool.available(primary), pool.available(weakFirst), pool.available(strongSecond)]);
    const reply = await pool.complete({ ...request, sessionId: 'fallback-thompson' }, AbortSignal.timeout(5000));
    expect(reply.text).toBe('livekit');
    expect(primary.complete).toHaveBeenCalledOnce();
    expect(strongSecond.complete).toHaveBeenCalledOnce();
    expect(weakFirst.complete).not.toHaveBeenCalled();
  } finally {
    releasePrimary();
    await pool.close();
  }
});

it('unpins session stickiness and rotates away after a length-truncated reply, falling back only when no other route is eligible (R1)', async () => {
  let now = 10_000;
  const a = source('opencode'), b = source('kilo');
  vi.mocked(a.complete).mockResolvedValueOnce({ text: 'partial', finishReason: 'length' });
  vi.mocked(b.complete)
    .mockResolvedValueOnce({ text: 'kilo clean', finishReason: 'stop' })
    .mockResolvedValueOnce({ text: 'kilo sticky', finishReason: 'stop' })
    .mockResolvedValueOnce({ text: 'kilo truncated', finishReason: 'length' })
    .mockResolvedValueOnce({ text: 'kilo sole fallback', finishReason: 'stop' });
  const observation = new SourceStatus([a.id, b.id], () => now);
  let activeRegistry = launchRegistry;
  const router = new StickyRouter([a, b], { registry: () => activeRegistry, random: () => 0, now: () => now, observation });
  const healthySpy = vi.spyOn(router, 'healthy');
  try {
    const turn1 = await router.complete({ ...request, sessionId: 'compaction-session' }, AbortSignal.timeout(1000));
    expect(turn1).toEqual({ text: 'partial', finishReason: 'length' });
    expect(observation.localEvidence(a.id).wins).toBe(0);
    expect(healthySpy).not.toHaveBeenCalled();

    // Turn 2 on the same session rotates to b even though random() === 0 would pick a.
    now += 1000;
    const turn2 = await router.complete({ ...request, sessionId: 'compaction-session' }, AbortSignal.timeout(1000));
    expect(turn2).toEqual({ text: 'kilo clean', finishReason: 'stop' });
    expect(healthySpy).toHaveBeenCalledExactlyOnceWith(b.id);
    expect(observation.localEvidence(b.id).wins).toBeGreaterThan(0);

    // Turn 3 stays sticky-pinned to b after its clean completion.
    now += 1000;
    const turn3 = await router.complete({ ...request, sessionId: 'compaction-session' }, AbortSignal.timeout(1000));
    expect(turn3).toEqual({ text: 'kilo sticky', finishReason: 'stop' });
    expect(a.complete).toHaveBeenCalledOnce();
    expect(b.complete).toHaveBeenCalledTimes(2);

    // When b truncates and is the only eligible route left, the next turn falls back to b instead of throwing PoolExhausted.
    activeRegistry = { ...launchRegistry, adapters: [launchRegistry.adapters[1]!] };
    now += 1000;
    const turn4 = await router.complete({ ...request, sessionId: 'compaction-session' }, AbortSignal.timeout(1000));
    expect(turn4).toEqual({ text: 'kilo truncated', finishReason: 'length' });
    now += 1000;
    const turn5 = await router.complete({ ...request, sessionId: 'compaction-session' }, AbortSignal.timeout(1000));
    expect(turn5).toEqual({ text: 'kilo sole fallback', finishReason: 'stop' });
    expect(b.complete).toHaveBeenCalledTimes(4);
  } finally { await router.close(); }
});

it('keeps explicitly named routes reachable after returning a length-truncated reply', async () => {
  const a = source('opencode'), b = source('kilo');
  vi.mocked(a.complete)
    .mockResolvedValueOnce({ text: 'partial explicit', finishReason: 'length' })
    .mockResolvedValueOnce({ text: 'second explicit', finishReason: 'stop' });
  const router = new StickyRouter([a, b], { registry: () => launchRegistry, random: () => 0 });
  const healthySpy = vi.spyOn(router, 'healthy');
  try {
    expect(await router.complete({ ...request, model: 'opencode', sessionId: 'explicit-trunc' }, AbortSignal.timeout(1000)))
      .toEqual({ text: 'partial explicit', finishReason: 'length' });
    expect(healthySpy).not.toHaveBeenCalled();
    expect(await router.complete({ ...request, model: 'opencode', sessionId: 'explicit-trunc' }, AbortSignal.timeout(1000)))
      .toEqual({ text: 'second explicit', finishReason: 'stop' });
    expect(healthySpy).toHaveBeenCalledExactlyOnceWith('opencode');
    expect(b.complete).not.toHaveBeenCalled();
  } finally { await router.close(); }
});

it('does not promote a trial-gated route out of its refusal hold on a length-truncated reply', async () => {
  let now = 10_000;
  const trialRoute = source('opencode');
  vi.mocked(trialRoute.complete)
    .mockResolvedValueOnce({ text: 'partial trial', finishReason: 'length' })
    .mockResolvedValueOnce({ text: 'clean trial', finishReason: 'stop' });
  const singleRegistry = { ...launchRegistry, adapters: [launchRegistry.adapters[0]!] };
  const observation = new SourceStatus([trialRoute.id], () => now);
  await observation.failureBackoff(trialRoute.id, new SourceError('refused', 'trial hold'), 10, false);
  now += 11_000;
  const router = new StickyRouter([trialRoute], { registry: () => singleRegistry, random: () => 0, now: () => now, observation });
  const healthySpy = vi.spyOn(router, 'healthy');
  try {
    expect(await router.complete({ ...request, sessionId: 'trial-trunc' }, AbortSignal.timeout(1000)))
      .toEqual({ text: 'partial trial', finishReason: 'length' });
    expect(healthySpy).not.toHaveBeenCalled();
    expect(observation.routingBackoff(trialRoute.id)).toBeDefined();

    now += 1000;
    expect(await router.complete({ ...request, sessionId: 'trial-trunc' }, AbortSignal.timeout(1000)))
      .toEqual({ text: 'clean trial', finishReason: 'stop' });
    expect(healthySpy).toHaveBeenCalledExactlyOnceWith(trialRoute.id);
    expect(observation.routingBackoff(trialRoute.id)).toBeUndefined();
  } finally { await router.close(); }
});

// Reproduction sticky-single-route-504-1: a silent sticky buffered route (stream: false, e.g. darus)
// must time out before exhausting the 45s recovery budget when eligible backups exist, record failure,
// unpin the sticky route, and fall back via Thompson sampling to a score > 0 backup.
it('times out a silent sticky buffered route, unpins it, and falls back to a score > 0 backup within 45s (sticky-single-route-504-1)', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const darusAdapter = migratedAdapter('darus');
  const zroAdapter = legacyKiloRegistry.adapters.find(adapter => adapter.id === 'zro')!;
  const registry = admitListed({ ...legacyKiloRegistry, retired: [], adapters: [darusAdapter, zroAdapter] });
  const darusStarted = Promise.withResolvers<void>();
  let darusTurn = 0;
  const darus: Source = {
    id: 'darus',
    inferenceOnly: true,
    available: vi.fn(async () => true),
    complete: vi.fn((_req, signal) => {
      darusTurn++;
      if (darusTurn === 1) return Promise.resolve({ text: 'darus turn 1' });
      darusStarted.resolve();
      // Buffered stream:false stall: never calls awaitAcceptance() or accept().
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    })
  };
  const zro: Source = {
    id: 'zro',
    inferenceOnly: true,
    available: vi.fn(async () => true),
    complete: vi.fn(async () => ({ text: 'zro fallback' }))
  };
  const pool = new Sources([darus, zro], {
    registry: () => registry,
    random: () => 0,
    failedAttemptBudgetMs: 45_000
  });
  const app = createLocalApp(pool, { cwd: '/tmp' });
  const post = (content: string) => app.request('http://127.0.0.1:8788/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-grunt-session-id': 'darus-sticky-504' },
    body: JSON.stringify({ model: 'grunt', stream: false, messages: [{ role: 'user', content }] })
  });
  try {
    // Turn 1 binds the session stickily to darus.
    const turn1 = await post('turn 1');
    expect(turn1.status).toBe(200);
    expect(turn1.headers.get('x-grunt-source')).toBe('darus');

    // Turn 2 stalls silently on sticky buffered darus; must time out before 45s, record failure, unpin, and succeed on zro.
    const turn2Promise = post('turn 2');
    await darusStarted.promise;
    await vi.advanceTimersByTimeAsync(45_000);
    const turn2 = await turn2Promise;
    expect(turn2.status).toBe(200);
    expect(turn2.headers.get('x-grunt-source')).toBe('zro');
    await expect(turn2.json()).resolves.toMatchObject({ choices: [{ message: { content: 'zro fallback' } }] });
    expect(zro.complete).toHaveBeenCalledOnce();
    expect(pool.observationRoutes().find(route => route.id === 'darus')?.cooldown).toMatchObject({ reason: 'timeout' });

    // Turn 3 stays on zro and does not route back to stalled darus.
    const turn3 = await post('turn 3');
    expect(turn3.status).toBe(200);
    expect(turn3.headers.get('x-grunt-source')).toBe('zro');
    expect(darus.complete).toHaveBeenCalledTimes(2);
    expect(zro.complete).toHaveBeenCalledTimes(2);
  } finally {
    await pool.close();
    log.mockRestore();
    vi.useRealTimers();
  }
});

it('skips the shorter per-attempt cap when no backup exists and unpins the sticky route if the recovery deadline expires', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const darusAdapter = migratedAdapter('darus');
  const zroAdapter = legacyKiloRegistry.adapters.find(adapter => adapter.id === 'zro')!;
  let activeAdapters = [darusAdapter];
  const registry = () => admitListed({ ...legacyKiloRegistry, retired: [], adapters: activeAdapters });
  let turn = 0;
  const turn2Started = Promise.withResolvers<void>();
  const turn3Started = Promise.withResolvers<void>();
  const darus: Source = {
    id: 'darus',
    inferenceOnly: true,
    available: vi.fn(async () => true),
    complete: vi.fn((_req, signal) => {
      turn++;
      if (turn === 1) return Promise.resolve({ text: 'darus turn 1' });
      if (turn === 2) {
        turn2Started.resolve();
        // Takes 38s (> 30s per-attempt cap, < 45s recovery deadline); must finish because no backup exists.
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => resolve({ text: 'darus slow valid' }), 38_000);
          signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
        });
      }
      turn3Started.resolve();
      // Hangs past 45s recovery deadline.
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    })
  };
  const zro: Source = {
    id: 'zro',
    inferenceOnly: true,
    available: vi.fn(async () => true),
    complete: vi.fn(async () => ({ text: 'zro fresh draw' }))
  };
  const pool = new Sources([darus, zro], {
    registry,
    random: () => 0.99,
    failedAttemptBudgetMs: 45_000
  });
  try {
    // Turn 1 pins darus.
    expect(await pool.complete({ ...request, sessionId: 'sole-sticky' }, new AbortController().signal))
      .toEqual({ text: 'darus turn 1' });

    // Turn 2 has no eligible backup: slow 38s reply succeeds without premature 30s cutoff.
    const turn2 = pool.complete({ ...request, sessionId: 'sole-sticky' }, new AbortController().signal);
    await turn2Started.promise;
    await vi.advanceTimersByTimeAsync(38_000);
    expect(await turn2).toEqual({ text: 'darus slow valid' });

    // Turn 3 stalls past the 45s recovery deadline -> 504 timeout and unpins darus.
    const turn3 = pool.complete({ ...request, sessionId: 'sole-sticky' }, new AbortController().signal).catch(error => error);
    await turn3Started.promise;
    await vi.advanceTimersByTimeAsync(45_000);
    expectDeadline(await turn3);

    // Turn 4: zro becomes eligible; because darus was unpinned on deadline expiry, random()=0.99 picks zro rather than staying stuck on darus.
    activeAdapters = [darusAdapter, zroAdapter];
    await pool.available(zro);
    expect(await pool.complete({ ...request, sessionId: 'sole-sticky' }, new AbortController().signal))
      .toEqual({ text: 'zro fresh draw' });
    expect(zro.complete).toHaveBeenCalledOnce();
  } finally {
    await pool.close();
    vi.useRealTimers();
  }
});

it('enforces the per-attempt pre-acceptance cap directly in StickyRouter, records cooldown, unpins, and Thompson-samples a score > 0 backup', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const darusAdapter = migratedAdapter('darus');
  const zroAdapter = legacyKiloRegistry.adapters.find(adapter => adapter.id === 'zro')!;
  const registry = admitListed({ ...legacyKiloRegistry, retired: [], adapters: [darusAdapter, zroAdapter] });
  let turn = 0;
  const stalled = Promise.withResolvers<void>();
  const darus: Source = {
    id: 'darus',
    inferenceOnly: true,
    available: vi.fn(async () => true),
    complete: vi.fn(() => {
      turn++;
      if (turn === 1) return Promise.resolve({ text: 'darus ok' });
      stalled.resolve();
      // Ignores AbortSignal and hangs forever.
      return new Promise(() => {});
    })
  };
  const zro: Source = {
    id: 'zro',
    inferenceOnly: true,
    available: vi.fn(async () => true),
    complete: vi.fn(async () => ({ text: 'zro backup' }))
  };
  const router = new StickyRouter([darus, zro], {
    registry: () => registry,
    random: () => 0,
    failedAttemptBudgetMs: 45_000
  });
  try {
    expect(await router.complete({ ...request, sessionId: 'direct-sticky' }, new AbortController().signal))
      .toEqual({ text: 'darus ok' });
    const turn2 = router.complete({ ...request, sessionId: 'direct-sticky' }, new AbortController().signal);
    await stalled.promise;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await turn2).toEqual({ text: 'zro backup' });
    expect(router.cooldown('darus')?.code).toBe('timeout');
    expect(zro.complete).toHaveBeenCalledOnce();

    // Next turn routes straight to zro.
    expect(await router.complete({ ...request, sessionId: 'direct-sticky' }, new AbortController().signal))
      .toEqual({ text: 'zro backup' });
    expect(darus.complete).toHaveBeenCalledTimes(2);
    expect(zro.complete).toHaveBeenCalledTimes(2);
  } finally {
    await router.close();
    vi.useRealTimers();
  }
});

it('settles immediately and releases session busy state when cancelled while recording a route failure', async () => {
  const first: Source = { ...source('kilo'), complete: vi.fn(failAfter(10)) };
  const backup = source('zro');
  const router = new StickyRouter([first, backup], {
    registry: () => recoveryRegistry(['kilo', 'zro']),
    random: () => 0,
    failedAttemptBudgetMs: 1000
  });
  const record = router.recordFailure.bind(router);
  const recordingStarted = Promise.withResolvers<void>();
  let releaseWrite!: () => void;
  const writeGate = new Promise<void>(resolve => { releaseWrite = resolve; });
  vi.spyOn(router, 'recordFailure').mockImplementation(async (id, ...rest) => {
    if (id === 'kilo') {
      recordingStarted.resolve();
      await writeGate;
    }
    return record(id, ...rest);
  });
  const caller = new AbortController();
  try {
    const turn1 = router.complete({ ...request, sessionId: 'cancel-during-record' }, caller.signal);
    await recordingStarted.promise;
    const cancelReason = new Error('client cancelled during failure write');
    caller.abort(cancelReason);
    await expect(Promise.race([
      turn1,
      delay(250).then(() => 'still-pending')
    ])).rejects.toBe(cancelReason);
    releaseWrite();
    await delay(10);
    // Next turn in the same session must succeed rather than failing with "A request for this task is already running".
    expect(await router.complete({ ...request, sessionId: 'cancel-during-record' }, AbortSignal.timeout(1000)))
      .toEqual({ text: 'zro done' });
  } finally {
    releaseWrite?.();
    await router.close();
  }
});

it('keeps a fixed pre-acceptance deadline from dispatch despite periodic activity before acceptance, while sliding silence after acceptance', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const darusAdapter = migratedAdapter('darus');
  const zroAdapter = legacyKiloRegistry.adapters.find(adapter => adapter.id === 'zro')!;
  const registry = admitListed({ ...legacyKiloRegistry, retired: [], adapters: [darusAdapter, zroAdapter] });
  let darusTurn = 0;
  let activityTick: ReturnType<typeof setInterval> | undefined;
  const turn2Started = Promise.withResolvers<void>();
  const darus: Source = {
    id: 'darus',
    inferenceOnly: true,
    available: vi.fn(async () => true),
    complete: vi.fn((_req, signal) => {
      darusTurn++;
      if (darusTurn === 1) return Promise.resolve({ text: 'darus turn 1' });
      const liveness = providerLiveness();
      turn2Started.resolve();
      // Periodic activity every 5s WITHOUT calling accept(): must not extend the fixed 30s pre-acceptance cap.
      activityTick = setInterval(() => liveness?.activity(), 5_000);
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          clearInterval(activityTick);
          reject(signal.reason);
        }, { once: true });
      });
    })
  };
  let zroActivityTick: ReturnType<typeof setInterval> | undefined;
  const zroAcceptedStarted = Promise.withResolvers<void>();
  let zroTurn = 0;
  const zro: Source = {
    id: 'zro',
    inferenceOnly: true,
    available: vi.fn(async () => true),
    complete: vi.fn((_req, signal) => {
      zroTurn++;
      if (zroTurn === 1) return Promise.resolve({ text: 'zro fallback' });
      const liveness = providerLiveness();
      liveness?.accept();
      zroAcceptedStarted.resolve();
      // Once accepted, periodic activity slides the 90s silence watchdog so a 130s reply still succeeds.
      zroActivityTick = setInterval(() => liveness?.activity(), 40_000);
      return new Promise((resolve, reject) => {
        const done = setTimeout(() => { clearInterval(zroActivityTick); resolve({ text: 'zro long accepted' }); }, 130_000);
        signal.addEventListener('abort', () => { clearTimeout(done); clearInterval(zroActivityTick); reject(signal.reason); }, { once: true });
      });
    })
  };
  const pool = new Sources([darus, zro], {
    registry: () => registry,
    random: () => 0,
    failedAttemptBudgetMs: 45_000
  });
  try {
    expect(await pool.complete({ ...request, sessionId: 'activity-pre-accept' }, new AbortController().signal))
      .toEqual({ text: 'darus turn 1' });

    const turn2 = pool.complete({ ...request, sessionId: 'activity-pre-accept' }, new AbortController().signal);
    await turn2Started.promise;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await turn2).toEqual({ text: 'zro fallback' });
    expect(zro.complete).toHaveBeenCalledOnce();
    expect(pool.observationRoutes().find(route => route.id === 'darus')?.cooldown).toMatchObject({ reason: 'timeout' });

    // Turn 3 on accepted zro: sliding silence timer stays alive past 90s via periodic activity.
    const turn3 = pool.complete({ ...request, sessionId: 'activity-pre-accept' }, new AbortController().signal);
    await zroAcceptedStarted.promise;
    await vi.advanceTimersByTimeAsync(130_000);
    expect(await turn3).toEqual({ text: 'zro long accepted' });
  } finally {
    clearInterval(activityTick);
    clearInterval(zroActivityTick);
    await pool.close();
    log.mockRestore();
    vi.useRealTimers();
  }
});

it.each(['approval', 'size', 'gate'] as const)('skips the shorter pre-acceptance cutoff when the sole backup loses %s eligibility mid-attempt', async reason => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const darusAdapter = migratedAdapter('darus');
  const zroAdapter = legacyKiloRegistry.adapters.find(adapter => adapter.id === 'zro')!;
  let zroAdmitted = true;
  let zroApproved = true;
  const registry = () => {
    const base = admitListed({ ...legacyKiloRegistry, retired: [], adapters: [darusAdapter, zroAdapter] });
    if (zroAdmitted) return base;
    return {
      ...base,
      modelScores: (base.modelScores ?? []).map(record => ({ ...record, routeScores: { ...record.routeScores, zro: 0 } }))
    };
  };
  let darusTurn = 0;
  const turn2Started = Promise.withResolvers<void>();
  const darus: Source = {
    id: 'darus',
    inferenceOnly: true,
    available: vi.fn(async () => true),
    complete: vi.fn((_req, signal) => {
      darusTurn++;
      if (darusTurn === 1) return Promise.resolve({ text: 'darus turn 1' });
      turn2Started.resolve();
      // Valid reply arrives at 38s (> 30s pre-acceptance cap, < 45s recovery deadline).
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve({ text: 'darus valid slow reply' }), 38_000);
        signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
      });
    })
  };
  const zro: Source = {
    id: 'zro',
    inferenceOnly: true,
    available: vi.fn(async () => true),
    acceptsRequest: () => zroApproved,
    complete: vi.fn(async () => ({ text: 'zro backup' }))
  };
  const pool = new Sources([darus, zro], {
    registry,
    random: () => 0,
    failedAttemptBudgetMs: 45_000
  });
  try {
    await pool.available(zro);
    expect(await pool.complete({ ...request, sessionId: `ineligible-mid-attempt-${reason}` }, new AbortController().signal))
      .toEqual({ text: 'darus turn 1' });

    const turn2 = pool.complete({ ...request, sessionId: `ineligible-mid-attempt-${reason}` }, new AbortController().signal);
    await turn2Started.promise;
    // Withdraw the sole backup's eligibility mid-attempt before the 30s cutoff fires.
    if (reason === 'approval') zroApproved = false;
    else if (reason === 'size') zro.maxRequestBytes = 1;
    else zroAdmitted = false;

    await vi.advanceTimersByTimeAsync(38_000);
    expect(await turn2).toEqual({ text: 'darus valid slow reply' });
    expect(zro.complete).not.toHaveBeenCalled();
  } finally {
    await pool.close();
    vi.useRealTimers();
  }
});

// Reproduction single-route-budget-starvation-1: a sticky route that accepts immediately (48ms)
// and later fails replayably past 45s (e.g. opencode refused at 67.5s) must start recovery cleanly
// and fail over to a healthy backup instead of returning HTTP 504 after 1 route.
it('fails over to a healthy backup after an accepted sticky route fails replayably past 45s (single-route-budget-starvation-1)', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const opencodeAdapter = legacyKiloRegistry.adapters.find(adapter => adapter.id === 'opencode')!;
  const zroAdapter = legacyKiloRegistry.adapters.find(adapter => adapter.id === 'zro')!;
  const registry = admitListed({ ...legacyKiloRegistry, retired: [], adapters: [opencodeAdapter, zroAdapter] });
  let opencodeTurn = 0;
  const turn2Started = Promise.withResolvers<void>();
  const opencode: Source = {
    id: 'opencode',
    supportsFunctionTools: true,
    inferenceOnly: true,
    available: vi.fn(async () => true),
    complete: vi.fn(async (_req, signal) => {
      opencodeTurn++;
      if (opencodeTurn === 1) return { text: 'opencode turn 1' };
      const liveness = providerLiveness();
      liveness?.awaitAcceptance();
      turn2Started.resolve();
      await new Promise<void>((resolve, reject) => {
        const accepted = setTimeout(resolve, 48);
        signal.addEventListener('abort', () => { clearTimeout(accepted); reject(signal.reason); }, { once: true });
      });
      liveness?.accept();
      await new Promise<void>((resolve, reject) => {
        const failed = setTimeout(resolve, 67_452);
        signal.addEventListener('abort', () => { clearTimeout(failed); reject(signal.reason); }, { once: true });
      });
      throw new SourceError('refused', 'opencode refused after 67.5s');
    })
  };
  const zro: Source = {
    id: 'zro',
    supportsFunctionTools: true,
    inferenceOnly: true,
    available: vi.fn(async () => true),
    complete: vi.fn(async () => ({ text: 'zro recovered after slow refusal' }))
  };
  const pool = new Sources([opencode, zro], {
    registry: () => registry,
    random: () => 0,
    failedAttemptBudgetMs: 45_000
  });
  const app = createLocalApp(pool, { cwd: '/tmp' });
  const post = (content: string) => app.request('http://127.0.0.1:8788/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-grunt-session-id': 'opencode-starvation-1' },
    body: JSON.stringify({ model: 'grunt', stream: false, messages: [{ role: 'user', content }] })
  });
  try {
    const turn1 = await post('turn 1');
    expect(turn1.status).toBe(200);
    expect(turn1.headers.get('x-grunt-source')).toBe('opencode');

    const turn2Promise = post('turn 2');
    await turn2Started.promise;
    await vi.advanceTimersByTimeAsync(68_000);
    const turn2 = await turn2Promise;
    expect(turn2.status).toBe(200);
    expect(turn2.headers.get('x-grunt-source')).toBe('zro');
    await expect(turn2.json()).resolves.toMatchObject({ choices: [{ message: { content: 'zro recovered after slow refusal' } }] });
    expect(zro.complete).toHaveBeenCalledOnce();
  } finally {
    await pool.close();
    log.mockRestore();
    vi.useRealTimers();
  }
});

it('applies the 30s pre-acceptance cap on a silent route when a backup recovers from cooldown before 30s', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const darusAdapter = migratedAdapter('darus');
  const zroAdapter = legacyKiloRegistry.adapters.find(adapter => adapter.id === 'zro')!;
  const registry = admitListed({ ...legacyKiloRegistry, retired: [], adapters: [darusAdapter, zroAdapter] });
  const darusStarted = Promise.withResolvers<void>();
  let zroTurn = 0;
  let darusTurn = 0;
  const darus: Source = {
    id: 'darus',
    inferenceOnly: true,
    available: vi.fn(async () => true),
    complete: vi.fn((_req, signal) => {
      darusTurn++;
      if (darusTurn === 1) return Promise.resolve({ text: 'darus ok' });
      darusStarted.resolve();
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    })
  };
  const zro: Source = {
    id: 'zro',
    inferenceOnly: true,
    available: vi.fn(async () => true),
    complete: vi.fn(async () => {
      zroTurn++;
      if (zroTurn === 1) throw new SourceError('quota', 'short rate limit', 10);
      return { text: 'zro recovered backup' };
    })
  };
  const pool = new Sources([zro, darus], {
    registry: () => registry,
    random: () => 0,
    failedAttemptBudgetMs: 45_000
  });
  try {
    // Turn 1: zro hits a 10s quota cooldown, darus succeeds and pins the session.
    expect(await pool.complete({ ...request, sessionId: 'darus-cooldown-backup' }, new AbortController().signal))
      .toEqual({ text: 'darus ok' });

    // Turn 2 starts while zro is still cooling down (10s left). zro recovers at t=10s;
    // at t=30s darus must still fail over to zro rather than burning 45s and returning 504.
    const turn2 = pool.complete({ ...request, sessionId: 'darus-cooldown-backup' }, new AbortController().signal);
    await darusStarted.promise;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await turn2).toEqual({ text: 'zro recovered backup' });
    expect(zro.complete).toHaveBeenCalledTimes(2);
  } finally {
    await pool.close();
    log.mockRestore();
    vi.useRealTimers();
  }
});

// Reproduction exaone-tool-stall-1: after fast 403/429 failovers enter recovery, an SSE tool route
// (e.g. exaone) that accepts with reasoning/malformed tool chunks and trickles for minutes without
// committing visible output to the client must abort replayably instead of hanging 235s.
it('bounds pre-commit reasoning/tool SSE stalls during recovery and fails over to a healthy backup (exaone-tool-stall-1)', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const opencodeAdapter = legacyKiloRegistry.adapters.find(adapter => adapter.id === 'opencode')!;
  const kiloAdapter = legacyKiloRegistry.adapters.find(adapter => adapter.id === 'kilo')!;
  const zroAdapter = legacyKiloRegistry.adapters.find(adapter => adapter.id === 'zro')!;
  const exaoneAdapter = { ...zroAdapter, id: 'exaone', model: 'k-exaone' };
  const readTool = { type: 'function' as const, function: { name: 'read', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } };
  const encoder = new TextEncoder();

  let trickle: ReturnType<typeof setInterval> | undefined;
  const exaoneCancelled = vi.fn(() => clearInterval(trickle));
  const exaoneStarted = Promise.withResolvers<void>();
  const makeExaone = (): Source => ({
    id: 'exaone',
    supportsFunctionTools: true,
    inferenceOnly: true,
    reportsProgress: true,
    available: vi.fn(async () => true),
    complete: vi.fn(async (_req, signal) => {
      exaoneStarted.resolve();
      const fetcher = diagnosticFetch(async () => {
        await new Promise<void>((resolve, reject) => {
          const accepted = setTimeout(resolve, 9_800);
          signal.addEventListener('abort', () => { clearTimeout(accepted); reject(signal.reason); }, { once: true });
        });
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            let step = 0;
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({
              model: 'k-exaone',
              choices: [{ index: 0, delta: { reasoning_content: 'thinking...' }, finish_reason: null }]
            })}\n\n`));
            // Trickle reasoning and broken tool JSON every 5s (continuously resetting silenceMs: 90s).
            trickle = setInterval(() => {
              step++;
              const delta = step % 2 === 0
                ? { tool_calls: [{ index: 0, id: step === 2 ? 'call_bad' : '', type: 'function', function: { name: step === 2 ? 'read' : '', arguments: '{bad' } }] }
                : { reasoning_content: `still thinking ${step}` };
              controller.enqueue(encoder.encode(`data: ${JSON.stringify({
                model: 'k-exaone',
                choices: [{ index: 0, delta, finish_reason: null }]
              })}\n\n`));
            }, 5_000);
          },
          cancel: exaoneCancelled
        }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }, 'exaone', 'chat.completions', true);
      const response = await fetcher('https://api.exaone.ai/v1/chat/completions', { method: 'POST', signal });
      return readOpenAiStream(response, 'k-exaone', signal);
    })
  });

  // Case 1: healthy backup zro exists behind exaone -> aborts exaone at 30s recovery pre-commit cap and succeeds on zro.
  const fast403: Source = {
    id: 'opencode', supportsFunctionTools: true, inferenceOnly: true, available: vi.fn(async () => true),
    complete: vi.fn(async () => { throw new SourceError('refused', '403 forbidden'); })
  };
  const fast429: Source = {
    id: 'kilo', supportsFunctionTools: true, inferenceOnly: true, available: vi.fn(async () => true),
    complete: vi.fn(async () => { throw new SourceError('quota', '429 limited', 60); })
  };
  const exaone = makeExaone();
  const zro: Source = {
    id: 'zro', supportsFunctionTools: true, inferenceOnly: true, available: vi.fn(async () => true),
    complete: vi.fn(async () => ({
      text: '',
      calls: [{ id: 'call_zro_1', type: 'function', function: { name: 'read', arguments: '{"path":"README.md"}' } }]
    }))
  };
  const registry = admitListed({ ...legacyKiloRegistry, retired: [], adapters: [opencodeAdapter, kiloAdapter, exaoneAdapter, zroAdapter] });
  const pool = new Sources([fast403, fast429, exaone, zro], {
    registry: () => registry,
    random: () => 0,
    failedAttemptBudgetMs: 45_000
  });
  const app = createLocalApp(pool, { cwd: '/tmp' });
  try {
    const started = Date.now();
    const pending = app.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-grunt-session-id': 'exaone-stall-case-1' },
      body: JSON.stringify({
        model: 'grunt',
        stream: true,
        tools: [readTool],
        tool_choice: 'auto',
        messages: [{ role: 'user', content: 'Read README.md' }]
      })
    });
    await exaoneStarted.promise;
    await vi.advanceTimersByTimeAsync(31_000);
    const response = await pending;
    expect(response.status).toBe(200);
    expect(response.headers.get('x-grunt-source')).toBe('zro');
    const body = await response.text();
    expect(body).toContain('call_zro_1');
    expect(Date.now() - started).toBeLessThan(35_000);
    expect(exaoneCancelled).toHaveBeenCalledOnce();
    expect(zro.complete).toHaveBeenCalledOnce();
    expect(pool.observationRoutes().find(route => route.id === 'exaone')?.cooldown).toMatchObject({ reason: 'timeout' });
  } finally {
    clearInterval(trickle);
    await pool.close();
  }

  // Case 2: exaone is the last route in recovery (no backup remaining) -> still bounded at 90s instead of 235s.
  let lastTrickle: ReturnType<typeof setInterval> | undefined;
  const lastStarted = Promise.withResolvers<void>();
  const lastExaone: Source = {
    id: 'exaone',
    supportsFunctionTools: true,
    inferenceOnly: true,
    reportsProgress: true,
    available: vi.fn(async () => true),
    complete: vi.fn((_req, signal) => {
      const liveness = providerLiveness();
      liveness?.accept();
      lastStarted.resolve();
      lastTrickle = setInterval(() => liveness?.activity(), 5_000);
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => { clearInterval(lastTrickle); reject(signal.reason); }, { once: true });
      });
    })
  };
  const lastRegistry = admitListed({ ...legacyKiloRegistry, retired: [], adapters: [opencodeAdapter, exaoneAdapter] });
  const lastPool = new Sources([{ ...fast403, complete: vi.fn(async () => { throw new SourceError('quota', '429', 60); }) }, lastExaone], {
    registry: () => lastRegistry,
    random: () => 0,
    failedAttemptBudgetMs: 45_000
  });
  try {
    const started = Date.now();
    const pending = lastPool.complete({
      ...request,
      stream: true,
      tools: [readTool],
      sessionId: 'exaone-stall-case-2'
    }, new AbortController().signal).catch(error => error);
    await lastStarted.promise;
    await vi.advanceTimersByTimeAsync(91_000);
    const error = await pending;
    expect(error).toMatchObject({ code: 'timeout', replay: 'safe', diagnostics: { failureReason: 'deadline' } });
    expect(Date.now() - started).toBeLessThan(95_000);
    expect(lastPool.observationRoutes().find(route => route.id === 'exaone')?.cooldown).toMatchObject({ reason: 'timeout' });
  } finally {
    clearInterval(lastTrickle);
    await lastPool.close();
    log.mockRestore();
    vi.useRealTimers();
  }
});

it('never interrupts a tool turn once visible text has committed to the client or native work started', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  const opencodeAdapter = legacyKiloRegistry.adapters.find(adapter => adapter.id === 'opencode')!;
  const zroAdapter = legacyKiloRegistry.adapters.find(adapter => adapter.id === 'zro')!;
  const registry = admitListed({ ...legacyKiloRegistry, retired: [], adapters: [opencodeAdapter, zroAdapter] });
  const readTool = { type: 'function' as const, function: { name: 'read', parameters: { type: 'object' } } };

  // 1) Visible text commits past the 256-byte auto-tool preamble threshold at 5s, then streams slowly for 150s (> 90s pre-commit cap).
  let textTick: ReturnType<typeof setInterval> | undefined;
  let firstTimer: ReturnType<typeof setTimeout> | undefined;
  const streamStarted = Promise.withResolvers<void>();
  const encoder = new TextEncoder();
  const streamingPrimary: Source = {
    id: 'opencode',
    supportsFunctionTools: true,
    inferenceOnly: true,
    reportsProgress: true,
    available: vi.fn(async () => true),
    complete: vi.fn(async (_req, signal) => {
      streamStarted.resolve();
      const response = new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          firstTimer = setTimeout(() => {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({
              model: 'opencode-model',
              choices: [{ index: 0, delta: { content: 'Committed visible answer: ' + 'a'.repeat(280) }, finish_reason: null }]
            })}\n\n`));
            let chunks = 0;
            textTick = setInterval(() => {
              chunks++;
              const done = chunks === 5;
              controller.enqueue(encoder.encode(`data: ${JSON.stringify({
                model: 'opencode-model',
                choices: [{ index: 0, delta: { content: ` part-${chunks}` }, finish_reason: done ? 'stop' : null }]
              })}\n\n${done ? 'data: [DONE]\n\n' : ''}`));
              if (done) {
                clearInterval(textTick);
                controller.close();
              }
            }, 29_000);
          }, 5_000);
        },
        cancel() {
          clearTimeout(firstTimer);
          clearInterval(textTick);
        }
      }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      return readOpenAiStream(response, 'opencode-model', signal, { text: delta => { emitStreamText(delta); } });
    })
  };
  const backup: Source = { id: 'zro', supportsFunctionTools: true, inferenceOnly: true, available: vi.fn(async () => true), complete: vi.fn(async () => ({ text: 'backup' })) };
  const pool = new Sources([streamingPrimary, backup], {
    registry: () => registry,
    random: () => 0,
    failedAttemptBudgetMs: 45_000
  });
  const app = createLocalApp(pool, { cwd: '/tmp' });
  try {
    const responsePromise = app.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-grunt-session-id': 'long-committed-stream' },
      body: JSON.stringify({
        model: 'grunt',
        stream: true,
        tools: [readTool],
        tool_choice: 'auto',
        messages: [{ role: 'user', content: 'Explain the architecture in detail' }]
      })
    });
    await streamStarted.promise;
    await vi.advanceTimersByTimeAsync(155_000);
    const response = await responsePromise;
    expect(response.status).toBe(200);
    expect(response.headers.get('x-grunt-source')).toBe('opencode');
    const text = await response.text();
    expect(text).toContain('part-5');
    expect(backup.complete).not.toHaveBeenCalled();
  } finally {
    clearTimeout(firstTimer);
    clearInterval(textTick);
    await pool.close();
  }

  // 2) Native CLI work started via beforeNativeWork() is not interrupted by the pre-commit stall cap.
  let nativeTick: ReturnType<typeof setInterval> | undefined;
  const nativeStarted = Promise.withResolvers<void>();
  const nativePrimary: Source = {
    id: 'opencode',
    supportsFunctionTools: true,
    available: vi.fn(async () => true),
    complete: vi.fn((_req, signal, _output, beforeNativeWork) => new Promise((resolve, reject) => {
      const liveness = providerLiveness();
      liveness?.accept();
      beforeNativeWork?.();
      nativeStarted.resolve();
      nativeTick = setInterval(() => liveness?.activity(), 30_000);
      const done = setTimeout(() => { clearInterval(nativeTick); resolve({ text: 'native work finished' }); }, 110_000);
      signal.addEventListener('abort', () => { clearTimeout(done); clearInterval(nativeTick); reject(signal.reason); }, { once: true });
    }))
  };
  const nativePool = new Sources([nativePrimary, backup], {
    registry: () => registry,
    random: () => 0,
    failedAttemptBudgetMs: 45_000
  });
  try {
    const pending = nativePool.complete({ ...request, tools: [readTool], sessionId: 'long-native-work' }, new AbortController().signal);
    await nativeStarted.promise;
    await vi.advanceTimersByTimeAsync(110_000);
    expect(await pending).toEqual({ text: 'native work finished' });
    expect(backup.complete).not.toHaveBeenCalled();
  } finally {
    clearInterval(nativeTick);
    await nativePool.close();
    vi.useRealTimers();
  }
});

it('reserves recovery budget for an eligible backup when a tool route stalls late in recovery', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const opencodeAdapter = legacyKiloRegistry.adapters.find(adapter => adapter.id === 'opencode')!;
  const zroAdapter = legacyKiloRegistry.adapters.find(adapter => adapter.id === 'zro')!;
  const exaoneAdapter = { ...zroAdapter, id: 'exaone', model: 'k-exaone' };
  const registry = admitListed({ ...legacyKiloRegistry, retired: [], adapters: [opencodeAdapter, exaoneAdapter, zroAdapter] });
  const readTool = { type: 'function' as const, function: { name: 'read', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } };
  const encoder = new TextEncoder();

  // Attempt 1 spends 20s of the 45s recovery budget before failing, leaving 25s.
  const primaryStarted = Promise.withResolvers<void>();
  const exaoneStarted = Promise.withResolvers<void>();
  const slowFailPrimary: Source = {
    id: 'opencode', supportsFunctionTools: true, inferenceOnly: true, available: vi.fn(async () => true),
    complete: vi.fn(async (_req, signal) => {
      primaryStarted.resolve();
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 20_000);
        signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
      });
      throw new SourceError('upstream', 'opencode failed after 20s');
    })
  };
  let trickle: ReturnType<typeof setInterval> | undefined;
  const exaoneCancelled = vi.fn(() => clearInterval(trickle));
  const exaone: Source = {
    id: 'exaone', supportsFunctionTools: true, inferenceOnly: true, reportsProgress: true, available: vi.fn(async () => true),
    complete: vi.fn(async (_req, signal) => {
      exaoneStarted.resolve();
      const fetcher = diagnosticFetch(async () => {
        await new Promise<void>((resolve, reject) => {
          const accepted = setTimeout(resolve, 5_000);
          signal.addEventListener('abort', () => { clearTimeout(accepted); reject(signal.reason); }, { once: true });
        });
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            let step = 0;
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({
              model: 'k-exaone',
              choices: [{ index: 0, delta: { reasoning_content: 'late recovery reasoning' }, finish_reason: null }]
            })}\n\n`));
            trickle = setInterval(() => {
              step++;
              controller.enqueue(encoder.encode(`data: ${JSON.stringify({
                model: 'k-exaone',
                choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: step === 1 ? 'bad' : '', type: 'function', function: { name: step === 1 ? 'read' : '', arguments: '{bad' } }] }, finish_reason: null }]
              })}\n\n`));
            }, 3_000);
          },
          cancel: exaoneCancelled
        }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }, 'exaone', 'chat.completions', true);
      const response = await fetcher('https://api.exaone.ai/v1/chat/completions', { method: 'POST', signal });
      return readOpenAiStream(response, 'k-exaone', signal);
    })
  };
  const zro: Source = {
    id: 'zro', supportsFunctionTools: true, inferenceOnly: true, available: vi.fn(async () => true),
    complete: vi.fn(async () => ({
      text: '',
      calls: [{ id: 'call_zro_late_recovery', type: 'function', function: { name: 'read', arguments: '{"path":"README.md"}' } }]
    }))
  };
  const pool = new Sources([slowFailPrimary, exaone, zro], {
    registry: () => registry,
    random: () => 0,
    failedAttemptBudgetMs: 45_000
  });
  const app = createLocalApp(pool, { cwd: '/tmp' });
  try {
    const started = Date.now();
    const pending = app.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-grunt-session-id': 'late-recovery-tool-stall' },
      body: JSON.stringify({
        model: 'grunt', stream: true, tools: [readTool], tool_choice: 'auto',
        messages: [{ role: 'user', content: 'Read README.md' }]
      })
    });
    // 20s primary + 13s budget-derived stall cutoff on exaone (reserving 12s for zro) = 33s total.
    await primaryStarted.promise;
    await vi.advanceTimersByTimeAsync(20_000);
    await exaoneStarted.promise;
    await vi.advanceTimersByTimeAsync(14_000);
    const response = await pending;
    expect(response.status).toBe(200);
    expect(response.headers.get('x-grunt-source')).toBe('zro');
    expect(await response.text()).toContain('call_zro_late_recovery');
    expect(Date.now() - started).toBeLessThan(35_000);
    expect(exaoneCancelled).toHaveBeenCalledOnce();
    expect(zro.complete).toHaveBeenCalledOnce();
  } finally {
    clearInterval(trickle);
    await pool.close();
    log.mockRestore();
    vi.useRealTimers();
  }
});

it('rechecks backup cooldown expiry after the 30s acceptance cap and fails over before the 45s budget expires', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const darusAdapter = migratedAdapter('darus');
  const zroAdapter = legacyKiloRegistry.adapters.find(adapter => adapter.id === 'zro')!;
  const registry = admitListed({ ...legacyKiloRegistry, retired: [], adapters: [darusAdapter, zroAdapter] });
  const darusStarted = Promise.withResolvers<void>();
  let zroTurn = 0;
  let darusTurn = 0;
  const darus: Source = {
    id: 'darus', inferenceOnly: true, available: vi.fn(async () => true),
    complete: vi.fn((_req, signal) => {
      darusTurn++;
      if (darusTurn === 1) return Promise.resolve({ text: 'darus turn 1' });
      darusStarted.resolve();
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    })
  };
  const zro: Source = {
    id: 'zro', inferenceOnly: true, available: vi.fn(async () => true),
    complete: vi.fn(async () => {
      zroTurn++;
      // Cooldown expires at 35s: AFTER the 30s acceptance cap fires, BEFORE the 45s deadline.
      if (zroTurn === 1) throw new SourceError('quota', 'rate limited for 35s', 35);
      return { text: 'zro recovered after 35s cooldown' };
    })
  };
  const pool = new Sources([zro, darus], {
    registry: () => registry,
    random: () => 0,
    failedAttemptBudgetMs: 45_000
  });
  const app = createLocalApp(pool, { cwd: '/tmp' });
  const post = (content: string) => app.request('http://127.0.0.1:8788/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-grunt-session-id': 'darus-post-cap-cooldown' },
    body: JSON.stringify({ model: 'grunt', stream: false, messages: [{ role: 'user', content }] })
  });
  try {
    const turn1 = await post('turn 1');
    expect(turn1.status).toBe(200);
    expect(turn1.headers.get('x-grunt-source')).toBe('darus');

    const turn2Promise = post('turn 2');
    await darusStarted.promise;
    // At 30s, zro is still cooling down; at 35s, zro becomes eligible and darus is cut off with 10s left.
    await vi.advanceTimersByTimeAsync(36_000);
    const turn2 = await turn2Promise;
    expect(turn2.status).toBe(200);
    expect(turn2.headers.get('x-grunt-source')).toBe('zro');
    await expect(turn2.json()).resolves.toMatchObject({ choices: [{ message: { content: 'zro recovered after 35s cooldown' } }] });
    expect(zro.complete).toHaveBeenCalledTimes(2);
    expect(pool.observationRoutes().find(route => route.id === 'darus')?.cooldown).toMatchObject({ reason: 'timeout' });
  } finally {
    await pool.close();
    log.mockRestore();
    vi.useRealTimers();
  }
});

it('arms the pre-commit tool stall cap when the only eligible backup is an automatic legacy fallback', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const zroAdapter = legacyKiloRegistry.adapters.find(adapter => adapter.id === 'zro')!;
  const exaoneAdapter = { ...zroAdapter, id: 'exaone', model: 'k-exaone' };
  const registry = admitListed({ ...legacyKiloRegistry, retired: [], adapters: [exaoneAdapter] });
  const readTool = { type: 'function' as const, function: { name: 'read', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } };
  const encoder = new TextEncoder();

  // Case 1: one weighted route (exaone) + one healthy tool-capable legacy fallback -> stall cap arms at 90s and switches to legacy.
  let trickle: ReturnType<typeof setInterval> | undefined;
  const exaoneCancelled = vi.fn(() => clearInterval(trickle));
  const exaoneStarted = Promise.withResolvers<void>();
  const exaone: Source = {
    id: 'exaone', supportsFunctionTools: true, inferenceOnly: true, reportsProgress: true, available: vi.fn(async () => true),
    complete: vi.fn(async (_req, signal) => {
      exaoneStarted.resolve();
      const fetcher = diagnosticFetch(async () => {
        await new Promise<void>((resolve, reject) => {
          const accepted = setTimeout(resolve, 5_000);
          signal.addEventListener('abort', () => { clearTimeout(accepted); reject(signal.reason); }, { once: true });
        });
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            let step = 0;
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({
              model: 'k-exaone',
              choices: [{ index: 0, delta: { reasoning_content: 'thinking forever' }, finish_reason: null }]
            })}\n\n`));
            trickle = setInterval(() => {
              step++;
              controller.enqueue(encoder.encode(`data: ${JSON.stringify({
                model: 'k-exaone',
                choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: step === 1 ? 'bad' : '', type: 'function', function: { name: step === 1 ? 'read' : '', arguments: '{bad' } }] }, finish_reason: null }]
              })}\n\n`));
            }, 5_000);
          },
          cancel: exaoneCancelled
        }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }, 'exaone', 'chat.completions', true);
      const response = await fetcher('https://api.exaone.ai/v1/chat/completions', { method: 'POST', signal });
      return readOpenAiStream(response, 'k-exaone', signal);
    })
  };
  const legacy: Source = {
    id: 'legacy', supportsFunctionTools: true, inferenceOnly: true, available: vi.fn(async () => true),
    complete: vi.fn(async () => ({
      text: '',
      calls: [{ id: 'call_legacy_backup', type: 'function', function: { name: 'read', arguments: '{"path":"README.md"}' } }]
    }))
  };
  const pool = new Sources([exaone, legacy], {
    registry: () => registry,
    unrouted: new Set(['legacy']),
    random: () => 0,
    failedAttemptBudgetMs: 45_000
  });
  const app = createLocalApp(pool, { cwd: '/tmp' });
  try {
    const started = Date.now();
    const pending = app.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'grunt', stream: true, tools: [readTool], tool_choice: 'auto',
        messages: [{ role: 'user', content: 'Read README.md' }]
      })
    });
    await exaoneStarted.promise;
    await vi.advanceTimersByTimeAsync(91_000);
    const response = await pending;
    expect(response.status).toBe(200);
    expect(response.headers.get('x-grunt-source')).toBe('legacy');
    expect(await response.text()).toContain('call_legacy_backup');
    expect(Date.now() - started).toBeLessThan(95_000);
    expect(exaoneCancelled).toHaveBeenCalledOnce();
    expect(legacy.complete).toHaveBeenCalledOnce();
  } finally {
    clearInterval(trickle);
    await pool.close();
  }

  // Case 2: an ineligible legacy fallback (no function tool support) does NOT cut off a slow valid primary tool reply.
  let slowActivity: ReturnType<typeof setInterval> | undefined;
  const slowStarted = Promise.withResolvers<void>();
  const slowPrimary: Source = {
    id: 'exaone', supportsFunctionTools: true, inferenceOnly: true, reportsProgress: true, available: vi.fn(async () => true),
    complete: vi.fn((_req, signal) => new Promise((resolve, reject) => {
      const liveness = providerLiveness();
      liveness?.accept();
      slowStarted.resolve();
      slowActivity = setInterval(() => liveness?.activity(), 30_000);
      const done = setTimeout(() => {
        clearInterval(slowActivity);
        resolve({ text: '', calls: [{ id: 'call_slow_valid', type: 'function', function: { name: 'read', arguments: '{"path":"README.md"}' } }] });
      }, 95_000);
      signal.addEventListener('abort', () => { clearTimeout(done); clearInterval(slowActivity); reject(signal.reason); }, { once: true });
    }))
  };
  const noToolLegacy: Source = {
    id: 'legacy', supportsFunctionTools: false, inferenceOnly: true, available: vi.fn(async () => true),
    complete: vi.fn(async () => ({ text: 'cannot run tools' }))
  };
  const ineligiblePool = new Sources([slowPrimary, noToolLegacy], {
    registry: () => registry,
    unrouted: new Set(['legacy']),
    random: () => 0,
    failedAttemptBudgetMs: 45_000
  });
  try {
    const pending = ineligiblePool.complete({ ...request, tools: [readTool], sessionId: 'ineligible-legacy-no-cutoff' }, new AbortController().signal);
    await slowStarted.promise;
    await vi.advanceTimersByTimeAsync(96_000);
    expect(await pending).toMatchObject({ calls: [{ id: 'call_slow_valid' }] });
    expect(noToolLegacy.complete).not.toHaveBeenCalled();
  } finally {
    clearInterval(slowActivity);
    await ineligiblePool.close();
    log.mockRestore();
    vi.useRealTimers();
  }
});

it('recovers onto a legacy fallback whose cached availability probe is still negative after a late primary refusal or Exaone tool stall', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const opencodeAdapter = legacyKiloRegistry.adapters.find(adapter => adapter.id === 'opencode')!;
  const zroAdapter = legacyKiloRegistry.adapters.find(adapter => adapter.id === 'zro')!;
  const exaoneAdapter = { ...zroAdapter, id: 'exaone', model: 'k-exaone' };
  const readTool = { type: 'function' as const, function: { name: 'read', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } };
  const encoder = new TextEncoder();

  // Case 1: late primary refusal (> 45s) with recovered legacy fallback whose cached probe is still false.
  const refusalStarted = Promise.withResolvers<void>();
  const lateRefusalPrimary: Source = {
    id: 'opencode', supportsFunctionTools: true, inferenceOnly: true, available: vi.fn(async () => true),
    complete: vi.fn(async (_req, signal) => {
      const liveness = providerLiveness();
      liveness?.awaitAcceptance();
      refusalStarted.resolve();
      await new Promise<void>((resolve, reject) => {
        const accepted = setTimeout(resolve, 48);
        signal.addEventListener('abort', () => { clearTimeout(accepted); reject(signal.reason); }, { once: true });
      });
      liveness?.accept();
      await new Promise<void>((resolve, reject) => {
        const failed = setTimeout(resolve, 67_452);
        signal.addEventListener('abort', () => { clearTimeout(failed); reject(signal.reason); }, { once: true });
      });
      throw new SourceError('refused', 'opencode refused after 67.5s');
    })
  };
  let legacyHealthy = false;
  const recoveredLegacy1: Source = {
    id: 'legacy', supportsFunctionTools: true, inferenceOnly: true,
    available: vi.fn(async () => legacyHealthy),
    complete: vi.fn(async () => ({ text: 'legacy recovered despite stale negative probe' }))
  };
  const refusalRegistry = admitListed({ ...legacyKiloRegistry, retired: [], adapters: [opencodeAdapter] });
  const refusalPool = new Sources([lateRefusalPrimary, recoveredLegacy1], {
    registry: () => refusalRegistry,
    unrouted: new Set(['legacy']),
    random: () => 0,
    failedAttemptBudgetMs: 45_000
  });
  const refusalApp = createLocalApp(refusalPool, { cwd: '/tmp' });
  try {
    const responsePromise = refusalApp.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'grunt', stream: false, messages: [{ role: 'user', content: 'run task' }] })
    });
    await refusalStarted.promise;
    // Cache a negative availability probe while the primary is in flight (at 60s), shortly before
    // the 67.5s refusal, then let legacy recover while that negative probe is still cached (< 30s TTL).
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await refusalPool.available(recoveredLegacy1)).toBe(false);
    legacyHealthy = true;
    await vi.advanceTimersByTimeAsync(8_000);
    const response = await responsePromise;
    expect(response.status).toBe(200);
    expect(response.headers.get('x-grunt-source')).toBe('legacy');
    await expect(response.json()).resolves.toMatchObject({ choices: [{ message: { content: 'legacy recovered despite stale negative probe' } }] });
    expect(recoveredLegacy1.complete).toHaveBeenCalledOnce();
  } finally {
    await refusalPool.close();
  }

  // Case 2: Exaone tool stall with recovered legacy fallback whose cached probe is still false.
  let trickle: ReturnType<typeof setInterval> | undefined;
  const exaoneCancelled = vi.fn(() => clearInterval(trickle));
  const exaoneStarted = Promise.withResolvers<void>();
  const stallingExaone: Source = {
    id: 'exaone', supportsFunctionTools: true, inferenceOnly: true, reportsProgress: true, available: vi.fn(async () => true),
    complete: vi.fn(async (_req, signal) => {
      exaoneStarted.resolve();
      const fetcher = diagnosticFetch(async () => {
        await new Promise<void>((resolve, reject) => {
          const accepted = setTimeout(resolve, 5_000);
          signal.addEventListener('abort', () => { clearTimeout(accepted); reject(signal.reason); }, { once: true });
        });
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            let step = 0;
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({
              model: 'k-exaone',
              choices: [{ index: 0, delta: { reasoning_content: 'thinking forever' }, finish_reason: null }]
            })}\n\n`));
            trickle = setInterval(() => {
              step++;
              controller.enqueue(encoder.encode(`data: ${JSON.stringify({
                model: 'k-exaone',
                choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: step === 1 ? 'bad' : '', type: 'function', function: { name: step === 1 ? 'read' : '', arguments: '{bad' } }] }, finish_reason: null }]
              })}\n\n`));
            }, 5_000);
          },
          cancel: exaoneCancelled
        }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }, 'exaone', 'chat.completions', true);
      const response = await fetcher('https://api.exaone.ai/v1/chat/completions', { method: 'POST', signal });
      return readOpenAiStream(response, 'k-exaone', signal);
    })
  };
  let legacy2Healthy = false;
  const recoveredLegacy2: Source = {
    id: 'legacy', supportsFunctionTools: true, inferenceOnly: true,
    available: vi.fn(async () => legacy2Healthy),
    complete: vi.fn(async () => ({
      text: '',
      calls: [{ id: 'call_legacy_stale_probe', type: 'function', function: { name: 'read', arguments: '{"path":"README.md"}' } }]
    }))
  };
  const exaoneRegistry = admitListed({ ...legacyKiloRegistry, retired: [], adapters: [exaoneAdapter] });
  const exaonePool = new Sources([stallingExaone, recoveredLegacy2], {
    registry: () => exaoneRegistry,
    unrouted: new Set(['legacy']),
    random: () => 0,
    failedAttemptBudgetMs: 45_000
  });
  const exaoneApp = createLocalApp(exaonePool, { cwd: '/tmp' });
  try {
    const started = Date.now();
    const responsePromise = exaoneApp.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'grunt', stream: true, tools: [readTool], tool_choice: 'auto',
        messages: [{ role: 'user', content: 'Read README.md' }]
      })
    });
    await exaoneStarted.promise;
    // Cache a negative availability probe while Exaone is stalling (at 80s), shortly before the
    // 90s pre-commit cutoff, then let legacy recover while that negative probe is still cached (< 30s TTL).
    await vi.advanceTimersByTimeAsync(80_000);
    expect(await exaonePool.available(recoveredLegacy2)).toBe(false);
    legacy2Healthy = true;
    await vi.advanceTimersByTimeAsync(11_000);
    const response = await responsePromise;
    expect(response.status).toBe(200);
    expect(response.headers.get('x-grunt-source')).toBe('legacy');
    expect(await response.text()).toContain('call_legacy_stale_probe');
    expect(Date.now() - started).toBeLessThan(95_000);
    expect(exaoneCancelled).toHaveBeenCalledOnce();
    expect(recoveredLegacy2.complete).toHaveBeenCalledOnce();
  } finally {
    clearInterval(trickle);
    await exaonePool.close();
    log.mockRestore();
    vi.useRealTimers();
  }
});
