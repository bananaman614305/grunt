import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import type * as FsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { acquireProcessLease } from './lease-lock.js';

const hooks = vi.hoisted(() => ({ afterLink: undefined as ((target: string) => Promise<void> | void) | undefined }));
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof FsPromises>();
  const linkWithHook = (async (...args: Parameters<typeof actual.link>) => {
    await actual.link(...args);
    await hooks.afterLink?.(String(args[1]));
  }) as typeof actual.link;
  return { ...actual, link: linkWithHook, default: { ...actual, link: linkWithHook } };
});

const directories: string[] = [];
afterEach(async () => {
  hooks.afterLink = undefined;
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'grunt-lease-lock-'));
  directories.push(dir);
  return dir;
}

const readJson = async (path: string) => {
  try { return JSON.parse(await readFile(path, 'utf8')) as unknown; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
};

it('recovers a dead lease, blocks a second live owner, and waits when retryDeadlineMs is set', async () => {
  const dir = await tempDir();
  const lockPath = join(dir, 'worker.lock');
  const claimsDirectory = join(dir, 'claims');
  await writeFile(lockPath, JSON.stringify({ ownerPid: 2147483647, token: randomUUID(), startTicks: '1' }), { mode: 0o600 });

  const baseOptions = {
    lockPath,
    claimsDirectory,
    ensureClaimsDir: async (target: string) => { await mkdir(target, { recursive: true, mode: 0o700 }); },
    readJson,
    invalidLease: () => new Error('invalid lease'),
    messages: {
      liveOwner: 'lease busy',
      liveRecovery: 'lease recovering',
      recoveryLimit: 'recovery limit',
      ownerChanged: 'owner changed',
      releaseChanged: 'release changed'
    }
  };

  const releaseFirst = await acquireProcessLease(baseOptions);
  await expect(acquireProcessLease(baseOptions)).rejects.toThrow('lease busy');

  const delayedAcquire = acquireProcessLease({
    ...baseOptions,
    retryDeadlineMs: Date.now() + 2000,
    retryIntervalMs: 20
  });
  setTimeout(() => { void releaseFirst(); }, 50);
  const releaseSecond = await delayedAcquire;
  await releaseSecond();
  expect(await readJson(lockPath)).toBeUndefined();
});

it('aborts or times out before publishing a recovered lease and cleans up any mid-publish cancellation race', async () => {
  const dir = await tempDir();
  const lockPath = join(dir, 'worker.lock');
  const claimsDirectory = join(dir, 'claims');
  const deadLease = { ownerPid: 2147483647, token: randomUUID(), startTicks: '1' };
  await writeFile(lockPath, JSON.stringify(deadLease), { mode: 0o600 });

  const messages = {
    liveOwner: 'lease busy',
    liveRecovery: 'lease recovering',
    recoveryLimit: 'recovery limit',
    ownerChanged: 'owner changed'
  };

  // 1. Cancellation during recovery must not publish a new lease or leave a live claim behind.
  const cancelController = new AbortController();
  await expect(acquireProcessLease({
    lockPath,
    claimsDirectory,
    signal: cancelController.signal,
    ensureClaimsDir: async target => {
      await mkdir(target, { recursive: true, mode: 0o700 });
      cancelController.abort(new Error('cancelled during recovery'));
    },
    readJson,
    invalidLease: () => new Error('invalid lease'),
    messages
  })).rejects.toThrow('cancelled during recovery');
  expect(await readJson(lockPath)).toEqual(deadLease);
  expect(await readdir(claimsDirectory)).toEqual([]);

  // 2. Deadline expiry during recovery must reject and leave the dead lease unreplaced.
  await expect(acquireProcessLease({
    lockPath,
    claimsDirectory,
    retryDeadlineMs: Date.now() + 40,
    ensureClaimsDir: async target => {
      await mkdir(target, { recursive: true, mode: 0o700 });
      await delay(80);
    },
    readJson,
    invalidLease: () => new Error('invalid lease'),
    messages
  })).rejects.toThrow('lease busy');
  expect(await readJson(lockPath)).toEqual(deadLease);
  expect(await readdir(claimsDirectory)).toEqual([]);

  // 3. Cancellation race right after a new lease file is linked must release the published lease before rejecting.
  await rm(lockPath);
  const raceController = new AbortController();
  let sawPublishedOnDisk = false;
  hooks.afterLink = async target => {
    if (target === lockPath) {
      expect(await readJson(lockPath)).toMatchObject({ ownerPid: process.pid });
      sawPublishedOnDisk = true;
      raceController.abort(new Error('cancelled on publish race'));
    }
  };
  await expect(acquireProcessLease({
    lockPath,
    claimsDirectory,
    signal: raceController.signal,
    ensureClaimsDir: async target => { await mkdir(target, { recursive: true, mode: 0o700 }); },
    readJson,
    invalidLease: () => new Error('invalid lease'),
    messages
  })).rejects.toThrow('cancelled on publish race');
  expect(sawPublishedOnDisk).toBe(true);
  expect(await readJson(lockPath)).toBeUndefined();
});

it('retries single-shot acquisition when a previous holder unlinks between EEXIST and readJson, and fails after bounded retries', async () => {
  const dir = await tempDir();
  const lockPath = join(dir, 'worker.lock');
  const claimsDirectory = join(dir, 'claims');
  const messages = {
    liveOwner: 'lease busy',
    liveRecovery: 'lease recovering',
    recoveryLimit: 'recovery limit',
    ownerChanged: 'owner changed'
  };

  for (const throwEnoent of [false, true]) {
    await writeFile(lockPath, JSON.stringify({ ownerPid: process.pid, token: randomUUID() }), { mode: 0o600 });
    let unlinked = false;
    const release = await acquireProcessLease({
      lockPath,
      claimsDirectory,
      ensureClaimsDir: async target => { await mkdir(target, { recursive: true, mode: 0o700 }); },
      readJson: async path => {
        if (!unlinked) {
          unlinked = true;
          await rm(path);
        }
        return throwEnoent ? JSON.parse(await readFile(path, 'utf8')) as unknown : readJson(path);
      },
      invalidLease: () => new Error('invalid lease'),
      messages
    });
    expect(unlinked).toBe(true);
    expect(await readJson(lockPath)).toMatchObject({ ownerPid: process.pid });
    await release();
    expect(await readJson(lockPath)).toBeUndefined();
  }

  // Three consecutive EEXIST -> missing-file races bound retries and fail with ownerChanged.
  await writeFile(lockPath, JSON.stringify({ ownerPid: process.pid, token: randomUUID() }), { mode: 0o600 });
  let vanishes = 0;
  await expect(acquireProcessLease({
    lockPath,
    claimsDirectory,
    ensureClaimsDir: async target => { await mkdir(target, { recursive: true, mode: 0o700 }); },
    readJson: async path => {
      if (vanishes < 3) {
        vanishes++;
        const saved = await readFile(path);
        await rm(path);
        // Re-stage right before the next link attempt when readJson returns undefined.
        await writeFile(path, saved, { mode: 0o600 });
        return undefined;
      }
      return readJson(path);
    },
    invalidLease: () => new Error('invalid lease'),
    messages
  })).rejects.toThrow('owner changed');
  expect(vanishes).toBe(3);
});
