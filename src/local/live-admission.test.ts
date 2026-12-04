import { afterEach, describe, expect, it, vi } from 'vitest';
import { admittedModels, bundledRegistry, type Adapter, type Registry } from '../registry.js';
import { noteServedContext } from '../model-gate.js';
import { DEMOTE_GAP, LIVE_MIN_SAMPLES, LIVE_WINDOW_MS, ModelEvidence, PROMOTE_GAP, routeLanes, TRIAL_SHARE } from './live-admission.js';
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
    await expect(routed(0.5).complete(request, AbortSignal.timeout(2000))).resolves.toEqual({ text: 'zro' });
    const pool = routed(0.97);
    await expect(pool.complete(request, AbortSignal.timeout(2000))).resolves.toEqual({ text: 'runcrate' });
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
    for (let i = 0; i < 100; i++) {
      const router = new StickyRouter([source('zro'), source('tokenharbor')], { registry: () => only('zro', 'tokenharbor'), random: () => i / 100 });
      for (let n = 0; n < 30; n++) { router.modelEvidence.record('zro', 'deepseek/deepseek-v4.1-flash-free', true); router.modelEvidence.record('tokenharbor', 'deepseek-v4.1-flash:free', false); }
      expect(router.lanes().get('tokenharbor')).toMatchObject({ full: false, trial: true });
      served.push((await router.complete(request, AbortSignal.timeout(2000))).text);
    }
    expect(served.filter(id => id === 'tokenharbor')).toHaveLength(TRIAL_SHARE * 100);
  });

  it('never hedges to a trial-only route', async () => {
    let finish: (() => void) | undefined;
    const slow = source('zro', () => new Promise(resolve => { finish = () => resolve({ text: 'zro' }); }));
    const trial = source('runcrate');
    const router = new StickyRouter([slow, trial], { registry: () => only('zro', 'runcrate'), random: () => 0.5, hedgeAfterMs: 5 });
    const answer = router.complete(request, AbortSignal.timeout(2000));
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
    const serve = (draw: number) => new StickyRouter([mixed], { registry: () => pool, random: () => draw }).complete(request, AbortSignal.timeout(2000));
    await expect(serve(0.5)).resolves.toMatchObject({ text: 'deepseek-v4.1-flash-free' });
    await expect(serve(0.97)).resolves.toMatchObject({ text: 'big-pickle' });
    // With only the unscored model live, a full-lane dispatch refuses instead of serving it.
    catalog = ['big-pickle'];
    await expect(serve(0.5)).rejects.toThrow();
    expect(vi.mocked(mixed.complete)).toHaveBeenCalledTimes(3);
  });

  it('records the served model of each automatic dispatch and promotes on fresh evidence', async () => {
    noteServedContext('runcrate', 'house-auto', 262144);
    const router = new StickyRouter(['zro', 'runcrate'].map(id => source(id, async () => ({ text: id, servedModel: id === 'zro' ? 'deepseek/deepseek-v4.1-flash-free' : 'house-auto' }))),
      { registry: () => only('zro', 'runcrate'), random: () => 0.99 });
    for (let i = 0; i < LIVE_MIN_SAMPLES; i++) router.modelEvidence.record('zro', 'deepseek/deepseek-v4.1-flash-free', true);
    for (let i = 0; i < LIVE_MIN_SAMPLES; i++) await router.complete({ ...request, sessionId: `s${i}` }, AbortSignal.timeout(2000));
    expect(router.modelEvidence.stats('runcrate', 'house-auto')).toEqual({ samples: LIVE_MIN_SAMPLES, success: 1, toolFaultRate: 0 });
    expect(router.lanes().get('runcrate')).toMatchObject({ full: true, models: [{ lane: 'full', basis: 'live' }] });
  });
});
