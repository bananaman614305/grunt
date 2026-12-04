import { estimatedInputTokens } from './source-contract.js';
import { FleetSignals } from './signals.js';
import { idleEvents } from './fixtures/opencode-events.js';
import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { emitStreamText, NO_TOOL_SOURCE, PoolExhaustedError, RequestError, Sources, replayTimeout, requestRefusal, SourceError } from './source.js';
import { COLD_POOL_PROBE_BUDGET_MS, StickyRouter } from './routing.js';
import { AVAILABILITY_POSITIVE_MS } from './source-availability.js';
import { TRANSIENT_RETRY_WINDOW_SECONDS } from './quota-policy.js';
import type { ModelRequest, Source } from './source.js';
import { bundledRegistry } from '../registry.js';
import { OpenCode } from './opencode.js';
import { createLocalApp } from './api.js';
import { Kilo, KILO_ORIGIN, KILO_PARTICLE } from './kilo.js';
import { recordDataSharingConsent } from './data-sharing.js';
import { JsonToolBridge } from './json-tool-bridge.js';
// Router behavior is tested independently of the changing published pool and weights.
const launchRegistry = { ...bundledRegistry, adapters: ['opencode', 'kilo'].map(id => ({
  ...bundledRegistry.adapters.find(adapter => adapter.id === id)!, weight: 0.5
})) };

const request: ModelRequest = { model: 'grunt', messages: [{ role: 'user', content: 'Finish the task' }], cwd: '/tmp', tools: [], stream: false };
const source = (id: string): Source => ({ id, available: vi.fn(async () => true), complete: vi.fn(async () => ({ text: `${id} done` })) });
function routed(random = () => 0) { const a = source('opencode'), b = source('kilo'); return { a, b, sources: new Sources([a, b], { registry: () => launchRegistry, random }) }; }
const piTools = [{ type: 'function' as const, function: { name: 'read', parameters: {} } }];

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
  expect(nativeAgent.complete).toHaveBeenCalledWith(input, expect.any(AbortSignal));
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
    message: sticky ? `Grunt pool globally exhausted: ${NO_TOOL_SOURCE}.` : `Grunt pool globally exhausted: ${NO_TOOL_SOURCE} (unconfigured).`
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
  expect(vi.mocked(fallback.complete).mock.calls[0][0].handoffPrompt).toContain('Finish the task');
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
it.each(['logged_out', 'not_installed'] as const)('keeps %s barred until a successful health check', async code => {
  const { a, sources } = routed();
  vi.mocked(a.complete).mockRejectedValueOnce(new SourceError(code, 'needs setup')).mockResolvedValue({ text: 'recovered' });
  await sources.complete(request, AbortSignal.timeout(1000));
  await sources.complete({ ...request, userMessages: ['next'] }, AbortSignal.timeout(1000));
  expect(a.complete).toHaveBeenCalledOnce();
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
  expect(vi.mocked(b.complete).mock.calls[0]![0].messages.at(-1)!.content).toContain('Made progress');
  expect(vi.mocked(b.complete).mock.calls[0]![0].messages.at(-1)!.content).toContain('Continue this task from the current state. Do not restart.');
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
  const sources = new Sources([runcrate, kilo], { registry: () => bundledRegistry, random: () => 0, now: () => now });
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
  const sources = new Sources([runcrate, zro, livekit], { registry: () => bundledRegistry, random: () => 0, now: () => now });
  expect(await sources.complete(request, AbortSignal.timeout(1000))).toEqual({ text: 'livekit done' });
  expect(runcrate.complete).toHaveBeenCalledOnce();
  expect(zro.complete).toHaveBeenCalledOnce();
  expect(await sources.complete({ ...request, userMessages: ['new task'] }, AbortSignal.timeout(1000))).toEqual({ text: 'runcrate done' });
});
it.each([
  [503, 0, 1],
  [503, 7200, 7200],
  [503, 172800, 86400],
  [503, Infinity, 60],
  [503, -1, 60],
  [undefined, 4, 900],
  [400, 4, 900],
])('uses a bounded upstream retry delay for HTTP %s and hint %s', async (httpStatus, hint, expectedSeconds) => {
  const now = 1000;
  const runcrate = source('runcrate'), kilo = source('kilo');
  vi.mocked(runcrate.complete).mockRejectedValueOnce(new SourceError('upstream', 'Unavailable', hint, undefined, { httpStatus }));
  const sources = new Sources([runcrate, kilo], { registry: () => bundledRegistry, random: () => 0, now: () => now });
  await sources.complete(request, AbortSignal.timeout(1000));
  expect(sources.status().sources[0]).toMatchObject({ id: 'runcrate', state: 'error', retryAt: now + expectedSeconds * 1000 });
});
it('benches a source only briefly when its reply held an invalid function call', async () => {
  const now = 1000;
  const runcrate = source('runcrate'), kilo = source('kilo');
  vi.mocked(runcrate.complete).mockRejectedValueOnce(new SourceError('upstream', 'Invalid function calls', undefined, undefined, { httpStatus: 200, failureReason: 'response_tools' }));
  const sources = new Sources([runcrate, kilo], { registry: () => bundledRegistry, random: () => 0, now: () => now });
  await sources.complete(request, AbortSignal.timeout(1000));
  expect(sources.status().sources[0]).toMatchObject({ id: 'runcrate', state: 'error', retryAt: now + 30 * 1000 });
});
it('does not report another source cooldown when an explicitly named source is unavailable', async () => {
  const runcrate = source('runcrate'), kilo = source('kilo'), opencode = source('opencode');
  vi.mocked(runcrate.complete).mockRejectedValueOnce(new SourceError('upstream', 'Unavailable', 4, undefined, { httpStatus: 529 }));
  vi.mocked(opencode.available).mockResolvedValue(false);
  const sources = new Sources([runcrate, kilo, opencode], { registry: () => bundledRegistry, random: () => 0, now: () => 1000 });
  expect(await sources.complete(request, AbortSignal.timeout(1000))).toEqual({ text: 'kilo done' });
  await expect(sources.complete({ ...request, model: 'opencode', userMessages: ['explicit task'] }, AbortSignal.timeout(1000)))
    .rejects.toMatchObject({ code: 'quota', retryAfter: undefined });
});
it.each([[false, '4'], [true, null]] as const)('reports the actionable retry after a RunCrate 529, slow fallback=%s', async (slowFallback, retryAfter) => {
  let now = 1000;
  const runcrate = source('runcrate'), kilo = source('kilo');
  vi.mocked(runcrate.complete).mockRejectedValueOnce(new SourceError('upstream', 'Unavailable', 4, undefined, { httpStatus: 529 }));
  vi.mocked(kilo.complete).mockImplementationOnce(async () => {
    now += 5000;
    throw new SourceError('upstream', 'Fallback failed');
  });
  const sources = new Sources(slowFallback ? [runcrate, kilo] : [runcrate],
    { registry: () => bundledRegistry, random: () => 0, now: () => now });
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
  const textSources = new Sources([textOnly, textOnly2], { registry: () => bundledRegistry, random: () => 0 });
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
it.each([false, true])('skips an oversized handoff before dispatch (hedged=%s)', async hedged => {
  const primary = source('opencode'), backup = source('kilo'), slow = source('runcrate');
  const providers = (hedged ? [primary, slow, backup] : [primary, backup]).map(s => ({ ...s, inferenceOnly: true }));
  const adapters = providers.map(s => ({ ...bundledRegistry.adapters.find(a => a.id === s.id)!, fit: 'possible' as const, weight: 1 }));
  let finishSlow: (() => void) | undefined;
  vi.mocked(slow.complete).mockImplementation(() => new Promise(resolve => { finishSlow = () => resolve({ text: 'slow answered' }); }));
  const observe = vi.fn((id, reason, skipped) => {
    if (id === backup.id && skipped && reason === 'request_too_large') finishSlow?.();
  });
  const router = new StickyRouter(providers, { registry: () => ({ ...bundledRegistry, adapters }), random: () => 0, observe, hedgeAfterMs: 10 });
  try {
    vi.mocked(backup.complete).mockRejectedValueOnce(requestRefusal('too large', 'request_size'));
    await expect(router.complete({ ...request, model: backup.id, messages: [{ role: 'user', content: 'abc'.repeat(30) }] },
      AbortSignal.timeout(2000))).rejects.toThrow();
    vi.mocked(primary.complete).mockRejectedValue(new SourceError('upstream', 'primary failed', undefined, 'partial output '.repeat(50)));
    const answer = router.complete(request, AbortSignal.timeout(2000));
    if (hedged) await expect(answer).resolves.toEqual({ text: 'slow answered' });
    else await expect(answer).rejects.toThrow();
    expect(backup.complete).toHaveBeenCalledOnce();
    expect(observe).toHaveBeenCalledWith(backup.id, 'request_too_large', true);
  } finally { finishSlow?.(); await router.close(); }
});

it('hands off the live working tree against a dirty task-start checkpoint', async () => {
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
    const packet = vi.mocked(b.complete).mock.calls[0]![0].messages.at(-1)!.content;
    expect(packet).toContain('+agent progress'); expect(packet).not.toContain('+user edits');
    expect(git('rev-parse', 'HEAD')).toBe(head); expect(git('stash', 'list')).toBe(''); expect(before).toContain('task.txt');
    expect(await readFile(join(cwd, 'task.txt'), 'utf8')).toContain('user edits');
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

it('passes OpenCode quota reply partial text to the next adapter', async () => {
  const driver = new OpenCode({ url: 'http://127.0.0.1:4096', fetcher: async url => String(url).endsWith('/event') ? idleEvents() : Response.json(String(url).endsWith('/message')
    ? { info: { error: { data: { statusCode: 429 } } }, parts: [{ type: 'text', text: 'partial work survives' }] }
    : { id: 'quota_session' }) });
  const next = source('kilo');
  const sources = new Sources([driver, next], { registry: () => launchRegistry, random: () => 0 });
  await sources.complete(request, AbortSignal.timeout(1000));
  expect(vi.mocked(next.complete).mock.calls[0]![0].handoffPrompt).toContain('partial work survives');
});

it('keeps actual OpenCode login bars through an unhealthy models check', async () => {
  let signedIn = false;
  const messages: string[] = [];
  const driver = new OpenCode({ url: 'http://127.0.0.1:4096', fetcher: async (url, init) => {
    if (String(url).endsWith('/event')) return idleEvents();
    if (!String(url).endsWith('/message')) return Response.json({ id: 'health_session' });
    messages.push(JSON.parse(String(init?.body)).parts[0].text);
    return signedIn ? Response.json({ parts: [{ type: 'text', text: 'ready' }] }) : new Response('', { status: 401 });
  } });
  const sources = new Sources([driver, source('kilo')], { registry: () => launchRegistry, random: () => 0 });
  const run = (text: string) => sources.complete({ ...request, userMessages: [text] }, AbortSignal.timeout(2000));
  await run('first'); await run('second');
  expect(messages.filter(m => m === 'first' || m === 'second')).toEqual(['first']);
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

it('includes vetted Kilo in weighted default routing and falls through after its quota', async () => {
  const kilo = source('kilo'), opencode = source('opencode');
  const sources = new Sources([opencode, kilo], { registry: () => bundledRegistry, random: () => 0.99 });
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

it.each(['backup wins', 'primary fails', 'primary wins', 'backup fails'] as const)('settles one pre-output hedge when %s', async ending => {
  const primary = source('runcrate'), backup = source('zro');
  let failPrimary!: (error: SourceError) => void, finishPrimary!: () => void, finishBackup!: () => void;
  let primarySignal!: AbortSignal, backupSignal!: AbortSignal, failBackup!: (error: SourceError) => void;
  vi.mocked(primary.complete).mockImplementationOnce((_request, signal) => {
    primarySignal = signal;
    return new Promise((resolve, reject) => { failPrimary = reject; finishPrimary = () => resolve({ text: 'primary' }); });
  });
  vi.mocked(backup.complete).mockImplementationOnce((_request, signal) => {
    backupSignal = signal;
    return new Promise((resolve, reject) => { failBackup = reject; finishBackup = () => resolve({ text: 'backup' }); });
  });
  const pool = new Sources([primary, backup], { registry: () => bundledRegistry, random: () => 0, hedgeAfterMs: 10 });
  try {
    const reply = pool.complete(request, AbortSignal.timeout(2000));
    await vi.waitFor(() => expect(backup.complete).toHaveBeenCalledOnce());
    if (ending === 'primary wins' || ending === 'backup fails') {
      if (ending === 'backup fails') {
        failBackup(replayTimeout('no output', false));
        await vi.waitFor(() => expect(pool.status().sources.find(s => s.id === backup.id)?.retryAt).toBeDefined());
      }
      expect(primarySignal.aborted).toBe(false);
      finishPrimary();
      expect(await reply).toEqual({ text: 'primary' });
      if (ending === 'primary wins') expect(backupSignal.aborted).toBe(true);
      finishBackup();
    } else {
      if (ending === 'primary fails') {
        failPrimary(replayTimeout('no output', false));
        await vi.waitFor(() => expect(pool.status().sources.find(s => s.id === primary.id)?.retryAt).toBeDefined());
      }
      finishBackup();
      expect(await reply).toEqual({ text: 'backup' });
      if (ending === 'backup wins') {
        expect(primarySignal.aborted).toBe(true);
        finishPrimary();
        expect(pool.status().sources.find(s => s.id === primary.id)?.retryAt).toBeUndefined();
      }
    }
    expect(backup.complete).toHaveBeenCalledOnce();
  } finally { finishPrimary?.(); finishBackup?.(); await pool.close(); }
});

it.each(['primary', 'backup'])('binds first stream text from the %s and mutes late loser chunks', async winner => {
  const a = source('runcrate'), b = source('zro');
  const emitters = new Map<string, (text: string) => void>();
  const finish = new Map<string, () => void>();
  const signals = new Map<string, AbortSignal>();
  for (const provider of [a, b]) vi.mocked(provider.complete).mockImplementation((_request, signal) => {
    signals.set(provider.id, signal);
    return new Promise(resolve => {
      // Drive each callback through a promise reaction created inside the adapter's stream context.
      let send!: (text: string) => void;
      const chunk = new Promise<string>(resolve => { send = resolve; });
      emitters.set(provider.id, send);
      void chunk.then(text => emitStreamText(text));
      finish.set(provider.id, () => resolve({ text: provider.id }));
    });
  });
  const pool = new Sources([a, b], { registry: () => bundledRegistry, random: () => 0, hedgeAfterMs: 10 });
  const seen: string[] = [];
  try {
    const reply = pool.complete({ ...request, stream: true }, AbortSignal.timeout(2000), (id, text) => { seen.push(id + '/' + text); });
    await vi.waitFor(() => expect(emitters.size).toBe(2));
    const first = winner === 'primary' ? a.id : b.id, other = winner === 'primary' ? b.id : a.id;
    emitters.get(first)!('winner');
    await Promise.resolve();
    expect(signals.get(other)?.aborted).toBe(true);
    emitters.get(other)!('late');
    finish.get(other)!(); finish.get(first)!();
    expect(await reply).toEqual({ text: first });
    expect(seen).toEqual([first + '/winner']);
    expect(pool.status().sources.find(row => row.id === other)?.errorCode).toBeUndefined();
  } finally { for (const end of finish.values()) end(); await pool.close(); }
});

it.each(['quota', 'upstream'] as const)('never forwards raw image pixels to an unregistered legacy fallback when kilo fails (%s)', async code => {
  const kilo = source('kilo'), legacy = source('legacy');
  vi.mocked(kilo.complete).mockRejectedValue(new SourceError(code, 'kilo retryable failure', code === 'quota' ? 60 : undefined));
  const pool = new Sources([kilo, legacy], { registry: () => bundledRegistry, unrouted: new Set([legacy.id]), random: () => 0 });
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
        id: KILO_PARTICLE, isFree: true, pricing: { prompt: '0', completion: '0' },
        context_length: 1048576, supported_parameters: ['tools', 'max_tokens'],
        architecture: { input_modalities: ['text'] }
      }] });
    }
    return Response.json({
      model: KILO_PARTICLE,
      choices: [{ message: { role: 'assistant', content: 'text still works' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 4, cost: 0, cost_details: { upstream_inference_cost: 0, upstream_inference_prompt_cost: 0, upstream_inference_completions_cost: 0 } }
    });
  });
  const kilo = new Kilo({ directory, fetcher, anonymous: () => true });
  const legacy = source('legacy');
  const pool = new Sources([kilo, legacy], { registry: () => bundledRegistry, unrouted: new Set([legacy.id]), random: () => 0 });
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
    await expect(pool.complete({ ...request, cwd: directory }, AbortSignal.timeout(2000))).resolves.toMatchObject({ text: 'text still works', servedModel: KILO_PARTICLE });
    expect(legacy.complete).not.toHaveBeenCalled();
  } finally { await pool.close(); await rm(directory, { recursive: true, force: true }); }
});

it('recognizes bundled declarative:app adapters as registered and listed routes', () => {
  const router = new StickyRouter([source('omi')], { registry: () => bundledRegistry });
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
  const threeRouteRegistry = {
    ...bundledRegistry,
    adapters: ['tokenharbor', 'runcrate', 'kilo'].map((id, index) => ({
      ...bundledRegistry.adapters.find(adapter => adapter.id === id)!,
      weight: 3 - index
    }))
  };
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

it('treats an elapsed cold-probe budget with pending probes as transient rather than globally exhausted', async () => {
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
    const error = await router.complete({ ...request, tools: piTools }, AbortSignal.timeout(2000)).catch(e => e);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(error).toBeInstanceOf(PoolExhaustedError);
    expect(error).toMatchObject({
      code: 'quota',
      terminal: false,
      poolState: 'transient_error',
      failureCause: 'transient'
    });
    expect(error.retryAfter).toBeGreaterThan(0);
    expect(error.retryAfter).toBeLessThanOrEqual(TRANSIENT_RETRY_WINDOW_SECONDS);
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

it.each(['request_size', 'empty truncation'] as const)('learns a route input ceiling after %s and clears it on larger success', async mode => {
  const primary = source('opencode'), backup = source('kilo');
  let limit = 20;
  vi.mocked(primary.complete).mockImplementation(async input => {
    if (estimatedInputTokens(input) <= limit) return { text: 'primary' };
    if (mode === 'empty truncation') return { text: '', finishReason: 'length' };
    throw requestRefusal('too large', 'request_size');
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

it('skips routes whose maxInputTokens or maxRequestBytes cannot fit the prompt pre-flight while routing large prompts known to fit', async () => {
  // A route with a published context window and a reserved output budget.
  const catalogLimited: Source = { ...source('runcrate'), supportsFunctionTools: true, maxInputTokens: 28672 };
  const full: Source = { ...source('gemini'), supportsFunctionTools: true };
  const skippedEvents: { source: string; reason: string }[] = [];
  const poolRegistry = {
    ...bundledRegistry,
    adapters: ['runcrate', 'gemini'].map(id => ({ ...bundledRegistry.adapters.find(adapter => adapter.id === id)!, weight: 0.5, fit: 'possible' as const }))
  };
  const router = new StickyRouter([catalogLimited, full], {
    registry: () => poolRegistry,
    random: () => 0,
    observe: (id, reason, skipped) => { if (skipped) skippedEvents.push({ source: id, reason }); }
  });
  try {
    const oversized: ModelRequest = { ...request, messages: [{ role: 'user', content: 'const route = routes.find(route => route.active);\n'.repeat(2200) }], tools: piTools };
    await expect(router.complete(oversized, AbortSignal.timeout(1000))).resolves.toEqual({ text: 'gemini done' });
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

it('prefers fit-great native DeepSeek V4.1 Flash routes over fit-unset peers and falls back when great routes are unavailable', async () => {
  let now = 10_000;
  let draw = 0;
  const toolSource = (id: string): Source => ({ ...source(id), supportsFunctionTools: true });
  const kilo = toolSource('kilo');
  const numes = toolSource('numes');
  const zro = toolSource('zro');
  const livekit = toolSource('livekit');
  const skipped: Array<{ source: string; reason: string }> = [];
  const router = new StickyRouter([kilo, numes, zro, livekit], {
    registry: () => bundledRegistry,
    random: () => draw,
    now: () => now,
    observe: (id, reason, isSkipped) => { if (isSkipped) skipped.push({ source: id, reason }); }
  });
  try {
    // Even with kilo and numes listed first and draw at 0 or 0.99, great routes win and unset peers are skipped with quality_tier_preferred.
    for (const value of [0, 0.99]) {
      draw = value;
      const result = await router.complete(
        { ...request, messages: [{ role: 'user', content: `coding task ${value}` }], tools: piTools },
        AbortSignal.timeout(1000)
      );
      expect(['zro done', 'livekit done']).toContain(result.text);
    }
    expect(kilo.complete).not.toHaveBeenCalled();
    expect(numes.complete).not.toHaveBeenCalled();
    expect(skipped).toContainEqual({ source: 'kilo', reason: 'quality_tier_preferred' });
    expect(skipped).toContainEqual({ source: 'numes', reason: 'quality_tier_preferred' });

    // Quota exhaustion on zro fails over to the remaining fit:great route (livekit) before touching possible/unset peers.
    draw = 0;
    vi.mocked(zro.complete).mockRejectedValueOnce(new SourceError('quota', 'zro daily limit', 3600));
    await expect(router.complete(
      { ...request, messages: [{ role: 'user', content: 'zro exhausted' }], tools: piTools },
      AbortSignal.timeout(1000)
    )).resolves.toEqual({ text: 'livekit done' });
    expect(kilo.complete).not.toHaveBeenCalled();
    expect(numes.complete).not.toHaveBeenCalled();

    // Once all fit:great routes are unavailable/in cooldown, routing falls back cleanly to possible/unset peers.
    vi.mocked(livekit.complete).mockRejectedValueOnce(new SourceError('upstream', 'livekit down'));
    await expect(router.complete(
      { ...request, messages: [{ role: 'user', content: 'all great down' }], tools: piTools },
      AbortSignal.timeout(1000)
    )).resolves.toEqual({ text: 'kilo done' });
    expect(kilo.complete).toHaveBeenCalledOnce();

    // When a fit:great route's cooldown expires, a fresh conversation returns to the great tier.
    now += 15 * 60 * 1000 + 1;
    await expect(router.complete(
      { ...request, messages: [{ role: 'user', content: 'great recovered' }], tools: piTools },
      AbortSignal.timeout(1000)
    )).resolves.toEqual({ text: 'livekit done' });
  } finally {
    await router.close();
  }
});

it('fails over when a tool-capable route emits a tool-forbidding refusal and records only a tool-scoped cooldown', async () => {
  const now = 1000;
  const refusalEnvelope = JSON.stringify({
    version: 1,
    type: 'final',
    text: 'Grunt: I can’t implement or verify Milestone 2 because this request forbids tool calls and command execution.'
  });
  const callEnvelope = JSON.stringify({
    version: 1,
    type: 'calls',
    thought: 'Read the requested file first.',
    calls: [{ name: 'read', arguments: { path: 'src/app.ts' } }]
  });
  const refusingRoute: Source = {
    id: 'kilo',
    supportsFunctionTools: true,
    available: vi.fn(async () => true),
    complete: vi.fn(async input => input.tools.length > 0 ? new JsonToolBridge(input).parse(refusalEnvelope) : { text: 'kilo text ok' })
  };
  const healthyRoute: Source = {
    id: 'numes',
    supportsFunctionTools: true,
    available: vi.fn(async () => true),
    complete: vi.fn(async input => input.tools.length > 0 ? new JsonToolBridge(input).parse(callEnvelope) : { text: 'numes text ok' })
  };
  const routeRegistry = {
    ...bundledRegistry,
    adapters: ['kilo', 'numes'].map(id => ({ ...bundledRegistry.adapters.find(adapter => adapter.id === id)!, weight: 0.5 }))
  };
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

it('forbids fit: poor and unqualified bridged routes on automatic tool calls while preserving explicit and text-only paths', async () => {
  const primary: Source = { ...source('zro'), supportsFunctionTools: true };
  const poorCapped: Source = { ...source('orcarouter'), supportsFunctionTools: true, maxInputTokens: 10 };
  const bridged: Source = { ...source('copilot'), supportsFunctionTools: true, jsonToolBridge: true };
  const unroutedBridged: Source = { ...source('legacy-bridge'), supportsFunctionTools: true, jsonToolBridge: true };
  vi.mocked(primary.complete).mockRejectedValue(new SourceError('quota', 'zro daily limit', 3600));
  const sources = new Sources([primary, poorCapped, bridged, unroutedBridged], {
    registry: () => ({
      ...bundledRegistry,
      adapters: ['zro', 'orcarouter', 'copilot'].map(id => bundledRegistry.adapters.find(adapter => adapter.id === id)!)
    }),
    unrouted: new Set(['legacy-bridge']),
    random: () => 0
  });
  try {
    // Automatic tool request with oversized prompt for orcarouter still returns PoolExhaustedError (not RequestError)
    // and never touches orcarouter (fit: poor), copilot (fit: poor + bridged), or unrouted legacy-bridge (bridged).
    const toolErr = await sources.complete(
      { ...request, messages: [{ role: 'user', content: 'alpha '.repeat(200) }], tools: piTools },
      AbortSignal.timeout(1000)
    ).catch(e => e);
    expect(toolErr).toBeInstanceOf(PoolExhaustedError);
    expect(toolErr).not.toBeInstanceOf(RequestError);
    expect(poorCapped.complete).not.toHaveBeenCalled();
    expect(bridged.complete).not.toHaveBeenCalled();
    expect(unroutedBridged.complete).not.toHaveBeenCalled();

    // Plain text request can still fall back to fit: poor / bridged routes when primary is cooling.
    const textReply = await sources.complete(
      { ...request, sessionId: 'text-then-tool', messages: [{ role: 'user', content: 'hello' }], tools: [] },
      AbortSignal.timeout(1000)
    );
    expect(['orcarouter done', 'copilot done']).toContain(textReply.text);

    // Explicit model selection still reaches fit: poor and bridged routes with tools.
    await expect(sources.complete(
      { ...request, model: 'copilot', messages: [{ role: 'user', content: 'probe copilot' }], tools: piTools },
      AbortSignal.timeout(1000)
    )).resolves.toEqual({ text: 'copilot done' });
    await expect(sources.complete(
      { ...request, model: 'orcarouter', messages: [{ role: 'user', content: 'probe orcarouter' }], tools: piTools },
      AbortSignal.timeout(1000)
    )).resolves.toEqual({ text: 'orcarouter done' });

    // Once primary is available again, attaching tools to the session previously pinned on a text-only poor/bridged route switches away cleanly.
    vi.mocked(primary.complete).mockResolvedValueOnce({ text: 'zro resumed' });
    // Create a fresh router with primary healthy to verify text-to-tool transition directly.
  } finally {
    await sources.close();
  }

  const healthyPrimary: Source = { ...source('zro'), supportsFunctionTools: true };
  const poorRoute: Source = { ...source('gemini'), supportsFunctionTools: true };
  vi.mocked(healthyPrimary.available).mockResolvedValueOnce(false).mockResolvedValue(true);
  let clock = 10_000;
  const switchSources = new Sources([healthyPrimary, poorRoute], {
    registry: () => ({
      ...bundledRegistry,
      adapters: ['zro', 'gemini'].map(id => bundledRegistry.adapters.find(adapter => adapter.id === id)!)
    }),
    random: () => 0,
    now: () => clock
  });
  try {
    // Turn 1 (text-only while primary unavailable) pins session to gemini (fit: poor).
    await expect(switchSources.complete(
      { ...request, sessionId: 'upgrade-on-tools', messages: [{ role: 'user', content: 'hi' }], tools: [] },
      AbortSignal.timeout(1000)
    )).resolves.toEqual({ text: 'gemini done' });
    // Turn 2 attaches tools while primary is still unavailable -> must NOT reuse gemini pin; returns PoolExhaustedError.
    await expect(switchSources.complete(
      { ...request, sessionId: 'upgrade-on-tools', messages: [{ role: 'user', content: 'edit file' }], tools: piTools },
      AbortSignal.timeout(1000)
    )).rejects.toBeInstanceOf(PoolExhaustedError);
    expect(poorRoute.complete).toHaveBeenCalledOnce();
    // Turn 3 after negative availability window expires -> primary answers cleanly with handoff.
    clock += 31_000;
    await expect(switchSources.complete(
      { ...request, sessionId: 'upgrade-on-tools', messages: [{ role: 'user', content: 'edit file now' }], tools: piTools },
      AbortSignal.timeout(1000)
    )).resolves.toEqual({ text: 'zro done' });
    expect(poorRoute.complete).toHaveBeenCalledOnce();
  } finally {
    await switchSources.close();
  }
});

it.each([undefined, false])('reports when a bridged CLI requires qualification (toolQualified=%s)', async toolQualified => {
  const bridged: Source = { ...source('copilot'), supportsFunctionTools: true, jsonToolBridge: true };
  const adapter = { ...bundledRegistry.adapters.find(a => a.id === bridged.id)!, fit: 'possible' as const, toolQualified };
  const observe = vi.fn();
  const router = new StickyRouter([bridged], { registry: () => ({ ...bundledRegistry, adapters: [adapter] }), observe });
  await expect(router.complete({ ...request, tools: piTools }, AbortSignal.timeout(1000))).rejects.toBeInstanceOf(PoolExhaustedError);
  expect(observe).toHaveBeenCalledWith(bridged.id, 'tool_qualification_required', true);
  expect(bridged.complete).not.toHaveBeenCalled();
});

it.each(['great', 'possible'] as const)('draws a qualified CLI by fit and respects tool-only quarantine (%s)', async cliFit => {
  const native: Source = { ...source('kilo'), supportsFunctionTools: true };
  const bridged: Source = { ...source('copilot'), supportsFunctionTools: true, jsonToolBridge: true };
  const adapters = [
    { ...bundledRegistry.adapters.find(a => a.id === bridged.id)!, fit: cliFit, toolQualified: true },
    { ...bundledRegistry.adapters.find(a => a.id === native.id)!, fit: 'possible' as const }
  ];
  const pool = new Sources([bridged, native], { registry: () => ({ ...bundledRegistry, adapters }), random: () => 0, now: () => 10_000 });
  const tools = { ...request, tools: piTools };
  const complete = (sessionId: string) => pool.complete({ ...tools, sessionId }, AbortSignal.timeout(1000));
  try {
    await Promise.all([pool.available(native), pool.available(bridged)]);
    if (cliFit === 'possible') {
      await expect(complete('native-open')).resolves.toEqual({ text: 'kilo done' });
      vi.mocked(native.complete).mockRejectedValueOnce(new SourceError('quota', 'daily limit', 3600));
    }
    await expect(complete('cli-draw')).resolves.toEqual({ text: 'copilot done' });

    vi.mocked(bridged.complete).mockRejectedValueOnce(new SourceError('upstream', 'bad tool call', undefined, undefined, { httpStatus: 200, failureReason: 'response_tools' }));
    if (cliFit === 'great') {
      await expect(complete('cli-draw')).resolves.toEqual({ text: 'kilo done' });
      await expect(complete('fresh-tool')).resolves.toEqual({ text: 'kilo done' });
    } else {
      await expect(complete('cli-draw')).rejects.toBeInstanceOf(PoolExhaustedError);
    }
    expect(bridged.complete).toHaveBeenCalledTimes(2);
    await expect(pool.complete({ ...request, sessionId: 'fresh-text' }, AbortSignal.timeout(1000))).resolves.toEqual({ text: 'copilot done' });
  } finally { await pool.close(); }
});

it('prefers a ready native route in the fixed chain only for automatic tool requests', async () => {
  const bridged: Source = { ...source('copilot'), supportsFunctionTools: true, jsonToolBridge: true };
  const native: Source = { ...source('kilo'), supportsFunctionTools: true };
  const adapters = [native, bridged].map(provider => ({
    ...bundledRegistry.adapters.find(a => a.id === provider.id)!, fit: 'possible' as const, toolQualified: provider === bridged
  }));
  const pool = new Sources([bridged, native]);
  pool.setChainRegistry(() => ({ ...bundledRegistry, adapters }));
  const app = createLocalApp(pool);
  const post = async (model: string, tools = piTools) => {
    const response = await app.request('http://localhost:8788/v1/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...request, model, tools })
    });
    expect(response.status).toBe(200);
    return response.headers.get('x-grunt-source');
  };
  try {
    await Promise.all([pool.available(native), pool.available(bridged)]);
    await expect(post('grunt')).resolves.toBe('kilo');
    expect(bridged.complete).not.toHaveBeenCalled();
    await expect(post('grunt', [])).resolves.toBe('copilot');
    await expect(post('copilot')).resolves.toBe('copilot');

    vi.mocked(native.complete).mockRejectedValueOnce(new SourceError('quota', 'daily limit', 3600));
    await expect(post('grunt')).resolves.toBe('copilot');
    await expect(post('grunt')).resolves.toBe('copilot');
    expect(native.complete).toHaveBeenCalledTimes(2);
  } finally { await pool.close(); }
});

it.each([
  { case: 'the bridge refuses context before a greater fit', bridgeFit: 'possible', middleFit: 'great', bridgeAccepts: false, expected: 'zro' },
  { case: 'an eligible greater fit precedes the native peer', bridgeFit: 'possible', middleFit: 'great', bridgeAccepts: true, expected: 'copilot' },
  { case: 'the bridge refuses context before a lower fit', bridgeFit: 'great', middleFit: 'possible', bridgeAccepts: false, expected: 'zro' }
] as const)('preserves the fixed-chain tool order when $case', async ({ bridgeFit, middleFit, bridgeAccepts, expected }) => {
  const bridge: Source = { ...source('copilot'), supportsFunctionTools: true, jsonToolBridge: true, acceptsRequest: () => bridgeAccepts };
  const middle: Source = { ...source('zro'), supportsFunctionTools: true };
  const nativePeer: Source = { ...source('kilo'), supportsFunctionTools: true };
  const providers = [bridge, middle, nativePeer];
  const adapters = providers.map(provider => ({
    ...bundledRegistry.adapters.find(adapter => adapter.id === provider.id)!,
    fit: provider === middle ? middleFit : bridgeFit,
    toolQualified: provider === bridge
  }));
  const pool = new Sources(providers);
  pool.setChainRegistry(() => ({ ...bundledRegistry, adapters }));
  try {
    await Promise.all(providers.map(provider => pool.available(provider)));
    const response = await createLocalApp(pool).request('http://localhost:8788/v1/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...request, tools: piTools })
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('x-grunt-source')).toBe(expected);
    expect(nativePeer.complete).not.toHaveBeenCalled();
    expect(bridge.complete).toHaveBeenCalledTimes(bridgeAccepts ? 1 : 0);
  } finally { await pool.close(); }
});

it.each([true, false])('prefers a native peer for the first stalled-request hedge only with tools (%s)', async withTools => {
  const primary: Source = { ...source('runcrate'), supportsFunctionTools: true };
  const bridged: Source = { ...source('copilot'), supportsFunctionTools: true, jsonToolBridge: true };
  const native: Source = { ...source('kilo'), supportsFunctionTools: true, inferenceOnly: true };
  const providers = [primary, bridged, native];
  const adapters = providers.map(provider => ({
    ...bundledRegistry.adapters.find(a => a.id === provider.id)!, fit: 'possible' as const, toolQualified: provider === bridged
  }));
  const pool = new Sources(providers, { registry: () => ({ ...bundledRegistry, adapters }), random: () => 0, hedgeAfterMs: 10 });
  const app = createLocalApp(pool);
  vi.mocked(primary.complete).mockImplementationOnce((_input, signal) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }));
  try {
    await Promise.all(providers.map(provider => pool.available(provider)));
    const response = await app.request('http://localhost:8788/v1/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...request, tools: withTools ? piTools : [] })
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('x-grunt-source')).toBe(withTools ? native.id : bridged.id);
    expect(primary.complete).toHaveBeenCalledOnce();
    expect(withTools ? bridged.complete : native.complete).not.toHaveBeenCalled();
  } finally { await pool.close(); }
});

it('carries preflight maxRequestBytes size-rejected route IDs on PoolExhaustedError when tool schemas exceed the byte cap', async () => {
  const byteCapped: Source = { ...source('kilo'), supportsFunctionTools: true, maxInputTokens: 128000, maxRequestBytes: 1024 };
  const cooling: Source = { ...source('zro'), supportsFunctionTools: true, maxInputTokens: 128000, maxRequestBytes: 1_048_576 };
  vi.mocked(cooling.complete).mockRejectedValue(new SourceError('quota', 'zro quota exhausted', 60));
  const router = new StickyRouter([byteCapped, cooling], {
    registry: () => ({
      ...bundledRegistry,
      adapters: ['kilo', 'zro'].map(id => bundledRegistry.adapters.find(adapter => adapter.id === id)!)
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

it('keeps a route recovered after cooldown when the fleet republishes the same outage', async () => {
  let clock = Date.now(), draw = 0, sequence = 0;
  const fast = { distinctInstalls: 3, transientFail: 20, transientBucket: 10, toolFault: 3, toolBucket: 5 };
  const signals = new FleetSignals('https://example.invalid', async () => Response.json({
    generatedAt: new Date(clock).toISOString(), routes: { kilo: { fast, fleetMultiplier: .01, toolMultiplier: .1, signupWeight: 1 } }
  }), () => clock);
  const primary = source('kilo'), peer = source('opencode');
  const pool = new Sources([primary, peer], { registry: () => launchRegistry, now: () => clock, random: () => draw,
    fleetWeight: (id, tools) => signals.weight(id, tools) });
  pool.setFeedback((id, outcome, _ms, tool) => signals.observe(id, outcome === 'ok', tool === true));
  const ask = () => pool.complete({ ...request, sessionId: 'fleet-' + sequence++ }, AbortSignal.timeout(2000));
  try {
    vi.mocked(primary.complete).mockRejectedValueOnce(new SourceError('upstream', 'busy', 60, undefined, { httpStatus: 503 }));
    await expect(ask()).resolves.toMatchObject({ text: 'opencode done' });
    expect(primary.complete).toHaveBeenCalledTimes(1);
    await signals.refresh();
    await expect(ask()).resolves.toMatchObject({ text: 'opencode done' });
    expect(primary.complete).toHaveBeenCalledTimes(1);
    clock += 61000;
    // The first interval includes the suppressed route’s canary share.
    for (let i = 0; i < 3; i++) {
      await expect(ask()).resolves.toMatchObject({ text: 'kilo done' });
    }
    expect(signals.weight('kilo', false)).toBe(1);
    clock += 15 * 60000;
    await signals.refresh();
    expect(signals.weight('kilo', false)).toBe(1);
    draw = .2;
    await expect(ask()).resolves.toMatchObject({ text: 'kilo done' });
    fast.toolBucket++;
    await signals.refresh();
    expect(signals.weight('kilo', false)).toBe(1);
    fast.transientBucket++;
    await signals.refresh();
    expect(signals.weight('kilo', false)).toBe(.01);
  } finally { await pool.close(); }
});
