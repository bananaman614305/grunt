import { describe, expect, it } from 'vitest';
import { gradeModel, MIN_SERVED_CONTEXT, modelRecordErrors, modelRecordWarnings, readModelRecords, type ModelRecord } from './model-gate.js';
import { adapterErrors, admittedModels, bundledModels, bundledRegistry, compatibleModelRecords, routeGrade, validateRegistry, type Adapter } from './registry.js';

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
    for (const model of ['z-ai/glm-5.4', 'moonshotai/kimi-k3.1-pro:free', 'DeepSeek-V4.1-Flash-1017-Free']) expect(gradeModel(model, bundledModels).grade).toBe('admitted');
  });

  it('admits at the margin and rejects below it', () => {
    expect(gradeModel('edge', [scored('Edge', 28.5)]).grade).toBe('admitted');
    expect(gradeModel('weak', [scored('Weak', 28.4)])).toMatchObject({ grade: 'rejected', reason: expect.stringContaining('more than 10 points below') });
    expect(gradeModel('deepseek/deepseek-v4-pro-0813', bundledModels).grade).toBe('rejected');
  });

  it('routes an unnamed or unscored model on trial, not rejection', () => {
    expect(gradeModel(houseCli.model!, bundledModels)).toEqual({ grade: 'trial', reason: 'no public coding benchmark score' });
    expect(gradeModel('particle-ai/particle-1:free', bundledModels).grade).toBe('trial');
    expect(adapterErrors(houseCli)).toEqual([]);
    expect(admittedModels(houseCli)).toEqual(['qoder-auto']);
    expect(routeGrade(houseCli).grade).toBe('trial');
    // A scored model whose served context is unknown is not yet proven either.
    expect(gradeModel('nocontext', [{ ...scored('Nocontext', 40), context: undefined }]).grade).toBe('trial');
  });

  it('lets the served context win over the model card', () => {
    expect(gradeModel(orca.model!, bundledModels, MIN_SERVED_CONTEXT - 1)).toMatchObject({ grade: 'rejected', reason: expect.stringContaining('needs 128000') });
    expect(gradeModel(orca.model!, bundledModels, MIN_SERVED_CONTEXT).grade).toBe('admitted');
    expect(gradeModel('minimax/minimax-m2.5', bundledModels).grade).toBe('rejected');
    expect(adapterErrors({ ...orca, model: 'minimax/minimax-m2.5' })).toContainEqual(expect.objectContaining({ field: 'model' }));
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

  it('keeps the published feed readable by clients that require listed aliases', () => {
    const records = compatibleModelRecords(bundledModels, [orca, houseCli]);
    expect(records.find(record => record.family === 'DeepSeek V4.1 Flash')?.aliases).toContain(orca.model);
    expect(records.find(record => record.family === 'qoder-auto')).toEqual({ family: 'qoder-auto', aliases: ['qoder-auto'] });
    // Released clients admit every alias; new clients grade both routes as before.
    const aliases = new Set(records.flatMap(record => record.aliases));
    expect([orca.model, houseCli.model].every(model => aliases.has(model!))).toBe(true);
    const feed = validateRegistry({ ...bundledRegistry, modelFamilies: records, adapters: [...bundledRegistry.adapters, orca, houseCli] });
    expect(routeGrade(orca, feed).grade).toBe('admitted');
    expect(routeGrade(houseCli, feed).grade).toBe('trial');
  });
});
