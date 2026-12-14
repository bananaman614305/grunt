import { gruntEnv } from '../brand.js';

// Error text from providers, runners and native processes is untrusted and can
// carry credentials, so only these structural fields are ever printed.
const SAFE_NAME = /^[A-Z][A-Za-z]{0,63}$/;
const SAFE_CODE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

function describe(error: unknown): string {
  if (!(error instanceof Error)) return typeof error;
  const fields: string[] = [SAFE_NAME.test(error.name) ? error.name : 'Error'];
  const code: unknown = (error as { code?: unknown }).code;
  if (typeof code === 'string' && SAFE_CODE.test(code)) fields.push(`code=${code}`);
  return fields.join(' ');
}

/**
 * Notes an error that setup deliberately recovers from when GRUNT_SETUP_DEBUG=1.
 * Prints the stage plus the error's name and code, never its message.
 */
export function logSetupDebug(stage: string, error: unknown): void {
  if (gruntEnv('SETUP_DEBUG') !== '1') return;
  console.error(`grunt setup: ${stage}: ${describe(error)}`);
}
