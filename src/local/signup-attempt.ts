import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parse as parseJsonc } from 'jsonc-parser';
import { disabledAdapters, isRegistryRetired } from '../registry.js';
import type { Registry } from '../registry.js';
import { openCodeApiKeyVersion } from './app-sandbox.js';
import { withVerifiedCredentialCapture } from './attempt-context.js';
import { dataSharingAccepted, registryDataSharingPolicies } from './data-sharing.js';
import type { DataSharingPolicy } from './data-sharing.js';
import { deadKeyMarkerPath, parseDeadKeyBuffer, withDeferredDeadKeyClear } from './dead-key.js';
import { freePiCredentialVersion, readFreePiToken } from './freepi.js';
import { nousCredentialPath, readNousCredentialVersion, withNousAuthStoreLock } from './nous.js';
import { ensurePrivateDirectory, hashFileBuffer, hashPrivateFiles, hasOwnerMode, openPrivateFile, publishPrivateFileIfCurrent, readPrivateFileSnapshotUnlocked, restorePrivateFileIfCurrent, withLockedPrivateFiles, withPrivateFileObserver } from './private-file.js';
import type { PrivateFileMutation } from './private-file.js';
import { installedCredentialFingerprint, registeredProviderCredentialDescriptors } from './provider-grant.js';
import type { ProviderCredentialDescriptor } from './provider-grant.js';
import { assertProviderNotRefused } from './provider-refusal.js';
import { classifyOwnerActionStop, isOwnerActionError, setupFailureReason } from './setup-failure.js';
import type { SetupSession } from './setup-session.js';
import { logSetupDebug } from './setup-debug.js';
import { SourceError } from './source-contract.js';
import { isVaultProvider, readVaultEntry, redactVaultSecrets, restoreVaultEntryIfCurrent, withVaultLock, withVaultMutationObserver } from './vault.js';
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
  /** Secret-free digest of the exact credential version that answered verification. */
  credentialVersion?: string;
}

export interface SignupAttemptRollbackTracker {
  /**
   * Vault and private-file writes inside `acquire` are tracked automatically.
   * Use this only for a callback that runs outside the attempt's async context,
   * such as a browser capture sink, so its writes are tracked too.
   */
  observe<T>(work: () => Promise<T>): Promise<T>;
  /**
   * Stage a declared credential file for a native CLI. The CLI writes the
   * returned attempt-owned path; `publish()` copies it over the live file only
   * while the live file still matches the version seen here, and the attempt
   * then owns that write for rollback. Native writes made straight to a live
   * file are not attributed to the attempt and are never rolled back. With
   * `seed`, the staged path starts as a copy of the live file so a CLI that
   * updates the file in place keeps its other settings.
   */
  stageCredentialFile(livePath: string, options?: { seed?: boolean }): Promise<StagedCredentialFile>;
  /** Snapshot and track a process environment variable update performed by this attempt. */
  trackEnv(key: string, value: string): void;
  /** Register an additional idempotent cleanup step (executed in LIFO order on rollback). */
  registerRollback(fn: () => Promise<void> | void): void;
  /** Register a hook that runs only when this attempt passes verification and commits. */
  onCommit(fn: () => Promise<void> | void): void;
}

export interface StagedCredentialFile {
  /** Attempt-owned path to write instead of the live file. */
  readonly path: string;
  /** Publishes the staged file; false when nothing was staged or the live file changed since staging. */
  publish(): Promise<boolean>;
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
  /** True when explicitly verifying unauthenticated/anonymous access rather than a stored credential. */
  anonymous?: boolean;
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

const TRACKED_NESTED_FILES = new Set([
  'credentials.json',
  'auth.json',
  'free-plan.json',
  'free-build.json'
]);

function opencodeNativeAuthPath(): string {
  const data = process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share');
  return join(data, 'opencode', 'auth.json');
}

const hashFiles = (files: (directory: string) => readonly string[]) =>
  (directory: string) => hashPrivateFiles(files(directory));
const livekitFiles = (directory: string) => [join(directory, 'livekit', 'free-build.json'), join(homedir(), '.livekit', 'cli-config.yaml')];
const mistralVibeFiles = (directory: string) => [join(directory, 'mistral-vibe', 'free-plan.json'), join(directory, 'mistral-vibe', '.env')];
const perchFiles = (directory: string) => [join(directory, 'perch', 'free-plan.json'), join(directory, 'perch', 'auth', 'cli-auth-session.json')];

/**
 * Built-in credential descriptors. A provider module can register its own with
 * `registerProviderCredentialDescriptor`, which takes precedence.
 */
const BUILT_IN_CREDENTIAL_DESCRIPTORS: Readonly<Record<string, ProviderCredentialDescriptor>> = {
  opencode: {
    files: directory => [
      join(directory, 'opencode-free.json'),
      opencodeNativeAuthPath(),
      ...(process.env.OPENCODE_CONFIG?.trim() ? [resolve(process.env.OPENCODE_CONFIG.trim())] : [])
    ],
    effectiveVersion: directory => readOpenCodeEffectiveVersion(directory).catch(() => undefined)
  },
  freepi: {
    files: directory => [join(directory, 'freepi', 'credentials.json')],
    effectiveVersion: async directory => {
      const token = await readFreePiToken(directory).catch(() => undefined);
      return token ? freePiCredentialVersion(token) : undefined;
    }
  },
  livekit: { files: livekitFiles, effectiveVersion: hashFiles(livekitFiles) },
  'mistral-vibe': { files: mistralVibeFiles, effectiveVersion: hashFiles(mistralVibeFiles) },
  perch: { files: perchFiles, effectiveVersion: hashFiles(perchFiles) },
  nous: {
    files: directory => [nousCredentialPath(directory)],
    effectiveVersion: directory => readNousCredentialVersion(directory).catch(() => undefined),
    withLock: (directory, work, options) => withNousAuthStoreLock(directory, work, options)
  },
  gemini: { files: directory => [join(directory, 'gemini-free.json')] }
};

function credentialDescriptor(id: string): ProviderCredentialDescriptor | undefined {
  return registeredProviderCredentialDescriptors().get(id) ?? BUILT_IN_CREDENTIAL_DESCRIPTORS[id];
}

function declaredCredentialFiles(id: string, directory: string): Set<string> {
  return new Set((credentialDescriptor(id)?.files?.(directory) ?? []).map(filePath => resolve(filePath)));
}

/**
 * Only track credential, grant, receipt, and provider config writes owned by
 * this attempt — never refusal records, dead-key records, diagnostics, session
 * leases, or registry/consent metadata. Files the active provider declares are
 * always tracked.
 */
function isTrackedCredentialFile(filePath: string, directory: string, declared: ReadonlySet<string>): boolean {
  const root = resolve(directory);
  const target = resolve(filePath);
  if (declared.has(target)) return true;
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
  return leaf.endsWith('.json') && (TRACKED_NESTED_FILES.has(leaf) || leaf.includes('receipt'));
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
  hasWrites(): boolean;
  discardStaging(): Promise<void>;
  trackedFilePaths(): string[];
  trackedVaultDirectories(): string[];
  writesStillCurrentUnlocked(): Promise<boolean>;
  runCommitHooks(): Promise<void>;
  rollback(): Promise<void>;
}

function createAttemptRollbackTracker(attemptDirectory: string, declared: ReadonlySet<string>): InternalRollbackTracker {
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
      // Someone else changed the entry since this attempt's last write, so
      // rollback must stop at that newer entry instead of the pre-signup one.
      if (!sameVaultEntry(change.prior, existing.written)) existing.prior = change.prior ? { ...change.prior } : undefined;
      existing.written = change.written ? { ...change.written } : undefined;
    }
  };

  const recordFileMutation = (change: PrivateFileMutation) => {
    if (!isTrackedCredentialFile(change.path, attemptDirectory, declared)) return;
    const canonical = resolve(change.path);
    const existing = fileRecords.get(canonical);
    if (!existing) {
      fileRecords.set(canonical, {
        filePath: canonical,
        prior: change.prior,
        writtenHash: change.writtenHash
      });
    } else {
      // Someone else wrote the file since this attempt's last write, so
      // rollback must stop at that newer content instead of the pre-signup one.
      if (hashFileBuffer(change.prior) !== existing.writtenHash) existing.prior = change.prior;
      existing.writtenHash = change.writtenHash;
    }
  };

  const withWriteObservers = <T>(work: () => Promise<T>): Promise<T> =>
    withVaultMutationObserver(recordVaultMutation, () => withPrivateFileObserver(recordFileMutation, work));

  const observe: SignupAttemptRollbackTracker['observe'] = work => withWriteObservers(work);

  const stagingDirectories: string[] = [];
  // Credential files must be regular files this user owns, opened without
  // following symlinks or blocking on a FIFO, so staging and publish never copy
  // another file into place. `mask` lists permission bits that must be clear.
  const readOwnedCredential = async (path: string, message: string, mask: number): Promise<Buffer | undefined> => {
    let file;
    try {
      file = await openPrivateFile(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw new Error(message, { cause: error });
    }
    try {
      const stat = await file.stat();
      if (!stat.isFile() || !hasOwnerMode(stat, 0, mask)) throw new Error(message);
      return await file.readFile();
    } finally {
      await file.close();
    }
  };
  const stageCredentialFile: SignupAttemptRollbackTracker['stageCredentialFile'] = async (livePath, options = {}) => {
    const target = resolve(livePath);
    if (!declared.has(target)) throw new Error('Only a provider-declared credential file can be staged');
    // The same validated snapshot seeds the staged copy and sets the version publish compares against.
    const live = await readOwnedCredential(target, 'Unsafe live credential file', 0o077);
    const expectedHash = hashFileBuffer(live);
    // A dot-directory under the attempt directory is never tracked as a credential.
    const stagingRoot = join(attemptDirectory, `.signup-staging-${randomUUID()}`);
    await ensurePrivateDirectory(stagingRoot, { create: true, message: 'Unsafe signup staging directory' });
    stagingDirectories.push(stagingRoot);
    const stagedPath = join(stagingRoot, basename(target));
    if (options.seed && live !== undefined) await writeFile(stagedPath, live, { mode: 0o600, flag: 'wx' });
    return {
      path: stagedPath,
      publish: async () => {
        const staged = await readOwnedCredential(stagedPath, 'Unsafe staged credential file', 0);
        if (staged === undefined) return false;
        const published = await publishPrivateFileIfCurrent(target, expectedHash, staged);
        if (!published) return false;
        recordFileMutation({ path: target, prior: published.prior, writtenHash: hashFileBuffer(staged) });
        return true;
      }
    };
  };
  const discardStaging = async () => {
    for (const directory of stagingDirectories.splice(0)) {
      await rm(directory, { recursive: true, force: true }).catch(error => logSetupDebug('discard signup staging', error));
    }
  };

  const hasWrites = () => vaultRecords.size > 0 || fileRecords.size > 0 || envRecords.size > 0;
  const trackedFilePaths = () => [...fileRecords.keys()];
  const trackedVaultDirectories = () => [...new Set([...vaultRecords.values()].map(entry => resolve(entry.directory)))].sort();

  const writesStillCurrentUnlocked = async (): Promise<boolean> => {
    for (const entry of envRecords.values()) {
      if (process.env[entry.key] !== entry.written) return false;
    }
    for (const entry of fileRecords.values()) {
      const currentHash = hashFileBuffer(await readPrivateFileSnapshotUnlocked(entry.filePath));
      if (currentHash !== entry.writtenHash) return false;
    }
    for (const entry of vaultRecords.values()) {
      const current = await readVaultEntry(entry.provider, entry.directory).catch(() => undefined);
      if (!sameVaultEntry(current, entry.written)) return false;
    }
    return true;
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
      // Compare and restore under the same per-path serialization lock used by
      // writePrivateFileAtomic and removePrivateFile.
      await restorePrivateFileIfCurrent(entry.filePath, entry.writtenHash, entry.prior).catch(() => {});
    }
    for (const entry of vaultRecords.values()) {
      if (sameVaultEntry(entry.prior, entry.written)) continue;
      try {
        // Compare and restore atomically under the vault's own write lock.
        await restoreVaultEntryIfCurrent(entry.provider, entry.written, entry.prior, entry.directory);
      } catch { /* Ignore cleanup errors on already-removed directories. */ }
    }
  };

  return { recordVaultMutation, recordFileMutation, hasWrites, stageCredentialFile, discardStaging, trackedFilePaths, trackedVaultDirectories, writesStillCurrentUnlocked, observe, trackEnv, registerRollback, onCommit, runCommitHooks, rollback };
}

function providerCredentialFiles(id: string, directory: string): string[] {
  const files: string[] = [];
  if (/^[a-z0-9][a-z0-9._-]{0,63}$/.test(id)) files.push(join(directory, `${id}.json`));
  files.push(...credentialDescriptor(id)?.files?.(directory) ?? []);
  return [...new Set(files.map(filePath => resolve(filePath)))];
}

async function readOpenCodeEffectiveVersion(directory: string): Promise<string | undefined> {
  const grantPath = join(directory, 'opencode-free.json');
  const metadata = await lstat(grantPath).catch(() => undefined);
  if (metadata?.isFile() && hasOwnerMode(metadata, 0o600)) {
    const raw = (await readPrivateFileSnapshotUnlocked(grantPath))?.toString('utf8');
    const key = raw ? (parseJsonc(raw) as { provider?: { opencode?: { options?: { apiKey?: unknown } } } } | undefined)?.provider?.opencode?.options?.apiKey : undefined;
    if (typeof key === 'string' && key) return openCodeApiKeyVersion(key);
  }
  const authText = process.env.OPENCODE_AUTH_CONTENT || (await readPrivateFileSnapshotUnlocked(opencodeNativeAuthPath()))?.toString('utf8');
  const login = authText ? (parseJsonc(authText) as { opencode?: { type?: unknown; key?: unknown } } | undefined)?.opencode : undefined;
  if (login?.type === 'api' && typeof login.key === 'string') {
    return openCodeApiKeyVersion(login.key);
  }
  return undefined;
}

/**
 * Returns a secret-free version digest of the credential currently effective
 * for `id` in `directory` (covering vault/receipt grants, Free-Pi tokens,
 * OpenCode free and native logins, Nous Hermes auth, and native CLI credential/receipt files).
 */
export async function readEffectiveCredentialVersion(id: string, directory: string): Promise<string | undefined> {
  const described = credentialDescriptor(id)?.effectiveVersion;
  if (described) return described(directory);
  const grantFp = await installedCredentialFingerprint(id, directory).catch(() => undefined);
  if (grantFp) return grantFp;
  return hashPrivateFiles(providerCredentialFiles(id, directory));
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

  const tracker = createAttemptRollbackTracker(directory, declaredCredentialFiles(id, directory));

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

    acquisitionStarted = true;
    if (attemptSignal.aborted) {
      return await cleanupAndFinish('cancelled', 'acquire', 'cancelled', { cancelBrowser: true });
    }

    let reused = false;
    let deferredDeadKeyClearRequested = false;
    let acquired: SignupAttemptAcquireResult | void;
    try {
      acquired = await attemptTrackerStorage.run(tracker, () =>
        tracker.observe(() =>
          withDeferredDeadKeyClear(() => { deferredDeadKeyClearRequested = true; }, () =>
            options.acquire({
              id,
              directory,
              signal: attemptSignal,
              tracker,
              markReused: () => { reused = true; }
            })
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

    // Snapshot the credential that is about to be verified (across vault,
    // declarative/receipt files, and native provider credential readers) and
    // the exact on-disk rejection record version it would supersede once admitted.
    const verifiedFingerprint = await installedCredentialFingerprint(id, directory).catch(() => undefined);
    const preVerifyEffectiveVersion = await readEffectiveCredentialVersion(id, directory).catch(() => undefined);
    const verifiedOpencodeConfig = id === 'opencode' ? process.env.OPENCODE_CONFIG : undefined;
    const verifiedOpencodeAuthContent = id === 'opencode' ? process.env.OPENCODE_AUTH_CONTENT : undefined;
    const credentialFiles = providerCredentialFiles(id, directory);
    const verifiedFileHashes = new Map<string, string | undefined>();
    for (const filePath of credentialFiles) {
      verifiedFileHashes.set(filePath, hashFileBuffer(await readPrivateFileSnapshotUnlocked(filePath)));
    }
    let deadKeyPath: string | undefined;
    try { deadKeyPath = deadKeyMarkerPath(directory, id); } catch { deadKeyPath = undefined; }
    const supersededDeadKeyHash = deadKeyPath
      ? hashFileBuffer(await readPrivateFileSnapshotUnlocked(deadKeyPath))
      : undefined;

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

    let capturedVerifyCredentialVersion: string | undefined;
    let reportedVerifyCredentialVersion: string | undefined;
    if (options.verify) {
      let verification: SignupAttemptVerifyResult | void;
      try {
        verification = await withVerifiedCredentialCapture((sourceId, version) => {
          if (sourceId === id) capturedVerifyCredentialVersion = version;
        }, () => withDeferredDeadKeyClear(
          () => { deferredDeadKeyClearRequested = true; },
          () => options.verify!({ id, reused, signal: attemptSignal })
        ));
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
      if (verification?.credentialVersion) {
        reportedVerifyCredentialVersion = verification.credentialVersion;
      }
    }
    const dispatchVerifiedVersion = reportedVerifyCredentialVersion ?? capturedVerifyCredentialVersion;

    if (attemptSignal.aborted) {
      return await cleanupAndFinish('cancelled', 'commit', 'cancelled', { cancelBrowser: true });
    }
    const lockFileTargets: string[] = [...tracker.trackedFilePaths(), ...credentialFiles];
    if (deadKeyPath) lockFileTargets.push(deadKeyPath);
    // Hold the vault lock through publication for vault-backed providers even
    // when this attempt reused existing access without writing to the vault.
    const vaultDirSet = new Set(tracker.trackedVaultDirectories());
    if (isVaultProvider(id)) vaultDirSet.add(resolve(directory));
    const vaultDirs = [...vaultDirSet].sort();

    const withCommitLocks = <T>(work: () => Promise<T>): Promise<T> => {
      const providerLock = credentialDescriptor(id)?.withLock;
      const runWithProviderLock = (): Promise<T> => providerLock
        ? providerLock(directory, work, { signal: attemptSignal })
        : work();
      const acquireVault = (index: number): Promise<T> => {
        if (index >= vaultDirs.length) {
          return withLockedPrivateFiles(lockFileTargets, runWithProviderLock, { createDir: false, signal: attemptSignal });
        }
        return withVaultLock(vaultDirs[index]!, () => acquireVault(index + 1), { signal: attemptSignal });
      };
      return acquireVault(0);
    };

    let leasePublished = false;
    const verifyAndAdmitLocked = async (
      publish?: () => Promise<boolean>
    ): Promise<{ ok: true } | { ok: false; cancelled?: true; reason: string }> => {
      return withCommitLocks(async () => {
        if (attemptSignal.aborted) {
          return { ok: false, cancelled: true, reason: 'cancelled' };
        }
        if (!(await tracker.writesStillCurrentUnlocked())) {
          return { ok: false, reason: 'credential changed during verification' };
        }
        if (id === 'opencode' && (process.env.OPENCODE_CONFIG !== verifiedOpencodeConfig || process.env.OPENCODE_AUTH_CONTENT !== verifiedOpencodeAuthContent)) {
          return { ok: false, reason: 'credential changed during verification' };
        }
        for (const [filePath, expectedHash] of verifiedFileHashes) {
          // Nous Hermes may refresh its OAuth token in auth.json during verification;
          // its exact dispatched version is verified against readEffectiveCredentialVersion below.
          if (id === 'nous' && options.verify && dispatchVerifiedVersion !== undefined && filePath === resolve(nousCredentialPath(directory))) {
            continue;
          }
          const currentHash = hashFileBuffer(await readPrivateFileSnapshotUnlocked(filePath));
          if (currentHash !== expectedHash) {
            return { ok: false, reason: 'credential changed during verification' };
          }
        }
        const currentEffectiveVersion = await readEffectiveCredentialVersion(id, directory).catch(() => undefined);
        if (options.verify) {
          if (!options.anonymous && currentEffectiveVersion !== undefined) {
            if (dispatchVerifiedVersion === undefined) {
              return { ok: false, reason: 'credential verification did not report a dispatched version' };
            }
            if (currentEffectiveVersion !== dispatchVerifiedVersion) {
              return { ok: false, reason: 'credential changed during verification' };
            }
          } else if (dispatchVerifiedVersion !== undefined && currentEffectiveVersion !== dispatchVerifiedVersion) {
            return { ok: false, reason: 'credential changed during verification' };
          } else if (!options.anonymous && preVerifyEffectiveVersion !== undefined && currentEffectiveVersion !== preVerifyEffectiveVersion) {
            return { ok: false, reason: 'credential changed during verification' };
          }
        } else if (preVerifyEffectiveVersion !== undefined && currentEffectiveVersion !== preVerifyEffectiveVersion) {
          return { ok: false, reason: 'credential changed during verification' };
        }
        if (verifiedFingerprint !== undefined) {
          const currentFingerprint = await installedCredentialFingerprint(id, directory).catch(() => undefined);
          if (currentFingerprint !== verifiedFingerprint) {
            return { ok: false, reason: 'credential changed during verification' };
          }
        }
        if (deadKeyPath) {
          const currentDeadKeyBuf = await readPrivateFileSnapshotUnlocked(deadKeyPath);
          const currentDeadKeyHash = hashFileBuffer(currentDeadKeyBuf);
          if (currentDeadKeyHash !== supersededDeadKeyHash) {
            return { ok: false, reason: 'credential rejected during verification' };
          }
          if (verifiedFingerprint !== undefined) {
            const currentDeadKey = parseDeadKeyBuffer(currentDeadKeyBuf);
            if (currentDeadKey?.fingerprints.includes(verifiedFingerprint)) {
              return { ok: false, reason: 'credential rejected during verification' };
            }
          }
        }
        if (attemptSignal.aborted) {
          return { ok: false, cancelled: true, reason: 'cancelled' };
        }
        if (publish) {
          const published = await publish();
          if (!published) {
            return attemptSignal.aborted
              ? { ok: false, cancelled: true, reason: 'cancelled' }
              : { ok: false, reason: 'credential changed during verification' };
          }
          leasePublished = true;
        }
        if (deadKeyPath && supersededDeadKeyHash !== undefined && (tracker.hasWrites() || deferredDeadKeyClearRequested)) {
          await rm(deadKeyPath, { force: true }).catch(() => {});
        }
        return { ok: true };
      });
    };

    if (session?.release && (!options.claimLease || leaseClaimed)) {
      let guardInvoked = false;
      let commitOk = true;
      let commitCancelled = false;
      let commitFailureReason: string | undefined;
      try {
        if (session.signal.aborted) throw new Error('Provider setup session ended');
        const releaseResult = await session.release(id, {
          signal: attemptSignal,
          onPublished: () => { leasePublished = true; },
          commit: async publish => {
            guardInvoked = true;
            try {
              const outcome = await verifyAndAdmitLocked(publish);
              commitOk = outcome.ok;
              commitCancelled = !outcome.ok && outcome.cancelled === true;
              commitFailureReason = outcome.ok ? undefined : outcome.reason;
              return outcome.ok;
            } catch (error) {
              if (leasePublished) return true;
              if (attemptSignal.aborted || isCancelledError(error)) {
                commitOk = false;
                commitCancelled = true;
                commitFailureReason = 'cancelled';
                return false;
              }
              throw error;
            }
          }
        });
        if (leasePublished) {
          // Lease publication is the cancellation cutoff: once state.json
          // published the release, return the committed outcome without rollback.
          await tracker.runCommitHooks().catch(() => {});
          return { id, status: reused ? 'reused' : 'opened', reused, stage: 'commit' };
        }
        if (commitCancelled || attemptSignal.aborted) {
          return await cleanupAndFinish('cancelled', 'commit', 'cancelled', { cancelBrowser: true });
        }
        if (guardInvoked && (!commitOk || releaseResult === false)) {
          return await cleanupAndFinish('failed', 'commit', commitFailureReason ?? 'credential changed during verification');
        }
        if (!guardInvoked) {
          // Mock/stub session.release did not execute the commit guard; verify
          // under locks and re-hold on mismatch or rejection.
          const outcome = await verifyAndAdmitLocked();
          if (!outcome.ok) {
            if (outcome.cancelled || attemptSignal.aborted) {
              return await cleanupAndFinish('cancelled', 'commit', 'cancelled', { cancelBrowser: true });
            }
            return await cleanupAndFinish('failed', 'commit', outcome.reason);
          }
        }
      } catch (error) {
        if (leasePublished) {
          await tracker.runCommitHooks().catch(() => {});
          return { id, status: reused ? 'reused' : 'opened', reused, stage: 'commit' };
        }
        if (attemptSignal.aborted || session.signal.aborted || isCancelledError(error)) {
          return await cleanupAndFinish('cancelled', 'commit', 'cancelled', { cancelBrowser: true });
        }
        return await cleanupAndFinish('failed', 'commit', resolveFailureReason(error), { cancelBrowser: true });
      }
    } else {
      try {
        const commitOutcome = await verifyAndAdmitLocked();
        if (!commitOutcome.ok) {
          if (commitOutcome.cancelled || attemptSignal.aborted) {
            return await cleanupAndFinish('cancelled', 'commit', 'cancelled', { cancelBrowser: true });
          }
          return await cleanupAndFinish('failed', 'commit', commitOutcome.reason);
        }
      } catch (error) {
        if (attemptSignal.aborted || isCancelledError(error)) {
          return await cleanupAndFinish('cancelled', 'commit', 'cancelled', { cancelBrowser: true });
        }
        return await cleanupAndFinish('failed', 'commit', resolveFailureReason(error), { cancelBrowser: true });
      }
    }
    await tracker.runCommitHooks().catch(() => {});

    return { id, status: reused ? 'reused' : 'opened', reused, stage: 'commit' };
  } finally {
    for (const { signal, handler } of listeners) {
      signal.removeEventListener('abort', handler);
    }
    await tracker.discardStaging();
  }
}
