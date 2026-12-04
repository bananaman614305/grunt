import { mkdir, open, readFile, rm, stat } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DelegatingSource } from './delegating-source.js';
import { writePrivateFileAtomic } from './private-file.js';
import { SetupRefusal } from './setup-failure.js';
import { SourceError } from './source-contract.js';
import type { ModelRequest, Source } from './source-contract.js';
import { observeAvailabilityFailure, withAvailabilityFailureCapture } from './provider-error.js';
import { currentDiagnosticContext } from './diagnostic-types.js';

// A provider that answers a saved key with HTTP 403, or says the account is
// banned, has refused this account. Signing up again only makes more accounts
// and can get the provider to ban them all, so setup records the refusal here,
// the daemon stops routing to the source, and no new signup starts until the
// person clears it with `usegrunt add <provider> --force`. Routing treats a refusal as a short bench
// only: automatic routing skips the source for ROUTING_REFUSAL_MS after the refusal, then sends one
// real request again, and a request that names the source always reaches it. A success clears the record.
// Each provider has its own marker file, written by atomic rename and cleared by
// removal, so concurrent setup runs never rewrite another provider's record.
const DIRECTORY = 'refused-providers';
export const ROUTING_REFUSAL_MS = 15 * 60 * 1000;
// `routed` marks a refusal of a real routed request. Only those keep a route out of automatic routing;
// a refusal seen by an availability read or a maintenance check is recorded for setup and status only.
export interface ProviderRefusal { reason: string; http_status?: number; refused_at: string; routed?: boolean }
const markerPath = (directory: string, provider: string) => {
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(provider) || provider.includes('..')) throw new Error('Invalid provider id');
  return join(directory, DIRECTORY, `${provider}.json`);
};

export function isAccountRefusalText(message: string): boolean {
  return /\bbanned\b|\bfree[ -]credit abuse\b|\baccount(?:[_ ](?:has been|was|is))?[_ ](?:suspended|revoked|deactivated|disabled)\b/i.test(message);
}

export function isAccountRefusal(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error instanceof ProviderRefusedError) return true;
  if (error instanceof SourceError && error.diagnostics?.httpStatus === 403) return true;
  return isAccountRefusalText(error.message);
}

export class ProviderRefusedError extends SetupRefusal {
  constructor(readonly provider: string, refusal: ProviderRefusal) {
    super(`account refused by provider; run usegrunt add ${provider} --force to retry`,
      `${provider} refused this account (${refusal.reason}) on ${refusal.refused_at.slice(0, 10)}; setup will not sign up again. Run usegrunt add ${provider} --force to retry`);
  }
}

// Reads at most a few kilobytes of a rejected response and reports whether the
// provider says the account is banned. The body is never copied into output.
export async function bannedResponse(response: Response): Promise<boolean> {
  const reader = response.body?.getReader();
  if (!reader) return false;
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < 8192) {
      const part = await reader.read();
      if (part.done) break;
      chunks.push(part.value.subarray(0, 8192 - size));
      size += part.value.byteLength;
    }
  } catch { return false; } finally { void reader.cancel().catch(() => {}); }
  return isAccountRefusalText(Buffer.concat(chunks).toString('utf8'));
}

export async function readProviderRefusal(directory: string, provider: string): Promise<ProviderRefusal | undefined> {
  const path = markerPath(directory, provider);
  try {
    const refusal = JSON.parse(await readFile(path, 'utf8')) as Partial<ProviderRefusal> | null;
    if (refusal && typeof refusal.reason === 'string' && typeof refusal.refused_at === 'string') return refusal as ProviderRefusal;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    // An unreadable or damaged marker still blocks signup until the person clears it.
    return { reason: 'unreadable refusal record', refused_at: new Date(0).toISOString() };
  }
  return { reason: 'unreadable refusal record', refused_at: new Date(0).toISOString() };
}
// Records the refusal and returns the error that stops setup for this provider.
export async function recordProviderRefusal(directory: string, provider: string, error: unknown, routed = false): Promise<ProviderRefusedError> {
  if (error instanceof ProviderRefusedError && error.provider === provider) return error;
  const status = error instanceof SourceError ? error.diagnostics?.httpStatus : undefined;
  const refusal: ProviderRefusal = {
    reason: status === 403 ? 'HTTP 403' : 'account banned',
    ...(status !== undefined ? { http_status: status } : {}),
    refused_at: new Date().toISOString(),
    ...(routed ? { routed: true } : {})
  };
  await withRefusalLock(directory, provider, () => writePrivateFileAtomic(markerPath(directory, provider), JSON.stringify(refusal)));
  return new ProviderRefusedError(provider, refusal);
}

// Refusal writes and conditional removals for one provider run one at a time, across every process sharing the
// directory, through an exclusive lock file. A lock older than REFUSAL_LOCK_STALE_MS belongs to a process that
// died holding it and is broken.
const REFUSAL_LOCK_WAIT_MS = 5000;
const REFUSAL_LOCK_STALE_MS = 10000;
export async function withRefusalLock<T>(directory: string, provider: string, work: () => Promise<T>): Promise<T> {
  const path = `${markerPath(directory, provider)}.lock`;
  await mkdir(join(directory, DIRECTORY), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + REFUSAL_LOCK_WAIT_MS;
  for (;;) {
    try { await (await open(path, 'wx', 0o600)).close(); break; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const held = await stat(path).then(info => Date.now() - info.mtimeMs, () => 0);
      if (held > REFUSAL_LOCK_STALE_MS) { await rm(path, { force: true }); continue; }
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for the ${provider} refusal record`);
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }
  try { return await work(); }
  finally { await rm(path, { force: true }); }
}

// Removes the refusal record only when it was written before `startedAt` (the successful request's start), and
// `allowed()` still holds, as one step under the refusal lock: a refusal recorded for a newer request is never
// erased. `afterRead` is a test seam that runs between the read and the removal.
export async function clearRefusalRecordedBefore(directory: string, provider: string, startedAt: number,
  allowed: () => boolean = () => true, afterRead?: () => Promise<void>) {
  return withRefusalLock(directory, provider, async () => {
    const refusal = await readProviderRefusal(directory, provider);
    await afterRead?.();
    if (!refusal || !allowed() || Date.parse(refusal.refused_at) >= startedAt) return false;
    await rm(markerPath(directory, provider), { force: true });
    return true;
  });
}
export async function clearProviderRefusal(directory: string, provider: string): Promise<boolean> {
  try { await rm(markerPath(directory, provider)); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}
// Throws when the person has not cleared a recorded refusal for this provider.
export async function assertProviderNotRefused(directory: string, provider: string) {
  const refusal = await readProviderRefusal(directory, provider);
  if (refusal) throw new ProviderRefusedError(provider, refusal);
}

// Switches a refused source off in the daemon until the refusal is cleared.
export class RefusalSource extends DelegatingSource {
  constructor(source: Source, private directory: string, private now: () => number = Date.now) { super(source); }
  override refusalRecorded() { return existsSync(markerPath(this.directory, this.id)); }
  // When a refused routed request stops keeping this route out of automatic routing.
  override refusalDeadline() {
    const path = markerPath(this.directory, this.id);
    if (!existsSync(path)) return undefined;
    try {
      const refusal = JSON.parse(readFileSync(path, 'utf8')) as Partial<ProviderRefusal> | null;
      const refusedAt = refusal?.routed === true ? Date.parse(String(refusal.refused_at)) : NaN;
      return Number.isFinite(refusedAt) ? refusedAt + ROUTING_REFUSAL_MS : undefined;
    } catch { return undefined; /* A damaged record still blocks signup but not routing. */ }
  }
  override accountRefused() {
    const deadline = this.refusalDeadline();
    return deadline !== undefined && this.now() < deadline;
  }
  // Request order within this process: a success clears the refusal record only when its request started
  // after the last refusal this wrapper recorded (and, across processes, after the record's time).
  private sequence = 0;
  private refusalSequence = 0;
  private async run<T>(operation: () => Promise<T>, routed = false): Promise<T> {
    try { return await operation(); }
    catch (error) {
      if (isAccountRefusal(error)) {
        this.refusalSequence = ++this.sequence;
        await recordProviderRefusal(this.directory, this.id, error, routed);
      }
      throw error;
    }
  }
  private async check(operation: () => Promise<boolean>, signal?: AbortSignal): Promise<boolean> {
    signal?.throwIfAborted();
    if (this.accountRefused()) return false;
    const { result, error } = await this.run(() => withAvailabilityFailureCapture(async slot => ({
      result: await operation(), error: slot.error
    })));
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
    const startedSequence = ++this.sequence, startedAt = this.now();
    const result = await this.run(() => super.complete(request, signal, output, beforeNativeWork), routed);
    // The provider served this account, so a refusal recorded before this request started no longer holds.
    // A refusal of a newer request stays.
    if (startedSequence > this.refusalSequence && existsSync(markerPath(this.directory, this.id))) {
      await clearRefusalRecordedBefore(this.directory, this.id, startedAt, () => startedSequence > this.refusalSequence).catch(() => false);
    }
    return result;
  }
}
