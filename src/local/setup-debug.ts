import { gruntEnv } from '../brand.js';
import { redactVaultSecrets } from './vault.js';

/**
 * Prints an error that setup deliberately recovers from when GRUNT_SETUP_DEBUG=1,
 * with secrets redacted. Otherwise the error stays silent.
 */
export function logSetupDebug(scope: string, error: unknown): void {
  if (gruntEnv('SETUP_DEBUG') !== '1') return;
  const message = error instanceof Error ? error.message : String(error);
  console.error(`grunt setup: ${scope}: ${redactVaultSecrets(message)}`);
}
