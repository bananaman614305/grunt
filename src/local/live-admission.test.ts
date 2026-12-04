import { afterEach, describe, expect, it, vi } from 'vitest';
import { bundledRegistry, type Adapter, type Registry } from '../registry.js';
import { DEMOTE_GAP, LIVE_MIN_SAMPLES, PROMOTE_GAP, routeAdmissions, splitTrialDraw, TRIAL_SHARE } from './live-admission.js';
import { Sources, type ModelRequest, type Source } from './source.js';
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
const health = (samples: number, reliability: number, toolFaultRate = 0): RouteHealth =>
  ({ state: 'healthy', samples, reliability, toolFaultRate, deadlineRate: 0, trialDue: false });
const peers = { 'flash-a': health(40, 0.9, 0.05), 'flash-b': health(40, 0.9, 0.05) };

describe('live admission', () => {
  it('keeps an unnamed model on trial until it has enough real requests', () => {
    const admissions = routeAdmissions(ids, registry, id => ({ ...peers, glm: health(40, 0.9), house: health(LIVE_MIN_SAMPLES - 1, 1) } as Record<string, RouteHealth>)[id]!);
    expect(admissions.get('house')).toEqual({ grade: 'trial', basis: 'unscored', reason: 'no public coding benchmark score' });
    expect(admissions.get('flash-a')).toMatchObject({ grade: 'admitted', basis: 'benchmark' });
  });

  it('promotes a trial route that matches admitted DeepSeek-class routes', () => {
    const admissions = routeAdmissions(ids, registry, id => ({ ...peers, glm: health(40, 0.9), house: health(LIVE_MIN_SAMPLES, 0.9 - PROMOTE_GAP, 0.05 + PROMOTE_GAP) } as Record<string, RouteHealth>)[id]!);
    expect(admissions.get('house')).toEqual({ grade: 'admitted', basis: 'live', reason: 'promoted: success 85% vs 90%, tool faults 10% vs 5% over 20 requests' });
  });

  it('keeps or returns a trial route to the trial share when it falls below its peers', () => {
    const slow = routeAdmissions(ids, registry, id => ({ ...peers, glm: health(40, 0.9), house: health(40, 0.8) } as Record<string, RouteHealth>)[id]!);
    expect(slow.get('house')).toMatchObject({ grade: 'trial', basis: 'live', reason: expect.stringContaining('below admitted routes: success 80% vs 90%') });
    const faulty = routeAdmissions(ids, registry, id => ({ ...peers, glm: health(40, 0.9), house: health(40, 0.9, 0.2) } as Record<string, RouteHealth>)[id]!);
    expect(faulty.get('house')?.grade).toBe('trial');
  });

  it('demotes a benchmark-admitted route whose live outcomes fall clearly below its peers', () => {
    const swapped = (reliability: number, toolFaultRate: number) => routeAdmissions(ids, registry, id => ({ ...peers, glm: health(40, reliability, toolFaultRate), house: health(0, 1) } as Record<string, RouteHealth>)[id]!).get('glm');
    expect(swapped(0.9 - DEMOTE_GAP, 0.05)).toMatchObject({ grade: 'admitted', basis: 'benchmark' });
    expect(swapped(0.9 - DEMOTE_GAP - 0.01, 0.05)).toEqual({ grade: 'trial', basis: 'live', reason: 'demoted: success 69% vs 90%, tool faults 5% vs 5% over 40 requests' });
    expect(swapped(0.9, 0.05 + DEMOTE_GAP + 0.01)?.grade).toBe('trial');
    // Too few requests is not evidence either way.
    expect(routeAdmissions(ids, registry, id => ({ ...peers, glm: health(LIVE_MIN_SAMPLES - 1, 0), house: health(0, 1) } as Record<string, RouteHealth>)[id]!).get('glm')?.grade).toBe('admitted');
  });

  it('gives trial routes a bounded share that cannot starve', () => {
    const routes = ['flash-a', 'house', 'flash-b'];
    const trial = (id: string) => id === 'house';
    expect(splitTrialDraw(routes, trial, 1 - TRIAL_SHARE)).toEqual({ route: 'house' });
    expect(splitTrialDraw(routes, trial, 0.999)).toEqual({ route: 'house' });
    expect(splitTrialDraw(routes, trial, 1 - TRIAL_SHARE - 1e-9)).toMatchObject({ rest: ['flash-a', 'flash-b'] });
    expect(splitTrialDraw(routes, trial, 0.475)).toEqual({ rest: ['flash-a', 'flash-b'], draw: 0.5 });
    // With only trial routes, or none, the normal draw runs unchanged.
    expect(splitTrialDraw(['house'], trial, 0.99)).toEqual({ rest: ['house'], draw: 0.99 });
    expect(splitTrialDraw(['flash-a'], trial, 0.99)).toEqual({ rest: ['flash-a'], draw: 0.99 });
    const share = Array.from({ length: 1000 }, (_, i) => splitTrialDraw(routes, trial, i / 1000)).filter(result => result.route === 'house').length;
    expect(share).toBe(TRIAL_SHARE * 1000);
  });
});

describe('routing with the model gate', () => {
  const pools: Sources[] = [];
  afterEach(async () => { vi.restoreAllMocks(); await Promise.all(pools.splice(0).map(pool => pool.close())); });
  const request: ModelRequest = { model: 'grunt', messages: [{ role: 'user', content: 'Finish the task' }], cwd: '/tmp', tools: [], stream: false };
  const source = (id: string): Source => ({ id, available: vi.fn(async () => true), complete: vi.fn(async () => ({ text: id })) });
  const routed = (draw: number, healthOf?: (id: string) => RouteHealth) => {
    if (healthOf) vi.spyOn(SourceStatus.prototype, 'routeHealth').mockImplementation(id => healthOf(id));
    // Shipped routes serving the DeepSeek V4.1 Flash spelling OrcaRouter uses and an unnamed CLI model.
    const live: Registry = { ...bundledRegistry, adapters: [
      { ...bundledRegistry.adapters.find(entry => entry.id === 'zro')!, model: 'deepseek/deepseek-v4.1-flash-free', weight: 0.4 },
      { ...bundledRegistry.adapters.find(entry => entry.id === 'runcrate')!, model: 'house-auto', weight: 0.4 }
    ] };
    const pool = new Sources([source('zro'), source('runcrate')], { registry: () => live, random: () => draw });
    pools.push(pool);
    return pool;
  };

  it('routes an unnamed CLI model at the trial share and reports it in status', async () => {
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

  it('draws a promoted route at full weight', async () => {
    // zro is the only admitted peer, so this pool compares the unnamed route against it.
    const draws = await Promise.all(Array.from({ length: 10 }, (_, i) => routed(i / 10, () => health(40, 0.9)).complete(request, AbortSignal.timeout(2000))));
    expect(draws.filter(result => result.text === 'runcrate').length).toBeGreaterThanOrEqual(3);
    const promoted = routed(0.5, () => health(40, 0.9));
    expect(promoted.status().sources.find(row => row.id === 'runcrate')?.admission?.grade).toBe('admitted');
  });
});
