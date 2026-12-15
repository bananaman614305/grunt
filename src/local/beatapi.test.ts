import { registryWithPool } from './fixtures/model-registry.js';
import { admitListed } from './fixtures/admitted-models.js';
import { bundledRegistry } from '../registry.js';
import type { Registry } from '../registry.js';
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { chmod, mkdtemp, readFile, realpath, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { BeatAPI, BEATAPI_GLM_MODEL, BEATAPI_MODEL, BEATAPI_MODELS, BEATAPI_ORIGIN, beatapiGrantPath, readBeatAPIGrant, writeBeatAPIGrant } from './beatapi.js';
import type { BeatAPIGrant } from './beatapi.js';
import { recordDataSharingConsent } from './data-sharing.js';
import { Sources, SourceError } from './source.js';
import { clampMaxTokens } from './source-contract.js';
import type { Source } from './source.js';
import { cooldownsAfter } from './fixtures/rate-limit-cooldown.js';
import { createLocalApp } from './api.js';
import { ConsentSource } from './consent-source.js';
import { RefusalSource } from './provider-refusal.js';
import { RegistrySource } from './registry-source.js';
import { SourceStatus } from './source-status.js';
import { SourceAvailability } from './source-availability.js';
import { DiagnosticsStore } from './diagnostics.js';
import { withDiagnosticContext } from './diagnostic-types.js';
import type { DiagnosticEvent, DiagnosticSink } from './diagnostic-types.js';
import { randomUUID } from 'node:crypto';
import { PromptPolicyRefusal, withAvailabilityFailureCapture } from './provider-error.js';
import { withVerifiedCredentialCapture } from './attempt-context.js';
import { credentialFingerprint } from './vault.js';
let directory: string;
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), 'grunt-beatapi-test-')); await recordDataSharingConsent(directory, ['beatapi']); });
afterEach(async () => { await rm(directory, { recursive: true, force: true }); vi.useRealTimers(); });
const grant = (): Extract<BeatAPIGrant, { version: 1 }> => ({ version: 1, base_url: 'https://trusty-squire-api.fly.dev/v1/egress/g_abcdefghijklmnop', token: 'synthetic-private-grant', upstream_origin: BEATAPI_ORIGIN, model: BEATAPI_MODEL, verified_at: new Date().toISOString(), free_account_verified: true, lifetime_paid: 0, payment_method_present: false, auto_recharge: false, credit_provenance: 'signup', baseline_balance: 2 });
const poolGrant = (): Extract<BeatAPIGrant, { version: 2 }> => ({ ...grant(), version: 2, models: BEATAPI_MODELS });
const request = () => ({ model: 'beatapi', messages: [{ role: 'user', content: 'hello' }], tools: [], cwd: '/tmp', stream: false, maxTokens: 99999 });
const usage = (balance = 2, settled = 0, extra = {}) => ({ data: { object: 'usage', credit_balance: balance, credits_settled: settled, ...extra } });
const modelsReply = () => Response.json({ data: BEATAPI_MODELS.map(id => ({ id })) });
const withModels = (fetcher: typeof fetch): typeof fetch => (url, init) => String(url).endsWith('/models')
  ? Promise.resolve(modelsReply()) : fetcher(url, init);
const tokenUsage = { prompt_tokens: 210081, completion_tokens: 12 };
const sseFrame = (event: Record<string, unknown> | '[DONE]') => `data: ${event === '[DONE]' ? event : JSON.stringify(event)}\n\n`;
const sseReply = (...events: (Record<string, unknown> | '[DONE]')[]) =>
  new Response(events.map(sseFrame).join(''), { headers: { 'Content-Type': 'text/event-stream' } });
const completion = ({ model = BEATAPI_MODEL, delta = { content: 'hello' } }: { model?: string; delta?: Record<string, unknown> } = {}) => sseReply(
  { model, choices: [{ index: 0, delta, finish_reason: 'stop' }] },
  { choices: [], usage: tokenUsage }, '[DONE]'
);

it('bounds ordinary denied account checks and rediscovers restored access at the next eligible poll', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const start = Date.now(), restoredAt = start + 10_000;
  const fetcher = vi.fn(async () => Date.now() < restoredAt ? new Response(null, { status: 403 }) : Response.json(usage()));
  const beat = new BeatAPI({ registry: () => registryWithPool('beatapi', BEATAPI_MODELS), directory, loadGrant: async () => grant(), fetcher: withModels(fetcher) });
  const store = await DiagnosticsStore.open({ directory: join(await realpath(directory), 'diagnostics'), runtimeVersion: '0.10.9' });
  const status = new SourceStatus([beat.id]), admission = new SourceAvailability(status);
  try {
    await withDiagnosticContext({ requestId: randomUUID(), kind: 'diagnostic', sink: store }, async () => {
      expect(await status.available(beat)).toBe(false);
      for (let second = 1; second < 30; second++) {
        vi.setSystemTime(start + second * 1000);
        expect(await status.available(beat)).toBe(false);
        expect(admission.start([beat])).toBe(0);
      }
      vi.setSystemTime(start + 30_000);
      expect(admission.start([beat])).toBe(1);
      await admission.changed(AbortSignal.timeout(1000));
      expect(admission.peek(beat.id)).toBe(true);
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
    const events = (await store.list()).events;
    expect(events.filter(e => e.endpointLabel === 'account').map(e => e.httpStatus)).toEqual([403, 200]);
    expect(events.find(e => e.type === 'account.available')?.at).toBe(restoredAt + 20_000);
  } finally { await admission.close(); await beat.close(); await store.close(); }
});

function fixture(answer = completion(), balances = [usage(), usage()]) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    calls.push({ url: String(url), ...(init ? { init } : {}) });
    return String(url).endsWith('/usage') ? Response.json(balances.shift() ?? usage()) : answer;
  });
  const source = new BeatAPI({ registry: () => registryWithPool('beatapi', BEATAPI_MODELS), directory, loadGrant: async () => grant(), fetcher: withModels(fetcher) });
  return { source, fetcher, calls };
}
function rotatingFixture(respond: (model: string, streaming: boolean) => Response | Promise<Response> = model => completion({ model }), timeout = 5000,
  registry = registryWithPool('beatapi', BEATAPI_MODELS)) {
  let now = 0;
  const dispatched: string[] = [];
  const fetcher = vi.fn(async (url: unknown, init?: RequestInit) => {
    if (String(url).endsWith('/usage')) return Response.json(usage());
    if (String(url).endsWith('/models')) return modelsReply();
    const { model, stream } = JSON.parse(String(init?.body));
    dispatched.push(model);
    return respond(model, stream);
  });
  const source = new BeatAPI({ registry: () => registry, directory, fetcher, now: () => now, timeout });
  return { source, dispatched, advance: (ms: number) => { now += ms; } };
}
function wrapBeatAPI(source: BeatAPI, registry: () => Registry): Source {
  return new RegistrySource(new RefusalSource(new ConsentSource(source), directory), registry);
}

async function routedFixture(respond: Parameters<typeof rotatingFixture>[0], acceptanceMs = 30) {
  await writeBeatAPIGrant(grant(), directory);
  const registry = admitListed(registryWithPool('beatapi', BEATAPI_MODELS));
  const { source, advance } = rotatingFixture(respond, undefined, registry);
  const sources = new Sources([source], {
    registry: () => registry, random: () => 0, failedAttemptBudgetMs: 45
  }, new Set(), { acceptanceMs, silenceMs: 90 });
  expect(await sources.available(source)).toBe(true);
  const chat = { ...request(), model: 'grunt', cwd: await realpath(directory) };
  return { source, sources, chat, advance };
}

it('serves a slow accepted BeatAPI stream beyond the failed-attempt recovery budget', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const dispatched = Promise.withResolvers<void>();
  const encoder = new TextEncoder();
  const { sources, chat } = await routedFixture((model, streaming) => {
    dispatched.resolve();
    if (!streaming) return new Promise(resolve => setTimeout(() => resolve(Response.json({ model, choices: [{ message: { content: 'slow reply' } }], usage: tokenUsage })), 65));
    return new Response(new ReadableStream({
      start(controller) {
        setTimeout(() => controller.enqueue(encoder.encode(sseFrame({ model, choices: [{ index: 0, delta: { content: 'slow ' } }] }))), 20);
        setTimeout(() => {
          controller.enqueue(encoder.encode([
            { choices: [{ index: 0, delta: { content: 'reply' }, finish_reason: 'stop' }] },
            { choices: [], usage: tokenUsage }, '[DONE]' as const
          ].map(sseFrame).join('')));
          controller.close();
        }, 65);
      }
    }), { headers: { 'Content-Type': 'text/event-stream' } });
  });
  try {
    const result = createLocalApp(sources).request('http://localhost:8788/v1/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(chat)
    });
    expect(await Promise.race([dispatched.promise, result])).toBeUndefined();
    await vi.advanceTimersByTimeAsync(65);
    const response = await result;
    expect(response.status).toBe(200);
    expect(response.headers.get('x-grunt-source')).toBe('beatapi');
    await expect(response.json()).resolves.toMatchObject({ choices: [{ message: { content: 'slow reply' } }] });
  } finally { await sources.close(); }
});

it.each([
  { label: 'provider acceptance deadline', acceptanceMs: 30, code: 'timeout', backoff: true },
  { label: 'request recovery deadline', acceptanceMs: 60, code: 'timeout', backoff: false },
  { label: 'caller cancellation', acceptanceMs: 30, code: 'cancelled', backoff: false },
  { label: 'caller cancellation after SSE headers', acceptanceMs: 30, code: 'cancelled', backoff: false, streaming: true }
])('classifies $label and retains pacing for a dispatched BeatAPI request', async ({ acceptanceMs, code, backoff, streaming }) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const dispatched = Promise.withResolvers<void>();
  const cancelStream = vi.fn();
  const { source, sources, chat, advance } = await routedFixture(() => {
    dispatched.resolve();
    if (streaming) return new Response(new ReadableStream({ cancel: cancelStream }), { headers: { 'Content-Type': 'text/event-stream' } });
    return new Promise(() => {});
  }, acceptanceMs);
  const complete = vi.spyOn(source, 'complete');
  const caller = new AbortController();
  try {
    const pending = sources.complete(chat, caller.signal).catch((error: unknown) => error);
    expect(await Promise.race([dispatched.promise, pending])).toBeUndefined();
    const adapterFailure = complete.mock.results[0]!.value.catch((error: unknown) => error);
    if (streaming) {
      await vi.advanceTimersByTimeAsync(20);
      advance(20_000);
    }
    if (code === 'cancelled') caller.abort();
    else await vi.advanceTimersByTimeAsync(45);
    const error = await adapterFailure;
    expect.soft(error).toMatchObject({ code });
    const result = await pending;
    if (code === 'cancelled') expect(result).toBe(caller.signal.reason);
    else if (backoff) expect(error).toMatchObject({ message: 'beatapi did not accept the request for 0.03 seconds' });
    else {
      expect(result).toMatchObject({ code: 'timeout', diagnostics: { failureReason: 'deadline' } });
      expect.soft(error).toBe(result);
    }
    const hold = sources.observationRoutes().find(row => row.id === 'beatapi')?.cooldown;
    expect.soft(hold?.reason === 'timeout').toBe(backoff);
    if (streaming) expect(cancelStream).toHaveBeenCalledOnce();
    expect(source.localLimit()).toEqual({ reason: 'local_pacing', retryAt: streaming ? 80_000 : 60_000 });
  } finally { await sources.close(); }
});
it('routes only the explicit free model through Grunt with provider-default output without spending signup credit', async () => {
  const f = fixture(sseReply(
    { model: BEATAPI_MODEL, choices: [{ index: 0, delta: { reasoning_content: 'thinking', content: 'hello' }, finish_reason: 'stop' }] },
    { choices: [], usage: { ...tokenUsage, prompt_tokens_details: { cached_tokens: 100 } } }, '[DONE]'
  ));
  const app = createLocalApp(new Sources([f.source]));
  const response = await app.request('http://localhost:8788/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request()) });
  expect(response.status).toBe(200);
  await expect(response.json()).resolves.toMatchObject({
    choices: [{ message: { content: 'hello', reasoning_content: 'thinking' } }],
    usage: { ...tokenUsage, prompt_tokens_details: { cached_tokens: 100 } }
  });
  const post = f.calls.find(c => c.init?.method === 'POST')!; expect(JSON.parse(String(post.init!.body))).toMatchObject({ model: BEATAPI_MODEL, stream: true, stream_options: { include_usage: true } });
  expect(JSON.parse(String(post.init!.body))).not.toHaveProperty('max_tokens');
  expect(f.calls.map(c => c.url.split('/').at(-1))).toEqual(['usage', 'completions', 'usage']);
  await expect(f.source.complete(request(), new AbortController().signal)).rejects.toMatchObject({ code: 'quota', retryAfter: 60, diagnostics: { failureReason: 'local_pacing' } }); expect(f.calls).toHaveLength(3);
  // The availability check that skips the paced route before dispatch reports the same local reason.
  const check = await withAvailabilityFailureCapture(async slot => ({ available: await f.source.available(), problem: slot.error }));
  expect(check).toMatchObject({ available: false, problem: { code: 'quota', retryAfter: 60, diagnostics: { failureReason: 'local_pacing' } } }); expect(f.calls).toHaveLength(3);
});
it('rotates the two vetted free models through Grunt only after one shared cooldown', async () => {
  const saved = poolGrant();
  await writeBeatAPIGrant(saved, directory);
  expect(await readBeatAPIGrant(directory)).toEqual(saved);
  const f = rotatingFixture();
  const sources = new Sources([f.source]);
  const app = createLocalApp(sources);
  const chat = () => app.request('http://localhost:8788/v1/chat/completions', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request())
  });
  for (const model of [BEATAPI_MODEL, BEATAPI_GLM_MODEL, BEATAPI_MODEL]) {
    const response = await chat();
    expect(response.status).toBe(200);
    expect((await response.json()).usage.prompt_tokens).toBe(210081);
    expect(f.dispatched.at(-1)).toBe(model);
    await expect(f.source.complete(request(), new AbortController().signal)).rejects.toMatchObject({ code: 'quota', retryAfter: 60 });
    expect(await f.source.available()).toBe(false);
    expect(await sources.signupCandidate(f.source)).toBe(false);
    f.advance(60_000);
  }
  expect(f.dispatched).toEqual([BEATAPI_MODEL, BEATAPI_GLM_MODEL, BEATAPI_MODEL]);
  await rm(beatapiGrantPath(directory));
  expect(await sources.signupCandidate(f.source)).toBe(true);
  await sources.close();
});
it('keeps an existing receipt pinned to DeepSeek after each successful request', async () => {
  await writeBeatAPIGrant(grant(), directory);
  const f = rotatingFixture();
  const signal = new AbortController().signal;
  await f.source.complete(request(), signal);
  f.advance(60_000);
  await f.source.complete(request(), signal);
  expect(f.dispatched).toEqual([BEATAPI_MODEL, BEATAPI_MODEL]);
});

it('uses GLM consistently for tool turns on a pool grant', async () => {
  await writeBeatAPIGrant(poolGrant(), directory);
  const f = rotatingFixture();
  const signal = AbortSignal.timeout(5000);
  try {
    await f.source.complete({ ...request(), tools: [readTool] }, signal);
    f.advance(60_000);
    await f.source.complete({ ...request(), tools: [readTool] }, signal);
    expect(f.dispatched).toEqual([BEATAPI_GLM_MODEL, BEATAPI_GLM_MODEL]);
  } finally {
    await f.source.close();
  }
});
it('rejects unordered, duplicate, missing, and unverified models in a pool receipt', async () => {
  for (const models of [[BEATAPI_GLM_MODEL, BEATAPI_MODEL], [BEATAPI_MODEL, BEATAPI_MODEL], [BEATAPI_MODEL], [BEATAPI_MODEL, 'glm-5.3-flash'], [...BEATAPI_MODELS, 'hy4-flash-free']]) {
    await expect(writeBeatAPIGrant({ ...poolGrant(), models } as unknown as BeatAPIGrant, directory)).rejects.toMatchObject({ code: 'logged_out' });
  }
});
it('respects a shared GLM quota response without retrying or advancing the model', async () => {
  await writeBeatAPIGrant(poolGrant(), directory);
  const f = rotatingFixture(model => model === BEATAPI_GLM_MODEL
    ? new Response(null, { status: 429, headers: { 'Retry-After': '91' } }) : completion({ model }));
  const signal = new AbortController().signal;
  await f.source.complete(request(), signal);
  f.advance(60_000);
  await expect(f.source.complete(request(), signal)).rejects.toMatchObject({ code: 'quota', retryAfter: 91 });
  await expect(f.source.complete(request(), signal)).rejects.toMatchObject({ code: 'quota', retryAfter: 91 });
  expect(f.dispatched).toEqual([BEATAPI_MODEL, BEATAPI_GLM_MODEL, BEATAPI_GLM_MODEL]);
});
it.each([
  ['HTTP 429', () => new Response(null, { status: 429 })],
  ['HTTP 200 body 429', () => Response.json({ error: { message: 'rate limited', code: 429 } })]
])('backs off a BeatAPI %s without Retry-After', async (_label, limited) => {
  await writeBeatAPIGrant(poolGrant(), directory);
  const f = rotatingFixture(limited);
  const failures: SourceError[] = [];
  for (let i = 0; i < 3; i++) {
    const failure = await f.source.complete(request(), new AbortController().signal).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: 'quota', retryAfter: undefined, rateLimited: true, failureCause: 'transient' });
    failures.push(failure as SourceError);
  }
  expect(await cooldownsAfter('beatapi', failures)).toEqual([60, 120, 240]);
});
it.each(
  [404, 410].flatMap(status => BEATAPI_MODELS.map(model => ({ status, model })))
)('refreshes the catalog and retries when $model returned HTTP $status', async ({ status, model }) => {
  await writeBeatAPIGrant(poolGrant(), directory);
  const f = rotatingFixture(selectedModel => selectedModel === model
    ? new Response(null, { status }) : completion({ model: selectedModel }));
  const signal = new AbortController().signal;
  const otherModel = model === BEATAPI_MODEL ? BEATAPI_GLM_MODEL : BEATAPI_MODEL;
  const dispatched = [];
  if (model === BEATAPI_GLM_MODEL) {
    await f.source.complete(request(), signal);
    dispatched.push(otherModel);
    f.advance(60_000);
  }
  await expect(f.source.complete(request(), signal)).resolves.toMatchObject({ text: 'hello' });
  expect(f.dispatched).toEqual([...dispatched, model, otherModel]);
});
it('does not advance the model when a legacy receipt receives HTTP 404', async () => {
  await writeBeatAPIGrant(grant(), directory);
  const f = rotatingFixture(() => new Response(null, { status: 404 }));
  const signal = new AbortController().signal;
  for (const attempt of [1, 2]) {
    await expect(f.source.complete(request(), signal)).rejects.toMatchObject({ code: 'upstream', diagnostics: { httpStatus: 404 } });
    expect(f.dispatched).toHaveLength(attempt);
  }
  expect(f.dispatched).toEqual([BEATAPI_MODEL, BEATAPI_MODEL]);
});
it('rejects the other approved alias as a response to the selected model', async () => {
  await writeBeatAPIGrant(poolGrant(), directory);
  const f = rotatingFixture(() => completion());
  const signal = new AbortController().signal;
  await f.source.complete(request(), signal);
  f.advance(60_000);
  await expect(f.source.complete(request(), signal)).rejects.toThrow('BeatAPI returned an unverified free model identity');
  expect(f.dispatched).toEqual([BEATAPI_MODEL, BEATAPI_GLM_MODEL]);
});
it.each([
  { label: 'a stalled transport', code: 'timeout', respond: () => new Promise<Response>(() => {}) },
  { label: 'an upstream gateway timeout', code: 'upstream', respond: () => new Response(null, { status: 504 }) }
])('preserves the shared cooldown after $label without advancing the model', async ({ code, respond }) => {
  await writeBeatAPIGrant(poolGrant(), directory);
  const f = rotatingFixture(respond, 200);
  const signal = new AbortController().signal;
  await expect(f.source.complete(request(), signal)).rejects.toMatchObject({ code });
  await expect(f.source.complete(request(), signal)).rejects.toMatchObject({ code: 'quota', retryAfter: 60 });
  expect(f.dispatched).toEqual([BEATAPI_MODEL]);
  f.advance(60_000);
  await expect(f.source.complete(request(), signal)).rejects.toMatchObject({ code });
  expect(f.dispatched).toEqual([BEATAPI_MODEL, BEATAPI_MODEL]);
});
it('availability performs nonbillable checks only and zero balance is supported', async () => {
  const fetcher = vi.fn(async () => new Response(JSON.stringify(usage(0))));
  const source = new BeatAPI({ registry: () => registryWithPool('beatapi', BEATAPI_MODELS), directory, loadGrant: async () => ({ ...grant(), baseline_balance: 0, credit_provenance: 'zero' }), fetcher: withModels(fetcher) });
  expect(await source.available()).toBe(true); expect(fetcher).toHaveBeenCalledTimes(1); expect(String(fetcher.mock.calls[0]?.[0] ?? '')).not.toContain('completions');
});
it.each([{ settled: 1 }, { balance: 3 }, { extra: { lifetime_paid: 10 } }, { extra: { payment_method_present: true } }, { extra: { auto_recharge: true } }])('rejects paid or billed account metadata %j before inference', async ({ balance, settled, extra }) => {
  const f = fixture(completion(), [usage(balance ?? 2, settled ?? 0, extra)]);
  await expect(f.source.complete(request(), new AbortController().signal)).rejects.toMatchObject({ code: 'refused' }); expect(f.calls).toHaveLength(1);
});
it('rejects a change in balance after inference', async () => {
  const f = fixture(completion(), [usage(), usage(1.99)]);
  await expect(f.source.complete(request(), new AbortController().signal)).rejects.toMatchObject({ code: 'refused', message: expect.stringContaining('changed the account balance') });
  expect(f.calls.map(({ url }) => url.split('/').at(-1))).toEqual(['usage', 'completions', 'usage']);
});
it.each([
  { label: 'changed', balance: 1.99, message: 'BeatAPI free request changed the account balance; routing stopped' },
  { label: 'unchanged', balance: 2, message: 'Provider refused the prompt' }
])('checks for a $label balance after an SSE policy refusal', async ({ balance, message }) => {
  const f = fixture(sseReply({ error: { code: 'content_policy' } }), [usage(), usage(balance)]);
  const sources = new Sources([f.source]);
  try {
    const response = await createLocalApp(sources).request('http://localhost:8788/v1/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request())
    });
    expect(response.status).toBe(424);
    expect(await response.json()).toMatchObject({ error: { message: expect.stringContaining(message) } });
    expect(f.calls.map(({ url }) => url.split('/').at(-1))).toEqual(['usage', 'completions', 'usage']);
  } finally { await sources.close(); }
});
it.each(['cost', 'total_cost', 'credits_charged'])('rejects charged stream usage for %s even when a later frame reports zero', async field => {
  const f = fixture(sseReply(
    { model: BEATAPI_MODEL, choices: [{ index: 0, delta: { content: 'hello' }, finish_reason: 'stop' }] },
    { choices: [], usage: { ...tokenUsage, [field]: 1 } },
    { choices: [], usage: { ...tokenUsage, [field]: 0 } }, '[DONE]'
  ));
  await expect(f.source.complete(request(), AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'refused', diagnostics: { failureReason: 'completion_billing' } });
  expect(f.calls.map(({ url }) => url.split('/').at(-1))).toEqual(['usage', 'completions', 'usage']);
});
it('rejects a stream without token usage even when the balance is unchanged', async () => {
  const f = fixture(sseReply({ model: BEATAPI_MODEL, choices: [{ index: 0, delta: { content: 'hello' }, finish_reason: 'stop' }] }, '[DONE]'));
  await expect(f.source.complete(request(), AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'upstream', diagnostics: { failureReason: 'completion_usage' } });
});
it.each(['deepseek-v4.1-flash', 'deepseek-flash', 'glm-5.3-flash-free'])('rejects an unverified response model %s', async model => {
  const f = fixture(completion({ model })); await expect(f.source.complete(request(), new AbortController().signal)).rejects.toMatchObject({ code: 'upstream' });
});
it('returns rate failures immediately and allows router fallback', async () => {
  const fetcher = vi.fn(async (url: unknown) => String(url).endsWith('/usage') ? new Response(JSON.stringify(usage())) : new Response('upstream-secret-never-echo', { status: 429, headers: { 'Retry-After': '91' } }));
  const source = new BeatAPI({ registry: () => registryWithPool('beatapi', BEATAPI_MODELS), directory, loadGrant: async () => grant(), fetcher });
  await expect(source.complete(request(), new AbortController().signal)).rejects.toMatchObject({ code: 'quota', retryAfter: 91 });
  const next = { id: 'next', available: async () => true, complete: vi.fn(async () => ({ text: 'fallback' })) };
  expect(await new Sources([source, next]).complete({ ...request(), model: 'grunt' }, new AbortController().signal)).toEqual({ text: 'fallback' }); expect(fetcher).toHaveBeenCalledTimes(4);
});
it('uses the native free-account cooldown when the rate-limit response omits a header', async () => {
  const fixture = rotatingFixture(() => Response.json({ error: { code: 'rate_limit_exceeded', retry_after_seconds: 60 } }, { status: 429 }));
  await writeBeatAPIGrant(poolGrant(), directory);
  try {
    await expect(fixture.source.complete(request(), AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'quota', retryAfter: 60 });
    expect(fixture.dispatched).toEqual([BEATAPI_MODEL]);
  } finally {
    await fixture.source.close();
  }
});
const readTool = { type: 'function' as const, function: { name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false } } };
const readCall = { id: 'call_1', type: 'function' as const, function: { name: 'read_file', arguments: '{"path":"a.ts"}' } };

it('forwards native function calls and client results on the paced free route', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const start = Date.now();
  const messages = [{ role: 'user', content: 'read a.ts' }];
  const history = [...messages, { role: 'assistant', content: '', tool_calls: [readCall] }, { role: 'tool', content: 'VERIFIED', tool_call_id: readCall.id }];
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    if (String(url).endsWith('/usage')) return Response.json(usage());
    const payload = JSON.parse(String(init?.body));
    if (payload.messages.at(-1).role === 'tool') return completion({ delta: { content: 'VERIFIED' } });
    return sseReply(
      { model: BEATAPI_MODEL, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, ...readCall, function: { name: 'read_file', arguments: '{"path":' } }] } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"a.ts"}' } }] }, finish_reason: 'tool_calls' }] },
      { choices: [], usage: tokenUsage }, '[DONE]'
    );
  });
  const source = new BeatAPI({ registry: () => registryWithPool('beatapi', BEATAPI_MODELS), directory, loadGrant: async () => grant(), fetcher: withModels(fetcher) });
  const sources = new Sources([source]);
  const app = createLocalApp(sources);
  const namedRead = { type: 'function', function: { name: readTool.function.name } };
  const tools = [readTool, { ...readTool, function: { ...readTool.function, name: 'list_files' } }];
  const complete = (turns: typeof history, tool_choice: typeof namedRead | 'auto') => app.request('http://localhost:8788/v1/chat/completions', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'beatapi', messages: turns, tools, tool_choice })
  });
  try {
    expect(source.supportsFunctionTools).toBe(true);
    expect(source.metadataOnlyMaintenance).toBe(true);
    const invalid = await complete([{ role: 'tool', content: 'fake', tool_call_id: 'invented' }], 'auto');
    expect(invalid.status).toBe(424);
    expect(fetcher.mock.calls.every(([, init]) => init?.method !== 'POST')).toBe(true);

    const first = await complete(messages, namedRead);
    expect(first.status).toBe(200);
    await expect(first.json()).resolves.toMatchObject({ choices: [{ message: { tool_calls: [readCall] } }] });

    const early = await complete(history, 'auto');
    expect(early.status).toBe(429);
    expect(early.headers.get('retry-after')).toBe('60');
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);

    vi.setSystemTime(start + 60_000);
    const final = await complete(history, 'auto');
    expect(final.status).toBe(200);
    await expect(final.json()).resolves.toMatchObject({ choices: [{ message: { content: 'VERIFIED' } }] });
    const posts = fetcher.mock.calls.filter(([, init]) => init?.method === 'POST').map(([, init]) => JSON.parse(String(init?.body)));
    expect(posts).toMatchObject([
      { model: BEATAPI_MODEL, messages, tools, tool_choice: namedRead, thinking: { type: 'disabled' }, stream: true },
      { model: BEATAPI_MODEL, messages: history, tools, thinking: { type: 'disabled' }, stream: true }
    ]);
  } finally {
    await sources.close();
  }
});

it('allows null function fields in text replies and rejects unsolicited calls', async () => {
  // Upstream plain-text replies carrying explicit null tool_calls / function_call fields remain valid.
  for (const nullFields of [{ tool_calls: null }, { function_call: null }, { tool_calls: null, function_call: null }]) {
    const nullFixture = fixture(completion({ delta: { content: 'READY', ...nullFields } }));
    const nullSources = new Sources([nullFixture.source]);
    try {
      const res = await createLocalApp(nullSources).request('http://localhost:8788/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'beatapi', messages: [{ role: 'user', content: 'hello' }] })
      });
      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toMatchObject({ choices: [{ message: { content: 'READY' } }] });
    } finally {
      await nullSources.close();
    }
  }

  // Unsolicited upstream tool calls or legacy function_call payloads on a plain-text request are rejected.
  for (const unsolicited of [
    { content: null, tool_calls: [{ index: 0, ...readCall }] },
    { content: 'READY', function_call: { name: 'read_file', arguments: '{"path":"a.ts"}' } }
  ]) {
    const unexpected = fixture(completion({ delta: unsolicited }));
    await expect(unexpected.source.complete(request(), new AbortController().signal))
      .rejects.toMatchObject({ code: 'upstream', message: 'BeatAPI returned unexpected or invalid function calls' });
  }
});
it('keeps truncated stream text and drops the unfinished function call', async () => {
  const f = fixture(sseReply(
    { model: BEATAPI_MODEL, choices: [{ index: 0, delta: {
      content: 'partial reply', tool_calls: [{ index: 0, id: readCall.id, function: { name: 'read_file', arguments: '{"path":' } }]
    }, finish_reason: 'length' }] },
    { usage: tokenUsage }, '[DONE]'
  ));
  const reply = await f.source.complete({ ...request(), tools: [readTool] }, AbortSignal.timeout(1000));
  expect(reply).toMatchObject({ text: 'partial reply', finishReason: 'length', inputTokens: tokenUsage.prompt_tokens, outputTokens: tokenUsage.completion_tokens });
  expect(reply.calls).toBeUndefined();
});
it('cancels stalled body reads and sanitizes upstream failures', async () => {
  const controller = new AbortController();
  const fetcher = vi.fn(async () => new Response(new ReadableStream({ start() {} })));
  const source = new BeatAPI({ registry: () => registryWithPool('beatapi', BEATAPI_MODELS), directory, loadGrant: async () => grant(), fetcher });
  const pending = source.complete(request(), controller.signal); await vi.waitFor(() => expect(fetcher).toHaveBeenCalled()); controller.abort(); await expect(pending).rejects.toBeDefined(); await source.close();
  const broken = new BeatAPI({ registry: () => registryWithPool('beatapi', BEATAPI_MODELS), directory, loadGrant: async () => grant(), fetcher: async () => { throw new Error('sk-secret private payload'); } });
  await expect(broken.complete(request(), new AbortController().signal)).rejects.toThrow('BeatAPI account check failed');
});
it('enforces shutdown and request timeouts during metadata fetch', async () => {
  const fetcher = vi.fn(async () => new Promise<Response>(() => {}));
  const source = new BeatAPI({ registry: () => registryWithPool('beatapi', BEATAPI_MODELS), directory, loadGrant: async () => grant(), fetcher });
  const pending = source.complete(request(), new AbortController().signal); await vi.waitFor(() => expect(fetcher).toHaveBeenCalled()); await source.close(); await expect(pending).rejects.toMatchObject({ code: 'cancelled' });
  const timed = new BeatAPI({ registry: () => registryWithPool('beatapi', BEATAPI_MODELS), directory, loadGrant: async () => grant(), fetcher, timeout: 5 }); await expect(timed.complete(request(), new AbortController().signal)).rejects.toMatchObject({ code: 'timeout' });
});
it('bounds upstream response size', async () => {
  const fetcher = vi.fn(async () => new Response('sk-secret', { headers: { 'Content-Length': '999999999' } }));
  const source = new BeatAPI({ registry: () => registryWithPool('beatapi', BEATAPI_MODELS), directory, loadGrant: async () => grant(), fetcher }); await expect(source.complete(request(), new AbortController().signal)).rejects.toThrow('supported size');
});
it('writes private receipts and rejects links, modes, stale billing and arbitrary grant hosts', async () => {
  const saved = grant(); await writeBeatAPIGrant(saved, directory); expect(await readBeatAPIGrant(directory)).toEqual(saved); expect((await readFile(beatapiGrantPath(directory), 'utf8'))).toContain('synthetic-private-grant');
  await chmod(beatapiGrantPath(directory), 0o644); await expect(readBeatAPIGrant(directory)).rejects.toMatchObject({ code: 'logged_out' });
  await rm(beatapiGrantPath(directory)); await symlink(join(directory, 'data-sharing-consent.json'), beatapiGrantPath(directory)); await expect(readBeatAPIGrant(directory)).rejects.toMatchObject({ code: 'logged_out' });
  await expect(writeBeatAPIGrant({ ...grant(), lifetime_paid: 5 } as unknown as BeatAPIGrant, directory)).rejects.toMatchObject({ code: 'logged_out' });
  for (const bad of ['https://attacker.invalid/v1', 'https://api.beatapi.io/v1', 'https://api.beatapi.io:8443', 'https://api.beatapi.io.evil.test', 'http://api.beatapi.io', 'https://user:pass@api.beatapi.io', 'https://api.beatapi.io?k=1', 'https://api.beatapi.io#frag']) {
    await expect(writeBeatAPIGrant({ ...grant(), base_url: bad }, directory)).rejects.toMatchObject({ code: 'logged_out' });
  }
});

it('accepts direct verified HTTPS origin api.beatapi.io without copying the raw key into beatapi.json', async () => {
  const direct: BeatAPIGrant = { ...poolGrant(), base_url: BEATAPI_ORIGIN, token: 'synthetic-direct-beatapi-key' };
  await writeBeatAPIGrant(direct, directory);
  expect(await readFile(beatapiGrantPath(directory), 'utf8')).not.toContain('synthetic-direct-beatapi-key');
  expect(await readBeatAPIGrant(directory)).toEqual(direct);
  const calls: string[] = [];
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    calls.push(String(url));
    expect(String(url).startsWith(BEATAPI_ORIGIN)).toBe(true);
    expect(String(url)).not.toContain('trusty-squire-api.fly.dev');
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer synthetic-direct-beatapi-key');
    if (String(url).endsWith('/models')) return modelsReply();
    return String(url).endsWith('/usage') ? Response.json(usage()) : completion();
  });
  const source = new BeatAPI({ registry: () => registryWithPool('beatapi', BEATAPI_MODELS), directory, fetcher });
  try {
    const reply = await source.complete(request(), AbortSignal.timeout(1000));
    expect(reply.text).toBe('hello');
    expect(calls).toEqual([
      `${BEATAPI_ORIGIN}/v1/usage`,
      `${BEATAPI_ORIGIN}/v1/models`,
      `${BEATAPI_ORIGIN}/v1/chat/completions`,
      `${BEATAPI_ORIGIN}/v1/usage`
    ]);
  } finally { await source.close(); }
});

it('sanitizes cancellation reasons and times out a stalled inference fetch', async () => {
  const cancelled = new AbortController(); cancelled.abort('sk-cancel-secret'); const f = fixture();
  await expect(f.source.complete(request(), cancelled.signal)).rejects.toThrow('BeatAPI request cancelled'); expect(f.calls).toHaveLength(0);
  const fetcher = vi.fn(async (url: unknown) => String(url).endsWith('/usage') ? new Response(JSON.stringify(usage())) : new Promise<Response>(() => {}));
  const source = new BeatAPI({ registry: () => registryWithPool('beatapi', BEATAPI_MODELS), directory, loadGrant: async () => grant(), fetcher, timeout: 20 });
  await expect(source.complete(request(), new AbortController().signal)).rejects.toMatchObject({ code: 'timeout' });
});
it('shares a single fixed deadline across preflight and active stream and records the verified credential version', async () => {
  const encoder = new TextEncoder();
  // The request deadline is a signal the test fires, so the test decides exactly when the deadline passes.
  // The account checks' own timeouts never fire here, so only the request deadline can end the preflight.
  const deadlines: AbortController[] = [];
  const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
    if (ms !== 60) return new AbortController().signal;
    const deadline = new AbortController();
    deadlines.push(deadline);
    return deadline.signal;
  });
  const expire = () => deadlines.at(-1)!.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
  try {
    // Phase 1: the deadline passes while the account preflight is still waiting.
    const preflightEntered = Promise.withResolvers<void>();
    const preflightFetcher = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).endsWith('/usage')) {
        preflightEntered.resolve();
        await new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true }));
      }
      return modelsReply();
    });
    const inPreflight = new BeatAPI({ registry: () => registryWithPool('beatapi', BEATAPI_MODELS), directory, loadGrant: async () => grant(), fetcher: preflightFetcher, timeout: 60 });
    const preflightRun = inPreflight.complete(request(), new AbortController().signal);
    await preflightEntered.promise;
    expect(deadlines).toHaveLength(1);
    expire();
    await expect(preflightRun).rejects.toMatchObject({ code: 'timeout' });

    // Phase 2: the same single deadline, started before preflight, still bounds the stream reader. The stream
    // hands out one SSE chunk, then holds the reader's next read open until the deadline passes.
    deadlines.length = 0;
    const releasePreflight = Promise.withResolvers<void>();
    const nextReadRequested = Promise.withResolvers<void>();
    const streamCancelled = Promise.withResolvers<unknown>();
    let pulls = 0;
    const streamFetcher = vi.fn<typeof fetch>(async url => {
      if (String(url).endsWith('/usage')) { await releasePreflight.promise; return new Response(JSON.stringify(usage())); }
      if (String(url).endsWith('/models')) return modelsReply();
      const active = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (++pulls === 1) {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ model: BEATAPI_MODEL, choices: [{ index: 0, delta: { content: 'a' } }] })}\n\n`));
            return;
          }
          nextReadRequested.resolve();
          return new Promise<void>(() => {});
        },
        cancel(reason) { streamCancelled.resolve(reason); }
      }, { highWaterMark: 0 });
      return new Response(active, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    });
    const timed = new BeatAPI({ registry: () => registryWithPool('beatapi', BEATAPI_MODELS), directory, loadGrant: async () => grant(), fetcher: streamFetcher, timeout: 60 });
    const streamRun = timed.complete(request(), new AbortController().signal);
    await vi.waitFor(() => expect(streamFetcher).toHaveBeenCalled());
    expect(deadlines).toHaveLength(1);
    releasePreflight.resolve();
    // The reader consumed the first chunk and is waiting on the next one.
    await nextReadRequested.promise;
    // Neither the preflight nor stream progress started a new deadline.
    expect(deadlines).toHaveLength(1);
    expire();
    await expect(streamRun).rejects.toMatchObject({ code: 'timeout' });
    await streamCancelled.promise;
  } finally {
    timeoutSpy.mockRestore();
  }

  const recorded: Array<{ id: string; version: string }> = [];
  const f = fixture();
  await withVerifiedCredentialCapture((id, version) => recorded.push({ id, version }), () =>
    f.source.complete(request(), AbortSignal.timeout(1000)));
  expect(recorded).toContainEqual({ id: 'beatapi', version: credentialFingerprint(grant()) });
});
it('rejects expired account verification before inference', async () => {
  const fetcher = vi.fn(async () => new Response(JSON.stringify(usage())));
  const source = new BeatAPI({ registry: () => registryWithPool('beatapi', BEATAPI_MODELS), directory, fetcher: withModels(fetcher), loadGrant: async () => ({ ...grant(), verified_at: '2020-01-01T00:00:00.000Z' }) });
  await expect(source.complete(request(), new AbortController().signal)).rejects.toMatchObject({ code: 'logged_out' }); expect(fetcher).not.toHaveBeenCalled();
});

it('configures slowUpstream escalation and detects HTTP 200 error envelopes', async () => {
  const f = fixture(Response.json({ error: { message: 'upstream failed', code: 502 } }));
  expect(f.source.slowUpstream).toEqual({ baseSeconds: 180, maxSeconds: 7200 });
  await expect(f.source.complete(request(), AbortSignal.timeout(1000))).rejects.toMatchObject({
    code: 'upstream',
    diagnostics: { httpStatus: 200, failureReason: 'response_body' }
  });
});
it('classifies HTTP 200 JSON and plain-text HTTP 400 prompt-policy refusals without fallback', async () => {
  const f = fixture(Response.json({ error: { code: 'content_policy', message: 'prompt rejected' } }));
  await expect(f.source.complete(request(), AbortSignal.timeout(1000))).rejects.toBeInstanceOf(PromptPolicyRefusal);
  await writeBeatAPIGrant(poolGrant(), directory);
  const plain = rotatingFixture(() => new Response('Prompt policy refused for safety', { status: 400, headers: { 'Content-Type': 'text/plain' } }));
  const next: Source = { id: 'next', supportsFunctionTools: true, available: async () => true, complete: vi.fn(async () => ({ text: 'fallback' })) };
  const pool = new Sources([plain.source, next]);
  try {
    await expect(pool.complete({ ...request(), model: 'grunt' }, AbortSignal.timeout(1000))).rejects.toMatchObject({
      code: 'refused',
      replay: 'unsafe',
      message: expect.stringContaining('BeatAPI refused the prompt')
    });
    expect(next.complete).not.toHaveBeenCalled();
  } finally {
    await pool.close();
  }
});

it('forwards the live local limit through the BeatAPI wrappers', async () => {
  await writeBeatAPIGrant(poolGrant(), directory);
  const dispatched = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<Response>();
  const { source, advance } = rotatingFixture(() => {
    dispatched.resolve();
    return reply.promise;
  });
  const wrapped = wrapBeatAPI(source, () => registryWithPool('beatapi', BEATAPI_MODELS));
  expect(wrapped.localLimit?.()).toBeUndefined();
  const answer = completion();
  const pending = wrapped.complete(request(), AbortSignal.timeout(1000));
  try {
    await Promise.race([dispatched.promise, pending]);
    expect.soft(wrapped.localLimit?.()).toEqual({ reason: 'local_busy' });
    reply.resolve(answer);
    await pending;
    expect(wrapped.localLimit?.()).toEqual({ reason: 'local_pacing', retryAt: 60_000 });
    advance(60_000);
    expect(wrapped.localLimit?.()).toBeUndefined();
  } finally {
    reply.resolve(answer);
    await wrapped.close?.();
  }
});

it('skips locally paced wrapped BeatAPI before dispatch during automatic routing and surfaces remaining pacing wait when all routes are busy', async () => {
  let now = Date.now() - 120_000;
  const timedGrant = () => ({ ...grant(), verified_at: new Date(now).toISOString() });
  const registry = admitListed({
    ...bundledRegistry,
    adapters: bundledRegistry.adapters.filter(entry => entry.id === 'beatapi' || entry.id === 'livekit').map(entry => ({
      ...entry,
      weight: entry.id === 'beatapi' ? 1 : 0.01,
      fit: 'possible' as const,
      ...(entry.id === 'beatapi' ? { models: [...BEATAPI_MODELS] } : {})
    }))
  });
  let beatPosts = 0;
  const beat = new BeatAPI({
    registry: () => registry,
    directory,
    now: () => now,
    loadGrant: async () => timedGrant(),
    fetcher: withModels(vi.fn<typeof fetch>(async (_url, init) => {
      if (init?.method === 'POST') beatPosts++;
      return init?.method === 'POST' ? completion({ delta: { content: 'from-beatapi' } }) : Response.json(usage());
    }))
  });
  let fallbackQuota = false;
  const fallback: Source = {
    id: 'livekit',
    supportsFunctionTools: true,
    available: async () => true,
    complete: vi.fn(async () => {
      if (fallbackQuota) throw new SourceError('quota', 'Provider rate limited', 300, undefined, { httpStatus: 429 });
      return { text: 'from-fallback', inputTokens: 12, outputTokens: 4 };
    })
  };
  const diagDir = join(await realpath(directory), 'paced-routing-diagnostics');
  const store = await DiagnosticsStore.open({ directory: diagDir, now: () => now });
  const sources = new Sources([wrapBeatAPI(beat, () => registry), fallback], { registry: () => registry, now: () => now, random: () => 0 });
  sources.setDiagnostics(store);
  const app = createLocalApp(sources);
  const cwd = await realpath(directory);
  const send = (model: string, sessionId: string, messages: { role: string; content: string }[]) =>
    app.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-session-id': sessionId },
      body: JSON.stringify({ model, cwd, messages })
    });

  const soleStore = await DiagnosticsStore.open({ directory: join(await realpath(directory), 'sole-paced-diagnostics'), now: () => now });
  const soleRegistry = admitListed({ ...registry, adapters: registry.adapters.filter(entry => entry.id === 'beatapi') });
  const soleBeat = new BeatAPI({
    registry: () => soleRegistry,
    directory,
    now: () => now,
    loadGrant: async () => timedGrant(),
    fetcher: withModels(vi.fn<typeof fetch>(async (_url, init) =>
      init?.method === 'POST' ? completion({ delta: { content: 'sole-beatapi' } }) : Response.json(usage())))
  });
  const soleSources = new Sources([wrapBeatAPI(soleBeat, () => soleRegistry)], { registry: () => soleRegistry, now: () => now, random: () => 0 });
  soleSources.setDiagnostics(soleStore);
  const soleApp = createLocalApp(soleSources);

  try {
    for (const entry of sources.sources) await sources.observation.available(entry);
    await soleSources.observation.available(soleBeat);
    const first = await send('grunt', 'session-sticky', [{ role: 'user', content: 'turn 1' }]);
    expect(first.status).toBe(200);
    expect(first.headers.get('x-grunt-source')).toBe('beatapi');
    expect(beatPosts).toBe(1);

    // Match the live follow-up interval, while the sticky binding and cached availability are still fresh.
    const pacingEndsAt = now + 60_000;
    now += 3_000;
    const statusResponse = await app.request('http://127.0.0.1:8788/v1/status');
    expect(statusResponse.status).toBe(200);
    const { sources: rows }: ReturnType<Sources['status']> = await statusResponse.json();
    expect.soft(rows.find(row => row.id === 'beatapi')).toMatchObject({
      state: 'limited',
      routable: false,
      toolRoutable: false,
      retryAt: pacingEndsAt,
      detail: expect.stringContaining('not provider quota')
    });

    const stickySecond = await send('grunt', 'session-sticky', [
      { role: 'user', content: 'turn 1' },
      { role: 'assistant', content: 'from-beatapi' },
      { role: 'user', content: 'turn 2' }
    ]);
    expect(stickySecond.status).toBe(200);
    expect(stickySecond.headers.get('x-grunt-source')).toBe('livekit');

    const freshSession = await send('grunt', 'session-fresh', [{ role: 'user', content: 'fresh turn' }]);
    expect(freshSession.status).toBe(200);
    expect(freshSession.headers.get('x-grunt-source')).toBe('livekit');
    expect(beatPosts).toBe(1);

    for (const response of [stickySecond, freshSession]) {
      const trace = await store.trace(response.headers.get('x-grunt-request-id')!);
      const beatEvents = trace.events.filter(event => event.source === 'beatapi');
      const dispatchEvents = beatEvents.filter(event => event.type === 'route.selection' || event.type === 'attempt.start' || event.type === 'attempt.finish');
      expect.soft(dispatchEvents).toEqual([]);
      expect(beatEvents).toContainEqual(expect.objectContaining({
        type: 'route.skip',
        reason: 'cooldown',
        failureReason: 'local_pacing'
      }));
    }
    expect.soft((await store.summary()).attempts.failed).toBe(0);

    // Explicit direct calls to model="beatapi" still enforce BeatAPI.complete()'s local_pacing error.
    const explicitPaced = await send('beatapi', 'session-explicit', [{ role: 'user', content: 'direct call' }]);
    expect(explicitPaced.status).toBe(429);
    expect(explicitPaced.headers.get('retry-after')).toBe('57');

    // When the fallback route hits a 300s quota limit while BeatAPI has 57s of local pacing left,
    // automatic routing surfaces BeatAPI's shorter remaining pacing seconds without burning a BeatAPI attempt.
    fallbackQuota = true;
    const fallbackBurn = await send('grunt', 'session-exhaust', [{ role: 'user', content: 'exhaust fallback' }]);
    expect(fallbackBurn.status).toBe(429);
    expect(fallbackBurn.headers.get('retry-after')).toBe('57');
    const allBusy = await send('grunt', 'session-all-busy', [{ role: 'user', content: 'all busy' }]);
    expect(allBusy.status).toBe(429);
    expect(allBusy.headers.get('retry-after')).toBe('57');
    const allBusyTrace = await store.trace(allBusy.headers.get('x-grunt-request-id')!);
    expect(allBusyTrace.events.some(event => event.source === 'beatapi' && event.type === 'attempt.start')).toBe(false);

    // A sole paced BeatAPI route also reports its remaining local pacing wait rather than generic 503 or setup failure.
    const soleFirst = await soleApp.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'grunt', cwd, messages: [{ role: 'user', content: 'sole 1' }] })
    });
    expect(soleFirst.status).toBe(200);
    now += 20_000;
    const solePaced = await soleApp.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'grunt', cwd, messages: [{ role: 'user', content: 'sole 2' }] })
    });
    expect(solePaced.status).toBe(429);
    expect(solePaced.headers.get('retry-after')).toBe('40');
    await expect(solePaced.json()).resolves.toMatchObject({
      error: { message: expect.stringContaining('not provider quota') }
    });
    expect((await soleStore.summary()).attempts.failed).toBe(0);

    // Once BeatAPI's 60s local pacing window elapses, BeatAPI is routable again.
    now += 45_000;
    const recovered = await send('grunt', 'session-recovered', [{ role: 'user', content: 'after cooldown' }]);
    expect(recovered.status).toBe(200);
    expect(recovered.headers.get('x-grunt-source')).toBe('beatapi');
    expect(beatPosts).toBe(2);
  } finally {
    await soleSources.close();
    await soleStore.close();
    await sources.close();
    await store.close();
  }
});

it.skipIf(process.platform === 'win32')('rejects FIFO grants promptly so availability, cancellation and shutdown cannot block', async () => {
  execFileSync('mkfifo', ['-m', '600', beatapiGrantPath(directory)]);
  await expect(readBeatAPIGrant(directory)).rejects.toMatchObject({ code: 'logged_out' });
  const fetcher = vi.fn(async () => new Response(JSON.stringify(usage()))), source = new BeatAPI({ registry: () => registryWithPool('beatapi', BEATAPI_MODELS), directory, fetcher });
  expect(await source.available()).toBe(false);
  const controller = new AbortController(), pending = source.complete(request(), controller.signal);
  const cancelled = expect(pending).rejects.toMatchObject({ code: 'cancelled' }); controller.abort('synthetic cancellation');
  await cancelled; await source.close(); expect(fetcher).not.toHaveBeenCalled();
}, 1000);

it('selects ranked verified -free models dynamically under bundledRegistry while rejecting paid rows', async () => {
  const dispatched: string[] = [];
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    if (String(url).endsWith('/usage')) return Response.json(usage());
    if (String(url).endsWith('/models')) {
      return Response.json({
        data: [
          { id: 'kimi-k3.1-pro' }, // paid (no -free suffix)
          { id: 'kimi-k3.1-pro-free', pricing: { prompt: '0.001', completion: '0.002' } }, // nonzero price
          { id: 'glm-5.4-free' }, // higher-ranked verified free offer
          { id: BEATAPI_MODEL }
        ]
      });
    }
    const { model } = JSON.parse(String(init?.body)) as { model: string };
    dispatched.push(model);
    return completion({ model });
  });
  const source = new BeatAPI({ directory, loadGrant: async () => grant(), fetcher });
  try {
    expect(await source.available()).toBe(true);
    await expect(source.complete(request(), AbortSignal.timeout(1000))).resolves.toMatchObject({ text: 'hello' });
    expect(dispatched).toEqual(['glm-5.4-free']);
  } finally {
    await source.close();
  }
});

it('keeps dynamic BeatAPI dispatch on the highest-scoring live offer across repeated automatic HTTP requests', async () => {
  let now = 1_000_000;
  const dispatched: string[] = [];
  const scoredRegistry: Registry = {
    ...bundledRegistry,
    modelScores: bundledRegistry.modelScores!.map(record =>
      record.family === 'GLM 5.3 Flash' ? { ...record, score: 96.1 } : record
    )
  };
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    if (String(url).endsWith('/usage')) return Response.json(usage());
    if (String(url).endsWith('/models')) {
      return Response.json({ data: [{ id: BEATAPI_GLM_MODEL }, { id: BEATAPI_MODEL }] });
    }
    const { model } = JSON.parse(String(init?.body)) as { model: string };
    dispatched.push(model);
    return completion({ model });
  });
  const source = new BeatAPI({ directory, registry: () => scoredRegistry, loadGrant: async () => poolGrant(), fetcher, now: () => now });
  const pool = new Sources([source], { registry: () => scoredRegistry, now: () => now });
  const app = createLocalApp(pool);
  try {
    for (let turn = 0; turn < 2; turn++) {
      const response = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'grunt', messages: [{ role: 'user', content: `turn ${turn}` }] })
      });
      expect(response.status).toBe(200);
      now += 60_000;
    }
    expect(dispatched).toEqual([BEATAPI_MODEL, BEATAPI_MODEL]);
  } finally {
    await pool.close();
  }
});

it('clamps outgoing max_tokens and attempt diagnostics against live BeatAPI catalog limits', async () => {
  let now = 1_000_000;
  const sentMaxTokens: (number | undefined)[] = [];
  let modelRow: Record<string, unknown> = { id: BEATAPI_MODEL, context_length: 131072, max_output_tokens: 16384 };
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    if (String(url).endsWith('/usage')) return Response.json(usage());
    if (String(url).endsWith('/models')) return Response.json({ data: [modelRow] });
    sentMaxTokens.push(JSON.parse(String(init?.body)).max_tokens);
    return completion();
  });
  const source = new BeatAPI({ registry: () => registryWithPool('beatapi', BEATAPI_MODELS), directory, loadGrant: async () => grant(), fetcher, now: () => now });
  const events: DiagnosticEvent[] = [];
  const sink: DiagnosticSink = { record: event => events.push(event), setQueuePosition: () => {}, setAttemptProgress: () => {} };
  try {
    await withDiagnosticContext({ requestId: randomUUID(), kind: 'user', attemptId: randomUUID(), sink }, () =>
      source.complete({ ...request(), maxTokens: 65536 }, AbortSignal.timeout(1000)));
    expect(sentMaxTokens.at(-1)).toBe(16384);
    const dispatch = events.find(event => event.type === 'attempt.dispatch');
    expect(dispatch?.maxOutputTokens).toBe(16384);

    now += 61_000;
    modelRow = { id: BEATAPI_MODEL, context_length: 131072 };
    await source.complete({ ...request(), maxTokens: 65536 }, AbortSignal.timeout(1000));
    expect(sentMaxTokens.at(-1)).toBe(65536);

    now += 61_000;
    const longMessages = [{ role: 'user', content: 'x'.repeat(300_000) }];
    const expectedClamped = clampMaxTokens({ messages: longMessages, tools: [], maxTokens: 65536 }, { contextWindow: 131072 })!;
    expect(expectedClamped).toBeLessThan(65536);
    await source.complete({ ...request(), messages: longMessages, maxTokens: 65536 }, AbortSignal.timeout(1000));
    expect(sentMaxTokens.at(-1)).toBe(expectedClamped);
  } finally {
    await source.close();
  }
});
