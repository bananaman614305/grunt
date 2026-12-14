import { gruntEnv } from '../brand.js';

// Error text, names and codes from providers, runners and native processes are
// untrusted and can carry credentials, so only these known values are printed.
const KNOWN_NAMES = new Set([
  'Error', 'TypeError', 'RangeError', 'SyntaxError', 'AbortError', 'TimeoutError',
  'SourceError', 'SetupFailure', 'SetupRefusal', 'SetupOwnerAction', 'SignupCaptchaRequired',
  'GrantVerificationError', 'ProviderRefusedError', 'ProviderConsentRequiredError', 'SquireNativeCrashError'
]);
const KNOWN_CODES = new Set([
  'ENOENT', 'ENOTDIR', 'EISDIR', 'EEXIST', 'ENOTEMPTY', 'EACCES', 'EPERM', 'ELOOP', 'EBUSY', 'EAGAIN',
  'EMFILE', 'ENOSPC', 'EROFS', 'EPIPE', 'ETIMEDOUT', 'ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN',
  'ABORT_ERR', 'SQLITE_BUSY',
  'not_installed', 'logged_out', 'quota', 'timeout', 'upstream', 'refused', 'cancelled'
]);

function readOnce(error: Error, key: 'name' | 'code'): unknown {
  try { return (error as unknown as Record<string, unknown>)[key]; } catch { return undefined; }
}

function describe(error: unknown): string {
  if (!(error instanceof Error)) return 'non-error value';
  const rawName = readOnce(error, 'name');
  const name = typeof rawName === 'string' && KNOWN_NAMES.has(rawName) ? rawName : 'Error';
  const code = readOnce(error, 'code');
  if (code === undefined) return name;
  return `${name} code=${typeof code === 'string' && KNOWN_CODES.has(code) ? code : 'other'}`;
}

export function logRecoveredError(scope: string, stage: string, error: unknown): void {
  if (gruntEnv('SETUP_DEBUG') !== '1') return;
  console.error(`grunt ${scope}: ${stage}: ${describe(error)}`);
}

export function logSetupDebug(stage: string, error: unknown): void {
  logRecoveredError('setup', stage, error);
}
