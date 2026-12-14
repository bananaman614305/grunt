import { createHash, randomUUID } from 'node:crypto';
import { link, readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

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
}

export async function recoverProcessLease(options: RecoverProcessLeaseOptions): Promise<void> {
  const { claimsDirectory, lockPath, previous, next, ensureClaimsDir, readJson, invalidLease, messages, stagedPrefix = '.lease-' } = options;
  if (await isProcessLeaseAlive(previous)) throw new Error(messages.liveOwner);
  await ensureClaimsDir(claimsDirectory);
  let observed = previous;
  for (let depth = 0; depth < 128; depth++) {
    const claim = join(claimsDirectory, createHash('sha256').update(JSON.stringify(observed)).digest('hex') + '.json');
    try {
      await linkExclusiveJson(claim, next, stagedPrefix);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      observed = parseProcessLease(await readJson(claim), invalidLease);
      if (await isProcessLeaseAlive(observed)) throw new Error(messages.liveRecovery);
      if (depth === 127) throw new Error(messages.recoveryLimit);
    }
  }
  const current = parseProcessLease(await readJson(lockPath), invalidLease);
  if (current.token !== previous.token || await isProcessLeaseAlive(current)) throw new Error(messages.ownerChanged);
  await unlink(lockPath);
  await linkExclusiveJson(lockPath, next, stagedPrefix);
}
