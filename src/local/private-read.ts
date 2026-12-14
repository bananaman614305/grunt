import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { link, lstat, mkdir, open, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

// Private-file reads and unlocked atomic writes with no SQLite lock dependencies,
// so standalone bundles such as Pi extensions can use them without @libsql/client.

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
  if (before && !before.isFile()) {
    throw before.isDirectory() ? Object.assign(unsafe(), { code: 'EISDIR' }) : unsafe();
  }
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

export interface ReadPrivateFileOptions {
  maxBytes?: number | undefined;
  mode?: number | undefined;
  mask?: number | undefined;
  message?: string | undefined;
  /** Thrown instead of `message` when the file passed its checks but changed or grew past `maxBytes` while being read. */
  changedMessage?: string | undefined;
  rawOpenErrors?: boolean | undefined;
  requireSingleLink?: boolean | undefined;
  verifyUnchanged?: boolean | undefined;
  afterOpen?: (() => Promise<void>) | undefined;
}

export async function readPrivateFile(path: string, options: ReadPrivateFileOptions = {}): Promise<Buffer | undefined> {
  const message = options.message ?? 'Unsafe private file';
  const changedMessage = options.changedMessage ?? message;
  const maxBytes = options.maxBytes ?? 1024 * 1024;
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
    if (!stat.isFile()) {
      throw stat.isDirectory() ? Object.assign(new Error(message), { code: 'EISDIR' }) : new Error(message);
    }
    if (
      (options.requireSingleLink && stat.nlink !== 1)
      || !hasOwnerMode(stat, options.mode ?? 0o600, options.mask)
      || stat.size > maxBytes
    ) {
      throw new Error(message);
    }
    let content: Buffer;
    if (Number.isFinite(maxBytes)) {
      const chunks: Buffer[] = [];
      let total = 0;
      const limit = maxBytes + 1;
      while (total < limit) {
        const chunkSize = Math.min(65536, limit - total, Math.max(stat.size + 1 - total, 4096));
        const buf = Buffer.allocUnsafe(Math.max(1, chunkSize));
        const { bytesRead } = await file.read(buf, 0, buf.length, total);
        if (bytesRead === 0) break;
        total += bytesRead;
        if (total > maxBytes) throw new Error(changedMessage);
        chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
      }
      content = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
    } else {
      content = await file.readFile();
    }
    if (options.verifyUnchanged) {
      let after: Stats;
      let current: Stats;
      try {
        [after, current] = await Promise.all([file.stat(), lstat(path)]);
      } catch (error) {
        throw new Error(changedMessage, { cause: error });
      }
      if (
        content.byteLength !== stat.size
        || !current.isFile()
        || current.isSymbolicLink()
        || (options.requireSingleLink && (after.nlink !== 1 || current.nlink !== 1))
        || after.dev !== stat.dev || after.ino !== stat.ino
        || current.dev !== stat.dev || current.ino !== stat.ino
        || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs
        || current.size !== stat.size || current.mtimeMs !== stat.mtimeMs || current.ctimeMs !== stat.ctimeMs
      ) {
        throw new Error(changedMessage);
      }
    }
    return content;
  } finally {
    await file.close();
  }
}

export interface ReadPrivateJsonOptions<T = unknown> extends ReadPrivateFileOptions {
  parse?: ((text: string) => T) | undefined;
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
export async function readPrivateJson<T = unknown>(path: string, options: ReadPrivateJsonOptions<T> = {}): Promise<T | undefined> {
  return (await readPrivateJsonVersion(path, options))?.value;
}

export async function readPrivateJsonVersion<T = unknown>(
  path: string,
  options: ReadPrivateJsonOptions<T> = {}
): Promise<{ value: T; hash: string } | undefined> {
  const content = await readPrivateFile(path, options);
  if (!content) return undefined;
  const parse = options.parse ?? ((text: string) => JSON.parse(text) as T);
  return { value: parse(content.toString('utf8')), hash: hashFileBuffer(content)! };
}

/**
 * Synchronous `readPrivateJson` for callers that cannot await. A missing file
 * reads as undefined; any other unsafe or unreadable file throws `message`.
 */
export function readPrivateJsonSync<T = unknown>(
  path: string,
  options: {
    maxBytes?: number | undefined;
    mode?: number | undefined;
    mask?: number | undefined;
    message?: string | undefined;
    requirePrivateParent?: boolean | undefined;
    parse?: ((text: string) => T) | undefined;
  } = {}
): T | undefined {
  const message = options.message ?? 'Unsafe private file';
  const maxBytes = options.maxBytes ?? 1024 * 1024;
  if (options.requirePrivateParent) {
    let parent: Stats;
    try {
      parent = lstatSync(dirname(path));
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw new Error(message, { cause: error });
    }
    if (!parent.isDirectory() || parent.isSymbolicLink() || !hasOwnerMode(parent, 0o700)) {
      throw new Error(message);
    }
  }
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw new Error(message, { cause: error });
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || !hasOwnerMode(stat, options.mode ?? 0o600, options.mask) || stat.size > maxBytes) {
      throw new Error(message);
    }
    // Windows has no O_NOFOLLOW; confirm the opened file is still the path's file.
    const current = lstatSync(path);
    if (!current.isFile() || current.isSymbolicLink() || current.dev !== stat.dev || current.ino !== stat.ino) {
      throw new Error(message);
    }
    let content: Buffer;
    if (Number.isFinite(maxBytes)) {
      const chunks: Buffer[] = [];
      let total = 0;
      const limit = maxBytes + 1;
      while (total < limit) {
        const chunkSize = Math.min(65536, limit - total, Math.max(stat.size + 1 - total, 4096));
        const buf = Buffer.allocUnsafe(Math.max(1, chunkSize));
        const bytesRead = readSync(fd, buf, 0, buf.length, total);
        if (bytesRead === 0) break;
        total += bytesRead;
        if (total > maxBytes) throw new Error(message);
        chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
      }
      content = chunks.length === 0 ? Buffer.alloc(0) : chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
    } else {
      content = readFileSync(fd);
    }
    const parse = options.parse ?? ((raw: string) => JSON.parse(raw) as T);
    return parse(content.toString('utf8'));
  } finally {
    closeSync(fd);
  }
}

export async function syncDirectory(path: string): Promise<void> {
  // Windows cannot open a directory for fsync through Node's file API.
  if (process.platform === 'win32') return;
  const directory = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await directory.sync(); } finally { await directory.close(); }
}

/**
 * Writes `content` to a sibling temporary file and renames it over `path`.
 * Does not take the cross-process lock; callers either hold their own lock or
 * own the file exclusively.
 */
export async function writeAtomicPrivateFileUnlocked(
  path: string,
  content: string | Uint8Array,
  options: {
    mode?: number | undefined;
    signal?: AbortSignal | undefined;
    createDirectory?: boolean | undefined;
    /** Runs after the temporary file is staged; returning false discards it without renaming. */
    beforeRename?: (() => Promise<boolean> | boolean) | undefined;
    /**
     * Runs synchronously right after the rename publishes the file, with the
     * published file's identity (a rename or link keeps the inode).
     */
    onRenamed?: ((published: { dev: number; ino: number }) => void) | undefined;
    /** Flush the temporary file's data to disk before the rename. */
    flush?: boolean | undefined;
    /** Flush the parent directory after the rename so the new name survives a crash. */
    syncDirectory?: boolean | undefined;
    /** Create `path` only if it does not exist yet; an existing file fails with EEXIST and is left alone. */
    exclusive?: boolean | undefined;
  } = {}
): Promise<boolean> {
  if (options.createDirectory !== false) await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, content, { mode: options.mode ?? 0o600, flag: 'wx', flush: options.flush === true });
    const identity = options.onRenamed ? await lstat(temporary) : undefined;
    options.signal?.throwIfAborted();
    if (options.beforeRename && !await options.beforeRename()) return false;
    // A hard link publishes the complete file atomically but, unlike rename,
    // never replaces an existing one.
    if (options.exclusive) await link(temporary, path);
    else await rename(temporary, path);
    if (identity) options.onRenamed?.({ dev: identity.dev, ino: identity.ino });
    if (options.syncDirectory) await syncDirectory(dirname(path));
    return true;
  } finally {
    await rm(temporary, { force: true });
  }
}
