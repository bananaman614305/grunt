import { afterEach, expect, it, vi } from 'vitest';
import { bundledRegistry } from '../registry.js';
import type { Registry } from '../registry.js';
import { JsonToolBridge } from './json-tool-bridge.js';
import { MAX_BENCH_SECONDS, nextRoutingBackoff, type RoutingBackoff } from './routing-history.js';
import { RETIRE_AFTER_FAILURES } from './routing.js';
import { SourceError, Sources, requestRefusal } from './source.js';
import type { ModelRequest, Source } from './source.js';

// Exercise provider health transitions through real route selection.
afterEach(() => vi.restoreAllMocks());
const registry: Registry = { ...bundledRegistry, adapters: ['opencode', 'kilo'].map(id => ({ ...bundledRegistry.adapters.find(adapter => adapter.id === id)!, weight: 0.5 })) };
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

it('marks the JsonToolBridge conversation refusal as a local request refusal', () => {
  const broken = { model: 'grunt', cwd: '/tmp', stream: false, tools: [], messages: [{ role: 'user', content: 'x' }, { role: 'tool', content: 'orphan', tool_call_id: 'nope' }] };
  let error: unknown;
  try { new JsonToolBridge(broken); } catch (e) { error = e; }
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
  ['no hint', new SourceError('quota', 'Out of quota'), MAX_BENCH_SECONDS],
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
