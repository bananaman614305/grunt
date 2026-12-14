import { chmod, link, mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import {
  ensurePrivateDirectory,
  ensurePrivateSqliteFile,
  readPrivateFile,
  readPrivateJson,
  readPrivateJsonSync,
  removeGroupWrite,
  syncDirectory
} from './private-file.js';

let root: string | undefined;
afterEach(async () => { if (root) await rm(root, { recursive: true, force: true }); });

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
