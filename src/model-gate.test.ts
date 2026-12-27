import { describe, expect, it } from 'vitest';
import {
  describeRouteAdmission,
  dispatchGate,
  effectiveModelScore,
  evaluateModel,
  findModelRecord,
  forgetServedContexts,
  MIN_SERVED_CONTEXT,
  modelRecordErrors,
  modelRecordWarnings,
  normalizeBenchmarkScore,
  noteServedContext,
  readModelRecords,
  type ModelRecord
} from './model-gate.js';
import { adapterErrors, admittedModels, bundledModels, bundledRegistry, localOptInAdapters, modelEvaluations, publishedRegistry, validateRegistry, type Adapter } from './registry.js';
import { legacyKiloRegistry } from './local/fixtures/kilo-registry.js';

const routeEvaluation = (adapter: Adapter, registry = bundledRegistry) => modelEvaluations(adapter, registry)[0]!.evaluation;

const scored = (family: string, raw: number, reference = 38.5, extra: Partial<ModelRecord> = {}): ModelRecord => ({
  family,
  score: normalizeBenchmarkScore(raw, reference),
  aliases: [family.toLowerCase().replaceAll(' ', '-')],
  source: { board: 'terminal-bench', raw, reference, url: 'https://www.tbench.ai/leaderboard', checkedAt: '2026-12-04' },
  context: { tokens: 262144, url: 'https://openrouter.ai/api/v1/models', checkedAt: '2026-12-04' },
  ...extra
});
const orca: Adapter = { id: 'orca-fixture', kind: 'model', modalities: ['text'], install: 'npm:orcarouter', model: 'deepseek/deepseek-v4.1-flash-free' };
const houseCli: Adapter = { id: 'house-cli-fixture', kind: 'agent', modalities: ['text'], install: 'npm:qoder', model: 'qoder-auto' };

describe('model gate', () => {
  it('admits only the pinned IFM model on the opted-in, coding-v1 qualified route', () => {
    const model = 'IFM/K2-Horizon-375B-A23B';
    const adapter = localOptInAdapters.find(entry => entry.id === 'ifm')!;
    const feed = publishedRegistry(bundledRegistry);
    expect(Date.parse(feed.published)).toBeGreaterThan(Date.parse('2026-12-23T05:22:00.004Z'));
    expect(feed.adapters.some(entry => entry.id === 'ifm')).toBe(false);
    expect(admittedModels('ifm', feed)).toEqual([]);
    expect(adapter.model).toBe(model);
    expect(evaluateModel('ifm', model, feed.modelScores!)).toMatchObject({
      score: 1,
      record: {
        score: 0,
        routeScores: { ifm: 1 },
        source: { board: 'coding-v1', route: 'ifm', checkedAt: '2026-12-26' },
        context: { tokens: 524288 }
      }
    });
    expect(dispatchGate.run({ automatic: true }, () => admittedModels(adapter, feed))).toEqual([model]);
    expect(effectiveModelScore('other-ifm-host', model, feed.modelScores!)).toBe(0);
    expect(effectiveModelScore('ifm', 'IFM/K2-Horizon-MoVA-36B-A4B', feed.modelScores!)).toBe(0);
    expect(effectiveModelScore('ifm', model, feed.modelScores!, MIN_SERVED_CONTEXT - 1)).toBe(-1);
    expect(effectiveModelScore('ifm', model, feed.modelScores!, undefined, true)).toBe(0);
  });

  it('evaluates IFM K2 Horizon evidence against references for the same benchmark version', () => {
    // See the dated evidence and primary sources in docs/reference.md.
    expect(normalizeBenchmarkScore(66.9, 90.6)).toBe(-1);
    expect(normalizeBenchmarkScore(71.9, 90.6)).toBe(79.4);
    expect(normalizeBenchmarkScore(1.5, 32.3)).toBe(-1);
    expect(normalizeBenchmarkScore(1.5, 38.5)).toBe(-1);
  });

  it('keeps an opted-in IFM model selectable by name while its automatic qualification is pending', () => {
    const model = 'IFM/K2-Horizon-375B-A23B';
    const adapter = localOptInAdapters.find(entry => entry.id === 'ifm')!;
    expect(adapter.model).toBe(model);
    const pendingRegistry = { ...bundledRegistry, adapters: [adapter], modelScores: [] };
    expect(admittedModels('ifm', pendingRegistry)).toEqual([model]);
    expect(dispatchGate.run({ automatic: true }, () => admittedModels('ifm', pendingRegistry))).toEqual([]);

    const fixture: ModelRecord = {
      family: 'K2 Horizon 375B A23B',
      score: normalizeBenchmarkScore(28.5, 38.5),
      context: { tokens: 524288, url: 'https://docs.ifm.ai/docs/model-catalog.md', checkedAt: '2026-12-26' }
    };
    const qualifiedRegistry = { ...pendingRegistry, modelScores: [fixture] };
    expect(dispatchGate.run({ automatic: true }, () => admittedModels('ifm', qualifiedRegistry))).toEqual([model]);
    expect(effectiveModelScore('ifm', model, qualifiedRegistry.modelScores, MIN_SERVED_CONTEXT - 1)).toBe(-1);
  });

  it('admits only the qualified BazaarLink Flash route without changing OrcaRouter verdicts', () => {
    const model = 'deepseek/deepseek-flash-free';
    expect(evaluateModel('bazaarlink', model, bundledModels)).toMatchObject({
      score: 1, record: { source: { board: 'coding-v1', route: 'bazaarlink' } }
    });
    expect(effectiveModelScore('orcarouter', model, bundledModels)).toBe(0);
    expect(effectiveModelScore('orcarouter', 'deepseek/deepseek-v4-flash-free', bundledModels)).toBe(-1);
    const entry = bundledRegistry.adapters.find(adapter => adapter.id === 'bazaarlink')!;
    expect(dispatchGate.run({ automatic: true }, () => admittedModels(entry))).toEqual([model]);
  });
  it('admits a benchmark-qualified model under a new provider spelling without a list edit', () => {
    expect(bundledModels.some(record => record.aliases?.includes(orca.model!))).toBe(false);
    expect(evaluateModel(orca.id, orca.model!, bundledModels)).toMatchObject({ score: 100, record: { family: 'DeepSeek V4.1 Flash' } });
    expect(adapterErrors(orca)).toEqual([]);
    expect(admittedModels(orca)).toEqual([orca.model]);
    expect(routeEvaluation(orca).score).toBe(100);
    for (const model of [
      'z-ai/glm-5.4',
      'moonshotai/kimi-k3.1-pro:free',
      'DeepSeek-V4.1-Flash-1017-Free',
      'deepseek-ai/DeepSeek-V4.1-Flash-1017',
      'amazon/ergo-1.0:free',
      'deepseek-flash-starter',
      'zai-glm-5-3-flash-vibe-free'
    ]) {
      expect(effectiveModelScore(undefined, model, bundledModels)).toBeGreaterThan(0);
    }
    expect(effectiveModelScore(undefined, 'amazon/ergo-1.0:free', bundledModels)).toBe(88.1);
  });

  it('admits build and tier renames while preserving the scored family and generation', () => {
    for (const model of [
      'deepseek/deepseek-v4.1-flash-0101-free',
      'new-gateway/deepseek-v4.1-flash-2026-12-11-eco',
      'someone/deepseek-v4.1-flash-free'
    ]) expect(effectiveModelScore(undefined, model, bundledModels)).toBe(100);

    for (const model of ['deepseek-v4.1-flash-9999', 'DeepSeek-V4.1-Flash-Turbo', 'deepseek-v4.2-flash']) {
      expect(findModelRecord(model, bundledModels)).toBeUndefined();
      expect(effectiveModelScore(undefined, model, bundledModels)).toBe(0);
    }
    expect(effectiveModelScore(undefined, 'deepseek/deepseek-v4-pro', bundledModels)).toBeLessThan(0);
  });

  it('normalizes cross-board benchmark scores onto DeepSeek V4.1 Flash = 100 and rejects below cutoff', () => {
    expect(normalizeBenchmarkScore(38.5, 38.5)).toBe(100);
    expect(normalizeBenchmarkScore(33.9, 38.5)).toBe(88.1);
    expect(normalizeBenchmarkScore(28.5, 38.5)).toBe(74);
    expect(normalizeBenchmarkScore(28.4, 38.5)).toBe(-1);
    expect(normalizeBenchmarkScore(67.07, 90.6)).toBe(74);
    expect(normalizeBenchmarkScore(67.06, 90.6)).toBe(-1);
    expect(effectiveModelScore(undefined, 'edge', [scored('Edge', 28.5)])).toBe(74);
    expect(effectiveModelScore(undefined, 'weak', [scored('Weak', 28.4)])).toBe(-1);
    expect(effectiveModelScore(undefined, 'deepseek/deepseek-v4-pro-0813', bundledModels)).toBe(-1);
  });

  it.each(['deepseek/deepseek-v4-flash-free', 'tencent/hy3-free'])('keeps a failed coding quiz local to its route for %s', model => {
    expect(evaluateModel('orcarouter', model, bundledModels, MIN_SERVED_CONTEXT)).toMatchObject({
      score: -1, reason: 'rejected on orcarouter (score -1)'
    });
    const other = { ...orca, model };
    expect(effectiveModelScore(other.id, model, bundledModels, MIN_SERVED_CONTEXT - 1)).toBe(-1);
    expect(effectiveModelScore(other.id, model, bundledModels, MIN_SERVED_CONTEXT)).toBe(0);
    expect(admittedModels(other)).toEqual([model]);
    expect(dispatchGate.run({ automatic: true }, () => admittedModels(other))).toEqual([]);
    expect(effectiveModelScore('orcarouter', 'deepseek/deepseek-v4.1-flash-free', bundledModels)).toBe(100);
  });

  it('decodes old route quiz failures without lifting independent family rejections', () => {
    const source = { board: 'coding-v1', checkedAt: '2026-12-13', route: 'gateway' };
    const quiz = { family: 'Quiz', score: -1, source };
    const benchmark = scored('Below', 27);
    const decoded = readModelRecords([quiz, benchmark]);
    expect(decoded[0]).toMatchObject({ score: 0, routeScores: { gateway: -1 } });
    expect(quiz.score).toBe(-1);
    expect(effectiveModelScore('elsewhere', 'below', decoded)).toBe(-1);
    expect(effectiveModelScore('gateway', 'quiz', decoded)).toBe(-1);
    expect(effectiveModelScore('elsewhere', 'quiz', decoded)).toBe(0);
  });

  it('applies per-route score overrides without poisoning healthy routes', () => {
    const records: ModelRecord[] = [
      {
        ...bundledModels.find(record => record.family === 'DeepSeek V4.1 Flash')!,
        routeScores: { darus: -1 }
      }
    ];
    expect(effectiveModelScore('darus', 'gtw/deepseek-v4.1-flash-FREE', records)).toBe(-1);
    expect(evaluateModel('darus', 'gtw/deepseek-v4.1-flash-FREE', records)).toMatchObject({
      score: -1,
      reason: 'rejected on darus (score -1)'
    });
    expect(effectiveModelScore('runcrate', 'deepseek-ai/DeepSeek-V4.1-Flash', records)).toBe(100);
    expect(effectiveModelScore(undefined, 'deepseek/deepseek-v4.1-flash:free', records)).toBe(100);
  });

  it('scores unnamed or context-unknown models as 0 (skipped in automatic routing, allowed explicitly)', () => {
    expect(evaluateModel(houseCli.id, houseCli.model!, bundledModels)).toEqual({ score: 0, reason: 'unscored (score 0)' });
    expect(effectiveModelScore(undefined, 'big-pickle', bundledModels)).toBe(0);
    expect(adapterErrors(houseCli)).toEqual([]);
    expect(admittedModels(houseCli)).toEqual(['qoder-auto']);
    expect(routeEvaluation(houseCli).score).toBe(0);
    // A positively scored model whose served context is unknown scores 0 until context is confirmed.
    expect(evaluateModel(undefined, 'nocontext', [{ ...scored('Nocontext', 40), context: undefined }])).toMatchObject({
      score: 0,
      reason: 'served context unknown'
    });
    expect(effectiveModelScore(undefined, 'deepseek-v4.1-flash', bundledModels, undefined, true)).toBe(0);
  });

  it('lets the served context win over the model card on both sides of the floor', () => {
    forgetServedContexts();
    expect(evaluateModel(orca.id, orca.model!, bundledModels, MIN_SERVED_CONTEXT - 1)).toMatchObject({
      score: -1,
      reason: expect.stringContaining('needs 128000')
    });
    expect(effectiveModelScore(orca.id, orca.model!, bundledModels, MIN_SERVED_CONTEXT)).toBe(100);
    // MiniMax M2.5's card says 65,536 tokens: rejected until a provider publishes more.
    const minimax = { ...orca, model: 'minimax/minimax-m2.5' };
    expect(adapterErrors(minimax)).toEqual([]);
    const registry = {
      ...bundledRegistry,
      modelScores: [...bundledModels, {
        family: 'MiniMax M2.5',
        score: 0,
        context: { tokens: 65536, url: 'https://example.com/models', checkedAt: '2026-12-04' }
      }]
    };
    expect(admittedModels(minimax, registry)).toEqual([]);
    noteServedContext(minimax.id, minimax.model, 200000);
    expect(modelEvaluations(minimax, registry)[0]!.evaluation).toMatchObject({ score: 0, reason: 'unscored (score 0)' });
    expect(admittedModels(minimax, registry)).toEqual(['minimax/minimax-m2.5']);
    // And a provider serving less than the card rejects an admitted model.
    noteServedContext(orca.id, orca.model!, 64000);
    expect(admittedModels(orca)).toEqual([]);
    forgetServedContexts();
  });

  it('gates automatic dispatches to positive-score models and ranks descending', () => {
    forgetServedContexts();
    const pool = { ...orca, model: undefined, models: ['qoder-auto', 'k-exaone', 'deepseek-v4.1-flash-free', 'z-ai/glm-5.4', 'deepseek/deepseek-v4-pro-0813'] };
    // Automatic dispatch admits only score > 0 models, ranked descending by score.
    expect(dispatchGate.run({ automatic: true }, () => admittedModels(pool))).toEqual([
      'z-ai/glm-5.4',
      'deepseek-v4.1-flash-free',
      'k-exaone'
    ]);
    expect(dispatchGate.run({ automatic: true }, () => admittedModels(houseCli))).toEqual([]);
    // Explicit dispatch outside dispatchGate keeps unscored (0) models after positive-score models, dropping rejected (< 0).
    expect(admittedModels(pool)).toEqual([
      'z-ai/glm-5.4',
      'deepseek-v4.1-flash-free',
      'k-exaone',
      'qoder-auto'
    ]);
    expect(admittedModels(houseCli)).toEqual(['qoder-auto']);
    expect(describeRouteAdmission(modelEvaluations(houseCli))).toMatchObject({
      score: 0,
      reason: expect.stringContaining('skipped in automatic routing')
    });
    expect(describeRouteAdmission(modelEvaluations(pool))).toMatchObject({
      score: 114.8,
      reason: expect.stringContaining('score 114.8')
    });
  });

  it('validates unified model record schema and rejects malformed fields', () => {
    expect(modelRecordErrors(bundledModels)).toEqual([]);
    expect(modelRecordErrors([{ family: 'Missing Score' }])).toEqual(['0.score: must be a finite number']);
    expect(modelRecordErrors([{ family: 'Bad Route', score: 100, routeScores: { 'INVALID!': -1, darus: Number.NaN } }])).toEqual([
      '0.routeScores.INVALID!: must be a valid adapter ID',
      '0.routeScores.darus: must be a finite number'
    ]);
    expect(modelRecordErrors([{ family: 'Bad Source', score: 100, source: { checkedAt: 'not-a-day', raw: 50, url: 'http://example.com', route: 'BAD!', extra: true } }])).toEqual([
      '0.source.checkedAt: must be a YYYY-MM-DD day',
      '0.source.reference: raw and reference must be provided together',
      '0.source.url: must be the HTTPS source',
      '0.source.route: must be a valid adapter ID',
      '0.source.extra: is not a source field'
    ]);
    const record = scored('Sample', 40);
    expect(modelRecordErrors([{ ...record, context: { tokens: 200000 } }])).toEqual([
      '0.context.url: must be the HTTPS source', '0.context.checkedAt: must be a YYYY-MM-DD day'
    ]);
    expect(modelRecordErrors([{ ...record, context: { tokens: 200000, url: 'https://user:pass@openrouter.ai/api/v1/models', checkedAt: '2026-02-30' } }])).toEqual([
      '0.context.url: must be the HTTPS source', '0.context.checkedAt: must be a YYYY-MM-DD day'
    ]);
    expect(modelRecordErrors([record, { ...scored('Other', 40, 40) }]))
      .toEqual(['1.source.reference: differs from another record on terminal-bench']);
    expect(() => readModelRecords([{ ...record, source: { ...record.source!, url: 'http://example.com' } }])).toThrow('0.source.url');
    // Legacy benchmark/competency fields are rejected by canonical modelRecordErrors.
    expect(modelRecordErrors([{ family: 'Legacy', score: 100, benchmark: {} }])).toEqual(['0.benchmark: is not a model record field']);
    expect(modelRecordErrors([{ family: 'Legacy', score: 1, competency: {} }])).toEqual(['0.competency: is not a model record field']);
  });

  it('warns when a public benchmark source or context check is older than 60 days, but not for one-time quiz scores', () => {
    const record = scored('Sample', 40);
    expect(modelRecordWarnings([record], Date.parse('2027-02-02'))).toEqual([]);
    expect(modelRecordWarnings([record], Date.parse('2027-02-03T00:00:01Z'))).toEqual([
      'Sample: source checked 2026-12-04, more than 60 days ago',
      'Sample: context checked 2026-12-04, more than 60 days ago'
    ]);
    expect(modelRecordWarnings([{ family: 'One Time', score: 1, source: { board: 'coding-v1', checkedAt: '2025-01-01', route: 'exaone' } }], Date.parse('2026-12-12'))).toEqual([]);
  });

  it('decodes legacy benchmark feeds into canonical modelScores', () => {
    const legacyFeed = {
      ...bundledRegistry,
      modelScores: undefined,
      modelFamilies: [
        {
          family: 'Particle 1',
          benchmark: { board: 'terminal-bench-2.1', score: 79.93, reference: 90.6, url: 'https://particle.ai/blog/introducing-particle-1', checkedAt: '2026-12-08' },
          context: { tokens: 1048576, url: 'https://api.kilo.ai/api/openrouter/models', checkedAt: '2026-12-04' }
        },
        {
          family: 'K EXAONE',
          competency: { suite: 'coding-v1', verdict: 'pass', checkedAt: '2026-12-12', route: 'exaone' },
          context: { tokens: 1048576, url: 'https://docs.exaone.ai/en/docs/k-exaone', checkedAt: '2026-12-12' }
        },
        {
          family: 'Hy3',
          competency: { suite: 'coding-v1', verdict: 'fail', checkedAt: '2026-12-13', route: 'orcarouter' }
        }
      ]
    };
    delete legacyFeed.modelScores;
    const decoded = validateRegistry(JSON.parse(JSON.stringify(legacyFeed)));
    const models = decoded.modelScores!;
    expect(effectiveModelScore(undefined, 'particle-ai/particle-1:free', models)).toBe(88.2);
    expect(effectiveModelScore(undefined, 'k-exaone', models)).toBe(1);
    expect(effectiveModelScore(undefined, 'tencent/hy3-free', models)).toBe(0);
    expect(effectiveModelScore('orcarouter', 'tencent/hy3-free', models)).toBe(-1);
    expect(() => validateRegistry({ ...legacyFeed, modelScores: null })).toThrow('Invalid model records');
  });

  it('keeps Particle 1 admitted on both the current and historical Kilo feeds', () => {
    expect(dispatchGate.run({ automatic: true }, () => admittedModels('kilo')))
      .toEqual(['particle-ai/particle-1:free']);
    expect(dispatchGate.run({ automatic: true }, () => admittedModels('kilo', legacyKiloRegistry)))
      .toEqual(['particle-ai/particle-1:free']);
  });

  it('stores unique families and valid numeric scores in bundled models', () => {
    expect(bundledModels.every(record => typeof record.score === 'number' && Number.isFinite(record.score) && !record.publishers)).toBe(true);
    expect(modelRecordErrors([...bundledModels, { family: 'deepseek-v4-1-flash', score: 100 }]))
      .toEqual([expect.stringContaining('family: must be a unique')]);
  });

  it('ranks verified live offers on catalog routes and never attributes unseen models from models.json', () => {
    const catalogAdapter: Adapter = { ...orca, id: 'catalog-rank-fixture', model: undefined };
    const records: ModelRecord[] = [
      { family: 'Quiz Model', score: 1, source: { board: 'coding-v1', checkedAt: '2026-12-12', route: 'exaone' }, context: { tokens: 262144, url: 'https://example.com/models', checkedAt: '2026-12-12' } },
      scored('Mid Coder', 38.5),
      scored('Top Coder', 55.0),
      scored('Unseen Highest', 70.0)
    ];
    const registry = { ...bundledRegistry, modelScores: records };
    // Before any live catalog read, no unseen models are attributed to the route.
    expect(modelEvaluations(catalogAdapter, registry)).toEqual([]);
    noteServedContext(catalogAdapter.id, 'quiz-model', 262144);
    noteServedContext(catalogAdapter.id, 'mid-coder', 262144);
    noteServedContext(catalogAdapter.id, 'top-coder', 262144);
    expect(dispatchGate.run({ automatic: true }, () => admittedModels(catalogAdapter, registry))).toEqual([
      'top-coder', 'mid-coder', 'quiz-model'
    ]);
    expect(describeRouteAdmission(modelEvaluations(catalogAdapter, registry))).toMatchObject({
      score: 142.9,
      reason: expect.stringContaining('top-coder: score 142.9')
    });
  });

  it('gates DeclarativeApp on its pinned adapter.model rather than unrelated adapter.models entries', () => {
    const pinnedUnscored: Adapter = {
      id: 'pinned-app',
      kind: 'model',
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
    const registry = { ...bundledRegistry, adapters: [pinnedUnscored] };
    expect(modelEvaluations(pinnedUnscored, registry).map(entry => [entry.model, entry.evaluation.score])).toEqual([['qoder-auto', 0]]);
    expect(dispatchGate.run({ automatic: true }, () => admittedModels(pinnedUnscored, registry))).toEqual([]);
    expect(admittedModels(pinnedUnscored, registry)).toEqual(['qoder-auto']);
  });
});
