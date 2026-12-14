import { SourceError } from './source-contract.js';

export function isSquireUpgradeOrProfileError(error: unknown): boolean {
  const code = error !== null && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : '';
  if (['broker_upgrade_required', 'profile_unbound', 'invalid_profile', 'account_session_missing', 'account_mismatch', 'profile_mismatch'].includes(code)) {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /\b(?:does not support TRUSTY_SQUIRE_PROFILE|did not acknowledge TRUSTY_SQUIRE_PROFILE|does not support named profiles|upgrade and restart the broker|Refusing to fall back to the default|Refusing conflicting account pin|has no connected Trusty Squire account)\b/i.test(message);
}

/** A provider fault (timeout, network error or HTTP 5xx) that says nothing about the key. */
export function isTransientProviderFailure(error: unknown): boolean {
  if (error instanceof SourceError) {
    return error.code === 'timeout' || (error.code === 'upstream' && (error.diagnostics?.httpStatus === undefined || error.diagnostics.httpStatus >= 500));
  }
  return error instanceof Error && error.name === 'TimeoutError';
}

/** A failed acquire that keeps the prior credential: a transient provider fault or an exhausted quota. */
export function isPreservableAcquireFailure(error: unknown): boolean {
  return isTransientProviderFailure(error) || (error instanceof SourceError && error.code === 'quota');
}

// Setup can display these fixed messages on screen and in local logs. Upstream
// error text is only matched in memory and is never copied into either output.
// A local setup refusal that carries its own fixed reason, so the screen names
// the cause instead of a generic "setup failed".
export class SetupRefusal extends Error {
  constructor(readonly reason: string, message: string) { super(message); }
}
export class SetupOwnerAction extends SetupRefusal {
  constructor(reason: string, message = reason) { super(reason, message); }
}
export const SIGNUP_CAPTCHA_REQUIRED = 'Provider requires captcha';
export class SignupCaptchaRequired extends SetupOwnerAction {
  constructor() { super(SIGNUP_CAPTCHA_REQUIRED, SIGNUP_CAPTCHA_REQUIRED); }
}

export const OWNER_ACTION_REASONS: ReadonlySet<string> = new Set([
  SIGNUP_CAPTCHA_REQUIRED,
  'Squire sign-in required',
  'human verification required',
  'sign-in verification required',
  'owner verification required',
  'phone verification required',
  'payment required',
  'needs Nous login',
  'approval required'
]);

/**
 * Classifies known browser/Squire owner-action stop messages into fixed,
 * sanitized reasons so they surface as `owner_action` rather than generic failures.
 * Idempotent on canonical owner-action reasons.
 */
export function classifyOwnerActionStop(message: string): string | undefined {
  const trimmed = message.trim();
  if (!trimmed) return undefined;
  if (OWNER_ACTION_REASONS.has(trimmed)) return trimmed;
  if (/\bcaptcha\b/i.test(trimmed)) return SIGNUP_CAPTCHA_REQUIRED;
  if (/(?:Squire login|Google sign-in) needs human verification|Squire Google sign-in could not be verified|requires a complete SignupSession/i.test(trimmed)) return 'Squire sign-in required';
  if (/Provider human-verification did not pass|waiting for browser verification/i.test(trimmed)) return 'human verification required';
  if (/Google or GitHub sign-in needs verification|Google sign-in account does not match the signup email/i.test(trimmed)) return 'sign-in verification required';
  if (/Provider requires verification/i.test(trimmed)) return 'owner verification required';
  if (/Provider requires phone/i.test(trimmed)) return 'phone verification required';
  if (/Provider requires payment/i.test(trimmed)) return 'payment required';
  if (/Nous login needs you/i.test(trimmed)) return 'needs Nous login';
  if (/requires? .*approval|\b(?:needs_approval|awaiting_approval)\b/i.test(trimmed)) return 'approval required';
  return undefined;
}

export function isOwnerActionError(error: unknown): boolean {
  if (error instanceof SetupOwnerAction) return true;
  if (error instanceof SetupRefusal && classifyOwnerActionStop(error.reason) !== undefined) return true;
  if (error instanceof Error && classifyOwnerActionStop(error.message) !== undefined) return true;
  return false;
}

export function setupFailureReason(error: unknown): string {
  if (error instanceof SetupRefusal) return error.reason;
  if (error instanceof SourceError) {
    return { quota: 'quota exhausted', refused: 'provider refused', logged_out: 'sign-in required',
      not_installed: 'required software unavailable', timeout: 'timed out', cancelled: 'cancelled', upstream: 'provider request failed' }[error.code];
  }
  if (!(error instanceof Error)) return 'setup failed';
  const ownerAction = classifyOwnerActionStop(error.message);
  if (ownerAction) return ownerAction;
  if (/\b(?:noVNC|x11vnc|Xvfb|unshowable)\b/i.test(error.message)) return 'Squire sign-in browser unavailable';
  if (/\b(?:EPERM|EACCES|EROFS)\b|read.only file system/i.test(error.message)) return 'configuration write blocked';
  if (/no (?:eligible|tool-capable) adapter|model pool unavailable/i.test(error.message)) return 'model pool unavailable';
  if (/quota|free usage limit|globally exhausted|\b429\b|\b402\b/i.test(error.message)) return 'quota exhausted';
  if (/\b(?:refused|denied)\b/i.test(error.message)) return 'provider refused';
  if (/needs? uv or Python/i.test(error.message)) return 'requires uv or a newer Python';
  if (/\b(?:not signed in|logged out|authentication|unauthorized|sign-in required)\b/i.test(error.message)) return 'sign-in required';
  if (/\b(?:timed out|timeout|did not answer)\b/i.test(error.message)) return 'timed out';
  if (isSquireUpgradeOrProfileError(error) || /Squire .*unavailable|repair the broker|Connect Trusty Squire|Could not connect Grunt (?:embedded signup|to Trusty Squire)|sign-in ceremony|unshowable/i.test(error.message)) return 'Squire unavailable';
  if (/no verified Kilo credential/i.test(error.message)) return 'no verified Kilo credential';
  if (/release checksum|package integrity/i.test(error.message)) return 'download failed integrity check';
  if (/release download|package download/i.test(error.message)) return 'download failed';
  if (/native .*pairing|native login/i.test(error.message)) return 'native CLI pairing incomplete';
  if (/printed no answer/i.test(error.message)) return 'empty reply';
  if (/Could not run/i.test(error.message)) return 'CLI unavailable';
  if (/exited with code/i.test(error.message)) return 'CLI request failed';
  return 'setup failed';
}

// A signup driver whose model reports one of these errors cannot run; the next
// candidate drives. A hang or timeout is not one of them: the signup continues in the same session.
export function signupOperatorUnavailable(reason: string) {
  return ['quota exhausted', 'model pool unavailable', 'provider request failed', 'CLI unavailable', 'sign-in required'].includes(reason);
}
