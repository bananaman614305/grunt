import { dispatchGate, findModelRecord, gradeModel, modelKey, servedContextReading } from '../model-gate.js';
import { admittedModels, bundledModels, bundledRegistry, type Adapter, type Registry } from '../registry.js';
import { SourceError } from './source-contract.js';

export class ModelNotFound extends SourceError {
  constructor(source: string, readonly model?: string) { super('upstream', `${source} model is no longer offered`); }
}

export function modelNotFound(error: unknown) {
  return error instanceof ModelNotFound
    || error instanceof SourceError && error.replay !== 'unsafe' && error.diagnostics?.httpStatus === 404;
}

export function catalogModelOrder(source: string | Adapter, live: readonly string[], registry: Registry = bundledRegistry) {
  const adapter = typeof source === 'string' ? registry.adapters.find(entry => entry.id === source) : source;
  const gate = dispatchGate.getStore();
  if (!adapter?.modelFamilies || adapter.model) {
    const admitted = admittedModels(source, registry);
    return gate?.pickOrder ? admitted.filter(model => live.includes(model)) : live.filter(model => admitted.includes(model));
  }
  const families = adapter.modelFamilies;
  const records = registry.modelFamilies ?? bundledModels;
  const keys = families === 'scored' ? undefined : new Set(families.map(modelKey));
  const eligible = live.flatMap(model => {
    const record = findModelRecord(model, records);
    if (keys ? !keys.has(modelKey(model)) : !record?.benchmark && record?.competency?.verdict !== 'pass') return [];
    const reading = servedContextReading(adapter.id, model);
    const verdict = gradeModel(model, records, reading?.stale ? undefined : reading?.tokens, reading?.stale);
    if (verdict.grade === 'rejected' || verdict.grade === 'trial' && gate && !gate.allowExperimental) return [];
    const benchmark = verdict.record?.benchmark;
    return [{
      model,
      admitted: verdict.grade === 'admitted',
      hasBenchmark: Boolean(benchmark),
      score: benchmark ? benchmark.score / benchmark.reference : 0
    }];
  });
  eligible.sort((a, b) => Number(b.admitted) - Number(a.admitted)
    || Number(b.hasBenchmark) - Number(a.hasBenchmark)
    || b.score - a.score);
  const models = eligible.map(entry => entry.model);
  return gate?.pickOrder?.(models) ?? models;
}

export function preferredLiveModel(source: string | Adapter, preferred: readonly string[] | undefined, live: readonly string[], registry: Registry = bundledRegistry) {
  const adapter = typeof source === 'string' ? registry.adapters.find(entry => entry.id === source) : source;
  const requested = preferred;
  if (adapter?.modelFamilies) return catalogModelOrder(adapter, requested ? live.filter(model => requested.includes(model)) : live, registry)[0];
  const admitted = admittedModels(source, registry);
  preferred ??= adapter?.models ?? (adapter?.model ? [adapter.model] : []);
  const liveSet = new Set(live);
  if (dispatchGate.getStore()?.pickOrder) {
    const preferredSet = new Set(preferred);
    return admitted.find(model => preferredSet.has(model) && liveSet.has(model));
  }
  const admittedSet = new Set(admitted);
  return preferred.find(model => admittedSet.has(model) && liveSet.has(model));
}
