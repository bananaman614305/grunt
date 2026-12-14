import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { chmod, link, lstat, mkdir, open, readdir, readFile, realpath, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

export interface PrivateFileMutation {
  path: string;
  prior: Buffer | undefined;
  writtenHash: string | undefined;
}

export type PrivateFileMutationObserver = (change: PrivateFileMutation) => void;
const privateFileObserverStorage = new AsyncLocalStorage<PrivateFileMutationObserver>();
const lockChains = new Map<string, Promise<void>>();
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

const isMissing = (error: unknown) => {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
};

export async function readPrivateFileSnapshotUnlocked(path: string): Promise<Buffer | undefined> {
  try { return await readFile(path); }
  catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

export async function hashPrivateFiles(paths: readonly string[]): Promise<string | undefined> {
  const hashes = await Promise.all(paths.map(async filePath => hashFileBuffer(await readPrivateFileSnapshotUnlocked(filePath))));
  if (hashes.every(hash => hash === undefined)) return undefined;
  return createHash('sha256').update(hashes.map(hash => hash ?? '').join(':')).digest('hex');
}

export function isSqliteBusy(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = 'code' in error ? String((error as { code?: unknown }).code ?? '') : '';
  const message = 'message' in error ? String((error as { message?: unknown }).message ?? '') : '';
  return code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED' || /database is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(message);
}

export async function ensurePrivateSqliteFile(
  path: string,
  options: {
    message?: string | undefined;
    maxBytes?: number | undefined;
    requireSingleLink?: boolean | undefined;
    checkSidecars?: boolean | undefined;
  } = {}
): Promise<void> {
  const message = options.message ?? 'Unsafe private SQLite file';
  try {
    const created = await openPrivateFile(
      path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600
    );
    await created.close();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw new Error(message, { cause: error });
  }
  let file;
  try {
    file = await openPrivateFile(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    throw new Error(message, { cause: error });
  }
  try {
    const stat = await file.stat();
    if (
      !stat.isFile()
      || !hasOwnerMode(stat, 0o600)
      || (options.requireSingleLink && stat.nlink !== 1)
      || (options.maxBytes !== undefined && stat.size > options.maxBytes)
    ) {
      throw new Error(message);
    }
  } finally {
    await file.close();
  }
  if (options.checkSidecars !== false) {
    for (const suffix of ['-wal', '-shm']) {
      let sidecar;
      try {
        sidecar = await lstat(path + suffix);
      } catch (error) {
        if (isMissing(error)) continue;
        throw new Error(message, { cause: error });
      }
      if (!sidecar.isFile() || sidecar.isSymbolicLink() || !hasOwnerMode(sidecar, 0o600)) {
        throw new Error(message);
      }
    }
  }
}

/**
 * Resolves a caller-environment-independent lock directory on the local host so
 * a daemon and CLI running with different `XDG_RUNTIME_DIR`, `HOME`, or `TMPDIR`
 * values always select the exact same lock for a canonical file path.
 */
async function ensureLockDirectory(): Promise<string> {
  const candidates: string[] = [];
  try {
    const osHome = userInfo().homedir;
    if (osHome) {
      candidates.push(process.platform === 'win32'
        ? join(osHome, 'AppData', 'Local', 'usegrunt-private-file-locks')
        : join(osHome, '.cache', 'usegrunt-private-file-locks'));
    }
  } catch { /* Fall through to host-fixed fallback. */ }
  if (process.platform !== 'win32') {
    candidates.push(join('/tmp', `usegrunt-private-file-locks-${process.getuid?.() ?? 'user'}`));
  }
  candidates.push(join(tmpdir(), `usegrunt-private-file-locks-${process.getuid?.() ?? 'user'}`));
  for (const dir of candidates) {
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const info = await lstat(dir);
      if (info.isDirectory() && !info.isSymbolicLink() && hasOwnerMode(info, 0o700)) {
        return await realpath(dir).catch(() => dir);
      }
    } catch { /* next candidate */ }
  }
  throw new Error('Could not prepare private file lock directory');
}

async function canonicalizeLockTarget(targetPath: string): Promise<string> {
  const abs = resolve(targetPath);
  const parts: string[] = [];
  let current = abs;
  while (true) {
    try {
      const real = await realpath(current);
      return parts.length ? join(real, ...parts.reverse()) : real;
    } catch {
      const parent = dirname(current);
      if (parent === current) return abs;
      parts.push(basename(current));
      current = parent;
    }
  }
}

async function lockPathForTarget(targetPath: string, lockRoot: string): Promise<string> {
  const canonicalTarget = await canonicalizeLockTarget(targetPath);
  const stripe = createHash('sha256').update(canonicalTarget).digest('hex').slice(0, 2);
  return join(lockRoot, `${stripe}.lock.db`);
}

export interface SqliteLockOptions {
  signal?: AbortSignal | undefined;
  timeoutMs?: number | undefined;
  /** Error message when the wait passes `timeoutMs`. */
  timeoutMessage?: string | undefined;
  /** Error message when the lock database is not a private regular file. */
  unsafeMessage?: string | undefined;
  /**
   * Fail at once with the SQLite busy error (see `isSqliteBusy`) instead of
   * waiting when another holder, in this process or another, has the lock.
   */
  nonBlocking?: boolean | undefined;
}

async function acquireSqliteLock<T>(
  lockPath: string,
  work: () => Promise<T>,
  options: SqliteLockOptions = {}
): Promise<T> {
  options.signal?.throwIfAborted();
  await ensurePrivateSqliteFile(lockPath, { message: options.unsafeMessage ?? 'Unsafe private file lock' });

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
        if (!isSqliteBusy(error) || options.nonBlocking) throw error;
        if (Date.now() >= deadline) {
          throw new Error(options.timeoutMessage ?? 'Timed out waiting for private file lock');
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

async function waitForChain(previous: Promise<void>, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  if (!signal) {
    await previous;
    return;
  }
  return new Promise<void>((resolveWait, rejectWait) => {
    const onAbort = () => rejectWait(signal.reason ?? new Error('Aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    previous.then(
      () => { signal.removeEventListener('abort', onAbort); resolveWait(); },
      () => { signal.removeEventListener('abort', onAbort); resolveWait(); }
    );
  });
}

async function serializeLockKey<T>(
  lockPath: string,
  work: () => Promise<T>,
  options: SqliteLockOptions = {}
): Promise<T> {
  options.signal?.throwIfAborted();
  const previous = lockChains.get(lockPath) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(resolveLock => { release = resolveLock; });
  const tail = previous.then(() => current);
  lockChains.set(lockPath, tail);
  let acquired = false;
  try {
    await waitForChain(previous, options.signal);
    acquired = true;
    options.signal?.throwIfAborted();
    return await work();
  } finally {
    if (acquired) {
      release();
      if (lockChains.get(lockPath) === tail) lockChains.delete(lockPath);
    } else {
      void previous.finally(() => {
        release();
        if (lockChains.get(lockPath) === tail) lockChains.delete(lockPath);
      });
    }
  }
}

/**
 * Holds an OS-released cross-process lock on the SQLite database at `lockPath`
 * (a write transaction that the OS drops on exit or SIGKILL), serialized first
 * within this process. Callers own the location and privacy of `lockPath`'s
 * directory.
 */
export async function withSqliteLockFile<T>(
  lockPath: string,
  work: () => Promise<T>,
  options: SqliteLockOptions = {}
): Promise<T> {
  // Canonicalize only the directory so a symlinked lock database is opened (and
  // rejected) as itself rather than through its target.
  const queueKey = join(await canonicalizeLockTarget(dirname(resolve(lockPath))), basename(lockPath));
  if (options.nonBlocking && lockChains.has(queueKey)) {
    throw Object.assign(new Error('SQLITE_BUSY: lock is held in this process'), { code: 'SQLITE_BUSY' });
  }
  return serializeLockKey(queueKey, () => acquireSqliteLock(lockPath, work, options), options);
}

/**
 * Acquires the cross-process locks for one or more private file paths in a
 * canonical sorted, deduplicated order so multi-file critical sections never
 * self-deadlock or invert lock order.
 */
export async function withLockedPrivateFiles<T>(
  paths: readonly string[],
  work: () => Promise<T>,
  options: { createDir?: boolean | undefined; signal?: AbortSignal | undefined; timeoutMs?: number | undefined } = {}
): Promise<T> {
  options.signal?.throwIfAborted();
  if (paths.length === 0) return work();
  if (options.createDir) {
    for (const filePath of paths) {
      await mkdir(dirname(resolve(filePath)), { recursive: true, mode: 0o700 });
    }
  }
  const lockRoot = await ensureLockDirectory();
  const lockPaths = [...new Set(await Promise.all(paths.map(filePath => lockPathForTarget(filePath, lockRoot))))].sort();
  const runAt = (index: number): Promise<T> => {
    if (index >= lockPaths.length) return work();
    const lockPath = lockPaths[index]!;
    return serializeLockKey(lockPath, () => acquireSqliteLock(lockPath, () => runAt(index + 1), options), options);
  };
  return runAt(0);
}

export async function serializePrivateFile<T>(
  path: string,
  work: () => Promise<T>,
  options: { createDir?: boolean | undefined; signal?: AbortSignal | undefined } = {}
): Promise<T> {
  return withLockedPrivateFiles([path], work, options);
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

const sameCanonicalPath = (actual: string, expected: string): boolean =>
  process.platform === 'win32' ? actual.toLowerCase() === expected.toLowerCase() : actual === expected;

/**
 * Creates `directory` (mode 0700) when asked and fails with `message` unless it
 * is a real directory, not a symlink, owned by this user with mode 0700. Pass
 * `mode: 0` with `mask: 0o077` to accept any owner-only mode.
 */
export async function ensurePrivateDirectory(
  directory: string,
  options: {
    create?: boolean | undefined;
    message?: string | undefined;
    mode?: number | undefined;
    mask?: number | undefined;
    canonical?: boolean | undefined;
  } = {}
): Promise<void> {
  const message = options.message ?? 'Unsafe private directory';
  const configured = resolve(directory);
  if (options.canonical) {
    const parsedRoot = isAbsolute(directory) ? parse(directory).root : undefined;
    let cursor = parsedRoot ?? process.cwd();
    const cursorHeadStat = await lstat(cursor).catch(error => { throw new Error(message, { cause: error }); });
    if (!cursorHeadStat.isDirectory() || cursorHeadStat.isSymbolicLink()) {
      throw new Error(message);
    }
    const actualStart = await realpath(cursor).catch(error => { throw new Error(message, { cause: error }); });
    if (!sameCanonicalPath(actualStart, cursor)) {
      throw new Error(message);
    }
    const remainder = parsedRoot !== undefined ? directory.slice(parsedRoot.length) : directory;
    const separator = process.platform === 'win32' ? /[\\/]+/ : /\/+/;
    const segments = remainder.split(separator).filter(part => part.length > 0 && part !== '.');
    const missing: string[] = [];
    for (const part of segments) {
      if (part === '..') {
        if (missing.length > 0) throw new Error(message);
        cursor = dirname(cursor);
        continue;
      }
      if (missing.length > 0) {
        missing.push(part);
        continue;
      }
      const next = join(cursor, part);
      let nextStat: Stats;
      try {
        nextStat = await lstat(next);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          if (!options.create) throw error;
          missing.push(part);
          continue;
        }
        throw new Error(message, { cause: error });
      }
      if (!nextStat.isDirectory() || nextStat.isSymbolicLink()) {
        throw new Error(message);
      }
      cursor = next;
    }
    const actualAncestor = await realpath(cursor).catch(error => { throw new Error(message, { cause: error }); });
    if (!sameCanonicalPath(actualAncestor, cursor)) {
      throw new Error(message);
    }
    let step = cursor;
    for (const segment of missing) {
      step = join(step, segment);
      try {
        await mkdir(step, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      const stepStat = await lstat(step);
      if (!stepStat.isDirectory() || stepStat.isSymbolicLink()) {
        throw new Error(message);
      }
    }
  } else if (options.create) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
  }
  const target = options.canonical ? configured : directory;
  const stat = await lstat(target);
  if (!stat.isDirectory() || stat.isSymbolicLink() || !hasOwnerMode(stat, options.mode ?? 0o700, options.mask)) {
    throw new Error(message);
  }
  if (options.canonical) {
    const actual = await realpath(configured).catch(error => { throw new Error(message, { cause: error }); });
    if (!sameCanonicalPath(actual, configured)) {
      throw new Error(message);
    }
  }
}

export interface ReadPrivateFileOptions {
  maxBytes?: number | undefined;
  mode?: number | undefined;
  mask?: number | undefined;
  message?: string | undefined;
  rawOpenErrors?: boolean | undefined;
  requireSingleLink?: boolean | undefined;
  verifyUnchanged?: boolean | undefined;
  afterOpen?: (() => Promise<void>) | undefined;
}

export async function readPrivateFile(path: string, options: ReadPrivateFileOptions = {}): Promise<Buffer | undefined> {
  const message = options.message ?? 'Unsafe private file';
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
        if (total > maxBytes) throw new Error(message);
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
        throw new Error(message, { cause: error });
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
        throw new Error(message);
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
    const text = readFileSync(fd, 'utf8');
    if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new Error(message);
    const parse = options.parse ?? ((raw: string) => JSON.parse(raw) as T);
    return parse(text);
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

export async function writePrivateFileAtomic(
  path: string,
  content: string | Uint8Array,
  options: { mode?: number | undefined; signal?: AbortSignal | undefined } = {}
): Promise<void> {
  const observer = privateFileObserverStorage.getStore();
  await serializePrivateFile(path, async () => {
    const prior = observer ? await readPrivateFileSnapshotUnlocked(path) : undefined;
    await writeAtomicPrivateFileUnlocked(path, content, options);
    if (observer) {
      const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content);
      observer({ path: resolve(path), prior, writtenHash: hashFileBuffer(buf) });
    }
  }, { createDir: true, signal: options.signal });
}

/**
 * Removes a private file under its cross-process lock. An active signup
 * attempt records the removal for rollback unless `trackAttempt` is false;
 * pass false for an intentional revocation that rollback must not undo.
 */
export async function removePrivateFile(path: string, options: { trackAttempt?: boolean | undefined } = {}): Promise<void> {
  const observer = options.trackAttempt === false ? undefined : privateFileObserverStorage.getStore();
  await serializePrivateFile(path, async () => {
    const prior = observer ? await readPrivateFileSnapshotUnlocked(path) : undefined;
    await rm(path, { force: true });
    if (observer && prior !== undefined) {
      observer({ path: resolve(path), prior, writtenHash: undefined });
    }
  }, { createDir: false });
}

async function removeEntryNoFollow(target: string): Promise<void> {
  let stat: Stats;
  try {
    stat = await lstat(target);
  } catch (error) {
    if (isMissing(error)) return;
    throw error;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    await unlink(target).catch(error => {
      if (!isMissing(error)) throw error;
    });
    return;
  }
  for (const entry of await readdir(target)) {
    await removeEntryNoFollow(join(target, entry));
  }
  await rmdir(target).catch(error => {
    if (!isMissing(error)) throw error;
  });
}

export async function removePrivateDirectoryUnlocked(path: string): Promise<void> {
  let parentStat: Stats;
  try {
    parentStat = await lstat(dirname(resolve(path)));
  } catch (error) {
    if (isMissing(error)) return;
    throw error;
  }
  if (!parentStat.isDirectory() || parentStat.isSymbolicLink()) {
    throw new Error('Unsafe private directory');
  }
  await removeEntryNoFollow(path);
}

export type PrivateFileModifyOutcome<T> =
  | { unchanged: true; result: T; afterCommit?: (() => Promise<void> | void) | undefined }
  | { unchanged?: false; next: string | Uint8Array | undefined; result: T; afterCommit?: (() => Promise<void> | void) | undefined };

export async function modifyPrivateFileAtomic<T>(
  path: string,
  modify: (current: Buffer | undefined) => Promise<PrivateFileModifyOutcome<T>> | PrivateFileModifyOutcome<T>,
  options: { createDir?: boolean | undefined; mode?: number | undefined; signal?: AbortSignal | undefined } = {}
): Promise<T> {
  const observer = privateFileObserverStorage.getStore();
  return serializePrivateFile(path, async () => {
    const current = await readPrivateFileSnapshotUnlocked(path);
    const outcome = await modify(current);
    if (outcome.unchanged) {
      await outcome.afterCommit?.();
      return outcome.result;
    }
    if (outcome.next === undefined) {
      await rm(path, { force: true });
      if (observer && current !== undefined) {
        observer({ path: resolve(path), prior: current, writtenHash: undefined });
      }
      await outcome.afterCommit?.();
      return outcome.result;
    }
    await writeAtomicPrivateFileUnlocked(path, outcome.next, options);
    if (observer) {
      const buf = typeof outcome.next === 'string' ? Buffer.from(outcome.next, 'utf8') : Buffer.from(outcome.next);
      observer({ path: resolve(path), prior: current, writtenHash: hashFileBuffer(buf) });
    }
    await outcome.afterCommit?.();
    return outcome.result;
  }, { createDir: options.createDir ?? true, signal: options.signal });
}

export async function readPrivateFileHash(path: string): Promise<string | undefined> {
  return serializePrivateFile(path, async () => hashFileBuffer(await readPrivateFileSnapshotUnlocked(path)), { createDir: false });
}

/**
 * Compare-and-swap publish: replaces `path` with `content` only while its
 * current contents still hash to `expectedHash` (undefined means absent).
 * The replacement is staged first and the live file is rechecked right before
 * the rename, under the shared per-file lock. Returns the prior contents when
 * published, or false when the file changed.
 */
export async function publishPrivateFileIfCurrent(
  path: string,
  expectedHash: string | undefined,
  content: Buffer
): Promise<{ prior: Buffer | undefined } | false> {
  return serializePrivateFile(path, async () => {
    let prior: Buffer | undefined;
    const published = await writeAtomicPrivateFileUnlocked(path, content, {
      mode: 0o600,
      beforeRename: async () => {
        prior = await readPrivateFileSnapshotUnlocked(path);
        return hashFileBuffer(prior) === expectedHash;
      }
    });
    return published ? { prior } : false;
  }, { createDir: true });
}

/**
 * Removes `path` only while it is still a regular file whose contents hash to
 * `expectedHash`, rechecked under the shared per-file lock. The check opens the
 * file without following symlinks or blocking on a FIFO. Not tracked by a
 * signup attempt, so rollback never restores it. Returns false when the file
 * changed or is not a regular file.
 */
export async function removePrivateFileIfCurrent(path: string, expectedHash: string): Promise<boolean> {
  return serializePrivateFile(path, async () => {
    let file;
    try { file = await openPrivateFile(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch { return false; }
    try {
      if (!(await file.stat()).isFile() || hashFileBuffer(await file.readFile()) !== expectedHash) return false;
    } finally { await file.close(); }
    await rm(path, { force: true });
    return true;
  }, { createDir: false });
}

/**
 * Restores `prior` (or removes the file when it was absent) only while the
 * current contents still hash to `expectedWrittenHash`. The restored contents
 * are staged first and the file is rechecked right before the rename.
 */
export async function restorePrivateFileIfCurrent(
  path: string,
  expectedWrittenHash: string | undefined,
  prior: Buffer | undefined
): Promise<boolean> {
  return serializePrivateFile(path, async () => {
    const stillCurrent = async () => hashFileBuffer(await readPrivateFileSnapshotUnlocked(path)) === expectedWrittenHash;
    if (prior !== undefined) {
      return writeAtomicPrivateFileUnlocked(path, prior, { mode: 0o600, beforeRename: stillCurrent });
    }
    if (!await stillCurrent()) return false;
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
