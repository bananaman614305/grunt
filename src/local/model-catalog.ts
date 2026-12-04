import { admittedModels, bundledModels, type Registry } from '../registry.js';
import { SourceError } from './source-contract.js';

export class ModelNotFound extends SourceError {
  constructor(source: string, readonly model?: string) { super('upstream', `${source} model is no longer offered`); }
}

export function modelNotFound(error: unknown) {
  return error instanceof ModelNotFound
    || error instanceof SourceError && error.replay !== 'unsafe' && error.diagnostics?.httpStatus === 404;
}

export const DEFAULT_OPENCODE_MODELS = admittedModels('opencode');
export const KILO_PARTICLE = 'particle-ai/particle-1:free';

export function preferredLiveModel(_source: string, preferred: readonly string[], live: readonly string[], registry?: Registry) {
  const admitted = new Set((registry?.modelFamilies ?? bundledModels).flatMap(row => row.aliases));
  return preferred.find(model => admitted.has(model) && live.includes(model));
}
