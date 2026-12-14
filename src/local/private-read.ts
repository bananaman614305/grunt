import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import type { Stats } from 'node:fs';
import { lstat, open } from 'node:fs/promises';

// Private-file reads with no lock dependencies, so a standalone bundle such
// as the Pi audit extension can use them.

const isMissing = (error: unknown) => {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
};

export function hashFileBuffer(content: Buffer | undefined): string | undefined {
  return content ? createHash('sha256').update(content).digest('hex') : undefined;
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

/**
 * Reads and parses a small private JSON file without following symlinks or
 * blocking on FIFOs. A missing file reads as undefined; other open failures
 * throw `message`, unless `rawOpenErrors` rethrows every open failure
 * unchanged. Throws `message` when the file is not a private regular file
 * within `maxBytes`. `mode` is the exact permission the file must carry
 * (default 0600); pass `mask: 0o077` with `mode: 0` to accept any owner-only
 * mode. `afterOpen` runs once the file is open and before it is checked or
 * parsed.
 */
export async function readPrivateJson(path: string, options: ReadPrivateJsonOptions = {}): Promise<unknown> {
  return (await readPrivateJsonVersion(path, options))?.value;
}

type ReadPrivateJsonOptions = { maxBytes?: number | undefined; mode?: number | undefined; mask?: number | undefined; message?: string | undefined; rawOpenErrors?: boolean | undefined; afterOpen?: (() => Promise<void>) | undefined };

/**
 * `readPrivateJson` that also returns the SHA-256 hash of the exact bytes it
 * parsed, for a later compare-and-swap against that version.
 */
export async function readPrivateJsonVersion(path: string, options: ReadPrivateJsonOptions = {}): Promise<{ value: unknown; hash: string } | undefined> {
  const message = options.message ?? 'Unsafe private file';
  let file;
  try {
    file = await openPrivateFile(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (options.rawOpenErrors) throw error;
    if (isMissing(error)) return undefined;
    throw new Error(message, { cause: error });
  }
  try {
    await options.afterOpen?.();
    const stat = await file.stat();
    if (!stat.isFile() || !hasOwnerMode(stat, options.mode ?? 0o600, options.mask) || stat.size > (options.maxBytes ?? 1024 * 1024)) {
      throw new Error(message);
    }
    const content = await file.readFile();
    return { value: JSON.parse(content.toString('utf8')) as unknown, hash: hashFileBuffer(content)! };
  } finally {
    await file.close();
  }
}
