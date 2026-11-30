import { randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, open, readdir, rename, rm, writeFile } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { dirname, join } from 'node:path';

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

export async function ensurePrivateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
}

export async function writePrivateFileAtomic(
  path: string,
  content: string | Uint8Array,
  options: { mode?: number | undefined; signal?: AbortSignal | undefined } = {}
): Promise<void> {
  const dir = dirname(path);
  await ensurePrivateDir(dir);
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, content, { mode: options.mode ?? 0o600, flag: 'wx' });
    options.signal?.throwIfAborted();
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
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
