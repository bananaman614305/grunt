import { bundledModels } from '../../registry.js';
import type { Registry } from '../../registry.js';
import { findModelRecord, type ModelRecord } from '../../model-gate.js';

const checkedAt = '2026-12-04';
const benchmark = { board: 'terminal-bench', score: 38.5, reference: 38.5, url: 'https://www.tbench.ai/leaderboard', checkedAt } as const;
const context = { tokens: 1048576, url: 'https://openrouter.ai/api/v1/models', checkedAt };

// Routing tests that are not about the model gate give every unscored model a
// qualifying score, so all their routes draw at full weight.
export function admitListed(registry: Registry): Registry {
  const records: ModelRecord[] = structuredClone(registry.modelFamilies ?? bundledModels);
  for (const adapter of registry.adapters) {
    for (const model of adapter.models ?? (adapter.model ? [adapter.model] : Array.isArray(adapter.modelFamilies) ? adapter.modelFamilies : [])) {
      if (!findModelRecord(model, records)) records.push({ family: `Fixture ${model}`, aliases: [model] });
    }
  }
  return { ...registry, modelFamilies: records.map(record => record.benchmark ? record : { ...record, benchmark, context: record.context ?? context }) };
}
