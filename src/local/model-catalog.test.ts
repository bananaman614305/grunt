import { describe, expect, it } from 'vitest';
import { dispatchGate, forgetServedContexts, gradeModel, noteServedContext } from '../model-gate.js';
import { bundledModels, bundledRegistry, type Adapter } from '../registry.js';
import { catalogModelOrder, preferredLiveModel } from './model-catalog.js';

const vanilla = <T>(run: () => T) => dispatchGate.run({ allowExperimental: false }, run);
const best = (route: string | Adapter, offered: string[]) => preferredLiveModel(route, undefined, offered);

// Wire IDs recorded by the indicated commits. Replaying the offer changes
// does not modify a route selector or a benchmark record.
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
    ['openference', 'DeepSeek-V4.1-Flash-1017-Free'],
    ['runcrate', 'deepseek-ai/DeepSeek-V4.1-Flash']
  ])('%s resolves the catalog ID %s', (route, id) => {
    expect(vanilla(() => best(route, [id]))).toBe(id);
  });

  it('keeps the scored OpenCode model with both catalogs around 2ee3398', () => {
    const selected = 'deepseek-v4.1-flash-free';
    expect(vanilla(() => best('opencode', ['big-pickle', selected]))).toBe(selected);
    expect(vanilla(() => best('opencode', [selected]))).toBe(selected);
  });

  it('identifies both EXAONE revisions from 6e0aa0e and admits them via competency and documented context fallback', () => {
    forgetServedContexts();
    for (const id of ['k-exaone_v2.5', 'k-exaone']) {
      expect(best('exaone', [id])).toBe(id);
      // ID-only catalog rows admit via provider-documented 1M context fallback + one-time competency pass.
      expect(vanilla(() => best('exaone', [id]))).toBe(id);
      // A provider reporting below-floor served context still rejects the model.
      noteServedContext('exaone', id, 65536);
      expect(vanilla(() => best('exaone', [id]))).toBeUndefined();
      // Restoring served context at the 128k floor re-admits it.
      noteServedContext('exaone', id, 128000);
      expect(vanilla(() => best('exaone', [id]))).toBe(id);
    }
    forgetServedContexts();
  });

  const retiredGateway = (id: string): Adapter => ({
    id, kind: 'model', install: `builtin:${id}`, tier: 'experimental',
    weight: 0.01, modalities: ['text'], modelFamilies: 'scored'
  });

  it('replays the Opper catalog transition in cc01ec7', () => {
    const route = retiredGateway('opper');
    const ernie = 'baidu:cn/ernie-5.5-flash-preview';
    expect(vanilla(() => best(route, [ernie]))).toBe(ernie);
  });

  it.each([
    ['orcarouter', 'tencent/hy4-preview-free', 'Hy4 Preview'], // 6809af6
    ['aperture-ai', 'nvidia/nemotron-3.5-lightning:free', 'Nemotron 3.5 Lightning'], // cc01ec7
    ['opper', 'alephalpha/bienenelfe-1.1', 'Bienenelfe 1.1'], // cc01ec7
    ['darus', 'gtw/mimo-v2.6-flash-gatewayai-FREE', 'MiMo V2.6 Flash']
  ])('recognizes and rejects %s offer %s by benchmark score', (route, id, family) => {
    expect(gradeModel(id, bundledModels)).toMatchObject({ grade: 'rejected', record: { family } });
    expect(best(route === 'orcarouter' || route === 'darus' ? route : retiredGateway(route), [id])).toBeUndefined();
  });

  it.each([
    ['numes', 'amazon/ergo-1.0:free', 'Ergo 1.0'],
    ['orcarouter', 'deepseek/deepseek-v4-flash-free', 'DeepSeek V4 Flash'],
    ['orcarouter', 'tencent/hy3-free', 'Hy3']
  ])('recognizes and rejects %s offer %s by failed coding competency', (route, id, family) => {
    expect(gradeModel(id, bundledModels)).toMatchObject({ grade: 'rejected', record: { family } });
    expect(vanilla(() => catalogModelOrder(route, [id]))).toEqual([]);
  });

  it('resolves Aperture ERNIE and Kilo Particle around their catalog changes', () => {
    const ernie = 'baidu/ernie-5.5-flash-preview:free';
    expect(vanilla(() => best(retiredGateway('aperture-ai'), [ernie]))).toBe(ernie);
    const kilo = retiredGateway('kilo');
    const particle = 'particle-ai/particle-1:free';
    const nemotron = 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free';
    expect(best(kilo, [nemotron])).toBeUndefined();
    expect(best(kilo, [nemotron, particle])).toBe(particle); // 137b886
    expect(bundledRegistry.retired).toContain('kilo');
  });

  it('recognizes Fikra’s economy spelling and the Hermes family change', () => {
    const fikra = 'deepseek-v4-1-flash-economy-free';
    expect(vanilla(() => best(retiredGateway('fikra'), [fikra]))).toBe(fikra);
    // 0c92e52 changed the Hermes terminal transport to another family.
    expect(gradeModel('stepfun/step-3.7-flash:free', bundledModels)).toMatchObject({
      grade: 'rejected', record: { family: 'Step 3.7 Flash' }
    });
    expect(gradeModel('upstage/solar-mini-4-5:free', bundledModels)).toMatchObject({
      grade: 'admitted', record: { family: 'Solar Mini 4.5' }
    });
  });
});

it('ranks the scored offers that pass the existing benchmark floor ahead of competency-only models', () => {
  forgetServedContexts();
  const allowed = 'deepseek/deepseek-v4.1-flash:free';
  const highest = 'z-ai/glm-5.4:free';
  expect(vanilla(() => best('orcarouter', ['tencent/hy4-preview-free', allowed, highest]))).toBe(highest);
  expect(vanilla(() => best('darus', ['gtw/deepseek-v4-pro-0813-FREE', allowed, highest]))).toBe(highest);
  expect(vanilla(() => best('openference', [highest, allowed]))).toBe(highest);
  noteServedContext('exaone', 'k-exaone', 262144);
  expect(vanilla(() => best('exaone', ['k-exaone', allowed]))).toBe(allowed);
  expect(vanilla(() => best('exaone', ['k-exaone']))).toBe('k-exaone');
  expect(vanilla(() => catalogModelOrder('cheapllm', ['qwen4-35b-a3b', 'deepseek-v4.1-flash-1017']))).toEqual([
    'deepseek-v4.1-flash-1017',
    'qwen4-35b-a3b'
  ]);
  forgetServedContexts();
  // Family-pinned non-catalog adapters keep restricting to their declared family.
  const pinned: Adapter = {
    id: 'pinned-fixture', kind: 'model', install: 'builtin:pinned-fixture', tier: 'experimental',
    weight: 0.01, modalities: ['text'], modelFamilies: ['DeepSeek V4.1 Flash']
  };
  expect(vanilla(() => best(pinned, [highest, allowed]))).toBe(allowed);
});
