import { logRecoveredError } from './debug-log.js';

export function logSetupDebug(stage: string, error: unknown): void {
  logRecoveredError('setup', stage, error);
}
