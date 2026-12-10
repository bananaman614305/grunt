import { describe, expect, it } from 'vitest';
import { describeRouteAdmission, dispatchGate, findModelRecord, gradeModel, MIN_SERVED_CONTEXT, modelRecordErrors, modelRecordWarnings, noteServedContext, readModelRecords, type ModelRecord } from './model-gate.js';
import { adapterErrors, admittedModels, bundledModels, bundledRegistry, modelGrades, releasedModelFeed, validateRegistry, withVersionedModelBoards, type Adapter } from './registry.js';
import { historicalKilo, legacyKiloRegistry } from './local/fixtures/kilo-registry.js';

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
    expect(bundledModels.some(record => record.aliases.includes(orca.model!))).toBe(false);
    expect(gradeModel(orca.model!, bundledModels)).toMatchObject({ grade: 'admitted', record: { family: 'DeepSeek V4.1 Flash' } });
    expect(adapterErrors(orca)).toEqual([]);
    expect(admittedModels(orca)).toEqual([orca.model]);
    expect(routeGrade(orca).grade).toBe('admitted');
    for (const model of ['z-ai/glm-5.4', 'moonshotai/kimi-k3.1-pro:free', 'DeepSeek-V4.1-Flash-1017-Free', 'deepseek-ai/DeepSeek-V4.1-Flash-1017']) expect(gradeModel(model, bundledModels).grade).toBe('admitted');
  });

  it('keeps unverified revisions and unknown publishers on trial', () => {
    // An invented build of DeepSeek V4.1 Flash is not the build the leaderboard scored.
    for (const model of ['deepseek-v4.1-flash-9999', 'deepseek/deepseek-v4.1-flash-0101-free', 'DeepSeek-V4.1-Flash-Turbo']) {
      expect(findModelRecord(model, bundledModels)).toBeUndefined();
      expect(gradeModel(model, bundledModels).grade).toBe('trial');
    }
    // A known model name under an owner prefix that is not one of its publishers.
    expect(gradeModel('someone/deepseek-v4.1-flash-free', bundledModels)).toEqual({ grade: 'trial', reason: 'no public coding benchmark score' });
    // A dated build of a rejected model does not cover the undated one.
    expect(gradeModel('deepseek/deepseek-v4-pro', bundledModels).grade).toBe('trial');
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
    expect(admittedModels(minimax)).toEqual([]);
    noteServedContext(minimax.id, minimax.model, 200000);
    expect(modelGrades(minimax)[0]!.verdict).toMatchObject({ grade: 'trial', reason: 'no public coding benchmark score' });
    expect(admittedModels(minimax)).toEqual(['minimax/minimax-m2.5']);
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

  it('decodes same-version references while publishing boards older clients can read', () => {
    const feed = withVersionedModelBoards(bundledRegistry);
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

  it('keeps trial models out of feeds for clients that give every listed model full weight', () => {
    const mixed = { ...historicalKilo, model: undefined, models: ['big-pickle', 'z-ai/glm-5.4:free', 'house-auto:free'] };
    // House Auto gets an unscored registry record of its own, which must not make it releasable.
    const records = [...bundledModels, { family: 'House Auto', aliases: ['house-auto:free'], context: { tokens: 262144, url: 'https://example.com/models', checkedAt: '2026-12-04' } }];
    const full = validateRegistry({ ...legacyKiloRegistry, modelFamilies: records, adapters: [...legacyKiloRegistry.adapters.filter(adapter => adapter.id !== 'kilo'), mixed, orca, houseCli] });
    const released = validateRegistry(releasedModelFeed(full));
    const aliases = new Set(released.modelFamilies!.flatMap(record => record.aliases));
    // The admitted provider spelling is added; the unscored ones are not.
    expect(aliases.has(orca.model!)).toBe(true);
    expect(aliases.has('z-ai/glm-5.4:free')).toBe(true);
    expect(aliases.has('qoder-auto')).toBe(false);
    expect(aliases.has('house-auto:free')).toBe(false);
    expect(released.modelFamilies!.some(record => record.family === 'House Auto')).toBe(false);
    expect(released.adapters.map(adapter => adapter.id)).not.toContain(houseCli.id);
    // Models released clients already listed stay; new trial models leave the pool.
    expect(released.adapters.find(adapter => adapter.id === 'kilo')?.models).toEqual(['big-pickle', 'z-ai/glm-5.4:free']);
    // Records with a failing score never reach released clients as aliases.
    expect(aliases.has('deepseek/deepseek-v4-pro-0813')).toBe(false);
    // Released records carry only the fields those clients read.
    expect(released.modelFamilies!.every(record => Object.keys(record).join() === 'family,aliases')).toBe(true);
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
