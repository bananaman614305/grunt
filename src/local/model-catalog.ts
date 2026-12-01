import { SourceError } from './source-contract.js';

export class ModelNotFound extends SourceError {
  constructor(source: string, readonly model?: string) { super('upstream', `${source} model is no longer offered`); }
}

export function modelNotFound(error: unknown) {
  return error instanceof ModelNotFound
    || error instanceof SourceError && error.replay !== 'unsafe' && error.diagnostics?.httpStatus === 404;
}

export function preferredLiveModel(source: string, preferred: readonly string[], live: readonly string[]) {
  const match = preferred.find(model => live.includes(model));
  if (match) return match;
  const fallback = live[0];
  if (fallback) console.error(`grunt source: ${source} selected live free model ${fallback} because its preferred models are unavailable`);
  return fallback;
}
