import { describe, expect, it } from 'vitest';
import { dispatchGate, effectiveModelScore, evaluateModel, forgetServedContexts, noteServedContext } from '../model-gate.js';
import { bundledModels, bundledRegistry, type Adapter } from '../registry.js';
import { historicalRegistry } from './fixtures/declarative-transport.js';
import { catalogModelOrder, preferredLiveModel } from './model-catalog.js';

const automatic = <T>(run: () => T) => dispatchGate.run({ automatic: true }, run);
const best = (route: string | Adapter, offered: string[]) => preferredLiveModel(route, undefined, offered);

// Wire IDs recorded by the indicated commits. Replaying the offer changes
// does not modify a route selector or a score record.
describe('historical registry repins', () => {
  it.each([
    ['darus', 'darus/deepseek-v4.1-flash-1017-FREE'],
    ['darus', 'gtw/deepseek-v4.1-flash-1017-FREE'], // f7fd2ab
    ['darus', 'gtw/deepseek-v4.1-flash-1017-eco-FREE'], // 6e0aa0e
    ['darus', 'gtw/deepseek-deepseek-v4.1-flash-gatewayai-FREE'], // 4071c2b
    ['darus', 'gtw/glm-5.3-flash-gatewayai-FREE'],
    ['orcarouter', 'deepseek/deepseek-v4.1-flash-free'], // 6809af6
    ['numes', 'z-ai/glm-5.3-flash:free'], // 6e0aa0e, before
    ['numes', 'deepseek/deepseek-v4.1-flash:free'], // 6e0aa0e, after
    ['numes', 'amazon/ergo-1.0:free'],
    ['openference', 'DeepSeek-V4.1-Flash-1017-Free'],
    ['runcrate', 'deepseek-ai/DeepSeek-V4.1-Flash'],
    ['freepi', 'deepseek-v4.1-flash']
  ])('%s resolves the catalog ID %s', (route, id) => {
    expect(automatic(() => preferredLiveModel(route, undefined, [id], historicalRegistry()))).toBe(id);
  });

  it('keeps the scored OpenCode model with both catalogs around 2ee3398', () => {
    const selected = 'deepseek-v4.1-flash-free';
    expect(automatic(() => best('opencode', ['big-pickle', selected]))).toBe(selected);
    expect(automatic(() => best('opencode', [selected]))).toBe(selected);
    // Unscored big-pickle is skipped automatically but allowed on named requests and probes.
    expect(automatic(() => best('opencode', ['big-pickle']))).toBeUndefined();
    expect(best('opencode', ['big-pickle'])).toBe('big-pickle');
    expect(preferredLiveModel('opencode', ['big-pickle'], ['big-pickle', selected])).toBe('big-pickle');
  });

  it('identifies both EXAONE revisions from 6e0aa0e and admits them via score 1 and documented context fallback', () => {
    forgetServedContexts();
    for (const id of ['k-exaone_v2.5', 'k-exaone']) {
      expect(best('exaone', [id])).toBe(id);
      // ID-only catalog rows admit via provider-documented 1M context fallback + score 1.
      expect(automatic(() => best('exaone', [id]))).toBe(id);
      // A provider reporting below-floor served context still rejects the model.
      noteServedContext('exaone', id, 65536);
      expect(automatic(() => best('exaone', [id]))).toBeUndefined();
      // Restoring served context at the 128k floor re-admits it.
      noteServedContext('exaone', id, 128000);
      expect(automatic(() => best('exaone', [id]))).toBe(id);
    }
    forgetServedContexts();
  });

  const retiredGateway = (id: string): Adapter => ({
    id, kind: 'model', install: `builtin:${id}`,
    weight: 0.01, modalities: ['text']
  });

  it('replays the Opper catalog transition in cc01ec7', () => {
    const route = retiredGateway('opper');
    const ernie = 'baidu:cn/ernie-5.5-flash-preview';
    expect(automatic(() => best(route, [ernie]))).toBe(ernie);
  });

  it.each([
    ['orcarouter', 'tencent/hy4-preview-free', 'Hy4 Preview'], // 6809af6
    ['aperture-ai', 'nvidia/nemotron-3.5-lightning:free', 'Nemotron 3.5 Lightning'], // cc01ec7
    ['opper', 'alephalpha/bienenelfe-1.1', 'Bienenelfe 1.1'], // cc01ec7
    ['darus', 'gtw/mimo-v2.6-flash-gatewayai-FREE', 'MiMo V2.6 Flash']
  ])('recognizes and rejects %s offer %s by negative score', (route, id, family) => {
    expect(evaluateModel(route, id, bundledModels)).toMatchObject({ score: -1, record: { family } });
    expect(best(route === 'orcarouter' || route === 'darus' ? route : retiredGateway(route), [id])).toBeUndefined();
  });

  it.each([
    ['orcarouter', 'deepseek/deepseek-v4-flash-free', 'DeepSeek V4 Flash'],
    ['orcarouter', 'tencent/hy3-free', 'Hy3']
  ])('recognizes and rejects %s offer %s by negative score', (route, id, family) => {
    expect(evaluateModel(route, id, bundledModels)).toMatchObject({ score: -1, record: { family } });
    expect(automatic(() => catalogModelOrder(route, [id]))).toEqual([]);
    expect(catalogModelOrder(route, [id])).toEqual([]);
  });

  it('resolves Aperture ERNIE and Kilo Particle around their catalog changes', () => {
    const ernie = 'baidu/ernie-5.5-flash-preview:free';
    expect(automatic(() => best(retiredGateway('aperture-ai'), [ernie]))).toBe(ernie);
    const kilo = retiredGateway('kilo');
    const particle = 'particle-ai/particle-1:free';
    const nemotron = 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free';
    expect(automatic(() => best(kilo, [nemotron]))).toBeUndefined();
    expect(best(kilo, [nemotron, particle])).toBe(particle); // 137b886
    expect(bundledRegistry.retired).not.toContain('kilo');
    expect(bundledRegistry.adapters.some(adapter => adapter.id === 'kilo')).toBe(true);
  });

  it('recognizes Fikra’s economy spelling and the Hermes family change', () => {
    const fikra = 'deepseek-v4-1-flash-economy-free';
    expect(automatic(() => best(retiredGateway('fikra'), [fikra]))).toBe(fikra);
    // 0c92e52 changed the Hermes terminal transport to another family.
    expect(evaluateModel(undefined, 'stepfun/step-3.7-flash:free', bundledModels)).toMatchObject({
      score: -1, record: { family: 'Step 3.7 Flash' }
    });
    expect(effectiveModelScore(undefined, 'upstage/solar-mini-4-5:free', bundledModels)).toBe(90.9);
  });
});

it('ranks live offers descending by unified numeric score and respects single-model pins', () => {
  forgetServedContexts();
  const allowed = 'deepseek/deepseek-v4.1-flash:free';
  const highest = 'z-ai/glm-5.4:free';
  expect(automatic(() => best('orcarouter', ['tencent/hy4-preview-free', allowed, highest]))).toBe(highest);
  expect(automatic(() => best('darus', ['gtw/deepseek-v4-pro-0813-FREE', allowed, highest]))).toBe(highest);
  expect(automatic(() => best('millionseek', [highest, allowed]))).toBe(highest);
  noteServedContext('exaone', 'k-exaone', 262144);
  expect(automatic(() => best('exaone', ['k-exaone', allowed]))).toBe(allowed);
  expect(automatic(() => best('exaone', ['k-exaone']))).toBe('k-exaone');
  expect(automatic(() => catalogModelOrder('orcarouter', ['qwen4-35b-a3b', 'deepseek-v4.1-flash-1017']))).toEqual([
    'deepseek-v4.1-flash-1017',
    'qwen4-35b-a3b'
  ]);
  forgetServedContexts();
  // Single-model adapters restrict selection to their literal upstream model ID.
  const pinned: Adapter = {
    id: 'pinned-fixture', kind: 'model', install: 'builtin:pinned-fixture',
    weight: 0.01, modalities: ['text'], model: allowed
  };
  expect(automatic(() => best(pinned, [highest, allowed]))).toBe(allowed);
});

it('keeps BazaarLink automatic selection pinned even when higher-scoring paid models are offered', () => {
  const free = 'deepseek/deepseek-flash-free';
  const paid = 'z-ai/glm-5.4';
  expect(automatic(() => best('bazaarlink', [paid, free]))).toBe(free);
  expect(automatic(() => best('bazaarlink', [paid]))).toBeUndefined();
});
