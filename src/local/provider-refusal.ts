import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { clearDeadKeys, getCredentialFingerprint, hasDeadKeySync, isKeyAuthRejection, markStaleAuthRejection, providerMarkerPath, recordCurrentKeyDead } from './dead-key.js';
import { activeProviderCredential, installedCredentialFingerprint } from './provider-grant.js';
import { DelegatingSource } from './delegating-source.js';
import { readBoundedBytes } from './http-transport.js';
import { modifyPrivateFileAtomic, readPrivateJson, readPrivateJsonSync, removePrivateDirectoryUnlocked, writePrivateFileAtomic } from './private-file.js';
import { SetupRefusal } from './setup-failure.js';
import { isTimeoutAbortReason, SourceError } from './source-contract.js';
import type { AccountParkingReason, ModelRequest, Source } from './source-contract.js';
import { AccountParkingError, hasAccountBanSignal, hasAccountNoCreditSignal, NO_CREDIT_REASON, observeAvailabilityFailure, parkedAccountError, PromptPolicyRefusal, ProviderConsentRequiredError, withAvailabilityFailureCapture } from './provider-error.js';
import { hasPromptPolicySignal } from './wire-inspection.js';
import { currentDiagnosticContext } from './diagnostic-types.js';

// Confirmed account bans and billing gates block routing until the user re-adds the provider.
// Ambiguous routed refusals get a short automatic-routing bench. A success or
// an explicit add --force clears those records.
const DIRECTORY = 'refused-providers';
export const ROUTING_REFUSAL_MS = 15 * 60 * 1000;
// `routed` marks a refusal of a real routed request. Only those keep a route out of automatic routing;
// a refusal seen by an availability read or a maintenance check is recorded for setup and status only.
export interface ProviderRefusal {
  id?: string;
  reason: string;
  http_status?: number;
  refused_at: string;
  routed?: boolean;
  account_banned?: true;
  account_no_credit?: true;
}
function parkingReason(refusal: Partial<ProviderRefusal> | undefined): AccountParkingReason | undefined {
  if (refusal?.account_banned === true) return 'banned';
  if (refusal?.account_no_credit === true) return 'no_credit';
}
const markerPath = (directory: string, provider: string) => providerMarkerPath(directory, DIRECTORY, provider);

export function isAccountRefusalText(message: string): boolean {
  return /\bbanned\b|\bfree[ -]credit abuse\b|\baccount(?:[_ ](?:has been|was|is))?[_ ](?:suspended|revoked|deactivated|disabled)\b/i.test(message);
}

export function isAccountRefusal(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error instanceof PromptPolicyRefusal || error instanceof ProviderConsentRequiredError || hasPromptPolicySignal(error.message)) return false;
  if (error instanceof ProviderRefusedError || error instanceof AccountParkingError) return true;
  if (error instanceof SourceError) {
    const status = error.diagnostics?.httpStatus;
    if (error.code === 'quota' || error.code === 'timeout' || error.code === 'upstream' || status === 429 || (status !== undefined && status >= 500)) return false;
  }
  if (isAccountRefusalText(error.message)) return true;
  if (isKeyAuthRejection(error)) return false;
  if (error instanceof SourceError && error.diagnostics?.httpStatus === 403) return true;
  return false;
}

export class ProviderRefusedError extends SetupRefusal {
  constructor(readonly provider: string, refusal: ProviderRefusal) {
    const retry = `usegrunt add ${provider}${parkingReason(refusal) ? '' : ' --force'}`;
    super(`account refused by provider; run ${retry} to retry`,
      `${provider} refused this account (${refusal.reason}) on ${refusal.refused_at.slice(0, 10)}; setup will not sign up again. Run ${retry} to retry`);
  }
}

// Reads at most a few kilobytes of a rejected response. The body stays private.
export async function classifyRefusalResponse(
  response: Response,
  signal: AbortSignal = new AbortController().signal
): Promise<'account_banned' | 'account_no_credit' | 'prompt_refused' | undefined> {
  if (response.status < 400 || response.status === 429 || response.status >= 500 || !response.body) return;
  let text: string;
  try {
    text = (await readBoundedBytes(response, signal, 8192, 'prefix')).toString('utf8');
  } catch { return; }
  if (hasPromptPolicySignal(text)) return 'prompt_refused';
  if (hasAccountBanSignal(text, response.status)) return 'account_banned';
  if (hasAccountNoCreditSignal(text, response.status)) return 'account_no_credit';
}

// Every refusal record carries a unique id. A success never deletes a record: it creates a clearance file for
// the id of the record it may clear, one file per id. A record is active while no clearance exists for its id.
// Clearances only ever get added, so a clearance written late (by a paused or slow process) can only clear the
// record it saw: it can neither clear a newer record nor undo a newer record's completed clearance.
const clearanceDirectory = (directory: string, provider: string) => markerPath(directory, provider).replace(/\.json$/, '.cleared');
const clearancePath = (directory: string, provider: string, id: string) =>
  join(clearanceDirectory(directory, provider), createHash('sha256').update(id).digest('hex'));
// A record's identity: its id, or for records written before ids existed, its timestamp. A record with a
// malformed id or timestamp is damaged and has none: it can't be cleared by a success, still blocks signup, and
// never keeps a route out of routing.
const REFUSAL_ID = /^[A-Za-z0-9-]{1,128}$/;
function refusalIdentity(refusal: Partial<ProviderRefusal>): string | undefined {
  if (refusal.id !== undefined) return typeof refusal.id === 'string' && REFUSAL_ID.test(refusal.id) ? refusal.id : undefined;
  return typeof refusal.refused_at === 'string' && Number.isFinite(Date.parse(refusal.refused_at)) ? `at:${refusal.refused_at}` : undefined;
}
const DAMAGED: ProviderRefusal = { reason: 'unreadable refusal record', refused_at: new Date(0).toISOString() };
const isCleared = (directory: string, provider: string, identity: string) => {
  try {
    return readPrivateJsonSync(clearancePath(directory, provider, identity), { maxBytes: 64, parse: () => true }) === true;
  } catch {
    return false;
  }
};
function activeRefusalFromRaw(directory: string, provider: string, raw: unknown): Partial<ProviderRefusal> | undefined {
  if (raw === undefined) return undefined;
  const refusal = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Partial<ProviderRefusal> : undefined;
  const identity = refusal ? refusalIdentity(refusal) : undefined;
  if (!refusal || identity === undefined) return DAMAGED;
  return isCleared(directory, provider, identity) ? undefined : refusal;
}
function toProviderRefusal(active: Partial<ProviderRefusal>): ProviderRefusal {
  if (typeof active.reason === 'string' && typeof active.refused_at === 'string') {
    return active as ProviderRefusal;
  }
  return {
    ...DAMAGED,
    ...(active.account_banned === true ? { account_banned: true as const } : {}),
    ...(active.account_no_credit === true ? { account_no_credit: true as const } : {})
  };
}
// The active refusal record, read synchronously for routing decisions. A damaged record counts as present.
export function activeProviderRefusal(directory: string, provider: string): Partial<ProviderRefusal> | undefined {
  const path = markerPath(directory, provider);
  let raw: unknown;
  try { raw = readPrivateJsonSync(path, { maxBytes: 65536 }); }
  catch { return DAMAGED; }
  return activeRefusalFromRaw(directory, provider, raw);
}

export async function readProviderRefusal(directory: string, provider: string): Promise<ProviderRefusal | undefined> {
  const path = markerPath(directory, provider);
  try {
    const active = activeRefusalFromRaw(directory, provider, await readPrivateJson(path, { maxBytes: 65536 }));
    return active ? toProviderRefusal(active) : undefined;
  } catch {
    // An unreadable or damaged marker still blocks signup until the person clears it.
    return { ...DAMAGED };
  }
}
export async function recordProviderRefusal(directory: string, provider: string, error: unknown, routed = false, id: string = randomUUID()): Promise<ProviderRefusedError> {
  if (error instanceof ProviderRefusedError && error.provider === provider) return error;
  const status = error instanceof SourceError ? error.diagnostics?.httpStatus : undefined;
  const accountBanned = (error instanceof AccountParkingError && error.reason === 'banned') || (error instanceof Error && !(error instanceof PromptPolicyRefusal)
    && (!(error instanceof SourceError) || error.code === 'refused') && hasAccountBanSignal(error.message, status));
  const noCredit = error instanceof AccountParkingError && error.reason === 'no_credit';
  const refusal: ProviderRefusal = {
    id,
    reason: noCredit ? NO_CREDIT_REASON : accountBanned ? 'account banned' : status === 403 ? 'HTTP 403' : 'account banned',
    ...(status !== undefined ? { http_status: status } : {}),
    refused_at: new Date().toISOString(),
    ...(accountBanned ? { account_banned: true as const } : {}),
    ...(noCredit ? { account_no_credit: true as const } : {}),
    ...(routed ? { routed: true } : {})
  };
  return modifyPrivateFileAtomic(markerPath(directory, provider), currentBuf => {
    let active: Partial<ProviderRefusal> | undefined;
    if (currentBuf !== undefined) {
      try {
        active = activeRefusalFromRaw(directory, provider, JSON.parse(currentBuf.toString('utf8')));
      } catch {
        active = DAMAGED;
      }
    }
    // A later rejection cannot overwrite a confirmed local parking record.
    if (active && parkingReason(active)) {
      return { unchanged: true, result: new ProviderRefusedError(provider, toProviderRefusal(active)) };
    }
    return { next: JSON.stringify(refusal), result: new ProviderRefusedError(provider, refusal) };
  });
}
export async function clearRefusalById(directory: string, provider: string, id: string) {
  await writePrivateFileAtomic(clearancePath(directory, provider, id), '');
}
export async function clearProviderRefusal(directory: string, provider: string, parkedOnly = false): Promise<boolean> {
  if (parkedOnly && !accountParkedLocally(directory, provider)) return false;
  const path = markerPath(directory, provider);
  const clearance = clearanceDirectory(directory, provider);
  return modifyPrivateFileAtomic<boolean>(path, currentBuf => {
    if (currentBuf === undefined) {
      return {
        unchanged: true,
        result: false,
        ...(parkedOnly ? {} : { afterCommit: () => removePrivateDirectoryUnlocked(clearance) })
      };
    }
    if (parkedOnly) {
      let active: Partial<ProviderRefusal> | undefined;
      try {
        active = activeRefusalFromRaw(directory, provider, JSON.parse(currentBuf.toString('utf8')));
      } catch {
        active = DAMAGED;
      }
      if (!parkingReason(active)) return { unchanged: true, result: false };
    }
    return {
      next: undefined,
      result: true,
      afterCommit: () => removePrivateDirectoryUnlocked(clearance)
    };
  }, { createDir: false });
}
export function accountParkedLocally(directory: string, provider: string): AccountParkingReason | undefined {
  return parkingReason(activeProviderRefusal(directory, provider));
}
export async function assertProviderNotRefused(directory: string, provider: string) {
  const refusal = await readProviderRefusal(directory, provider);
  if (refusal) throw new ProviderRefusedError(provider, refusal);
}

// Switches a refused source off in the daemon until the refusal is cleared.
export class RefusalSource extends DelegatingSource {
  constructor(source: Source, private directory: string, private now: () => number = Date.now) { super(source); }
  override refusalRecorded() { return activeProviderRefusal(this.directory, this.id) !== undefined; }
  override accountParked() { return accountParkedLocally(this.directory, this.id); }
  override refusalDeadline() {
    const refusal = activeProviderRefusal(this.directory, this.id);
    const refusedAt = refusal?.routed === true && !parkingReason(refusal) ? Date.parse(String(refusal.refused_at)) : NaN;
    return Number.isFinite(refusedAt) ? refusedAt + ROUTING_REFUSAL_MS : undefined;
  }
  override accountRefused() {
    const deadline = this.refusalDeadline();
    return deadline !== undefined && this.now() < deadline;
  }
  // Request order within this process: refusals this wrapper recorded, by the order their requests started.
  private sequence = 0;
  private recorded = new Map<string, number>();
  private async run<T>(
    operation: () => Promise<T>,
    routed = false,
    startedSequence = ++this.sequence,
    sentGrant?: { base_url: string; token: string },
    signal?: AbortSignal
  ): Promise<T> {
    try { return await operation(); }
    catch (error) {
      const classifiedAbort = this.classifiesAbortError
        && signal?.aborted
        && isTimeoutAbortReason(signal.reason)
        && error instanceof SourceError
        && (error.code === 'logged_out' || error.code === 'quota' || error.code === 'refused');
      if (!classifiedAbort) signal?.throwIfAborted();
      if (isAccountRefusal(error)) {
        const id = randomUUID();
        this.recorded.set(id, startedSequence);
        if (this.recorded.size > 64) this.recorded.delete(this.recorded.keys().next().value!);
        await recordProviderRefusal(this.directory, this.id, error, routed, id);
      } else if (isKeyAuthRejection(error)) {
        const sent = getCredentialFingerprint(error) ?? sentGrant;
        if (sent === undefined) {
          // Sent credential is unknown; never fingerprint whatever key is on disk now.
          if (await activeProviderCredential(this.id, this.directory)) {
            markStaleAuthRejection(error);
          }
        } else {
          const recorded = await installedCredentialFingerprint(this.id, this.directory)
            .then(installed => recordCurrentKeyDead(this.directory, this.id, error, sent, installed)).catch(() => false);
          if (!recorded) markStaleAuthRejection(error);
        }
      }
      throw error;
    }
  }
  private async check(operation: () => Promise<boolean>, signal?: AbortSignal): Promise<boolean> {
    signal?.throwIfAborted();
    if (this.accountParked() || this.accountRefused()) return false;
    const { result, error } = await this.run(() => withAvailabilityFailureCapture(async slot => ({
      result: await operation(), error: slot.error
    })), false, undefined, undefined, signal);
    signal?.throwIfAborted();
    if (!result && isAccountRefusal(error)) await recordProviderRefusal(this.directory, this.id, error);
    observeAvailabilityFailure(error);
    return result;
  }
  override available(signal?: AbortSignal) { return this.check(() => super.available(signal), signal); }
  healthCheck(signal?: AbortSignal) {
    return this.check(() => this.source.healthCheck?.(signal) ?? super.available(signal), signal);
  }
  async complete(request: ModelRequest, signal: AbortSignal, output?: () => void, beforeNativeWork?: () => void) {
    signal.throwIfAborted();
    // A maintenance check is not a routed request: its refusal is advisory for routing.
    const routed = currentDiagnosticContext()?.kind !== 'maintenance';
    const startedSequence = ++this.sequence;
    const atStart = activeProviderRefusal(this.directory, this.id);
    const parkedAtStart = parkingReason(atStart);
    if (parkedAtStart) throw parkedAccountError(parkedAtStart);
    const sentGrant = (await activeProviderCredential(this.id, this.directory))?.grant;
    signal.throwIfAborted();
    const parked = this.accountParked();
    if (parked) throw parkedAccountError(parked);
    const result = await this.run(() => super.complete(request, signal, output, beforeNativeWork), routed, startedSequence, sentGrant, signal);
    signal.throwIfAborted();
    // The provider served this account. Clear the refusal that was active when this request started (even one
    // written in the same clock tick), or one this process recorded for a request that started earlier. A
    // refusal recorded for a newer request, here or in another process, stays.
    const current = activeProviderRefusal(this.directory, this.id);
    const id = current ? refusalIdentity(current) : undefined;
    if (current && !parkingReason(current) && id !== undefined) {
      const earlier = (atStart !== undefined && refusalIdentity(atStart) === id) || (this.recorded.get(id) ?? Infinity) < startedSequence;
      if (earlier) await clearRefusalById(this.directory, this.id, id).catch(() => {});
    }
    if (currentDiagnosticContext()?.kind !== 'setup' && !this.signInRejected() && hasDeadKeySync(this.directory, this.id)) {
      await clearDeadKeys(this.directory, this.id).catch(() => {});
    }
    return result;
  }
}
