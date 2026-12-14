import { gruntEnv } from '../brand.js';
import { diagnosticErrorNames, diagnosticErrors, diagnosticNetworks } from './diagnostic-types.js';

// Error text, names and codes from providers, runners and native processes are
// untrusted and can carry credentials, so only these known values are printed.
const KNOWN_NAMES = new Set<string>([
  ...diagnosticErrorNames.filter(name => name !== 'other'),
  'ResponseTooLarge',
  'SourceError', 'AccountParkingError', 'AccountBanError', 'PromptPolicyRefusal',
  'SetupFailure', 'SetupRefusal', 'SetupOwnerAction', 'SignupCaptchaRequired',
  'GrantVerificationError', 'ProviderRefusedError', 'ProviderConsentRequiredError', 'SquireNativeCrashError'
]);
const KNOWN_CODES = new Set<string>([
  'ENOENT', 'ENOTDIR', 'EISDIR', 'EEXIST', 'ENOTEMPTY', 'EACCES', 'EPERM', 'ELOOP', 'EBUSY', 'EAGAIN',
  'EMFILE', 'ENOSPC', 'EROFS', 'EPIPE', 'ABORT_ERR', 'SQLITE_BUSY', 'SQLITE_LOCKED',
  ...diagnosticNetworks,
  ...diagnosticErrors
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

/** Prints a recovered error's stage plus a known name and code, never its text, when GRUNT_SETUP_DEBUG=1. */
export function logRecoveredError(scope: string, stage: string, error: unknown): void {
  if (gruntEnv('SETUP_DEBUG') !== '1') return;
  console.error(`grunt ${scope}: ${stage}: ${describe(error)}`);
}
