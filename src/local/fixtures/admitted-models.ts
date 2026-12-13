import { bundledModels } from '../../registry.js';
import type { Registry } from '../../registry.js';
import { findModelRecord, type ModelRecord } from '../../model-gate.js';

const checkedAt = '2026-12-04';
const source = { board: 'terminal-bench', raw: 38.5, reference: 38.5, url: 'https://www.tbench.ai/leaderboard', checkedAt } as const;
const context = { tokens: 1048576, url: 'https://openrouter.ai/api/v1/models', checkedAt };

// Routing tests that are not about the model gate give every unscored model a
// qualifying positive score, so all their routes draw at full weight.
export function admitListed(registry: Registry): Registry {
  const records: ModelRecord[] = structuredClone(registry.modelScores ?? bundledModels);
  for (const adapter of registry.adapters) {
    for (const model of adapter.models ?? (adapter.model ? [adapter.model] : [])) {
      if (!findModelRecord(model, records)) records.push({ family: `Fixture ${model}`, score: 100, aliases: [model], source, context });
    }
  }
  return { ...registry, modelScores: records.map(record => record.score > 0 ? { ...record, context: record.context ?? context } : { ...record, score: 100, source: record.source ?? source, context: record.context ?? context }) };
}
