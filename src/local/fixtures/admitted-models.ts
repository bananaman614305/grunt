import { bundledModels, compatibleModelRecords } from '../../registry.js';
import type { Registry } from '../../registry.js';
import type { ModelRecord } from '../../model-gate.js';

const checkedAt = '2026-12-04';
const benchmark = { board: 'terminal-bench', score: 38.5, reference: 38.5, url: 'https://www.tbench.ai/leaderboard', checkedAt } as const;
const context = { tokens: 1048576, url: 'https://openrouter.ai/api/v1/models', checkedAt };

// Routing tests that are not about the model gate give every unscored model a
// qualifying score, so all their routes draw at full weight.
export function admitListed(registry: Registry): Registry {
  const records = compatibleModelRecords(registry.modelFamilies ?? bundledModels, registry.adapters)
    .map((record): ModelRecord => record.benchmark ? record : { ...record, benchmark, context: record.context ?? context });
  return { ...registry, modelFamilies: records };
}
