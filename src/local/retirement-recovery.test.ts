import { legacyKiloRegistry } from './fixtures/kilo-registry.js';
import { afterEach, expect, it, vi } from 'vitest';
import { admitListed } from './fixtures/admitted-models.js';
import type { Registry } from '../registry.js';
import { validateToolConversation } from './tool-schema.js';
import { MAX_BENCH_SECONDS, nextRoutingBackoff, type RoutingBackoff } from './routing-history.js';
import { RETIRE_AFTER_FAILURES } from './routing.js';
import { SourceError, Sources, requestRefusal } from './source.js';
import type { ModelRequest, Source } from './source.js';

// Exercise provider health transitions through real route selection.
afterEach(() => vi.restoreAllMocks());
const registry: Registry = admitListed({ ...legacyKiloRegistry, adapters: ['opencode', 'kilo'].map(id => ({ ...legacyKiloRegistry.adapters.find(adapter => adapter.id === id)!, weight: 0.5 })) });
const ask = (content: string): ModelRequest => ({ model: 'grunt', messages: [{ role: 'user', content }], cwd: '/tmp', tools: [], stream: false });
const source = (id: string, fail?: () => SourceError): Source => ({ id, supportsFunctionTools: true, available: vi.fn(async () => true),
  complete: vi.fn(async () => { if (fail) throw fail(); return { text: `${id} done` }; }) });
const MIN = 60 * 1000;
function pool(fail: () => SourceError) {
  let now = Date.parse('2026-11-20T00:00:00Z');
  const a = source('opencode', fail), b = source('kilo');
  const sources = new Sources([a, b], { registry: () => registry, random: () => 0, now: () => now });
  return { a, b, sources, advance: (ms: number) => { now += ms; } };
}
let tasks = 0;
const turn = (routes: ReturnType<typeof pool>) => routes.sources.complete(ask(`task ${++tasks}`), AbortSignal.timeout(1000));

it.each(['request_tools', 'request_tool_schema', 'request_body', 'request_size', 'request_context'] as const)('never retires or cools down a route for a local %s refusal', async failureReason => {
  const routes = pool(() => new SourceError('refused', 'Synthetic', undefined, undefined, { failureReason }));
  try {
    for (let i = 0; i < RETIRE_AFTER_FAILURES * 2; i++) {
      await expect(turn(routes)).resolves.toEqual({ text: 'kilo done' });
      expect(routes.sources.retired('opencode')).toBe(false);
    }
    // Only a context-length refusal teaches a ceiling that prevents a repeat attempt with the same input.
    expect(routes.a.complete).toHaveBeenCalledTimes(failureReason === 'request_context' ? 1 : RETIRE_AFTER_FAILURES * 2);
    expect(routes.sources.status().sources.find(row => row.id === 'opencode')!.state).not.toBe('error');
  } finally { await routes.sources.close(); }
});

it('marks an invalid tool conversation as a local request refusal', () => {
  const broken = { model: 'grunt', cwd: '/tmp', stream: false, tools: [], messages: [{ role: 'user', content: 'x' }, { role: 'tool', content: 'orphan', tool_call_id: 'nope' }] };
  let error: unknown;
  try { validateToolConversation(broken); } catch (e) { error = e; }
  expect(error).toBeInstanceOf(SourceError);
  expect(error).toMatchObject({ code: 'refused', diagnostics: { failureReason: 'request_tools' } });
  expect(requestRefusal('x', 'request_tool_schema').diagnostics).toEqual({ failureReason: 'request_tool_schema' });
});

it('counts gateway failures without retiring the route while honoring their retry hints', async () => {
  const routes = pool(() => new SourceError('upstream', 'Overloaded', 20, undefined, { httpStatus: 503 }));
  try {
    for (let i = 1; i <= RETIRE_AFTER_FAILURES + 1; i++) {
      await turn(routes);
      expect(routes.sources.retired('opencode')).toBe(false);
      routes.advance(19000);
      await turn(routes);
      expect(routes.a.complete).toHaveBeenCalledTimes(i);
      routes.advance(2000);
    }
  } finally { await routes.sources.close(); }
});

it('flapping-outage-streak-reset counts timeouts alternating with hinted gateway errors without retiring', () => {
  const timeout = new SourceError('timeout', 'timed out');
  const gateway = new SourceError('upstream', 'HTTP 503', 20, undefined, { httpStatus: 503 });
  let hold: RoutingBackoff | undefined;
  let at = 1000;
  for (const [index, failure] of [timeout, gateway, timeout, gateway, timeout].entries()) {
    hold = nextRoutingBackoff(hold, failure, failure.retryAfter ?? 300, false, at);
    expect(hold).toMatchObject({ signature: 'outage:::', streak: index + 1 });
    if (failure === gateway) expect(hold.until - at).toBe(20000);
    at = hold.until;
  }
  expect(hold?.streak).toBe(RETIRE_AFTER_FAILURES);
  const next = nextRoutingBackoff(hold, gateway, 20, false, at);
  expect(next).toMatchObject({ streak: RETIRE_AFTER_FAILURES, until: at + 20000 });
  expect(next.trials).toBeUndefined();
});

it('keeps a hinted non-gateway server error on cooldown without accumulating an outage streak', () => {
  const failure = new SourceError('upstream', 'HTTP 500', 20, undefined, { httpStatus: 500 });
  let hold: RoutingBackoff | undefined;
  for (let i = 0; i <= RETIRE_AFTER_FAILURES; i++) {
    const at = hold?.until ?? 1000;
    hold = nextRoutingBackoff(hold, failure, 20, false, at);
    expect(hold).toMatchObject({ signature: 'hint:::', streak: 1, until: at + 20000 });
  }
});

it('caps every bench without a provider quota hint at fifteen minutes', () => {
  let hold: RoutingBackoff | undefined;
  for (let i = 0; i < RETIRE_AFTER_FAILURES + 2; i++) {
    const at = hold?.until ?? 1000;
    hold = nextRoutingBackoff(hold, new SourceError('upstream', 'HTTP 503', 86400, undefined, { httpStatus: 503 }), 86400, true, at);
    expect(hold.until - at).toBeLessThanOrEqual(MAX_BENCH_SECONDS * 1000);
  }
  expect(nextRoutingBackoff(undefined, new SourceError('quota', 'Provider reset', 3600), 3600, false, 1000).until).toBe(1000 + 3600 * 1000);
});

it.each([
  ['an allowance reset the source read itself', new SourceError('quota', 'Allowance exhausted', 7 * 86400), MAX_BENCH_SECONDS]
] as const)('benches a quota with %s for the right time', async (_label, failure, seconds) => {
  const routes = pool(() => failure);
  try {
    await turn(routes);
    expect(routes.a.complete).toHaveBeenCalledTimes(1);
    routes.advance(seconds * 1000 - 1);
    await turn(routes);
    expect(routes.a.complete).toHaveBeenCalledTimes(1);
    routes.advance(2);
    await turn(routes);
    expect(routes.a.complete).toHaveBeenCalledTimes(2);
  } finally { await routes.sources.close(); }
});

it('waits a minute after an unhinted 429 and doubles the next pause', async () => {
  const routes = pool(() => new SourceError('quota', 'Too many requests', undefined, undefined, { httpStatus: 429 }));
  try {
    await turn(routes);
    routes.advance(59_999);
    await turn(routes);
    expect(routes.a.complete).toHaveBeenCalledTimes(1);
    routes.advance(1);
    await turn(routes);
    expect(routes.a.complete).toHaveBeenCalledTimes(2);
    routes.advance(119_999);
    await turn(routes);
    expect(routes.a.complete).toHaveBeenCalledTimes(2);
  } finally { await routes.sources.close(); }
});

it('sends a source/model request to the named benched source', async () => {
  const routes = pool(() => new SourceError('quota', 'Wait', 60));
  try {
    await turn(routes);
    vi.mocked(routes.a.complete).mockResolvedValue({ text: 'named reply' });
    await expect(routes.sources.complete({ ...ask('named'), model: 'opencode/big-pickle' }, AbortSignal.timeout(1000)))
      .resolves.toEqual({ text: 'named reply' });
  } finally { await routes.sources.close(); }
});

it('reports the remaining provider wait when the fixed chain skips a quota-limited route', async () => {
  const route = source('opencode', () => new SourceError('quota', 'Wait', 60));
  const sources = new Sources([route]);
  sources.setChainRegistry(() => registry);
  try {
    const send = () => sources.complete(ask('test'), AbortSignal.timeout(1000));
    await expect(send()).rejects.toMatchObject({ code: 'quota' });
    await expect(send()).rejects.toMatchObject({ code: 'quota', retryAfter: 60 });
    expect(route.complete).toHaveBeenCalledTimes(1);
  } finally { await sources.close(); }
});

it('sends one real request after each bench of at most fifteen minutes and never retires a failing route', async () => {
  const routes = pool(() => new SourceError('upstream', 'Synthetic outage'));
  try {
    for (let window = 1; window <= RETIRE_AFTER_FAILURES + 2; window++) {
      await expect(turn(routes)).resolves.toEqual({ text: 'kilo done' });
      expect(routes.a.complete).toHaveBeenCalledTimes(window);
      // Inside the bench no request reaches the failing route.
      routes.advance(MAX_BENCH_SECONDS * 1000 - MIN);
      await expect(turn(routes)).resolves.toEqual({ text: 'kilo done' });
      expect(routes.a.complete).toHaveBeenCalledTimes(window);
      expect(routes.sources.retired('opencode')).toBe(false);
      routes.advance(MIN + 1);
    }
  } finally { await routes.sources.close(); }
});

it('clears the bench when the next real request succeeds', async () => {
  const routes = pool(() => new SourceError('upstream', 'Synthetic outage'));
  try {
    await turn(routes);
    expect(routes.a.complete).toHaveBeenCalledTimes(1);
    routes.advance(MAX_BENCH_SECONDS * 1000 + 1);
    vi.mocked(routes.b.available).mockResolvedValue(false);
    vi.mocked(routes.a.complete).mockResolvedValueOnce({ text: 'opencode back' });
    await expect(turn(routes)).resolves.toEqual({ text: 'opencode back' });
    expect(routes.sources.status().sources.find(row => row.id === 'opencode')!.retryAt).toBeUndefined();
    vi.mocked(routes.a.complete).mockResolvedValueOnce({ text: 'opencode again' });
    await expect(turn(routes)).resolves.toEqual({ text: 'opencode again' });
  } finally { await routes.sources.close(); }
});

it('still never retires a route for quota with a reset time', async () => {
  const routes = pool(() => new SourceError('quota', 'Daily limit', 60));
  try {
    for (let i = 0; i < RETIRE_AFTER_FAILURES + 2; i++) { await turn(routes); routes.advance(61 * 1000); }
    expect(routes.sources.retired('opencode')).toBe(false);
  } finally { await routes.sources.close(); }
});

it.each([
  ['quota', () => new SourceError('quota', 'Rate limit', 60), 1],
  ['refusal', () => new SourceError('refused', 'Forbidden', undefined, undefined, { httpStatus: 403 }), 1],
  ['overload', () => new SourceError('upstream', 'Overloaded', undefined, undefined, { httpStatus: 529 }), 5]
] as const)('after a %s bench ends, lets one automatic request test the route while it is in flight', async (_label, failure, admitted) => {
  const routes = pool(failure);
  try {
    await turn(routes);
    expect(routes.a.complete).toHaveBeenCalledTimes(1);
    routes.advance(MAX_BENCH_SECONDS * 1000 + 1);
    // The only other route is down, so every automatic request would otherwise land on the recovering one.
    vi.mocked(routes.b.available).mockResolvedValue(false);
    let finish!: () => void;
    const held = new Promise<void>(resolve => { finish = resolve; });
    vi.mocked(routes.a.complete).mockImplementation(async () => { await held; return { text: 'opencode back' }; });
    const first = turn(routes);
    await vi.waitFor(() => expect(routes.a.complete).toHaveBeenCalledTimes(2));
    const pending = [1, 2, 3, 4].map(() => turn(routes));
    if (admitted === 1) {
      const others = await Promise.allSettled(pending);
      expect(routes.a.complete).toHaveBeenCalledTimes(2);
      expect(others.every(result => result.status === 'rejected')).toBe(true);
      // A request that names the route is not held behind the recovery request.
      const named = routes.sources.complete({ ...ask('named during recovery'), model: 'opencode' }, AbortSignal.timeout(1000));
      await vi.waitFor(() => expect(routes.a.complete).toHaveBeenCalledTimes(3));
      finish();
      await expect(named).resolves.toEqual({ text: 'opencode back' });
    } else {
      // Overload recovery is not gated: every request reaches the route.
      await vi.waitFor(() => expect(routes.a.complete).toHaveBeenCalledTimes(1 + admitted));
      finish();
      await Promise.all(pending);
    }
    await expect(first).resolves.toEqual({ text: 'opencode back' });
  } finally { await routes.sources.close(); }
});

it('clears a quota bench when a named request succeeds in the same clock tick', async () => {
  const routes = pool(() => new SourceError('quota', 'Out of quota', 60));
  try {
    await turn(routes);
    expect(routes.a.complete).toHaveBeenCalledTimes(1);
    vi.mocked(routes.a.complete).mockResolvedValue({ text: 'opencode back' });
    await expect(routes.sources.complete({ ...ask('named'), model: 'opencode' }, AbortSignal.timeout(1000))).resolves.toEqual({ text: 'opencode back' });
    vi.mocked(routes.b.available).mockResolvedValue(false);
    await expect(turn(routes)).resolves.toEqual({ text: 'opencode back' });
  } finally { await routes.sources.close(); }
});

it.each([
  ['a provider 429', { httpStatus: 429 }, 48 * 3600],
  ['a hint without HTTP 429', { httpStatus: 503 }, MAX_BENCH_SECONDS]
] as const)('keeps one deadline for a 48-hour retry hint from %s in routing and status', async (_label, diagnostics, seconds) => {
  const routes = pool(() => new SourceError('quota', 'Slow down', 48 * 3600, undefined, diagnostics));
  try {
    const start = Date.parse('2026-11-20T00:00:00Z');
    await turn(routes);
    expect(routes.sources.status().sources.find(row => row.id === 'opencode')!.retryAt).toBe(start + seconds * 1000);
    vi.mocked(routes.b.available).mockResolvedValue(false);
    routes.advance(seconds * 1000 - 1);
    await expect(turn(routes)).rejects.toBeDefined();
    expect(routes.a.complete).toHaveBeenCalledTimes(1);
    routes.advance(2);
    vi.mocked(routes.a.complete).mockResolvedValue({ text: 'opencode back' });
    await expect(turn(routes)).resolves.toEqual({ text: 'opencode back' });
  } finally { await routes.sources.close(); }
});
