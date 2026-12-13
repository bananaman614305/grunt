import { describe, expect, it } from 'vitest';
import { describeRouteAdmission, dispatchGate, findModelRecord, gradeModel, MIN_SERVED_CONTEXT, modelRecordErrors, modelRecordWarnings, noteServedContext, readModelRecords, type ModelRecord } from './model-gate.js';
import { adapterErrors, admittedModels, bundledModels, bundledRegistry, modelGrades, validateRegistry, type Adapter } from './registry.js';
import { legacyKiloRegistry } from './local/fixtures/kilo-registry.js';

const routeGrade = (adapter: Adapter, registry = bundledRegistry) => modelGrades(adapter, registry)[0]!.verdict;

const scored = (family: string, score: number, extra: Partial<ModelRecord> = {}): ModelRecord => ({
  family, aliases: [family.toLowerCase().replaceAll(' ', '-')],
  benchmark: { board: 'terminal-bench', score, reference: 38.5, url: 'https://www.tbench.ai/leaderboard', checkedAt: '2026-12-04' },
  context: { tokens: 262144, url: 'https://openrouter.ai/api/v1/models', checkedAt: '2026-12-04' },
  ...extra
});
const orca: Adapter = { id: 'orca-fixture', kind: 'model', tier: 'experimental', weight: 0.005, modalities: ['text'], install: 'npm:orcarouter', model: 'deepseek/deepseek-v4.1-flash-free' };
const houseCli: Adapter = { id: 'house-cli-fixture', kind: 'agent', tier: 'experimental', weight: 0.005, modalities: ['text'], install: 'npm:qoder', model: 'qoder-auto' };

describe('model gate', () => {
  it('admits a benchmark-qualified model under a new provider spelling without a list edit', () => {
    expect(bundledModels.some(record => record.aliases?.includes(orca.model!))).toBe(false);
    expect(gradeModel(orca.model!, bundledModels)).toMatchObject({ grade: 'admitted', record: { family: 'DeepSeek V4.1 Flash' } });
    expect(adapterErrors(orca)).toEqual([]);
    expect(admittedModels(orca)).toEqual([orca.model]);
    expect(routeGrade(orca).grade).toBe('admitted');
    for (const model of ['z-ai/glm-5.4', 'moonshotai/kimi-k3.1-pro:free', 'DeepSeek-V4.1-Flash-1017-Free', 'deepseek-ai/DeepSeek-V4.1-Flash-1017', 'amazon/ergo-1.0:free']) expect(gradeModel(model, bundledModels).grade).toBe('admitted');
  });

  it('admits build and tier renames while preserving the scored family and generation', () => {
    for (const model of [
      'deepseek/deepseek-v4.1-flash-0101-free',
      'new-gateway/deepseek-v4.1-flash-2026-12-11-eco',
      'someone/deepseek-v4.1-flash-free'
    ]) expect(gradeModel(model, bundledModels).grade).toBe('admitted');

    for (const model of ['deepseek-v4.1-flash-9999', 'DeepSeek-V4.1-Flash-Turbo', 'deepseek-v4.2-flash']) {
      expect(findModelRecord(model, bundledModels)).toBeUndefined();
      expect(gradeModel(model, bundledModels).grade).toBe('trial');
    }
    expect(gradeModel('deepseek/deepseek-v4-pro', bundledModels).grade).toBe('rejected');
  });

  it('preserves the Terminal-Bench 4.1 cutoff and scales the margin to other boards', () => {
    expect(gradeModel('edge', [scored('Edge', 28.5)]).grade).toBe('admitted');
    expect(gradeModel('weak', [scored('Weak', 28.4)])).toMatchObject({
      grade: 'rejected', reason: 'terminal-bench 28.4 is below the required share (about 74.03%) of DeepSeek V4.1 Flash (38.5)'
    });
    const otherBoard = scored('Other Board', 67.07);
    otherBoard.benchmark = { ...otherBoard.benchmark!, board: 'terminal-bench-2.1', reference: 90.6 };
    expect(gradeModel('other-board', [otherBoard]).grade).toBe('admitted');
    otherBoard.benchmark.score = 67.06;
    expect(gradeModel('other-board', [otherBoard]).grade).toBe('rejected');
    expect(gradeModel('deepseek/deepseek-v4-pro-0813', bundledModels).grade).toBe('rejected');
  });

  it('routes an unnamed or unscored model on trial, not rejection', () => {
    expect(gradeModel(houseCli.model!, bundledModels)).toEqual({ grade: 'trial', reason: 'no public coding benchmark score' });
    expect(gradeModel('big-pickle', bundledModels).grade).toBe('trial');
    expect(adapterErrors(houseCli)).toEqual([]);
    expect(admittedModels(houseCli)).toEqual(['qoder-auto']);
    expect(routeGrade(houseCli).grade).toBe('trial');
    // A scored model whose served context is unknown is not yet proven either.
    expect(gradeModel('nocontext', [{ ...scored('Nocontext', 40), context: undefined }]).grade).toBe('trial');
  });

  it('lets the served context win over the model card on both sides of the floor', () => {
    expect(gradeModel(orca.model!, bundledModels, MIN_SERVED_CONTEXT - 1)).toMatchObject({ grade: 'rejected', reason: expect.stringContaining('needs 128000') });
    expect(gradeModel(orca.model!, bundledModels, MIN_SERVED_CONTEXT).grade).toBe('admitted');
    // MiniMax M2.5's card says 65,536 tokens: rejected until a provider publishes more.
    const minimax = { ...orca, model: 'minimax/minimax-m2.5' };
    expect(adapterErrors(minimax)).toEqual([]);
    const registry = { ...bundledRegistry, modelFamilies: [...bundledModels, {
      family: 'MiniMax M2.5', context: { tokens: 65536, url: 'https://example.com/models', checkedAt: '2026-12-04' }
    }] };
    expect(admittedModels(minimax, registry)).toEqual([]);
    noteServedContext(minimax.id, minimax.model, 200000);
    expect(modelGrades(minimax, registry)[0]!.verdict).toMatchObject({ grade: 'trial', reason: 'no public coding benchmark score' });
    expect(admittedModels(minimax, registry)).toEqual(['minimax/minimax-m2.5']);
    // And a provider serving less than the card turns an admitted model away.
    noteServedContext(orca.id, orca.model!, 64000);
    expect(admittedModels(orca)).toEqual([]);
  });

  it('gates automatic dispatches to admitted models in vanilla and includes trial models with experimental sampling when enabled', () => {
    const pool = { ...orca, model: undefined, models: ['qoder-auto', 'deepseek-v4.1-flash-free', 'deepseek/deepseek-v4-pro-0813'] };
    // Vanilla automatic dispatch admits only benchmark-admitted models.
    expect(dispatchGate.run({ allowExperimental: false }, () => admittedModels(pool))).toEqual(['deepseek-v4.1-flash-free']);
    expect(dispatchGate.run({ allowExperimental: false }, () => admittedModels(houseCli))).toEqual([]);
    // Experimental automatic dispatch admits both admitted and trial models (never rejected ones).
    expect(dispatchGate.run({ allowExperimental: true }, () => admittedModels(pool))).toEqual(['deepseek-v4.1-flash-free', 'qoder-auto']);
    expect(dispatchGate.run({ allowExperimental: true }, () => admittedModels(houseCli))).toEqual(['qoder-auto']);
    // Mixed-route pickOrder rotates/samples so experimental models get first-choice slots.
    expect(dispatchGate.run({
      allowExperimental: true,
      pickOrder: models => [...models.slice(1), models[0]!]
    }, () => admittedModels(pool))).toEqual(['qoder-auto', 'deepseek-v4.1-flash-free']);
    // Admission status reflects vanilla vs experimental modes cleanly.
    expect(describeRouteAdmission(modelGrades(houseCli), false)).toMatchObject({ grade: 'experimental', reason: expect.stringContaining('GRUNT_EXPERIMENTAL_MODELS=1') });
    expect(describeRouteAdmission(modelGrades(houseCli), true)).toEqual({ grade: 'experimental', reason: 'no public coding benchmark score' });
    expect(describeRouteAdmission(modelGrades(pool), false)).toMatchObject({ grade: 'admitted', reason: expect.stringContaining('terminal-bench') });
    expect(describeRouteAdmission(modelGrades(pool), true)).toMatchObject({ grade: 'admitted', reason: expect.stringContaining('experimental qoder-auto') });
  });

  it('orders admitted models before trial models and drops rejected ones', () => {
    const pool = { ...orca, model: undefined, models: ['qoder-auto', 'deepseek-v4.1-flash-free'] };
    expect(admittedModels(pool)).toEqual(['deepseek-v4.1-flash-free', 'qoder-auto']);
    expect(admittedModels(pool, { ...bundledRegistry, modelFamilies: [...bundledModels, scored('Qoder Auto', 1)] })).toEqual(['deepseek-v4.1-flash-free']);
  });

  it('rejects score records without a source, date or reference', () => {
    expect(modelRecordErrors(bundledModels)).toEqual([]);
    const record = scored('Sample', 40);
    for (const field of ['url', 'checkedAt', 'reference', 'board', 'score'] as const) {
      const { [field]: _removed, ...benchmark } = record.benchmark!;
      expect(modelRecordErrors([{ ...record, benchmark }])).toEqual([expect.stringContaining(`0.benchmark.${field}`)]);
    }
    expect(modelRecordErrors([{ ...record, context: { tokens: 200000 } }])).toEqual([
      '0.context.url: must be the HTTPS source', '0.context.checkedAt: must be a YYYY-MM-DD day'
    ]);
    expect(modelRecordErrors([record, { ...scored('Other', 40), benchmark: { ...record.benchmark!, reference: 40 } }]))
      .toEqual(['1.benchmark.reference: differs from another record on terminal-bench']);
    expect(() => readModelRecords([{ ...record, benchmark: { ...record.benchmark!, url: 'http://example.com' } }])).toThrow('0.benchmark.url');
  });

  it('warns when a score or context check is older than 60 days', () => {
    const record = scored('Sample', 40);
    expect(modelRecordWarnings([record], Date.parse('2027-02-02'))).toEqual([]);
    expect(modelRecordWarnings([record], Date.parse('2027-02-03T00:00:01Z'))).toEqual([
      'Sample: benchmark checked 2026-12-04, more than 60 days ago', 'Sample: context checked 2026-12-04, more than 60 days ago'
    ]);
  });

  it('decodes benchmark boards from older feeds', () => {
    const feed = {
      ...bundledRegistry, versionedModelFamilies: bundledModels,
      modelFamilies: bundledModels.map(({ benchmark, ...record }) =>
        benchmark?.board === 'terminal-bench' ? { ...record, benchmark } : record)
    };
    expect(feed.modelFamilies?.every(model => !model.benchmark || model.benchmark.board === 'terminal-bench')).toBe(true);
    expect(validateRegistry(JSON.parse(JSON.stringify(feed)))).toEqual(bundledRegistry);
    expect(() => validateRegistry({ ...feed, versionedModelFamilies: null })).toThrow('Invalid model records');
    const models = validateRegistry(feed).modelFamilies!;
    expect(gradeModel('particle-ai/particle-1:free', models)).toMatchObject({ grade: 'admitted', reason: expect.stringContaining('90.6') });
    expect(gradeModel('upstage/solar-mini-4-5:free', models)).toMatchObject({ grade: 'admitted', reason: expect.stringContaining('90.6') });
    expect(gradeModel('baidu/ernie-5.5-flash-preview:free', models)).toMatchObject({ grade: 'admitted', reason: expect.stringContaining('42.3') });
  });

  it('keeps Particle 1 admitted on a historical feed and closes automatic Kilo dispatch on the current feed', () => {
    const admitted = () => dispatchGate.run({ allowExperimental: false }, () => admittedModels('kilo'));
    expect(admitted()).toEqual([]);
    expect(dispatchGate.run({ allowExperimental: false }, () => admittedModels('kilo', legacyKiloRegistry)))
      .toEqual(['particle-ai/particle-1:free']);
  });

  it('stores one benchmark or competency row per family without model aliases', () => {
    expect(bundledModels.every(record => (record.benchmark || record.competency) && !record.aliases && !record.publishers)).toBe(true);
    expect(modelRecordErrors([...bundledModels, { ...bundledModels[0], family: 'deepseek-v4-1-flash' }]))
      .toEqual([expect.stringContaining('family: must be a unique')]);
  });

  it('validates competency records and grades one-time competency admission below benchmark fast-reject', () => {
    const validComp: ModelRecord = {
      family: 'Competent Model',
      competency: { suite: 'coding-v1', verdict: 'pass', checkedAt: '2026-12-12', route: 'exaone' },
      context: { tokens: 262144, url: 'https://example.com/models', checkedAt: '2026-12-12' }
    };
    expect(modelRecordErrors([validComp])).toEqual([]);
    expect(modelRecordErrors([{ family: 'Bad', competency: null }])).toEqual(['0.competency: must be an object']);
    expect(modelRecordErrors([{ family: 'Bad', competency: { suite: '', verdict: 'maybe', checkedAt: '2026-13-40', route: 'INVALID!', extra: true } }])).toEqual([
      '0.competency.suite: must be a non-empty suite identifier',
      '0.competency.verdict: must be one of pass, fail',
      '0.competency.checkedAt: must be a YYYY-MM-DD day',
      '0.competency.route: must be a valid adapter ID',
      '0.competency.extra: is not a competency field'
    ]);

    // Competency pass admits when context >= 128k, trials when context unknown, rejects when context < 128k.
    expect(gradeModel('competent-model', [validComp])).toMatchObject({ grade: 'admitted', reason: 'coding competency coding-v1 pass' });
    expect(gradeModel('competent-model', [{ ...validComp, context: undefined }])).toMatchObject({ grade: 'trial', reason: 'served context unknown' });
    expect(gradeModel('competent-model', [{ ...validComp, context: undefined }], MIN_SERVED_CONTEXT)).toMatchObject({ grade: 'admitted' });
    expect(gradeModel('competent-model', [validComp], MIN_SERVED_CONTEXT - 1)).toMatchObject({ grade: 'rejected' });

    // Competency fail rejects regardless of context or benchmark.
    const failedComp: ModelRecord = { ...scored('Failed Comp', 45), competency: { suite: 'coding-v1', verdict: 'fail', checkedAt: '2026-12-12' } };
    expect(gradeModel('failed-comp', [failedComp])).toMatchObject({ grade: 'rejected', reason: 'failed coding competency (coding-v1)' });

    // Public benchmark fast-reject always runs BEFORE competency.verdict === 'pass'.
    const weakBenchWithPass: ModelRecord = {
      ...scored('Weak Long Horizon', 6.7),
      competency: { suite: 'coding-v1', verdict: 'pass', checkedAt: '2026-12-12' }
    };
    expect(gradeModel('weak-long-horizon', [weakBenchWithPass])).toMatchObject({
      grade: 'rejected',
      reason: expect.stringContaining('below the required share')
    });

    // One-time competency records do not trigger 60-day staleness warnings.
    expect(modelRecordWarnings([{ family: 'One Time', competency: { suite: 'coding-v1', verdict: 'pass', checkedAt: '2025-01-01' } }], Date.parse('2026-12-12'))).toEqual([]);

    // Scored adapters sort benchmarked models first by normalized score, then competency-only models.
    const scoredAdapter: Adapter = { ...orca, model: undefined, modelFamilies: 'scored' };
    const records: ModelRecord[] = [
      validComp,
      scored('Mid Coder', 38.5),
      scored('Top Coder', 55.0)
    ];
    const registry = { ...bundledRegistry, modelFamilies: records };
    expect(dispatchGate.run({ allowExperimental: false }, () => admittedModels(scoredAdapter, registry))).toEqual([
      'Top Coder', 'Mid Coder', 'Competent Model'
    ]);
  });

  it('gates DeclarativeApp on its pinned adapter.model rather than unrelated adapter.models entries', () => {
    const pinnedTrial: Adapter = {
      id: 'pinned-app',
      kind: 'model',
      tier: 'experimental',
      weight: 0.005,
      modalities: ['text'],
      install: 'declarative:app',
      model: 'qoder-auto',
      models: ['deepseek-v4.1-flash-free', 'qoder-auto'],
      declarativeApp: {
        execution: 'inference',
        installer: { type: 'npm', package: '@example/pinned', bin: 'pinned' },
        auth: { type: 'none' },
        transport: { type: 'oneshot-exec', args: ['{{prompt}}'], promptInput: 'arg', output: { format: 'plain' } },
        disclosure: 'Prompts go to Pinned App.',
        policyVersion: '2026-12-01',
        policyUrl: 'https://pinned.example/privacy',
        name: 'Pinned App'
      }
    };
    const registry = { ...bundledRegistry, adapters: [pinnedTrial] };
    expect(modelGrades(pinnedTrial, registry).map(entry => [entry.model, entry.verdict.grade])).toEqual([['qoder-auto', 'trial']]);
    expect(dispatchGate.run({ allowExperimental: false }, () => admittedModels(pinnedTrial, registry))).toEqual([]);
    expect(dispatchGate.run({ allowExperimental: true }, () => admittedModels(pinnedTrial, registry))).toEqual(['qoder-auto']);
  });
});
