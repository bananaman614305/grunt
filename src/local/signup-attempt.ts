import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { disabledAdapters, isRegistryRetired } from '../registry.js';
import type { Registry } from '../registry.js';
import { dataSharingAccepted, registryDataSharingPolicies } from './data-sharing.js';
import type { DataSharingPolicy } from './data-sharing.js';
import { writePrivateFileAtomic } from './private-file.js';
import { assertProviderNotRefused } from './provider-refusal.js';
import { classifyOwnerActionStop, isOwnerActionError, setupFailureReason } from './setup-failure.js';
import type { SetupSession } from './setup-session.js';
import { vaultProviderForService } from './signup-mcp.js';
import { SourceError } from './source-contract.js';
import { deleteVaultEntry, readVaultEntry, redactVaultSecrets, writeVaultEntry } from './vault.js';
import type { VaultEntry, VaultProvider } from './vault.js';

export type SignupAttemptStatus = 'reused' | 'opened' | 'owner_action' | 'failed' | 'cancelled';
export type SignupAttemptStage = 'preflight' | 'acquire' | 'verify' | 'commit';

export interface SignupAttemptResult {
  id: string;
  status: SignupAttemptStatus;
  reused: boolean;
  reason?: string;
  stage: SignupAttemptStage;
}

export interface SignupAttemptAcquireResult {
  reused?: boolean;
  status?: 'acquired' | 'owner_action' | 'failed' | 'cancelled';
  reason?: string;
}

export interface SignupAttemptVerifyResult {
  ok: boolean;
  reason?: string;
  ownerAction?: boolean;
  /** Keep newly written credentials on documented quota/transient errors while holding the lease. */
  preserveCredential?: boolean;
}

export interface SignupAttemptRollbackTracker {
  /** Snapshot and track a local Grunt vault write or delete performed by this attempt. */
  trackVault<T>(provider: VaultProvider, directory: string, work: () => Promise<T>): Promise<T>;
  /** Snapshot and track a private grant, receipt, or config file write/delete performed by this attempt. */
  trackFile<T>(filePath: string, work: () => Promise<T>): Promise<T>;
  /** Snapshot and track a process environment variable update performed by this attempt. */
  trackEnv(key: string, value: string): void;
  /** Register an additional idempotent cleanup step (executed in LIFO order on rollback). */
  registerRollback(fn: () => Promise<void> | void): void;
}

export interface SignupAttemptContext {
  readonly id: string;
  readonly directory: string;
  readonly signal: AbortSignal;
  readonly tracker: SignupAttemptRollbackTracker;
  markReused(): void;
}

export interface SignupAttemptSquire {
  cancelSignup?(provider: string): Promise<void>;
  signupFailure?(provider: string): string | undefined;
  signupFailureDetail?(provider: string): string | undefined;
}

export interface SignupAttemptOptions {
  id: string;
  directory: string;
  registry?: Registry;
  extraPolicies?: readonly DataSharingPolicy[];
  session?: SetupSession;
  /** Claim this provider on `session` when starting (used by background recovery). */
  claimLease?: boolean;
  signal?: AbortSignal;
  squire?: SignupAttemptSquire;
  notify?: (line: string) => void;
  onStarted?: (id: string) => void;
  skipPreflight?: boolean;
  preferDirectFailureReason?: boolean;
  acquire: (context: SignupAttemptContext) => Promise<SignupAttemptAcquireResult | void>;
  verify?: (input: { id: string; reused: boolean; signal: AbortSignal }) => Promise<SignupAttemptVerifyResult | void>;
}

const attemptTrackerStorage = new AsyncLocalStorage<SignupAttemptRollbackTracker>();

/**
 * Returns the active attempt's private rollback tracker inside the current async
 * execution context, if one is running. Allows deep write sites (capture sink,
 * direct vault export, grant/receipt writers) to register writes automatically
 * without leaking rollback handles outside `runSignupAttempt`.
 */
export function currentAttemptTracker(): SignupAttemptRollbackTracker | undefined {
  return attemptTrackerStorage.getStore();
}

export function sanitizeAttemptReason(value: string): string {
  return redactVaultSecrets(value)
    .replace(/\b(?:Bearer|Basic)\s+\S+/gi, '[redacted]')
    .replace(/\b(?:gsk_|nvapi-|sk-|sk_|ghp_|eyJ)[A-Za-z0-9_+/.=-]+/g, '[redacted]')
    .replace(/\b[A-Za-z0-9_+-]{32,}={0,2}\b/g, '[redacted]')
    .replace(/\p{Cc}|\p{Cf}/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isCancelledError(error: unknown): boolean {
  if (error instanceof SourceError && error.code === 'cancelled') return true;
  if (error instanceof Error && (error.name === 'AbortError' || /\b(?:cancelled|aborted)\b/i.test(error.message))) {
    return error.name === 'AbortError' || error.message === 'Provider signup cancelled' || error.message === 'Provider setup session ended';
  }
  return false;
}

function isPreservableAcquireFailure(error: unknown): boolean {
  if (error instanceof SourceError) {
    if (error.code === 'quota') return true;
    if (error.code === 'timeout') return true;
    if (error.code === 'upstream' && (error.diagnostics?.httpStatus === undefined || error.diagnostics.httpStatus >= 500)) return true;
  }
  return error instanceof Error && error.name === 'TimeoutError';
}

function sameVaultEntry(a: VaultEntry | undefined, b: VaultEntry | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.api_key === b.api_key && a.origin === b.origin && a.source === b.source && a.updated_at === b.updated_at;
}

function bufferHash(content: Buffer | undefined): string | undefined {
  return content ? createHash('sha256').update(content).digest('hex') : undefined;
}

async function readFileSnapshot(filePath: string): Promise<Buffer | undefined> {
  try { return await readFile(filePath); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    return undefined;
  }
}

interface TrackedVaultRecord {
  provider: VaultProvider;
  directory: string;
  prior: VaultEntry | undefined;
  written: VaultEntry | undefined;
}

interface TrackedFileRecord {
  filePath: string;
  prior: Buffer | undefined;
  writtenHash: string | undefined;
}

interface TrackedEnvRecord {
  key: string;
  prior: string | undefined;
  written: string;
}

interface InternalRollbackTracker extends SignupAttemptRollbackTracker {
  snapshotBaseline(id: string, directory: string): Promise<void>;
  rollback(): Promise<void>;
}

function createAttemptRollbackTracker(): InternalRollbackTracker {
  const vaultRecords = new Map<string, TrackedVaultRecord>();
  const fileRecords = new Map<string, TrackedFileRecord>();
  const envRecords = new Map<string, TrackedEnvRecord>();
  const customRollbacks: Array<() => Promise<void> | void> = [];
  const vaultBaselines = new Map<string, { provider: VaultProvider; directory: string; prior: VaultEntry | undefined }>();
  const fileBaselines = new Map<string, { filePath: string; prior: Buffer | undefined }>();
  let rolledBack = false;

  const vaultKey = (directory: string, provider: VaultProvider) => `${directory}\0${provider}`;

  const snapshotBaseline = async (id: string, directory: string) => {
    const vaultProvider = vaultProviderForService(id);
    if (vaultProvider) {
      const key = vaultKey(directory, vaultProvider);
      if (!vaultBaselines.has(key)) {
        const prior = await readVaultEntry(vaultProvider, directory).catch(() => undefined);
        vaultBaselines.set(key, { provider: vaultProvider, directory, prior });
      }
    }
    const candidateFiles = [join(directory, `${id}.json`)];
    if (id === 'opencode') candidateFiles.push(join(directory, 'opencode-free.json'));
    for (const filePath of candidateFiles) {
      if (!fileBaselines.has(filePath)) {
        const prior = await readFileSnapshot(filePath);
        fileBaselines.set(filePath, { filePath, prior });
      }
    }
  };

  const trackVault: SignupAttemptRollbackTracker['trackVault'] = async (provider, directory, work) => {
    const key = vaultKey(directory, provider);
    if (!vaultRecords.has(key)) {
      const baseline = vaultBaselines.get(key);
      const prior = baseline ? baseline.prior : await readVaultEntry(provider, directory).catch(() => undefined);
      vaultRecords.set(key, { provider, directory, prior, written: prior });
    }
    try {
      return await work();
    } finally {
      const record = vaultRecords.get(key)!;
      record.written = await readVaultEntry(provider, directory).catch(() => record.written);
    }
  };

  const trackFile: SignupAttemptRollbackTracker['trackFile'] = async (filePath, work) => {
    if (!fileRecords.has(filePath)) {
      const baseline = fileBaselines.get(filePath);
      const prior = baseline ? baseline.prior : await readFileSnapshot(filePath);
      fileRecords.set(filePath, { filePath, prior, writtenHash: bufferHash(prior) });
    }
    try {
      return await work();
    } finally {
      const record = fileRecords.get(filePath)!;
      const after = await readFileSnapshot(filePath);
      record.writtenHash = bufferHash(after);
    }
  };

  const trackEnv: SignupAttemptRollbackTracker['trackEnv'] = (key, value) => {
    const existing = envRecords.get(key);
    if (!existing) {
      envRecords.set(key, { key, prior: process.env[key], written: value });
    } else {
      existing.written = value;
    }
    process.env[key] = value;
  };

  const registerRollback: SignupAttemptRollbackTracker['registerRollback'] = fn => {
    customRollbacks.push(fn);
  };

  const reconcileUntracked = async () => {
    for (const [key, baseline] of vaultBaselines) {
      if (vaultRecords.has(key)) continue;
      const current = await readVaultEntry(baseline.provider, baseline.directory).catch(() => undefined);
      if (!sameVaultEntry(baseline.prior, current)) {
        vaultRecords.set(key, {
          provider: baseline.provider,
          directory: baseline.directory,
          prior: baseline.prior,
          written: current
        });
      }
    }
    for (const [filePath, baseline] of fileBaselines) {
      if (fileRecords.has(filePath)) continue;
      const current = await readFileSnapshot(filePath);
      const priorHash = bufferHash(baseline.prior);
      const currentHash = bufferHash(current);
      if (priorHash !== currentHash) {
        fileRecords.set(filePath, { filePath, prior: baseline.prior, writtenHash: currentHash });
      }
    }
  };

  const rollback = async () => {
    if (rolledBack) return;
    rolledBack = true;
    await reconcileUntracked();
    for (let i = customRollbacks.length - 1; i >= 0; i--) {
      try { await customRollbacks[i]!(); } catch { /* Best-effort cleanup; continue rolling back other writes. */ }
    }
    for (const entry of envRecords.values()) {
      if (entry.prior === entry.written) continue;
      if (process.env[entry.key] !== entry.written) continue;
      if (entry.prior === undefined) delete process.env[entry.key];
      else process.env[entry.key] = entry.prior;
    }
    for (const entry of fileRecords.values()) {
      const priorHash = bufferHash(entry.prior);
      if (priorHash === entry.writtenHash) continue;
      const current = await readFileSnapshot(entry.filePath);
      const currentHash = bufferHash(current);
      // Restore prior state only while this attempt's file write is still current.
      if (currentHash !== entry.writtenHash) continue;
      try {
        if (entry.prior !== undefined) {
          await writePrivateFileAtomic(entry.filePath, entry.prior.toString('utf8'));
        } else {
          await rm(entry.filePath, { force: true });
        }
      } catch { /* Ignore cleanup errors on already-removed or read-only directories. */ }
    }
    for (const entry of vaultRecords.values()) {
      if (sameVaultEntry(entry.prior, entry.written)) continue;
      const current = await readVaultEntry(entry.provider, entry.directory).catch(() => undefined);
      // Restore prior state only while this attempt's vault write is still current.
      if (!sameVaultEntry(current, entry.written)) continue;
      try {
        if (entry.prior !== undefined) {
          await writeVaultEntry(entry.provider, {
            api_key: entry.prior.api_key,
            origin: entry.prior.origin,
            source: entry.prior.source
          }, entry.directory);
        } else {
          await deleteVaultEntry(entry.provider, entry.directory);
        }
      } catch { /* Ignore cleanup errors on already-removed directories. */ }
    }
  };

  return { snapshotBaseline, trackVault, trackFile, trackEnv, registerRollback, rollback };
}

/**
 * Single lifecycle owner for one provider signup attempt:
 * preflight -> optional lease claim -> acquire/reuse -> optional verify -> commit/release
 * or rollback + browser cancellation + lease hold.
 */
export async function runSignupAttempt(options: SignupAttemptOptions): Promise<SignupAttemptResult> {
  const { id, directory, session, squire } = options;
  const parentSignals = [...new Set([options.signal, session?.signal].filter((sig): sig is AbortSignal => sig !== undefined))];
  const fallbackAbort = parentSignals.length === 0 ? new AbortController() : undefined;
  const attemptSignal: AbortSignal = parentSignals.length === 1
    ? parentSignals[0]!
    : parentSignals.length > 1
      ? AbortSignal.any(parentSignals)
      : fallbackAbort!.signal;
  let acquisitionStarted = false;
  let browserCancel: Promise<void> | undefined;

  const cancelBrowserOnce = (): Promise<void> => {
    if (!acquisitionStarted || !squire?.cancelSignup) return Promise.resolve();
    return browserCancel ??= Promise.resolve(squire.cancelSignup(id)).catch(() => {});
  };

  const listeners: Array<{ signal: AbortSignal; handler: () => void }> = [];
  for (const parent of parentSignals) {
    const handler = () => {
      // Promptly cancel active browser work as soon as the signal fires.
      void cancelBrowserOnce();
    };
    if (!parent.aborted) {
      parent.addEventListener('abort', handler, { once: true });
      listeners.push({ signal: parent, handler });
    }
  }

  let leaseClaimed = false;
  const canTransitionLease = () => Boolean(session && !session.signal.aborted && (!options.claimLease || leaseClaimed));

  const holdLease = async () => {
    if (!session?.hold || (options.claimLease && !leaseClaimed)) return;
    await session.hold(id).catch(() => {});
  };

  const tracker = createAttemptRollbackTracker();

  const resolveFailureReason = (error: unknown, explicitReason?: string): string => {
    if (explicitReason) {
      const ownerReason = classifyOwnerActionStop(explicitReason);
      return ownerReason ?? (sanitizeAttemptReason(explicitReason) || 'setup failed');
    }
    const squireReason = options.preferDirectFailureReason ? undefined : squire?.signupFailure?.(id);
    if (squireReason) {
      const ownerReason = classifyOwnerActionStop(squireReason);
      return ownerReason ?? (sanitizeAttemptReason(squireReason) || 'setup failed');
    }
    const base = setupFailureReason(error);
    return sanitizeAttemptReason(base) || 'setup failed';
  };

  const logDebugFailure = (reason: string) => {
    if (process.env.GRUNT_SETUP_DEBUG === '1') {
      const detail = squire?.signupFailureDetail?.(id);
      const safeDetail = detail ? sanitizeAttemptReason(detail) : undefined;
      console.error(`grunt setup: ${id}: ${reason}${safeDetail ? ` (squire ${safeDetail})` : ''}`);
    }
  };

  const cleanupAndFinish = async (
    status: 'owner_action' | 'failed' | 'cancelled',
    stage: SignupAttemptStage,
    reason: string | undefined,
    opts: { preserveCredential?: boolean; cancelBrowser?: boolean } = {}
  ): Promise<SignupAttemptResult> => {
    if (opts.cancelBrowser) await cancelBrowserOnce();
    if (!opts.preserveCredential || status === 'cancelled') await tracker.rollback();
    await holdLease();
    const safeReason = reason ? (sanitizeAttemptReason(reason) || (status === 'cancelled' ? 'cancelled' : 'setup failed')) : undefined;
    if (status !== 'cancelled' && safeReason) logDebugFailure(safeReason);
    return { id, status, reused: false, ...(safeReason ? { reason: safeReason } : {}), stage };
  };

  try {
    // Stage 1: Preflight
    if (attemptSignal.aborted) {
      return await cleanupAndFinish('cancelled', 'preflight', 'cancelled');
    }
    if (!options.skipPreflight) {
      if (disabledAdapters.has(id)) {
        options.notify?.(`${id}: routing is disabled; other free services continue`);
        return await cleanupAndFinish('failed', 'preflight', undefined);
      }
      if (options.registry && isRegistryRetired(options.registry, id)) {
        return await cleanupAndFinish('failed', 'preflight', 'free offer is retired');
      }
      try {
        await assertProviderNotRefused(directory, id);
      } catch (error) {
        return await cleanupAndFinish('failed', 'preflight', resolveFailureReason(error));
      }
      options.onStarted?.(id);
      const extraPolicies = options.extraPolicies ?? (options.registry ? registryDataSharingPolicies(options.registry) : []);
      if (!dataSharingAccepted(id, extraPolicies)) {
        options.notify?.(`${id}: data sharing is off (GRUNT_SETUP_NO_DATA_SHARING=1)`);
        return await cleanupAndFinish('failed', 'preflight', 'data sharing disabled');
      }
    } else {
      options.onStarted?.(id);
    }

    if (attemptSignal.aborted) {
      return await cleanupAndFinish('cancelled', 'preflight', 'cancelled');
    }

    if (options.claimLease && session?.claim) {
      try {
        await session.claim(id);
        leaseClaimed = true;
      } catch (error) {
        if (attemptSignal.aborted || session.signal.aborted || isCancelledError(error)) {
          return await cleanupAndFinish('cancelled', 'preflight', 'cancelled');
        }
        return await cleanupAndFinish('failed', 'preflight', resolveFailureReason(error));
      }
    }

    // Stage 2: Acquire / Reuse
    await tracker.snapshotBaseline(id, directory);
    acquisitionStarted = true;
    if (attemptSignal.aborted) {
      return await cleanupAndFinish('cancelled', 'acquire', 'cancelled', { cancelBrowser: true });
    }

    let reused = false;
    let acquired: SignupAttemptAcquireResult | void;
    try {
      acquired = await attemptTrackerStorage.run(tracker, () => options.acquire({
        id,
        directory,
        signal: attemptSignal,
        tracker,
        markReused: () => { reused = true; }
      }));
    } catch (error) {
      if (attemptSignal.aborted || isCancelledError(error)) {
        return await cleanupAndFinish('cancelled', 'acquire', 'cancelled', { cancelBrowser: true });
      }
      const squireReason = options.preferDirectFailureReason ? undefined : squire?.signupFailure?.(id);
      const ownerAction = isOwnerActionError(error) || Boolean(squireReason && classifyOwnerActionStop(squireReason));
      const reason = resolveFailureReason(error);
      if (ownerAction) {
        return await cleanupAndFinish('owner_action', 'acquire', reason, { cancelBrowser: true });
      }
      return await cleanupAndFinish('failed', 'acquire', reason, {
        cancelBrowser: true,
        preserveCredential: isPreservableAcquireFailure(error)
      });
    }

    if (attemptSignal.aborted) {
      return await cleanupAndFinish('cancelled', 'verify', 'cancelled', { cancelBrowser: true });
    }

    if (acquired?.status && acquired.status !== 'acquired') {
      const reason = resolveFailureReason(undefined, acquired.reason);
      return await cleanupAndFinish(acquired.status, 'acquire', acquired.status === 'cancelled' ? 'cancelled' : reason, {
        cancelBrowser: true
      });
    }
    if (acquired?.reused) reused = true;

    // Stage 3: Verify
    if (canTransitionLease() && session?.verify) {
      try {
        await session.verify(id);
      } catch (error) {
        if (attemptSignal.aborted || session.signal.aborted || isCancelledError(error)) {
          return await cleanupAndFinish('cancelled', 'verify', 'cancelled', { cancelBrowser: true });
        }
        return await cleanupAndFinish('failed', 'verify', resolveFailureReason(error), { cancelBrowser: true });
      }
    }

    if (attemptSignal.aborted) {
      return await cleanupAndFinish('cancelled', 'verify', 'cancelled', { cancelBrowser: true });
    }

    if (options.verify) {
      let verification: SignupAttemptVerifyResult | void;
      try {
        verification = await options.verify({ id, reused, signal: attemptSignal });
      } catch (error) {
        if (attemptSignal.aborted || isCancelledError(error)) {
          return await cleanupAndFinish('cancelled', 'verify', 'cancelled', { cancelBrowser: true });
        }
        const ownerAction = isOwnerActionError(error);
        const reason = resolveFailureReason(error);
        return await cleanupAndFinish(ownerAction ? 'owner_action' : 'failed', 'verify', reason, {
          cancelBrowser: false
        });
      }
      if (attemptSignal.aborted) {
        return await cleanupAndFinish('cancelled', 'verify', 'cancelled', { cancelBrowser: true });
      }
      if (verification && !verification.ok) {
        const ownerAction = verification.ownerAction === true
          || Boolean(verification.reason && classifyOwnerActionStop(verification.reason));
        const reason = verification.reason
          ? resolveFailureReason(undefined, verification.reason)
          : 'key test failed';
        return await cleanupAndFinish(ownerAction ? 'owner_action' : 'failed', 'verify', reason, {
          preserveCredential: verification.preserveCredential === true
        });
      }
    }

    // Stage 4: Commit / Release
    if (attemptSignal.aborted) {
      return await cleanupAndFinish('cancelled', 'commit', 'cancelled', { cancelBrowser: true });
    }
    if (session?.release && (!options.claimLease || leaseClaimed)) {
      try {
        if (session.signal.aborted) throw new Error('Provider setup session ended');
        await session.release(id);
      } catch (error) {
        if (attemptSignal.aborted || session.signal.aborted || isCancelledError(error)) {
          return await cleanupAndFinish('cancelled', 'commit', 'cancelled', { cancelBrowser: true });
        }
        return await cleanupAndFinish('failed', 'commit', resolveFailureReason(error), { cancelBrowser: true });
      }
    }

    return { id, status: reused ? 'reused' : 'opened', reused, stage: 'commit' };
  } finally {
    for (const { signal, handler } of listeners) {
      signal.removeEventListener('abort', handler);
    }
  }
}
