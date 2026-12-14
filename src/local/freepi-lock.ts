import { ensurePrivateDirectory, isSqliteBusy, withSqliteLockFile } from './private-file.js';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { holdLock } from './held-lock.js';
import type { HeldLock } from './held-lock.js';
import { SourceError } from './source-contract.js';

const UNSAFE_LOCK = 'Free-Pi account lock is unsafe';

// SQLite owns the write lock. The OS releases it on process death; we never
// steal a live owner's lease based on time, PID files, or deletion of a path.
export async function acquireFreePiAccountLease(subject: string, root: string): Promise<() => Promise<void>> {
  try { await ensurePrivateDirectory(root, { create: true }); }
  catch { throw new SourceError('refused', 'Free-Pi account lock directory is unsafe'); }
  const path = join(root, `${createHash('sha256').update(subject).digest('hex')}.sqlite`);
  let lease: HeldLock;
  try { lease = await holdLock(work => withSqliteLockFile(path, work, { nonBlocking: true, unsafeMessage: UNSAFE_LOCK })); }
  catch (error) {
    if (isSqliteBusy(error)) throw new SourceError('quota', 'Free-Pi account already has an active Grunt request; retry later', 30);
    if (error instanceof Error && error.message === UNSAFE_LOCK) throw new SourceError('refused', UNSAFE_LOCK);
    throw new SourceError('upstream', 'Free-Pi account concurrency guard is unavailable');
  }
  return lease.release;
}
