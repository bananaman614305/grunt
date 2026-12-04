import { afterEach, describe, expect, it, vi } from 'vitest';
import { admittedModels, bundledRegistry, type Adapter, type Registry } from '../registry.js';
import { noteServedContext, SERVED_CONTEXT_TTL_MS } from '../model-gate.js';
import { ADMISSION_REASON_MAX, DEMOTE_GAP, LIVE_MIN_SAMPLES, LIVE_WINDOW_MS, ModelEvidence, PROMOTE_GAP, routeLanes, TRIAL_SHARE } from './live-admission.js';
import { observeAttemptDispatch, observeServedModel } from './diagnostic-types.js';
import { Sources, SourceError, type ModelRequest, type Source } from './source.js';
import { StickyRouter } from './routing.js';
import { SourceStatus, type RouteHealth } from './source-status.js';
import { parseStatus } from './daemon-client.js';
import { statusReport } from './status-report.js';

const adapter = (id: string, model: string): Adapter => ({ id, kind: 'model', tier: 'stable', weight: 0.2, modalities: ['text'], install: `npm:${id}`, model });
// Two DeepSeek V4.1 Flash routes, one benchmark-admitted GLM route and one unnamed CLI model.
const registry: Registry = { ...bundledRegistry, adapters: [
  adapter('flash-a', 'deepseek/deepseek-v4.1-flash-free'), adapter('flash-b', 'deepseek-v4.1-flash'),
  adapter('glm', 'z-ai/glm-5.4'), adapter('house', 'house-auto')
] };
const ids = registry.adapters.map(entry => entry.id);
const modelOf = (id: string) => registry.adapters.find(entry => entry.id === id)!.model!;

function evidence(rates: Record<string, { samples: number; success: number; toolFaults?: number }>, clock = { now: 1_000_000 }) {
  const store = new ModelEvidence(() => clock.now);
  for (const [id, { samples, success, toolFaults = 0 }] of Object.entries(rates)) {
    const ok = Math.round(samples * success);
    for (let i = 0; i < samples; i++) store.record(id, modelOf(id), i < ok, i >= ok && i - ok < toolFaults);
  }
  return store;
}
const lane = (lanes: ReturnType<typeof routeLanes>, id: string) => lanes.get(id)!.models[0]!;

describe('live admission', () => {
  it('keeps an unnamed model on trial until it has enough fresh requests', () => {
    noteServedContext('house', 'house-auto', 262144);
    const lanes = routeLanes(ids, registry, evidence({ 'flash-a': { samples: 40, success: 0.9 }, house: { samples: LIVE_MIN_SAMPLES - 1, success: 1 } }));
    expect(lane(lanes, 'house')).toEqual({ model: 'house-auto', lane: 'trial', basis: 'unscored', reason: 'no public coding benchmark score' });
    expect(lane(lanes, 'flash-a')).toMatchObject({ lane: 'full', basis: 'benchmark' });
    expect(lanes.get('house')).toMatchObject({ full: false, trial: true });
  });

  it('promotes a trial model that matches fresh, admitted DeepSeek-class peers', () => {
    noteServedContext('house', 'house-auto', 262144);
    const lanes = routeLanes(ids, registry, evidence({ 'flash-a': { samples: 40, success: 0.9 }, 'flash-b': { samples: 40, success: 0.9 }, house: { samples: 20, success: 0.9 - PROMOTE_GAP } }));
    expect(lane(lanes, 'house')).toEqual({ model: 'house-auto', lane: 'full', basis: 'live', reason: 'promoted: success 85% vs 90%, tool faults 0% vs 0% over 20 requests' });
  });

  it('does not promote while the served context is unknown', () => {
    const lanes = routeLanes(ids, registry, evidence({ 'flash-a': { samples: 40, success: 1 }, house: { samples: 40, success: 1 } }));
    expect(lane(lanes, 'house')).toMatchObject({ lane: 'trial', reason: expect.stringContaining('no public coding benchmark score; success 100% vs 100%') });
  });

  it('does not promote a weak model against a failing or demoted reference', () => {
    noteServedContext('house', 'house-auto', 262144);
    // Every reference is failing: matching it is not good enough.
    const failing = routeLanes(ids, registry, evidence({ 'flash-a': { samples: 40, success: 0.5 }, house: { samples: 40, success: 0.5 } }));
    expect(lane(failing, 'house').lane).toBe('trial');
    // A demoted benchmark route does not drag the baseline down.
    const demotedPeer = routeLanes(ids, registry, evidence({ 'flash-a': { samples: 40, success: 1 }, glm: { samples: 40, success: 0.5 }, house: { samples: 40, success: 0.85 } }));
    expect(lane(demotedPeer, 'glm')).toMatchObject({ lane: 'trial', basis: 'live', reason: 'demoted: success 50% vs 100%, tool faults 0% vs 0% over 40 requests' });
    expect(lane(demotedPeer, 'house')).toMatchObject({ lane: 'trial', reason: 'below admitted routes: success 85% vs 100%, tool faults 0% vs 0% over 40 requests' });
  });

  it('compares a demotion only against peers that kept their place', () => {
    const five: Registry = { ...bundledRegistry, adapters: ['a', 'b', 'c', 'd', 'e'].map(id => adapter(id, 'deepseek-v4.1-flash')) };
    const store = new ModelEvidence();
    const rate: Record<string, number> = { a: 1, b: 1, c: 0, d: 0, e: 0.6 };
    for (const [id, success] of Object.entries(rate)) for (let i = 0; i < 40; i++) store.record(id, 'deepseek-v4.1-flash', i < success * 40);
    const lanes = routeLanes(Object.keys(rate), five, store);
    expect(Object.keys(rate).map(id => lanes.get(id)!.models[0]!.lane)).toEqual(['full', 'full', 'trial', 'trial', 'trial']);
    expect(lanes.get('e')!.models[0]!.reason).toBe('demoted: success 60% vs 100%, tool faults 0% vs 0% over 40 requests');
  });

  it('demotes a benchmark-admitted model whose fresh outcomes fall clearly below its peers', () => {
    const glm = (success: number, toolFaults = 0) => lane(routeLanes(ids, registry, evidence({ 'flash-a': { samples: 40, success: 1 }, glm: { samples: 40, success, toolFaults } })), 'glm');
    expect(glm(1 - DEMOTE_GAP)).toMatchObject({ lane: 'full', basis: 'benchmark' });
    expect(glm(1 - DEMOTE_GAP - 0.05)).toMatchObject({ lane: 'trial', basis: 'live' });
    expect(glm(0.7, 10)).toMatchObject({ lane: 'trial', reason: expect.stringContaining('tool faults 25% vs 0%') });
  });

  it('counts only fresh evidence', () => {
    noteServedContext('house', 'house-auto', 262144);
    const clock = { now: 1_000_000 };
    const store = evidence({ 'flash-a': { samples: 40, success: 0.3 }, glm: { samples: 40, success: 1 }, house: { samples: 40, success: 1 } }, clock);
    expect(lane(routeLanes(ids, registry, store), 'flash-a').lane).toBe('trial');
    expect(lane(routeLanes(ids, registry, store), 'house').lane).toBe('full');
    clock.now += LIVE_WINDOW_MS + 1;
    const stale = routeLanes(ids, registry, store);
    expect(lane(stale, 'flash-a')).toMatchObject({ lane: 'full', basis: 'benchmark' });
    expect(lane(stale, 'house')).toMatchObject({ lane: 'trial', basis: 'unscored' });
  });

  it('keeps evidence for each served model of a pool separate', () => {
    const pool: Registry = { ...bundledRegistry, adapters: [{ ...adapter('pool', 'deepseek-v4.1-flash'), models: ['deepseek-v4.1-flash', 'house-auto'] }, adapter('flash-a', 'deepseek/deepseek-v4.1-flash-free')] };
    noteServedContext('pool', 'house-auto', 262144);
    const store = new ModelEvidence();
    for (let i = 0; i < 30; i++) { store.record('flash-a', 'deepseek/deepseek-v4.1-flash-free', true); store.record('pool', 'deepseek-v4.1-flash', true); store.record('pool', 'house-auto', false); }
    const lanes = routeLanes(['pool', 'flash-a'], pool, store).get('pool')!;
    expect(lanes).toMatchObject({ full: true, trial: true });
    expect(lanes.models.map(entry => [entry.model, entry.lane])).toEqual([['deepseek-v4.1-flash', 'full'], ['house-auto', 'trial']]);
  });
});

describe('routing with the model gate', () => {
  const pools: Sources[] = [];
  afterEach(async () => { vi.restoreAllMocks(); await Promise.all(pools.splice(0).map(pool => pool.close())); });
  const request: ModelRequest = { model: 'grunt', messages: [{ role: 'user', content: 'Finish the task' }], cwd: '/tmp', tools: [], stream: false };
  const source = (id: string, reply?: () => Promise<{ text: string; servedModel?: string }>): Source => ({ id, inferenceOnly: true, available: vi.fn(async () => true), complete: vi.fn(reply ?? (async () => ({ text: id }))) });
  // Shipped routes serving the DeepSeek V4.1 Flash spelling OrcaRouter uses, another DeepSeek route and an unnamed CLI model.
  const shipped = (id: string, patch: Partial<Adapter>) => ({ ...bundledRegistry.adapters.find(entry => entry.id === id)!, weight: 0.4, ...patch }) as Adapter;
  const live: Registry = { ...bundledRegistry, adapters: [
    shipped('zro', { model: 'deepseek/deepseek-v4.1-flash-free' }), shipped('runcrate', { model: 'house-auto' }), shipped('tokenharbor', { model: 'deepseek-v4.1-flash:free' })
  ] };
  const only = (...ids: string[]): Registry => ({ ...live, adapters: live.adapters.filter(entry => ids.includes(entry.id)) });
  const routed = (draw: number) => {
    const pool = new Sources([source('zro'), source('runcrate')], { registry: () => only('zro', 'runcrate'), random: () => draw });
    pools.push(pool);
    return pool;
  };

  it('routes an unnamed CLI model on the trial share and reports it in status', async () => {
    await expect(routed(0.5).complete(request, AbortSignal.timeout(20_000))).resolves.toEqual({ text: 'zro' });
    const pool = routed(0.97);
    await expect(pool.complete(request, AbortSignal.timeout(20_000))).resolves.toEqual({ text: 'runcrate' });
    const snapshot = parseStatus(JSON.parse(JSON.stringify(pool.status())));
    expect(snapshot.sources.find(row => row.id === 'runcrate')?.admission).toEqual({ grade: 'trial', reason: 'no public coding benchmark score' });
    expect(snapshot.sources.find(row => row.id === 'zro')?.admission).toEqual({ grade: 'admitted', reason: 'terminal-bench 38.5 (DeepSeek V4.1 Flash 38.5)' });
    const report = await statusReport(snapshot, 1, async () => { throw new Error('offline'); });
    expect(report).toContain('runcrate · ready · trial share (no public coding benchmark score)');
    expect(report).toContain('zro · available · admitted (terminal-bench 38.5 (DeepSeek V4.1 Flash 38.5))');
  });

  it('gives a demoted, degraded route its trial share and no more while full-weight peers are ready', async () => {
    const health = SourceStatus.prototype.routeHealth;
    vi.spyOn(SourceStatus.prototype, 'routeHealth').mockImplementation(function (this: SourceStatus, id: string, workload?: Parameters<typeof health>[1]): RouteHealth {
      return id === 'tokenharbor' ? { state: 'degraded', samples: 40, reliability: 0.2, deadlineRate: 0, toolFaultRate: 0, trialDue: false } : health.call(this, id, workload);
    });
    const served: string[] = [];
    for (let i = 0; i < 40; i++) {
      const router = new StickyRouter([source('zro'), source('tokenharbor')], { registry: () => only('zro', 'tokenharbor'), random: () => i / 40 });
      for (let n = 0; n < 30; n++) { router.modelEvidence.record('zro', 'deepseek/deepseek-v4.1-flash-free', true); router.modelEvidence.record('tokenharbor', 'deepseek-v4.1-flash:free', false); }
      expect(router.lanes().get('tokenharbor')).toMatchObject({ full: false, trial: true });
      served.push((await router.complete(request, AbortSignal.timeout(20_000))).text);
    }
    expect(served.filter(id => id === 'tokenharbor')).toHaveLength(TRIAL_SHARE * 40);
  }, 30_000);

  it('never hedges to a trial-only route', async () => {
    let finish: (() => void) | undefined;
    const slow = source('zro', () => new Promise(resolve => { finish = () => resolve({ text: 'zro' }); }));
    const trial = source('runcrate');
    const router = new StickyRouter([slow, trial], { registry: () => only('zro', 'runcrate'), random: () => 0.5, hedgeAfterMs: 5 });
    const answer = router.complete(request, AbortSignal.timeout(20_000));
    // Wait for the primary to be dispatched, then well past the hedge delay.
    await vi.waitFor(() => expect(finish).toBeDefined(), { timeout: 10_000 });
    await new Promise(resolve => setTimeout(resolve, 50));
    finish!();
    await expect(answer).resolves.toEqual({ text: 'zro' });
    expect(trial.complete).not.toHaveBeenCalled();
  });

  it('serves a mixed pool only from the models its lane allows', async () => {
    const opencode = bundledRegistry.adapters.find(entry => entry.id === 'opencode')!;
    const pool: Registry = { ...bundledRegistry, adapters: [{ ...opencode, models: ['big-pickle', 'deepseek-v4.1-flash-free'] }] };
    let catalog = ['big-pickle', 'deepseek-v4.1-flash-free'];
    const mixed: Source = { id: 'opencode', inferenceOnly: true, available: async () => true, complete: vi.fn(async () => {
      const model = admittedModels('opencode', pool).find(id => catalog.includes(id));
      if (!model) throw new SourceError('refused', 'no model in lane', undefined, undefined, { failureReason: 'request_model' });
      return { text: model, servedModel: model };
    }) };
    const serve = (draw: number) => new StickyRouter([mixed], { registry: () => pool, random: () => draw }).complete(request, AbortSignal.timeout(20_000));
    await expect(serve(0.5)).resolves.toMatchObject({ text: 'deepseek-v4.1-flash-free' });
    await expect(serve(0.97)).resolves.toMatchObject({ text: 'big-pickle' });
    // With only the unscored model live, the full-lane dispatch refuses without
    // serving it, and the same request then runs in the trial lane.
    catalog = ['big-pickle'];
    const router = new StickyRouter([mixed], { registry: () => pool, random: () => 0.5 });
    await expect(router.complete(request, AbortSignal.timeout(20_000))).resolves.toMatchObject({ text: 'big-pickle' });
    expect(vi.mocked(mixed.complete)).toHaveBeenCalledTimes(4);
    expect(router.cooldown('opencode')).toBeUndefined();
    // The next request goes straight to the trial lane while the miss is fresh.
    expect(router.lanes().get('opencode')).toMatchObject({ full: false, trial: true });
    await expect(router.complete({ ...request, sessionId: 'next' }, AbortSignal.timeout(20_000))).resolves.toMatchObject({ text: 'big-pickle' });
    expect(vi.mocked(mixed.complete)).toHaveBeenCalledTimes(5);
  });

  it('keeps a full-lane draw on full-weight routes after a catalog miss, and never dispatches ungated', async () => {
    const opencode = bundledRegistry.adapters.find(entry => entry.id === 'opencode')!;
    let catalog = ['big-pickle'];
    const mixed: Source = { id: 'opencode', inferenceOnly: true, available: async () => true, complete: vi.fn(async () => {
      const model = admittedModels('opencode', pool).find(id => catalog.includes(id));
      if (!model) throw new SourceError('refused', 'no model in lane', undefined, undefined, { failureReason: 'request_model' });
      return { text: model, servedModel: model };
    }) };
    const pool: Registry = { ...bundledRegistry, adapters: [{ ...opencode, weight: 0.4, models: ['big-pickle', 'deepseek-v4.1-flash-free'] }, live.adapters[0]!] };
    // Every full-lane draw ends on the healthy full-weight peer, never on the trial model.
    for (let i = 0; i < 95; i += 5) {
      const router = new StickyRouter([mixed, source('zro')], { registry: () => pool, random: () => i / 100 });
      await expect(router.complete(request, AbortSignal.timeout(20_000))).resolves.toEqual({ text: 'zro' });
    }
    // When neither lane has a live model, the pool is exhausted instead of dispatching without a gate.
    catalog = [];
    vi.mocked(mixed.complete).mockClear();
    const alone: Registry = { ...pool, adapters: [pool.adapters[0]!] };
    const router = new StickyRouter([mixed], { registry: () => alone, random: () => 0.97 });
    await expect(router.complete(request, AbortSignal.timeout(20_000))).rejects.toThrow();
    expect(vi.mocked(mixed.complete)).toHaveBeenCalledTimes(2);
  }, 30_000);

  it('keeps a sticky full-lane turn on full-weight routes after its route misses', async () => {
    const opencode = bundledRegistry.adapters.find(entry => entry.id === 'opencode')!;
    let catalog = ['big-pickle', 'deepseek-v4.1-flash-free'];
    const mixed: Source = { id: 'opencode', inferenceOnly: true, available: async () => true, complete: vi.fn(async () => {
      const model = admittedModels('opencode', current()).find(id => catalog.includes(id));
      if (!model) throw new SourceError('refused', 'no model in lane', undefined, undefined, { failureReason: 'request_model' });
      return { text: model, servedModel: model };
    }) };
    const pool = { ...opencode, weight: 0.4, models: ['big-pickle', 'deepseek-v4.1-flash-free'] };
    let current = (): Registry => ({ ...bundledRegistry, adapters: [pool] });
    const draws = [0.5, 0.99, 0.99];
    const router = new StickyRouter([mixed, source('zro')], { registry: () => current(), random: () => draws.shift() ?? 0.99 });
    const turn = () => router.complete({ ...request, sessionId: 'pinned' }, AbortSignal.timeout(20_000));
    await expect(turn()).resolves.toMatchObject({ text: 'deepseek-v4.1-flash-free' });
    // The next turn's route loses its scored model while a full-weight peer is ready.
    catalog = ['big-pickle'];
    current = () => ({ ...bundledRegistry, adapters: [pool, live.adapters[0]!] });
    await expect(turn()).resolves.toEqual({ text: 'zro' });
  });

  it('sends a route whose models all fall below the context floor to exhaustion', async () => {
    const shrinking: Source = { id: 'zro', inferenceOnly: true, available: async () => true, complete: vi.fn(async () => {
      // The catalog read during dispatch now publishes a limit below the floor.
      noteServedContext('zro', 'deepseek/deepseek-v4.1-flash-free', 64000);
      throw new SourceError('refused', 'no model in lane', undefined, undefined, { failureReason: 'request_model' });
    }) };
    const router = new StickyRouter([shrinking], { registry: () => only('zro'), random: () => 0.5 });
    await expect(router.complete(request, AbortSignal.timeout(20_000))).rejects.toThrow();
    await expect(router.complete({ ...request, sessionId: 'next' }, AbortSignal.timeout(20_000))).rejects.toThrow();
    expect(vi.mocked(shrinking.complete)).toHaveBeenCalledTimes(1);
    expect(router.lanes().get('zro')).toMatchObject({ full: false, trial: false, listed: 1, models: [] });
  });

  it('rereads a below-floor catalog once its reading is stale and admits the route only if the new limit qualifies', async () => {
    let limit = 64000;
    const start = Date.now();
    let clock = start;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    const model = 'deepseek/deepseek-v4.1-flash-free';
    const catalogRoute: Source = { id: 'zro', inferenceOnly: true, available: async () => true, complete: vi.fn(async () => {
      // Every dispatch reads the provider's model list first.
      noteServedContext('zro', model, limit);
      if (limit < 128000) throw new SourceError('refused', 'no model in lane', undefined, undefined, { failureReason: 'request_model' });
      observeAttemptDispatch({ model });
      return { text: 'zro', servedModel: model };
    }) };
    const router = new StickyRouter([catalogRoute], { registry: () => only('zro'), random: () => 0.5, now: () => clock });
    await expect(router.complete(request, AbortSignal.timeout(20_000))).rejects.toThrow();
    // Still below the floor after the reading goes stale: the reread refuses again without inference.
    clock = start + SERVED_CONTEXT_TTL_MS + 61_000;
    await expect(router.complete({ ...request, sessionId: 'again' }, AbortSignal.timeout(20_000))).rejects.toThrow();
    expect(vi.mocked(catalogRoute.complete)).toHaveBeenCalledTimes(2);
    expect(router.modelEvidence.stats('zro', model).samples).toBe(0);
    // The provider raises its limit; once the reading is stale the route is read again and serves.
    limit = 200000;
    clock += SERVED_CONTEXT_TTL_MS + 61_000;
    await expect(router.complete({ ...request, sessionId: 'raised' }, AbortSignal.timeout(20_000))).resolves.toEqual({ text: 'zro', servedModel: model });
    expect(router.lanes().get('zro')).toMatchObject({ full: true, models: [{ lane: 'full', basis: 'benchmark' }] });
  });

  it('credits the model that answered after a rotation, not an earlier verified one', async () => {
    const zro = bundledRegistry.adapters.find(entry => entry.id === 'zro')!;
    const pool: Registry = { ...bundledRegistry, adapters: [{ ...zro, model: 'z-ai/glm-5.4', models: ['z-ai/glm-5.4', 'deepseek-v4.1-flash-free'] }] };
    const rotating: Source = { id: 'zro', inferenceOnly: true, available: async () => true, complete: vi.fn(async () => {
      observeAttemptDispatch({ model: 'z-ai/glm-5.4' });
      observeServedModel('z-ai/glm-5.4');
      // GLM's reply was unusable; the pool rotated and DeepSeek answered.
      observeAttemptDispatch({ model: 'deepseek-v4.1-flash-free' });
      return { text: 'ok', servedModel: 'deepseek-v4.1-flash-free' };
    }) };
    const router = new StickyRouter([rotating], { registry: () => pool, random: () => 0.5 });
    await expect(router.complete(request, AbortSignal.timeout(20_000))).resolves.toMatchObject({ text: 'ok' });
    expect(router.modelEvidence.stats('zro', 'deepseek-v4.1-flash-free')).toMatchObject({ samples: 1, success: 1 });
    expect(router.modelEvidence.stats('zro', 'z-ai/glm-5.4').samples).toBe(0);
  });

  it('counts a success the adapter verified under its wire model name', async () => {
    let ok = true;
    const perch: Source = { id: 'perch', inferenceOnly: true, available: async () => true, complete: vi.fn(async () => {
      observeAttemptDispatch({ account: 'local_session' });
      if (!ok) throw new SourceError('upstream', 'perch failed', undefined, undefined, { httpStatus: 502 });
      observeServedModel('deepseek/deepseek-v4.1-flash');
      return { text: 'perch' };
    }) };
    const registry: Registry = { ...bundledRegistry, adapters: [bundledRegistry.adapters.find(entry => entry.id === 'perch')!] };
    const router = new StickyRouter([perch], { registry: () => registry, random: () => 0.5 });
    await expect(router.complete(request, AbortSignal.timeout(20_000))).resolves.toEqual({ text: 'perch' });
    expect(router.modelEvidence.stats('perch', 'deepseek-flash-starter')).toEqual({ samples: 1, success: 1, toolFaultRate: 0 });
    // A failure whose dispatch named no model is still charged to none.
    ok = false;
    await expect(router.complete({ ...request, sessionId: 'failed' }, AbortSignal.timeout(20_000))).rejects.toThrow();
    expect(router.modelEvidence.stats('perch', 'deepseek-flash-starter').samples).toBe(1);
  });

  it('charges nothing for a failure before the provider was asked', async () => {
    let dispatched = false;
    const single: Source = { id: 'zro', inferenceOnly: true, available: async () => true, complete: vi.fn(async () => {
      if (dispatched) observeAttemptDispatch({ model: 'deepseek/deepseek-v4.1-flash-free' });
      throw new SourceError('upstream', 'catalog read failed', undefined, undefined, { httpStatus: 502 });
    }) };
    const router = new StickyRouter([single], { registry: () => only('zro'), random: () => 0.5 });
    await expect(router.complete(request, AbortSignal.timeout(20_000))).rejects.toThrow();
    expect(router.modelEvidence.stats('zro', 'deepseek/deepseek-v4.1-flash-free').samples).toBe(0);
    // The same failure after the provider was asked counts against the model.
    dispatched = true;
    const fresh = new StickyRouter([single], { registry: () => only('zro'), random: () => 0.5 });
    await expect(fresh.complete(request, AbortSignal.timeout(20_000))).rejects.toThrow();
    expect(fresh.modelEvidence.stats('zro', 'deepseek/deepseek-v4.1-flash-free')).toMatchObject({ samples: 1, success: 0 });
  });

  it('charges a failure only to the model the provider was asked for', async () => {
    const zro = bundledRegistry.adapters.find(entry => entry.id === 'zro')!;
    const pool: Registry = { ...bundledRegistry, adapters: [{ ...zro, model: 'z-ai/glm-5.4', models: ['z-ai/glm-5.4', 'deepseek-v4.1-flash-free', 'moonshotai/kimi-k3.1-pro'] }] };
    let rotation: string[] = [];
    const rotating: Source = { id: 'zro', inferenceOnly: true, available: async () => true, complete: vi.fn(async () => {
      for (const model of rotation) observeAttemptDispatch({ model });
      throw new SourceError('upstream', 'provider failed', undefined, undefined, { httpStatus: 503 });
    }) };
    const router = new StickyRouter([rotating], { registry: () => pool, random: () => 0.5 });
    // The pool tried GLM 5.4, then rotated to DeepSeek; only DeepSeek's reply failed the request.
    rotation = ['z-ai/glm-5.4', 'deepseek-v4.1-flash-free'];
    await expect(router.complete(request, AbortSignal.timeout(20_000))).rejects.toThrow();
    expect(router.modelEvidence.stats('zro', 'deepseek-v4.1-flash-free')).toMatchObject({ samples: 1, success: 0 });
    expect(router.modelEvidence.stats('zro', 'z-ai/glm-5.4').samples).toBe(0);
    expect(router.modelEvidence.stats('zro', 'moonshotai/kimi-k3.1-pro').samples).toBe(0);
    // A failure before any model was asked is charged to none.
    rotation = [];
    await expect(router.complete({ ...request, sessionId: 'second' }, AbortSignal.timeout(20_000))).rejects.toThrow();
    expect(['z-ai/glm-5.4', 'deepseek-v4.1-flash-free', 'moonshotai/kimi-k3.1-pro'].map(model => router.modelEvidence.stats('zro', model).samples)).toEqual([0, 1, 0]);
  });

  it('applies the trial share to every turn of a session on a trial route', async () => {
    const draws = [0.99, 0.5, 0.99, 0.99];
    const router = new StickyRouter([source('zro'), source('runcrate')], { registry: () => only('zro', 'runcrate'), random: () => draws.shift() ?? 0.5 });
    const turn = () => router.complete({ ...request, sessionId: 'same-session' }, AbortSignal.timeout(20_000));
    await expect(turn()).resolves.toEqual({ text: 'runcrate' });
    // The next turn's roll favors the full lane, so the session leaves the trial route.
    await expect(turn()).resolves.toEqual({ text: 'zro' });
    // A full-lane session keeps its route whatever the roll says.
    await expect(turn()).resolves.toEqual({ text: 'zro' });
    await expect(turn()).resolves.toEqual({ text: 'zro' });
  });

  it('keeps status readable for a large pool', async () => {
    const opencode = bundledRegistry.adapters.find(entry => entry.id === 'opencode')!;
    const models = [1, 2, 3, 4].map(n => `house/${'very-long-unscored-model-name-'.repeat(6)}${n}`);
    const pool = new Sources([source('opencode')], { registry: () => ({ ...bundledRegistry, adapters: [{ ...opencode, models }] }), random: () => 0.5 });
    pools.push(pool);
    const snapshot = parseStatus(JSON.parse(JSON.stringify(pool.status())));
    const admission = snapshot.sources.find(row => row.id === 'opencode')?.admission;
    expect(admission?.grade).toBe('trial');
    expect(admission!.reason.length).toBeLessThanOrEqual(ADMISSION_REASON_MAX);
    expect(admission!.reason.endsWith('…')).toBe(true);
  });

  it('records the served model of each automatic dispatch and promotes on fresh evidence', async () => {
    noteServedContext('runcrate', 'house-auto', 262144);
    const router = new StickyRouter(['zro', 'runcrate'].map(id => source(id, async () => ({ text: id, servedModel: id === 'zro' ? 'deepseek/deepseek-v4.1-flash-free' : 'house-auto' }))),
      { registry: () => only('zro', 'runcrate'), random: () => 0.99 });
    for (let i = 0; i < LIVE_MIN_SAMPLES; i++) router.modelEvidence.record('zro', 'deepseek/deepseek-v4.1-flash-free', true);
    for (let i = 0; i < LIVE_MIN_SAMPLES; i++) await router.complete({ ...request, sessionId: `s${i}` }, AbortSignal.timeout(20_000));
    expect(router.modelEvidence.stats('runcrate', 'house-auto')).toEqual({ samples: LIVE_MIN_SAMPLES, success: 1, toolFaultRate: 0 });
    expect(router.lanes().get('runcrate')).toMatchObject({ full: true, models: [{ lane: 'full', basis: 'live' }] });
  }, 30_000);
});
