import { AsyncLocalStorage } from 'node:async_hooks';
import type { SafeDiagnosticMetadata } from './diagnostic-types.js';
import { TRANSIENT_RETRY_WINDOW_SECONDS } from './quota-policy.js';
import { SourceError, providerFailureCauses } from './source-contract.js';
import type { AccountParkingReason, ErrorCode, ProviderFailureCause } from './source-contract.js';

export { TRANSIENT_RETRY_WINDOW_SECONDS } from './quota-policy.js';
export { providerFailureCauses };
export type { ProviderFailureCause };

export class PromptPolicyRefusal extends SourceError {
  constructor(message: string, diagnostics?: SafeDiagnosticMetadata, retryAfter?: number) {
    super('refused', message, retryAfter, undefined, diagnostics);
    this.replay = 'unsafe';
  }
}

export const NO_CREDIT_REASON = 'no credit on this account';

export class AccountParkingError extends SourceError {
  constructor(readonly reason: AccountParkingReason, diagnostics?: SafeDiagnosticMetadata) {
    super('refused', reason === 'banned' ? 'provider banned this account' : NO_CREDIT_REASON, undefined, undefined, diagnostics);
    this.failureCause = reason === 'banned' ? 'banned' : 'unconfigured';
  }
}

export class AccountBanError extends AccountParkingError {
  constructor(diagnostics?: SafeDiagnosticMetadata) {
    super('banned', diagnostics);
  }
}

export function parkedAccountError(reason: AccountParkingReason): AccountParkingError {
  return reason === 'banned' ? new AccountBanError() : new AccountParkingError(reason);
}

export class ProviderConsentRequiredError extends SourceError {
  constructor(source: string, diagnostics: SafeDiagnosticMetadata) {
    super('refused', `${source} needs data-sharing consent in the provider account`, undefined, undefined, diagnostics);
    this.failureCause = 'unconfigured';
  }
}

export function hasProviderConsentRequirement(body: Record<string, unknown>): boolean {
  const nested = [body, body.error, body.data];
  return nested.some(value => {
    if (!value || typeof value !== 'object') return false;
    const { code, type, message } = value as Record<string, unknown>;
    return [code, type].some(field => typeof field === 'string'
      && /^(?:(?:data(?:_sharing)?|free)_)?consent_required$/i.test(field.trim()))
      || typeof message === 'string' && /\bdata[- ]sharing consent (?:is )?required\b/i.test(message);
  });
}

function providerErrorScopes(value: unknown): Record<string, unknown>[] {
  if (typeof value === 'string' && value.trimStart().startsWith('{')) {
    try { value = JSON.parse(value) as unknown; } catch { return []; }
  }
  const errorFields = (item: unknown): Record<string, unknown> => item && typeof item === 'object'
    ? item as Record<string, unknown>
    : { message: item };
  const root = errorFields(value);
  return [root, errorFields(root.error), errorFields(root.data)];
}

export function hasAccountBanSignal(value: unknown, status?: number): boolean {
  if (status !== undefined && (status < 400 || status === 429 || status >= 500)) return false;
  if (hasPromptPolicySignal(value)) return false;
  const scopes = providerErrorScopes(value);
  if (scopes.some(({ code, status }) => code === 429 || code === '429' || status === 429 || status === '429'
    || typeof code === 'string' && /^(?:rate_limit(?:_exceeded)?|quota_exceeded|insufficient_quota)$/i.test(code))) return false;
  return scopes.some(scope => [scope.code, scope.type, scope.message, scope.detail].some(text => typeof text === 'string'
    && (/^(?:(?:account|user)[ _-])?(?:banned|suspended)$/i.test(text.trim())
      || /\b(?:(?:account|user) (?:has been|was|is)|you (?:have been|are)) (?:permanently |temporarily )?(?:banned|suspended)\b/i.test(text)
      || /^(?:account|user) (?:banned|suspended)\b/i.test(text.trim()))));
}

export function hasAccountNoCreditSignal(value: unknown, status: number): boolean {
  if ((status !== 402 && status !== 403) || hasPromptPolicySignal(value)) return false;
  return providerErrorScopes(value).some(({ code, type, message, detail }) =>
    [code, type].some(field => typeof field === 'string' && /^(?:billing_required|plan_required|no_active_plan)$/i.test(field.trim()))
    || [message, detail].some(field => typeof field === 'string'
      && (/\b(?:the|this|your) account (?:has (?:no (?:available )?credit balance|no active plan|insufficient credits)|requires an active plan)\b/i.test(field)
        || /^free(?: and pay-as-you-go)? models (?:require|need) (?:a )?(?:minimum )?credit balance\b/i.test(field.trim()))));
}

export function hasPromptPolicySignal(value: unknown) {
  const text = typeof value === 'string' ? value : JSON.stringify(value) ?? '';
  return /\b(?:prompt[ _-]policy[ _-](?:refused|violation)|content[ _-](?:policy[ _-](?:refused|violation)|filter(?:ed)?))\b/i.test(text)
    || /\b(?:prompt (?:was )?(?:refused|blocked|rejected)|refused (?:the|this) prompt)\b/i.test(text)
    || /^content_policy$/i.test(text.trim())
    || /"(?:code|type)"\s*:\s*"content_policy"/i.test(text)
    || /\bfree mode is only available through the freebuff CLI\b/i.test(text);
}

const quotaNoticeHeadings = ['add credits to continue', 'insufficient credits', 'payment required', 'quota exceeded'];
const quotaNoticeLimit = 512;

// Some gateways wrap account notices in a successful assistant reply. Require
// both a heading and an account-specific statement at the start of the reply.
export function classifyCompletionQuotaNotice(content: unknown): 'quota' | 'pending' | undefined {
  if (typeof content !== 'string') return;
  const prefix = content.slice(0, quotaNoticeLimit).trimStart().replace(/^#{1,6}(?:[ \t]+|$)/, '').toLowerCase();
  const heading = quotaNoticeHeadings.find(title => prefix.startsWith(title) && /^(?:$|[\s:—–.-])/.test(prefix.slice(title.length)));
  if (heading) {
    const lineEnd = prefix.indexOf('\n');
    const message = lineEnd === -1 ? '' : prefix.slice(lineEnd + 1).trimStart();
    if (/^requests with this api key (?:can['’]t|cannot) be completed right now:\s*the account has no available credit balance or active plan\b/.test(message)
      || /^your (?:account has (?:insufficient credits|no available credit balance)|api key has exhausted its quota)\b/.test(message)) return 'quota';
  }
  if (content.length < quotaNoticeLimit && (heading || quotaNoticeHeadings.some(title => title.startsWith(prefix)))) return 'pending';
}

export function completionQuotaError(httpStatus: number): SourceError {
  return new SourceError('quota', 'Provider reported exhausted credits or quota', undefined, undefined, {
    transport: 'http', httpMethod: 'POST', endpointLabel: 'chat.completions', httpStatus, failureReason: 'completion_billing'
  });
}

export function classifyHttpStatus(
  status: number,
  options: { retryAfter?: number; paymentAsRefusal?: boolean } = {}
): { code: ErrorCode; cause: ProviderFailureCause } {
  if (status === 401) return { code: 'logged_out', cause: 'auth_invalid' };
  if (status === 402) {
    return options.paymentAsRefusal
      ? { code: 'refused', cause: 'banned' }
      : { code: 'quota', cause: 'exhausted' };
  }
  if (status === 403) return { code: 'refused', cause: 'banned' };
  if (status === 429) {
    const short = options.retryAfter !== undefined && Number.isFinite(options.retryAfter) && options.retryAfter <= TRANSIENT_RETRY_WINDOW_SECONDS;
    return { code: 'quota', cause: short ? 'transient' : 'exhausted' };
  }
  return { code: 'upstream', cause: 'transient' };
}

export function classifyHttpFailure(options: {
  source: string;
  status: number;
  message?: string;
  retryAfter?: number;
  paymentAsRefusal?: boolean;
  accountBanned?: boolean;
  accountNoCredit?: boolean;
  consentRequired?: boolean;
  endpointLabel?: SafeDiagnosticMetadata['endpointLabel'];
  httpMethod?: SafeDiagnosticMetadata['httpMethod'];
  failureReason?: SafeDiagnosticMetadata['failureReason'];
}): SourceError {
  const { code, cause } = classifyHttpStatus(options.status, {
    ...(options.retryAfter === undefined ? {} : { retryAfter: options.retryAfter }),
    ...(options.paymentAsRefusal === undefined ? {} : { paymentAsRefusal: options.paymentAsRefusal })
  });
  const diagnostics: SafeDiagnosticMetadata = {
    httpStatus: options.status,
    transport: 'http',
    ...(options.endpointLabel ? { endpointLabel: options.endpointLabel } : {}),
    ...(options.httpMethod ? { httpMethod: options.httpMethod } : {}),
    ...(options.failureReason ? { failureReason: options.failureReason } : {})
  };
  if (options.status === 403 && options.consentRequired) return new ProviderConsentRequiredError(options.source, diagnostics);
  if (options.accountBanned) return new AccountBanError(diagnostics);
  if (options.accountNoCredit) return new AccountParkingError('no_credit', diagnostics);
  const error = new SourceError(
    code,
    options.message ?? `${options.source} returned HTTP ${options.status}`,
    options.retryAfter,
    undefined,
    diagnostics
  );
  error.failureCause = cause;
  return error;
}

export function classifySourceError(error: unknown): ProviderFailureCause {
  if (error instanceof SourceError) {
    if (error.failureCause) return error.failureCause;
    const status = error.diagnostics?.httpStatus;
    if (status === 401) return 'auth_invalid';
    if (status === 403) return 'banned';
    if (status === 402) return error.code === 'refused' ? 'banned' : 'exhausted';
    if (error.code === 'not_installed') return 'unconfigured';
    if (error.code === 'logged_out') return 'auth_invalid';
    if (error.code === 'quota') {
      return error.retryAfter !== undefined && Number.isFinite(error.retryAfter) && error.retryAfter <= TRANSIENT_RETRY_WINDOW_SECONDS
        ? 'transient'
        : 'exhausted';
    }
    if (error.code === 'refused') {
      if (/\b(?:expired|retired|promotion ended|offer ended|no longer lists|no (?:admitted|allowlisted)|no remaining\b.*\badmitted)\b/i.test(error.message)) return 'offer_ended';
      if (/\b(?:not approved|consent)\b/i.test(error.message)) return 'unconfigured';
      return 'banned';
    }
    return 'transient';
  }
  return 'transient';
}

export function formatResetCountdown(seconds: number): string {
  const value = Math.max(1, Math.ceil(seconds));
  if (value < 60) return `${value}s`;
  if (value < 3600) return `${Math.ceil(value / 60)}m`;
  return `${Math.ceil(value / 3600)}h`;
}

// Lets adapters record the specific typed cause when available() catches an error
// and returns false, so status and recovery see why the route is unavailable.
interface AvailabilityFailureSlot { error?: SourceError }
const availabilityFailureStorage = new AsyncLocalStorage<AvailabilityFailureSlot>();

export function withAvailabilityFailureCapture<T>(work: (slot: AvailabilityFailureSlot) => Promise<T>): Promise<T> {
  const slot: AvailabilityFailureSlot = {};
  return availabilityFailureStorage.run(slot, () => work(slot));
}

export function observeAvailabilityFailure(error: unknown): void {
  const slot = availabilityFailureStorage.getStore();
  if (!slot) return;
  if (error instanceof SourceError) {
    if (error.code === 'cancelled') return;
    if (!error.failureCause) error.failureCause = classifySourceError(error);
    slot.error = error;
  }
}
