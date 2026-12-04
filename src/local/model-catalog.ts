import { SourceError } from './source-contract.js';

export class ModelNotFound extends SourceError {
  constructor(source: string, readonly model?: string) { super('upstream', `${source} model is no longer offered`); }
}

export function modelNotFound(error: unknown) {
  return error instanceof ModelNotFound
    || error instanceof SourceError && error.replay !== 'unsafe' && error.diagnostics?.httpStatus === 404;
}

export const DEFAULT_OPENCODE_MODELS = ['deepseek-v4.1-flash-free', 'big-pickle'] as const;
export const KILO_PARTICLE = 'particle-ai/particle-1:free';

export function preferredLiveModel(_source: string, preferred: readonly string[], live: readonly string[]) {
  return preferred.find(model => live.includes(model));
}
