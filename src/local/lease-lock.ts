import { createHash, randomUUID } from 'node:crypto';
import { link, readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export interface ProcessLease {
  ownerPid: number;
  token: string;
  startTicks?: string;
}

const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export function parseProcessLease(value: unknown, invalidError: () => Error): ProcessLease {
  const v = value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  if (!Number.isSafeInteger(v.ownerPid) || Number(v.ownerPid) <= 0 || typeof v.token !== 'string' || !uuidPattern.test(v.token)
    || v.startTicks !== undefined && (typeof v.startTicks !== 'string' || !/^\d+$/.test(v.startTicks))) {
    throw invalidError();
  }
  return {
    ownerPid: Number(v.ownerPid),
    token: v.token,
    ...(typeof v.startTicks === 'string' ? { startTicks: v.startTicks } : {})
  };
}

export async function readProcessStartTicks(pid: number): Promise<string | undefined> {
  try {
    return (await readFile(`/proc/${pid}/stat`, 'utf8')).split(') ').at(-1)?.split(' ')[19];
  } catch {
    return undefined;
  }
}

/**
 * With `strictStartTime`, a recorded start time must match the live process:
 * an unreadable `/proc` entry or a process owned by another user counts as gone.
 */
export async function isProcessLeaseAlive(owner: ProcessLease, options: { strictStartTime?: boolean } = {}): Promise<boolean> {
  try {
    process.kill(owner.ownerPid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') return false;
    if (!options.strictStartTime) return true;
  }
  if (!owner.startTicks) return true;
  const ticks = await readProcessStartTicks(owner.ownerPid);
  if (ticks === undefined) return !options.strictStartTime;
  return ticks === owner.startTicks;
}

export async function linkExclusiveJson(path: string, value: unknown, prefix = '.lease-'): Promise<void> {
  const staged = join(dirname(path), prefix + randomUUID());
  try {
    await writeFile(staged, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    await link(staged, path);
  } finally {
    await unlink(staged).catch(() => {});
  }
}

export interface RecoverProcessLeaseOptions {
  claimsDirectory: string;
  lockPath: string;
  previous: ProcessLease;
  next: ProcessLease;
  ensureClaimsDir: (dir: string) => Promise<void>;
  readJson: (path: string) => Promise<unknown>;
  invalidLease: () => Error;
  messages: {
    liveOwner: string;
    liveRecovery: string;
    recoveryLimit: string;
    ownerChanged: string;
  };
  stagedPrefix?: string;
  signal?: AbortSignal | undefined;
  beforePublish?: (() => void) | undefined;
}

export async function recoverProcessLease(options: RecoverProcessLeaseOptions): Promise<void> {
  const {
    claimsDirectory,
    lockPath,
    previous,
    next,
    ensureClaimsDir,
    readJson,
    invalidLease,
    messages,
    stagedPrefix = '.lease-',
    signal,
    beforePublish
  } = options;
  const checkCanProceed = () => {
    signal?.throwIfAborted();
    beforePublish?.();
  };
  checkCanProceed();
  if (await isProcessLeaseAlive(previous)) throw new Error(messages.liveOwner);
  checkCanProceed();
  await ensureClaimsDir(claimsDirectory);
  let observed = previous;
  let createdClaim: string | undefined;
  let unlinkedPrevious = false;
  try {
    for (let depth = 0; depth < 128; depth++) {
      checkCanProceed();
      const claim = join(claimsDirectory, createHash('sha256').update(JSON.stringify(observed)).digest('hex') + '.json');
      try {
        await linkExclusiveJson(claim, next, stagedPrefix);
        createdClaim = claim;
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        observed = parseProcessLease(await readJson(claim), invalidLease);
        if (await isProcessLeaseAlive(observed)) throw new Error(messages.liveRecovery);
        if (depth === 127) throw new Error(messages.recoveryLimit);
      }
    }
    checkCanProceed();
    let rawCurrent: unknown;
    try {
      rawCurrent = await readJson(lockPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (rawCurrent === undefined) throw new Error(messages.ownerChanged);
    const current = parseProcessLease(rawCurrent, invalidLease);
    if (current.token !== previous.token || await isProcessLeaseAlive(current)) throw new Error(messages.ownerChanged);
    checkCanProceed();
    try {
      await unlink(lockPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(messages.ownerChanged);
      throw error;
    }
    unlinkedPrevious = true;
    await linkExclusiveJson(lockPath, next, stagedPrefix);
  } catch (error) {
    if (createdClaim && !unlinkedPrevious) {
      await unlink(createdClaim).catch(() => {});
    }
    throw error;
  }
}

export interface AcquireProcessLeaseOptions {
  lockPath: string;
  claimsDirectory: string;
  ensureClaimsDir: (dir: string) => Promise<void>;
  readJson: (path: string) => Promise<unknown>;
  invalidLease: () => Error;
  messages: {
    liveOwner: string;
    liveRecovery: string;
    recoveryLimit: string;
    ownerChanged: string;
    releaseChanged?: string | undefined;
  };
  stagedPrefix?: string | undefined;
  retryDeadlineMs?: number | undefined;
  retryIntervalMs?: number | undefined;
  busyError?: (() => Error) | undefined;
  signal?: AbortSignal | undefined;
}

export async function acquireProcessLease(options: AcquireProcessLeaseOptions): Promise<() => Promise<void>> {
  const busyError = options.busyError ?? (() => new Error(options.messages.liveOwner));
  const checkActive = () => {
    options.signal?.throwIfAborted();
    if (options.retryDeadlineMs !== undefined && Date.now() >= options.retryDeadlineMs) {
      throw busyError();
    }
  };
  checkActive();
  const startTicks = await readProcessStartTicks(process.pid);
  const next: ProcessLease = {
    ownerPid: process.pid,
    token: randomUUID(),
    ...(startTicks ? { startTicks } : {})
  };
  const stagedPrefix = options.stagedPrefix ?? '.lease-';
  const readLockJson = async (target: string): Promise<unknown> => {
    try {
      return await options.readJson(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  };
  const releaseIfOwned = async () => {
    try {
      const raw = await readLockJson(options.lockPath);
      if (raw === undefined) return;
      const current = parseProcessLease(raw, options.invalidLease);
      if (current.token === next.token) await unlink(options.lockPath).catch(() => {});
    } catch { /* Best-effort cleanup if cancelled mid-publish. */ }
  };

  try {
    checkActive();
    if (options.retryDeadlineMs === undefined) {
      for (let attempt = 0; attempt < 3; attempt++) {
        checkActive();
        try {
          await linkExclusiveJson(options.lockPath, next, stagedPrefix);
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
        checkActive();
        const raw = await readLockJson(options.lockPath);
        if (raw === undefined) {
          if (attempt === 2) throw new Error(options.messages.ownerChanged);
          continue;
        }
        const previous = parseProcessLease(raw, options.invalidLease);
        await recoverProcessLease({
          claimsDirectory: options.claimsDirectory,
          lockPath: options.lockPath,
          previous,
          next,
          ensureClaimsDir: options.ensureClaimsDir,
          readJson: options.readJson,
          invalidLease: options.invalidLease,
          messages: options.messages,
          stagedPrefix,
          signal: options.signal,
          beforePublish: checkActive
        });
        break;
      }
    } else {
      const retryMessages = new Set([
        options.messages.liveOwner,
        options.messages.liveRecovery,
        options.messages.ownerChanged
      ]);
      for (;;) {
        checkActive();
        try {
          await linkExclusiveJson(options.lockPath, next, stagedPrefix);
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
        checkActive();
        const raw = await readLockJson(options.lockPath);
        checkActive();
        if (raw !== undefined) {
          const previous = parseProcessLease(raw, options.invalidLease);
          if (!await isProcessLeaseAlive(previous)) {
            checkActive();
            try {
              await recoverProcessLease({
                claimsDirectory: options.claimsDirectory,
                lockPath: options.lockPath,
                previous,
                next,
                ensureClaimsDir: options.ensureClaimsDir,
                readJson: options.readJson,
                invalidLease: options.invalidLease,
                messages: options.messages,
                stagedPrefix,
                signal: options.signal,
                beforePublish: checkActive
              });
              break;
            } catch (error) {
              checkActive();
              const code = (error as NodeJS.ErrnoException).code;
              const retryable = (error instanceof Error && retryMessages.has(error.message)) || code === 'EEXIST' || code === 'ENOENT';
              if (!retryable) throw error;
            }
          }
        }
        checkActive();
        await delay(options.retryIntervalMs ?? 50, undefined, options.signal ? { signal: options.signal } : undefined);
      }
    }
    checkActive();
  } catch (error) {
    await releaseIfOwned();
    throw error;
  }

  return async () => {
    const raw = await readLockJson(options.lockPath);
    if (raw === undefined) {
      if (options.messages.releaseChanged) throw new Error(options.messages.releaseChanged);
      return;
    }
    const current = parseProcessLease(raw, options.invalidLease);
    if (current.token !== next.token) {
      if (options.messages.releaseChanged) throw new Error(options.messages.releaseChanged);
      return;
    }
    await unlink(options.lockPath);
  };
}
