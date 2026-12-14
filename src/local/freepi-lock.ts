import { ensurePrivateDirectory, isSqliteBusy, withSqliteLockFile } from './private-file.js';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { SourceError } from './source-contract.js';

const UNSAFE_LOCK = 'Free-Pi account lock is unsafe';

// SQLite owns the write lock. The OS releases it on process death; we never
// steal a live owner's lease based on time, PID files, or deletion of a path.
export async function acquireFreePiAccountLease(subject: string, root: string): Promise<() => Promise<void>> {
  try { await ensurePrivateDirectory(root, { create: true }); }
  catch { throw new SourceError('refused', 'Free-Pi account lock directory is unsafe'); }
  const path = join(root, `${createHash('sha256').update(subject).digest('hex')}.sqlite`);
  let release!: () => void, acquired!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const ready = new Promise<void>(resolve => { acquired = resolve; });
  const lease = withSqliteLockFile(path, async () => { acquired(); await held; }, { nonBlocking: true, unsafeMessage: UNSAFE_LOCK });
  try { await Promise.race([ready, lease]); }
  catch (error) {
    if (isSqliteBusy(error)) throw new SourceError('quota', 'Free-Pi account already has an active Grunt request; retry later', 30);
    if (error instanceof Error && error.message === UNSAFE_LOCK) throw new SourceError('refused', UNSAFE_LOCK);
    throw new SourceError('upstream', 'Free-Pi account concurrency guard is unavailable');
  }
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    release();
    await lease;
  };
}
