import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

export interface PrivateFileMutation {
  path: string;
  prior: Buffer | undefined;
  writtenHash: string | undefined;
}

export type PrivateFileMutationObserver = (change: PrivateFileMutation) => void;
const privateFileObserverStorage = new AsyncLocalStorage<PrivateFileMutationObserver>();
const pathChains = new Map<string, Promise<void>>();
const FILE_LOCK_TIMEOUT_MS = 15_000;

export function withPrivateFileObserver<T>(
  observer: PrivateFileMutationObserver,
  work: () => Promise<T>
): Promise<T> {
  return privateFileObserverStorage.run(observer, work);
}

export function hashFileBuffer(content: Buffer | undefined): string | undefined {
  return content ? createHash('sha256').update(content).digest('hex') : undefined;
}

async function readSnapshot(path: string): Promise<Buffer | undefined> {
  try { return await readFile(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    return undefined;
  }
}

function isSqliteBusy(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = 'code' in error ? String((error as { code?: unknown }).code ?? '') : '';
  const message = 'message' in error ? String((error as { message?: unknown }).message ?? '') : '';
  return code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED' || /database is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(message);
}

async function ensurePrivateLockFile(lockPath: string): Promise<void> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await openPrivateFile(lockPath, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
    const stat = await handle.stat();
    if (!stat.isFile() || !hasOwnerMode(stat, 0o600)) {
      throw new Error('Unsafe private file lock');
    }
  } catch (error) {
    if (error instanceof Error && error.message === 'Unsafe private file lock') throw error;
    throw new Error('Unsafe private file lock');
  } finally {
    await handle?.close();
  }
}

async function ensureLockDirectory(): Promise<string> {
  const candidates: string[] = [];
  const runtime = process.env.XDG_RUNTIME_DIR?.trim();
  if (runtime) candidates.push(join(runtime, 'usegrunt-private-file-locks'));
  candidates.push(join(homedir(), '.cache', 'usegrunt-private-file-locks'));
  candidates.push(join(tmpdir(), `usegrunt-private-file-locks-${process.getuid?.() ?? 'user'}`));
  for (const dir of candidates) {
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const info = await lstat(dir);
      if (info.isDirectory() && !info.isSymbolicLink() && hasOwnerMode(info, 0o700)) {
        return dir;
      }
    } catch {
      // Try next candidate lock root.
    }
  }
  throw new Error('Could not prepare private file lock directory');
}

async function withCrossProcessFileLock<T>(
  targetPath: string,
  work: () => Promise<T>,
  options: { createDir?: boolean | undefined; signal?: AbortSignal | undefined; timeoutMs?: number | undefined } = {}
): Promise<T> {
  options.signal?.throwIfAborted();
  const canonical = resolve(targetPath);
  const parent = dirname(canonical);
  if (options.createDir) {
    await mkdir(parent, { recursive: true, mode: 0o700 });
  } else {
    try {
      await lstat(parent);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return work();
      throw error;
    }
  }
  const realParent = await realpath(parent).catch(() => parent);
  const lockRoot = await ensureLockDirectory();
  const stripe = createHash('sha256').update(join(realParent, basename(canonical))).digest('hex').slice(0, 2);
  const lockPath = join(lockRoot, `${stripe}.lock.db`);
  await ensurePrivateLockFile(lockPath);

  const { createClient } = await import('@libsql/client');
  const db = createClient({ url: pathToFileURL(lockPath).href, concurrency: 1 });
  const deadline = Date.now() + (options.timeoutMs ?? FILE_LOCK_TIMEOUT_MS);
  let transaction: Awaited<ReturnType<typeof db.transaction>> | undefined;
  let busyTimeoutSet = false;

  try {
    while (!transaction) {
      options.signal?.throwIfAborted();
      try {
        if (!busyTimeoutSet) {
          await db.execute('PRAGMA busy_timeout=0');
          busyTimeoutSet = true;
        }
        transaction = await db.transaction('write');
      } catch (error) {
        if (!isSqliteBusy(error)) throw error;
        if (Date.now() >= deadline) {
          throw new Error('Timed out waiting for private file lock');
        }
        await delay(10 + Math.floor(Math.random() * 15), undefined, options.signal ? { signal: options.signal } : undefined);
      }
    }

    try {
      return await work();
    } finally {
      try {
        await transaction.rollback();
      } finally {
        transaction.close();
      }
    }
  } finally {
    db.close();
  }
}

export async function serializePrivateFile<T>(
  path: string,
  work: () => Promise<T>,
  options: { createDir?: boolean | undefined; signal?: AbortSignal | undefined } = {}
): Promise<T> {
  options.signal?.throwIfAborted();
  const key = resolve(path);
  const previous = pathChains.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(resolveLock => { release = resolveLock; });
  const tail = previous.then(() => current);
  pathChains.set(key, tail);
  await previous;
  try {
    return await withCrossProcessFileLock(key, work, options);
  } finally {
    release();
    if (pathChains.get(key) === tail) pathChains.delete(key);
  }
}

// Windows uses the ACL inherited from the user's profile instead of Unix IDs
// and permission bits. Keep the caller's file type and size checks on both.
export function hasOwnerMode(stat: Stats, mode: number, mask = 0o777) {
  return process.platform === 'win32' || (stat.uid === process.getuid?.() && (stat.mode & mask) === mode);
}

export async function openPrivateFile(path: string, flags: number, mode?: number) {
  if (process.platform !== 'win32') return open(path, flags, mode);
  const unsafe = () => new Error('Expected a regular file in the Grunt configuration directory');
  const before = await lstat(path).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  });
  if (before && !before.isFile()) throw unsafe();
  const file = await open(path, flags, mode);
  try {
    const [info, current] = await Promise.all([file.stat(), lstat(path)]);
    if (!current.isFile() || !info.isFile() || info.dev !== current.dev || info.ino !== current.ino) throw unsafe();
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
}

async function writeAtomicUnlocked(
  path: string,
  content: string | Uint8Array,
  options: { mode?: number | undefined; signal?: AbortSignal | undefined } = {}
): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, content, { mode: options.mode ?? 0o600, flag: 'wx' });
    options.signal?.throwIfAborted();
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function writePrivateFileAtomic(
  path: string,
  content: string | Uint8Array,
  options: { mode?: number | undefined; signal?: AbortSignal | undefined } = {}
): Promise<void> {
  const observer = privateFileObserverStorage.getStore();
  await serializePrivateFile(path, async () => {
    const prior = observer ? await readSnapshot(path) : undefined;
    await writeAtomicUnlocked(path, content, options);
    if (observer) {
      const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content);
      observer({ path: resolve(path), prior, writtenHash: hashFileBuffer(buf) });
    }
  }, { createDir: true, signal: options.signal });
}

export async function removePrivateFile(path: string): Promise<void> {
  const observer = privateFileObserverStorage.getStore();
  await serializePrivateFile(path, async () => {
    const prior = observer ? await readSnapshot(path) : undefined;
    await rm(path, { force: true });
    if (observer && prior !== undefined) {
      observer({ path: resolve(path), prior, writtenHash: undefined });
    }
  }, { createDir: false });
}

export type PrivateFileModifyOutcome<T> =
  | { unchanged: true; result: T }
  | { unchanged?: false; next: string | Uint8Array | undefined; result: T };

/**
 * Atomically reads, transforms, and writes or removes a private file under the
 * same cross-process per-file lock used by `writePrivateFileAtomic`.
 */
export async function modifyPrivateFileAtomic<T>(
  path: string,
  modify: (current: Buffer | undefined) => Promise<PrivateFileModifyOutcome<T>> | PrivateFileModifyOutcome<T>,
  options: { createDir?: boolean | undefined; mode?: number | undefined; signal?: AbortSignal | undefined } = {}
): Promise<T> {
  const observer = privateFileObserverStorage.getStore();
  return serializePrivateFile(path, async () => {
    const current = await readSnapshot(path);
    const outcome = await modify(current);
    if (outcome.unchanged) return outcome.result;
    if (outcome.next === undefined) {
      await rm(path, { force: true });
      if (observer && current !== undefined) {
        observer({ path: resolve(path), prior: current, writtenHash: undefined });
      }
      return outcome.result;
    }
    await writeAtomicUnlocked(path, outcome.next, options);
    if (observer) {
      const buf = typeof outcome.next === 'string' ? Buffer.from(outcome.next, 'utf8') : Buffer.from(outcome.next);
      observer({ path: resolve(path), prior: current, writtenHash: hashFileBuffer(buf) });
    }
    return outcome.result;
  }, { createDir: options.createDir ?? true, signal: options.signal });
}

/**
 * Reads the SHA-256 content hash of a private file under the same cross-process
 * lock used by writers and rollback.
 */
export async function readPrivateFileHash(path: string): Promise<string | undefined> {
  return serializePrivateFile(path, async () => hashFileBuffer(await readSnapshot(path)), { createDir: false });
}

/**
 * Compares the current file content hash against `expectedWrittenHash` under
 * the same cross-process per-path lock and restores `prior` (or deletes the
 * file when absent) only while the expected write is still current.
 */
export async function restorePrivateFileIfCurrent(
  path: string,
  expectedWrittenHash: string | undefined,
  prior: Buffer | undefined
): Promise<boolean> {
  return serializePrivateFile(path, async () => {
    const current = await readSnapshot(path);
    if (hashFileBuffer(current) !== expectedWrittenHash) return false;
    if (prior !== undefined) {
      await writeAtomicUnlocked(path, prior, { mode: 0o600 });
      return true;
    }
    await rm(path, { force: true });
    return true;
  }, { createDir: prior !== undefined });
}

/**
 * npm creates files with the caller's umask, so a common 0002 umask leaves a
 * native CLI install group-writable and its private-install checks fail. Clear
 * group and other write bits on everything this user owns under root; symlinks
 * are left alone.
 */
export async function removeGroupWrite(root: string): Promise<void> {
  const stat = await lstat(root);
  if (stat.isSymbolicLink() || stat.uid !== process.getuid?.()) return;
  if (stat.mode & 0o022) await chmod(root, stat.mode & 0o7777 & ~0o022);
  if (stat.isDirectory()) for (const name of await readdir(root)) await removeGroupWrite(join(root, name));
}
