import { dispatchGate } from '../model-gate.js';
import { admittedModels, type Adapter, type Registry } from '../registry.js';
import { SourceError } from './source-contract.js';

export class ModelNotFound extends SourceError {
  constructor(source: string, readonly model?: string) { super('upstream', `${source} model is no longer offered`); }
}

export function modelNotFound(error: unknown) {
  return error instanceof ModelNotFound
    || error instanceof SourceError && error.replay !== 'unsafe' && error.diagnostics?.httpStatus === 404;
}

export const DEFAULT_OPENCODE_MODELS = admittedModels('opencode');
export const KILO_DEFAULT_MODEL = admittedModels('kilo')[0]!;

export function preferredLiveModel(source: string | Adapter, preferred: readonly string[], live: readonly string[], registry?: Registry) {
  const admitted = admittedModels(source, registry);
  const liveSet = new Set(live);
  if (dispatchGate.getStore()?.pickOrder) {
    const preferredSet = new Set(preferred);
    return admitted.find(model => preferredSet.has(model) && liveSet.has(model));
  }
  const admittedSet = new Set(admitted);
  return preferred.find(model => admittedSet.has(model) && liveSet.has(model));
}
