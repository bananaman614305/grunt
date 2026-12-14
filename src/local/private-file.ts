import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, open, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export interface PrivateFileMutation {
  path: string;
  prior: Buffer | undefined;
  writtenHash: string | undefined;
}

export type PrivateFileMutationObserver = (change: PrivateFileMutation) => void;
const privateFileObserverStorage = new AsyncLocalStorage<PrivateFileMutationObserver>();
const pathChains = new Map<string, Promise<void>>();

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

export async function serializePrivateFile<T>(path: string, work: () => Promise<T>): Promise<T> {
  const key = resolve(path);
  const previous = pathChains.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(resolveLock => { release = resolveLock; });
  const tail = previous.then(() => current);
  pathChains.set(key, tail);
  await previous;
  try {
    return await work();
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

export async function writePrivateFileAtomic(
  path: string,
  content: string | Uint8Array,
  options: { mode?: number | undefined; signal?: AbortSignal | undefined } = {}
): Promise<void> {
  const observer = privateFileObserverStorage.getStore();
  await serializePrivateFile(path, async () => {
    const prior = observer ? await readSnapshot(path) : undefined;
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, content, { mode: options.mode ?? 0o600, flag: 'wx' });
      options.signal?.throwIfAborted();
      await rename(temporary, path);
      if (observer) {
        const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content);
        observer({ path: resolve(path), prior, writtenHash: hashFileBuffer(buf) });
      }
    } finally {
      await rm(temporary, { force: true });
    }
  });
}

export async function removePrivateFile(path: string): Promise<void> {
  const observer = privateFileObserverStorage.getStore();
  await serializePrivateFile(path, async () => {
    const prior = observer ? await readSnapshot(path) : undefined;
    await rm(path, { force: true });
    if (observer && prior !== undefined) {
      observer({ path: resolve(path), prior, writtenHash: undefined });
    }
  });
}

/**
 * Compares the current file content hash against `expectedWrittenHash` under
 * the same per-path serialization lock and restores `prior` (or deletes the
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
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const temporary = `${path}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, prior, { mode: 0o600, flag: 'wx' });
        await rename(temporary, path);
      } finally {
        await rm(temporary, { force: true });
      }
      return true;
    }
    await rm(path, { force: true });
    return true;
  });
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
