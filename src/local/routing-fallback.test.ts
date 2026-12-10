import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { admittedModels, type Adapter } from '../registry.js';
import { observeAttemptDispatch, sanitizeDiagnosticEvent, withDiagnosticContext } from './diagnostic-types.js';
import type { DiagnosticEvent } from './diagnostic-types.js';
import { admitListed } from './fixtures/admitted-models.js';
import { StickyRouter, type RoutingOptions } from './routing.js';
import { SourceError, type ModelRequest } from './source-contract.js';
import { SourceStatus } from './source-status.js';

const model = 'deepseek-v4.1-flash';
const alias = 'deepseek-ai/DeepSeek-V4.1-Flash';
const otherModel = 'z-ai/glm-5.3-flash:free';
const request: ModelRequest = {
  model: 'grunt', sessionId: 'test-fallback', cwd: '/tmp', stream: false,
  messages: [{ role: 'user', content: 'Continue this task.' }],
  tools: [{ type: 'function', function: { name: 'read', parameters: {} } }]
};

const routers: StickyRouter[] = [];
afterEach(() => Promise.all(routers.splice(0).map(router => router.close())));

async function fixture(options: Pick<RoutingOptions, 'fallback' | 'failedAttemptBudgetMs'> = {}) {
  const adapters = [
    { id: 'kilo', kind: 'model', install: 'builtin:kilo', tier: 'stable', modalities: ['text'], weight: 1, model },
    { id: 'numes', kind: 'model', install: 'builtin:numes', tier: 'stable', modalities: ['text'], weight: 1, model: otherModel },
    { id: 'opencode', kind: 'agent', install: 'builtin:opencode', tier: 'stable', modalities: ['text'], weight: 1, models: [otherModel, alias] }
  ] satisfies [Adapter, Adapter, Adapter];
  const registry = admitListed({ version: 1, published: '2026-12-04', adapters });
  const events: DiagnosticEvent[] = [];
  const sink = { record: (input: DiagnosticEvent) => {
    const event = sanitizeDiagnosticEvent(input);
    if (event) events.push(event);
  }, setQueuePosition: () => {}, setAttemptProgress: () => {} };
  const makeSource = (adapter: Adapter) => ({
    id: adapter.id, available: vi.fn(async () => true), supportsFunctionTools: true,
    complete: vi.fn(async () => {
      const selected = admittedModels(adapter, registry)[0]!;
      observeAttemptDispatch({ model: selected });
      return { text: adapter.id, servedModel: selected };
    })
  });
  const [primary, different, same] = [makeSource(adapters[0]), makeSource(adapters[1]), makeSource(adapters[2])];
  const observation = new SourceStatus(adapters.map(adapter => adapter.id));
  observation.setDiagnostics(sink);
  const pending = new Set<string>();
  const router = new StickyRouter([primary, different, same], { ...options, observation, registry: () => registry, random: () => 0, pending });
  routers.push(router);
  await Promise.all([primary, different].map(source => observation.available(source)));
  const run = () => withDiagnosticContext({ requestId: randomUUID(), kind: 'user' },
    () => router.complete(request, AbortSignal.timeout(5000)));
  const failPrimary = (retryAfter: number) => primary.complete.mockImplementationOnce(async () => {
    observeAttemptDispatch({ model });
    throw new SourceError('quota', 'Provider is cooling down', retryAfter);
  });
  const attempts = () => events.filter(event => event.type === 'attempt.finish').map(({ source, outcome, modelChanged }) => ({ source, outcome, modelChanged }));
  return { run, failPrimary, attempts, pending, same, observation };
}

it('prefers a ready CLI route on the same model over a different model and rebinds the session', async () => {
  const f = await fixture();
  expect((await f.run()).text).toBe('kilo');
  await f.observation.available(f.same);
  f.failPrimary(60);
  expect((await f.run()).servedModel).toBe(alias);
  expect(await f.run()).toMatchObject({ text: 'opencode', servedModel: alias });
  expect(f.attempts().slice(0, 3)).toEqual([
    { source: 'kilo', outcome: 'passed', modelChanged: undefined },
    { source: 'kilo', outcome: 'failed', modelChanged: false },
    { source: 'opencode', outcome: 'passed', modelChanged: false }
  ]);
});

it('waits for a short bound-route cooldown when no same-model alternative is ready', async () => {
  const f = await fixture();
  expect((await f.run()).text).toBe('kilo');
  f.pending.add('opencode');
  f.failPrimary(1);
  expect((await f.run()).text).toBe('kilo');
  expect(f.attempts().slice(1)).toEqual([
    { source: 'kilo', outcome: 'failed', modelChanged: false },
    { source: 'kilo', outcome: 'passed', modelChanged: false }
  ]);
});

it('switches to a different qualified model when the same model cannot recover within the wait', async () => {
  const f = await fixture({ failedAttemptBudgetMs: 500 });
  expect((await f.run()).text).toBe('kilo');
  f.pending.add('opencode');
  f.failPrimary(1);
  expect((await f.run()).text).toBe('numes');
  expect((await f.run()).text).toBe('numes');
  expect(f.attempts().slice(1)).toEqual([
    { source: 'kilo', outcome: 'failed', modelChanged: false },
    { source: 'numes', outcome: 'passed', modelChanged: true },
    { source: 'numes', outcome: 'passed', modelChanged: false }
  ]);
});

it('limits the wait for a same-model admission check before drawing a different model', async () => {
  const f = await fixture({ failedAttemptBudgetMs: 100 });
  f.same.available.mockImplementation(() => new Promise(() => {}));
  expect((await f.run()).text).toBe('kilo');
  f.failPrimary(60);
  const started = performance.now();
  expect((await f.run()).text).toBe('numes');
  expect(performance.now() - started).toBeGreaterThanOrEqual(90);
  expect(f.same.complete).not.toHaveBeenCalled();
});

it('can draw another qualified model when a live catalog loses only the bound model', async () => {
  const f = await fixture();
  expect((await f.run()).text).toBe('kilo');
  await f.observation.available(f.same);
  f.same.complete.mockRejectedValueOnce(new SourceError('refused', 'No matching live model', undefined, undefined, { failureReason: 'request_model' }));
  f.failPrimary(60);
  expect((await f.run()).text).toBe('numes');
  expect(f.same.complete).toHaveBeenCalledOnce();
});

it('draws from the whole pool immediately in any mode', async () => {
  const f = await fixture({ fallback: 'any' });
  expect((await f.run()).text).toBe('kilo');
  await f.observation.available(f.same);
  f.failPrimary(1);
  expect((await f.run()).text).toBe('numes');
  expect(f.same.complete).not.toHaveBeenCalled();
  expect(f.attempts().at(-1)?.modelChanged).toBe(true);
});
