import { appendFileSync } from 'node:fs';
import type * as NodeFs from 'node:fs';
import { chmod, link, mkdir, mkdtemp, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  defaultLockDirectoryCandidates,
  ensureLockDirectory,
  ensurePrivateDirectory,
  ensurePrivateSqliteFile,
  readPrivateFile,
  readPrivateJson,
  removeGroupWrite,
  serializePrivateFile,
  writePrivateFileAtomic
} from './private-file.js';
import setupVitestLockDir from '../test-lock-setup.js';
import {
  readPrivateJsonSync,
  syncDirectory,
  writeAtomicPrivateFileUnlocked
} from './private-read.js';

const fsHooks = vi.hoisted(() => ({
  onLstatSync: undefined as ((target: string) => void) | undefined,
  bytesReadTotal: 0
}));
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof NodeFs>();
  const lstatSyncWithHook = ((...args: Parameters<typeof actual.lstatSync>) => {
    fsHooks.onLstatSync?.(String(args[0]));
    return actual.lstatSync(...args);
  }) as typeof actual.lstatSync;
  const readSyncWithHook = ((...args: Parameters<typeof actual.readSync>) => {
    const count = actual.readSync(...args);
    fsHooks.bytesReadTotal += count;
    return count;
  }) as typeof actual.readSync;
  return {
    ...actual,
    lstatSync: lstatSyncWithHook,
    readSync: readSyncWithHook,
    default: { ...actual, lstatSync: lstatSyncWithHook, readSync: readSyncWithHook }
  };
});

let root: string | undefined;
afterEach(async () => {
  fsHooks.onLstatSync = undefined;
  fsHooks.bytesReadTotal = 0;
  if (root) await rm(root, { recursive: true, force: true });
});

it('clears group and other write bits through the tree and leaves symlinks alone', async () => {
  root = await mkdtemp(join(tmpdir(), 'private-tree-'));
  await mkdir(join(root, 'pkg', 'dist'), { recursive: true });
  await writeFile(join(root, 'pkg', 'dist', 'cli.mjs'), '');
  await writeFile(join(root, 'pkg', 'data.json'), '');
  await symlink(join(root, 'pkg', 'data.json'), join(root, 'pkg', 'link'));
  // Set modes explicitly: mkdir/writeFile modes are reduced by the test's umask.
  for (const path of [join(root, 'pkg'), join(root, 'pkg', 'dist')]) await chmod(path, 0o775);
  await chmod(join(root, 'pkg', 'dist', 'cli.mjs'), 0o775); await chmod(join(root, 'pkg', 'data.json'), 0o666);
  await removeGroupWrite(join(root, 'pkg'));
  expect((await stat(join(root, 'pkg'))).mode & 0o777).toBe(0o755);
  expect((await stat(join(root, 'pkg', 'dist'))).mode & 0o777).toBe(0o755);
  expect((await stat(join(root, 'pkg', 'dist', 'cli.mjs'))).mode & 0o777).toBe(0o755);
  expect((await stat(join(root, 'pkg', 'data.json'))).mode & 0o777).toBe(0o644);
});

it('enforces canonical private directories, private SQLite sidecars, single-link JSON reads, and private parents', async () => {
  root = await mkdtemp(join(tmpdir(), 'private-primitives-'));
  const realDir = join(root, 'real');
  await ensurePrivateDirectory(realDir, { create: true });
  await ensurePrivateDirectory(relative(process.cwd(), realDir), { create: true, canonical: true });
  await syncDirectory(realDir);

  const aliasParent = join(root, 'alias');
  await symlink(realDir, aliasParent);
  await expect(ensurePrivateDirectory(join(aliasParent, 'child'), { create: true, canonical: true, message: 'non-canonical' }))
    .rejects.toThrow('non-canonical');
  await expect(ensurePrivateDirectory(`${aliasParent}/../escaped`, { create: true, canonical: true, message: 'non-canonical' }))
    .rejects.toThrow('non-canonical');
  await expect(ensurePrivateDirectory(`${aliasParent}/../real`, { canonical: true, message: 'non-canonical' }))
    .rejects.toThrow('non-canonical');
  expect(await readdir(realDir)).toEqual([]);
  await expect(stat(join(root, 'escaped'))).rejects.toMatchObject({ code: 'ENOENT' });

  const dbPath = join(realDir, 'state.db');
  await ensurePrivateSqliteFile(dbPath, { maxBytes: 1024, requireSingleLink: true });
  expect((await stat(dbPath)).mode & 0o777).toBe(0o600);
  await symlink(dbPath, `${dbPath}-wal`);
  await expect(ensurePrivateSqliteFile(dbPath, { message: 'bad-wal' })).rejects.toThrow('bad-wal');
  await rm(`${dbPath}-wal`);

  const jsonPath = join(realDir, 'record.json');
  await writeFile(jsonPath, '{"ok":1}', { mode: 0o600 });
  expect((await readPrivateFile(jsonPath, { requireSingleLink: true, verifyUnchanged: true }))?.toString('utf8')).toBe('{"ok":1}');
  expect(await readPrivateJson(jsonPath, { parse: text => JSON.parse(text).ok as number })).toBe(1);
  expect(readPrivateJsonSync(jsonPath, { requirePrivateParent: true })).toEqual({ ok: 1 });

  const hardLink = join(realDir, 'record-link.json');
  await link(jsonPath, hardLink);
  await expect(readPrivateJson(jsonPath, { requireSingleLink: true, message: 'linked' })).rejects.toThrow('linked');
  await rm(hardLink);

  if (process.platform !== 'win32') {
    const slashParent = join(root, 'slash-parent');
    await mkdir(slashParent, { mode: 0o700 });
    await ensurePrivateDirectory(join(slashParent, 'dir\\name'), { create: true, canonical: true });
    expect(await readdir(slashParent)).toEqual(['dir\\name']);

    await chmod(realDir, 0o755);
    expect(() => readPrivateJsonSync(jsonPath, { requirePrivateParent: true, message: 'shared-parent' })).toThrow('shared-parent');
  }
});

it('caps synchronous private JSON reads at maxBytes + 1 when a file grows after fstatSync', async () => {
  root = await mkdtemp(join(tmpdir(), 'private-sync-bound-'));
  const filePath = join(root, 'growing.json');
  await writeAtomicPrivateFileUnlocked(filePath, '{"ok":1}', { mode: 0o600, syncDirectory: true });

  const maxBytes = 32;
  let grew = false;
  fsHooks.bytesReadTotal = 0;
  fsHooks.onLstatSync = target => {
    if (!grew && target === filePath) {
      grew = true;
      appendFileSync(filePath, ' '.repeat(256 * 1024));
    }
  };
  expect(() => readPrivateJsonSync(filePath, { maxBytes, message: 'overgrown-private-json' }))
    .toThrow('overgrown-private-json');
  expect(grew).toBe(true);
  expect(fsHooks.bytesReadTotal).toBe(maxBytes + 1);
});

it('falls back past existing 0700 lock directories that fail writability probes', async () => {
  root = await mkdtemp(join(resolve(tmpdir()), 'private-lock-fallback-'));
  const primary = join(root, 'primary');
  const secondary = join(root, 'secondary');
  await mkdir(primary, { mode: 0o700 });
  await mkdir(secondary, { mode: 0o700 });
  if (process.platform !== 'win32') {
    await chmod(primary, 0o700);
    await chmod(secondary, 0o700);
  }
  const canonicalPrimary = await realpath(primary);
  const canonicalSecondary = await realpath(secondary);

  for (const code of ['EROFS', 'EACCES'] as const) {
    const probed: string[] = [];
    const selected = await ensureLockDirectory({
      env: {},
      candidates: [primary, secondary],
      probeWritable: async dir => {
        probed.push(await realpath(dir));
        if (await realpath(dir) === canonicalPrimary) {
          throw Object.assign(new Error(`${code}: read-only lock directory`), { code });
        }
      }
    });
    expect(selected).toBe(canonicalSecondary);
    expect(probed).toEqual([canonicalPrimary, canonicalSecondary]);
  }

  await expect(ensureLockDirectory({
    env: {},
    candidates: [primary, secondary],
    probeWritable: async () => {
      throw Object.assign(new Error('EROFS'), { code: 'EROFS' });
    }
  })).rejects.toThrow('Could not prepare private file lock directory');
});

it('honors a valid absolute GRUNT_PRIVATE_FILE_LOCK_DIR override, handles concurrent probes, and fails closed on unsafe overrides', async () => {
  root = await mkdtemp(join(resolve(tmpdir()), 'private-lock-override-'));
  const overrideDir = join(root, 'locks');
  const fallbackDir = join(root, 'fallback');
  await mkdir(overrideDir, { mode: 0o700 });
  await mkdir(fallbackDir, { mode: 0o700 });
  if (process.platform !== 'win32') {
    await chmod(overrideDir, 0o700);
    await chmod(fallbackDir, 0o700);
  }

  expect(await ensureLockDirectory({ env: { GRUNT_PRIVATE_FILE_LOCK_DIR: overrideDir } }))
    .toBe(await realpath(overrideDir));
  expect(await readdir(overrideDir)).toEqual([]);

  // Concurrent private-file operations use unique O_EXCL probes and direct stripes into the override directory.
  const previousLockDir = process.env.GRUNT_PRIVATE_FILE_LOCK_DIR;
  process.env.GRUNT_PRIVATE_FILE_LOCK_DIR = overrideDir;
  try {
    const targetA = join(root, 'a.json');
    const targetB = join(root, 'b.json');
    await Promise.all([
      writePrivateFileAtomic(targetA, '{"a":1}'),
      writePrivateFileAtomic(targetB, '{"b":2}'),
      serializePrivateFile(targetA, async () => 'ok')
    ]);
  } finally {
    if (previousLockDir === undefined) delete process.env.GRUNT_PRIVATE_FILE_LOCK_DIR;
    else process.env.GRUNT_PRIVATE_FILE_LOCK_DIR = previousLockDir;
  }
  const entries = await readdir(overrideDir);
  expect(entries.some(name => name.endsWith('.lock.db'))).toBe(true);
  expect(entries.some(name => name.startsWith('.probe-'))).toBe(false);

  // Explicitly empty override fails closed without falling back.
  await expect(ensureLockDirectory({
    env: { GRUNT_PRIVATE_FILE_LOCK_DIR: '' },
    candidates: [fallbackDir]
  })).rejects.toThrow('Could not prepare private file lock directory');

  // Relative path fails closed without falling back.
  await expect(ensureLockDirectory({
    env: { GRUNT_PRIVATE_FILE_LOCK_DIR: 'relative-locks' },
    candidates: [fallbackDir]
  })).rejects.toThrow('Could not prepare private file lock directory');

  // Symlink (with or without trailing separator), dot-segment, and symlink-traversal
  // paths like link/../locks fail closed before normalizing or creating any directory.
  const symlinkDir = join(root, 'lock-link');
  await symlink(overrideDir, symlinkDir);
  const siblingTarget = join(root, 'escaped-locks');
  for (const badLink of [
    symlinkDir,
    `${symlinkDir}${sep}`,
    `${symlinkDir}${sep}.`,
    `${symlinkDir}${sep}..${sep}locks`,
    `${symlinkDir}${sep}..${sep}escaped-locks`
  ]) {
    await expect(ensureLockDirectory({
      env: { GRUNT_PRIVATE_FILE_LOCK_DIR: badLink },
      candidates: [fallbackDir]
    })).rejects.toThrow('Could not prepare private file lock directory');
  }
  await expect(stat(siblingTarget)).rejects.toMatchObject({ code: 'ENOENT' });

  // Group/world-accessible directory fails closed without falling back.
  if (process.platform !== 'win32') {
    const sharedDir = join(root, 'shared-locks');
    await mkdir(sharedDir, { mode: 0o755 });
    await chmod(sharedDir, 0o755);
    await expect(ensureLockDirectory({
      env: { GRUNT_PRIVATE_FILE_LOCK_DIR: sharedDir },
      candidates: [fallbackDir]
    })).rejects.toThrow('Could not prepare private file lock directory');
  }

  // Unwritable override fails closed without falling back to candidates.
  await expect(ensureLockDirectory({
    env: { GRUNT_PRIVATE_FILE_LOCK_DIR: overrideDir },
    candidates: [fallbackDir],
    probeWritable: async dir => {
      if (await realpath(dir) === await realpath(overrideDir)) {
        throw Object.assign(new Error('EROFS'), { code: 'EROFS' });
      }
    }
  })).rejects.toThrow('Could not prepare private file lock directory');
});

it('keeps default lock candidates independent of HOME, XDG_RUNTIME_DIR, and TMPDIR for host-fixed paths', async () => {
  root = await mkdtemp(join(resolve(tmpdir()), 'private-lock-env-'));
  const prevHome = process.env.HOME;
  const prevXdg = process.env.XDG_RUNTIME_DIR;
  const prevTmp = process.env.TMPDIR;
  process.env.HOME = join(root, 'fake-home');
  process.env.XDG_RUNTIME_DIR = join(root, 'fake-xdg');
  process.env.TMPDIR = join(root, 'fake-tmp');
  try {
    const candidates = defaultLockDirectoryCandidates();
    const osHome = userInfo().homedir;
    const expectedHome = process.platform === 'win32'
      ? join(osHome, 'AppData', 'Local', 'usegrunt-private-file-locks')
      : join(osHome, '.cache', 'usegrunt-private-file-locks');
    expect(candidates[0]).toBe(expectedHome);
    if (process.platform !== 'win32') {
      expect(candidates[1]).toBe(join('/tmp', `usegrunt-private-file-locks-${process.getuid?.() ?? 'user'}`));
    }
  } finally {
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevXdg === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = prevXdg;
    if (prevTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = prevTmp;
  }
});

it('isolates Vitest runs via globalSetup and preserves a caller-provided GRUNT_PRIVATE_FILE_LOCK_DIR', async () => {
  // Verify Vitest globalSetup populated GRUNT_PRIVATE_FILE_LOCK_DIR for this test worker.
  const activeLockDir = process.env.GRUNT_PRIVATE_FILE_LOCK_DIR;
  expect(activeLockDir).toBeTruthy();
  expect((await stat(activeLockDir!)).isDirectory()).toBe(true);

  root = await mkdtemp(join(resolve(tmpdir()), 'vitest-lock-setup-'));
  const callerDir = join(root, 'caller-locks');
  await mkdir(callerDir, { mode: 0o700 });

  const previous = process.env.GRUNT_PRIVATE_FILE_LOCK_DIR;
  try {
    // When unset, setup creates a 0700 temp dir and teardown cleans it up.
    delete process.env.GRUNT_PRIVATE_FILE_LOCK_DIR;
    const teardown = await setupVitestLockDir();
    const createdDir = process.env.GRUNT_PRIVATE_FILE_LOCK_DIR;
    expect(createdDir).toBeTruthy();
    expect(typeof teardown).toBe('function');
    const createdStat = await stat(createdDir!);
    expect(createdStat.isDirectory()).toBe(true);
    if (process.platform !== 'win32') {
      expect(createdStat.mode & 0o777).toBe(0o700);
    }
    await teardown?.();
    expect(process.env.GRUNT_PRIVATE_FILE_LOCK_DIR).toBeUndefined();
    await expect(stat(createdDir!)).rejects.toMatchObject({ code: 'ENOENT' });

    // When already set (including explicitly empty), setup leaves the caller's value untouched.
    for (const preset of [callerDir, ''] as const) {
      process.env.GRUNT_PRIVATE_FILE_LOCK_DIR = preset;
      const noopTeardown = await setupVitestLockDir();
      expect(noopTeardown).toBeUndefined();
      expect(process.env.GRUNT_PRIVATE_FILE_LOCK_DIR).toBe(preset);
    }
    expect((await stat(callerDir)).isDirectory()).toBe(true);

    // With a writable relative TMPDIR, setup still exports an absolute override accepted by ensureLockDirectory.
    const relTmpBase = join(root, 'rel-tmp');
    await mkdir(relTmpBase, { mode: 0o700 });
    const prevTmpDir = process.env.TMPDIR;
    const prevTmp = process.env.TMP;
    const prevTemp = process.env.TEMP;
    delete process.env.GRUNT_PRIVATE_FILE_LOCK_DIR;
    const relTmpPath = relative(process.cwd(), relTmpBase);
    process.env.TMPDIR = relTmpPath;
    process.env.TMP = relTmpPath;
    process.env.TEMP = relTmpPath;
    let relTeardown: (() => Promise<void>) | void;
    try {
      relTeardown = await setupVitestLockDir();
      const createdFromRelTmp = process.env.GRUNT_PRIVATE_FILE_LOCK_DIR;
      expect(createdFromRelTmp).toBeTruthy();
      expect(isAbsolute(createdFromRelTmp!)).toBe(true);
      expect(await ensureLockDirectory()).toBe(await realpath(createdFromRelTmp!));
    } finally {
      await relTeardown?.();
      if (prevTmpDir === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = prevTmpDir;
      if (prevTmp === undefined) delete process.env.TMP; else process.env.TMP = prevTmp;
      if (prevTemp === undefined) delete process.env.TEMP; else process.env.TEMP = prevTemp;
    }
  } finally {
    if (previous === undefined) delete process.env.GRUNT_PRIVATE_FILE_LOCK_DIR;
    else process.env.GRUNT_PRIVATE_FILE_LOCK_DIR = previous;
  }
});
