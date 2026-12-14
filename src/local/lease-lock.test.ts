import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { acquireProcessLease } from './lease-lock.js';

const directories: string[] = [];
afterEach(async () => {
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
