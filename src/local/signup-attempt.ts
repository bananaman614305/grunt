import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { disabledAdapters, isRegistryRetired } from '../registry.js';
import type { Registry } from '../registry.js';
import { dataSharingAccepted, registryDataSharingPolicies } from './data-sharing.js';
import type { DataSharingPolicy } from './data-sharing.js';
import { withDeferredDeadKeyClear } from './dead-key.js';
import { hashFileBuffer, restorePrivateFileIfCurrent, withPrivateFileObserver } from './private-file.js';
import type { PrivateFileMutation } from './private-file.js';
import { assertProviderNotRefused } from './provider-refusal.js';
import { classifyOwnerActionStop, isOwnerActionError, setupFailureReason } from './setup-failure.js';
import type { SetupSession } from './setup-session.js';
import { SourceError } from './source-contract.js';
import { readVaultEntry, redactVaultSecrets, restoreVaultEntryIfCurrent, withNamedLock, withVaultMutationObserver } from './vault.js';
import type { VaultEntry, VaultMutation, VaultProvider } from './vault.js';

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
  /** Register a hook that runs only when this attempt passes verification and commits. */
  onCommit(fn: () => Promise<void> | void): void;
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
 * execution context, if one is running.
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

async function readFileSnapshot(filePath: string): Promise<Buffer | undefined> {
  try { return await readFile(filePath); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    return undefined;
  }
}

const EXCLUDED_STATE_FILES = new Set([
  'vault.json',
  'kilo-route.json',
  'data-sharing-consent.json',
  'registry.json',
  'installed-sources.json',
  'automatic-pool.json',
  'telemetry-setup.json'
]);

const EXCLUDED_STATE_DIRS = new Set([
  'refused-providers',
  'dead-keys',
  'diagnostics'
]);

/**
 * Only track credential, grant, receipt, and provider config writes owned by
 * this attempt — never refusal records, dead-key records, diagnostics, session
 * leases, or registry/consent metadata.
 */
function isTrackedCredentialFile(filePath: string, directory: string): boolean {
  const root = resolve(directory);
  const target = resolve(filePath);
  const rel = relative(root, target);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return false;
  const parts = rel.split(sep);
  const first = parts[0]!;
  if (first.startsWith('.setup-session-') || first.startsWith('.')) return false;
  if (EXCLUDED_STATE_DIRS.has(first)) return false;
  if (parts.length === 1) {
    if (EXCLUDED_STATE_FILES.has(first) || first.startsWith('telemetry-')) return false;
    return first.endsWith('.json');
  }
  const leaf = parts.at(-1)!;
  return leaf.endsWith('.json') && (leaf === 'credentials.json' || leaf === 'auth.json' || leaf.includes('receipt'));
}

function fileLockName(filePath: string): string {
  return `file-state-${createHash('sha256').update(resolve(filePath)).digest('hex').slice(0, 16)}`;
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
  recordVaultMutation(change: VaultMutation): void;
  recordFileMutation(change: PrivateFileMutation): void;
  runCommitHooks(): Promise<void>;
  rollback(): Promise<void>;
}

function createAttemptRollbackTracker(attemptDirectory: string): InternalRollbackTracker {
  const vaultRecords = new Map<string, TrackedVaultRecord>();
  const fileRecords = new Map<string, TrackedFileRecord>();
  const envRecords = new Map<string, TrackedEnvRecord>();
  const customRollbacks: Array<() => Promise<void> | void> = [];
  const commitHooks: Array<() => Promise<void> | void> = [];
  let rolledBack = false;

  const vaultKey = (directory: string, provider: VaultProvider) => `${resolve(directory)}\0${provider}`;

  const recordVaultMutation = (change: VaultMutation) => {
    const key = vaultKey(change.directory, change.provider);
    const existing = vaultRecords.get(key);
    if (!existing) {
      vaultRecords.set(key, {
        provider: change.provider,
        directory: change.directory,
        prior: change.prior ? { ...change.prior } : undefined,
        written: change.written ? { ...change.written } : undefined
      });
    } else {
      existing.written = change.written ? { ...change.written } : undefined;
    }
  };

  const recordFileMutation = (change: PrivateFileMutation) => {
    if (!isTrackedCredentialFile(change.path, attemptDirectory)) return;
    const canonical = resolve(change.path);
    const existing = fileRecords.get(canonical);
    if (!existing) {
      fileRecords.set(canonical, {
        filePath: canonical,
        prior: change.prior,
        writtenHash: change.writtenHash
      });
    } else {
      existing.writtenHash = change.writtenHash;
    }
  };

  const trackVault: SignupAttemptRollbackTracker['trackVault'] = async (provider, directory, work) => {
    const key = vaultKey(directory, provider);
    const hadRecord = vaultRecords.has(key);
    const priorFallback = hadRecord ? undefined : await readVaultEntry(provider, directory).catch(() => undefined);
    try {
      return await work();
    } finally {
      // If `work` wrote via writeVaultEntry/deleteVaultEntry, the lock-scoped
      // observer already recorded the exact prior and written entries. Only fall
      // back when a stub or custom writer bypassed vault.ts.
      if (!vaultRecords.has(key)) {
        const after = await readVaultEntry(provider, directory).catch(() => undefined);
        if (!sameVaultEntry(priorFallback, after)) {
          vaultRecords.set(key, {
            provider,
            directory,
            prior: priorFallback ? { ...priorFallback } : undefined,
            written: after ? { ...after } : undefined
          });
        }
      }
    }
  };

  const trackFile: SignupAttemptRollbackTracker['trackFile'] = async (filePath, work) => {
    const canonical = resolve(filePath);
    const lockName = fileLockName(canonical);
    return withNamedLock(attemptDirectory, lockName, async () => {
      const hadRecord = fileRecords.has(canonical);
      const priorFallback = hadRecord ? undefined : await readFileSnapshot(canonical);
      try {
        return await work();
      } finally {
        if (!fileRecords.has(canonical)) {
          const after = await readFileSnapshot(canonical);
          const priorHash = hashFileBuffer(priorFallback);
          const afterHash = hashFileBuffer(after);
          if (priorHash !== afterHash) {
            fileRecords.set(canonical, {
              filePath: canonical,
              prior: priorFallback,
              writtenHash: afterHash
            });
          }
        }
      }
    });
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

  const onCommit: SignupAttemptRollbackTracker['onCommit'] = fn => {
    commitHooks.push(fn);
  };

  const runCommitHooks = async () => {
    for (const hook of commitHooks.splice(0)) {
      await hook();
    }
  };

  const rollback = async () => {
    if (rolledBack) return;
    rolledBack = true;
    commitHooks.length = 0;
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
      const priorHash = hashFileBuffer(entry.prior);
      if (priorHash === entry.writtenHash) continue;
      try {
        // Compare and restore under both the cross-process storage lock and the
        // per-path serialization lock used by writePrivateFileAtomic.
        await withNamedLock(attemptDirectory, fileLockName(entry.filePath), () =>
          restorePrivateFileIfCurrent(entry.filePath, entry.writtenHash, entry.prior)
        );
      } catch {
        // If lock directory was removed concurrently, still attempt serialized compare-and-restore.
        await restorePrivateFileIfCurrent(entry.filePath, entry.writtenHash, entry.prior).catch(() => {});
      }
    }
    for (const entry of vaultRecords.values()) {
      if (sameVaultEntry(entry.prior, entry.written)) continue;
      try {
        // Compare and restore atomically under the vault's own write lock.
        await restoreVaultEntryIfCurrent(entry.provider, entry.written, entry.prior, entry.directory);
      } catch { /* Ignore cleanup errors on already-removed directories. */ }
    }
  };

  return { recordVaultMutation, recordFileMutation, trackVault, trackFile, trackEnv, registerRollback, onCommit, runCommitHooks, rollback };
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

  const tracker = createAttemptRollbackTracker(directory);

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
    acquisitionStarted = true;
    if (attemptSignal.aborted) {
      return await cleanupAndFinish('cancelled', 'acquire', 'cancelled', { cancelBrowser: true });
    }

    let reused = false;
    let acquired: SignupAttemptAcquireResult | void;
    try {
      acquired = await attemptTrackerStorage.run(tracker, () =>
        withVaultMutationObserver(change => tracker.recordVaultMutation(change), () =>
          withPrivateFileObserver(change => tracker.recordFileMutation(change), () =>
            withDeferredDeadKeyClear(clear => tracker.onCommit(() => clear().then(() => undefined, () => undefined)), () =>
              options.acquire({
                id,
                directory,
                signal: attemptSignal,
                tracker,
                markReused: () => { reused = true; }
              })
            )
          )
        )
      );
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
        verification = await withDeferredDeadKeyClear(
          clear => tracker.onCommit(() => clear().then(() => undefined, () => undefined)),
          () => options.verify!({ id, reused, signal: attemptSignal })
        );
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
    // Only clear prior dead-key markers after verification and commit succeed.
    await tracker.runCommitHooks().catch(() => {});

    return { id, status: reused ? 'reused' : 'opened', reused, stage: 'commit' };
  } finally {
    for (const { signal, handler } of listeners) {
      signal.removeEventListener('abort', handler);
    }
  }
}
