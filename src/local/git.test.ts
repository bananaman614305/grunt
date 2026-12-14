import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { SAFE_GIT_ARGS, runSafeGit, runSafeGitSync, safeGitArgs, safeGitEnv } from './git.js';

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'grunt-safe-git-'));
  directories.push(dir);
  return dir;
}

it('prepends pager, hooks, and fsmonitor guards and isolates interactive prompts and user config when requested', () => {
  expect(safeGitArgs(['rev-parse', 'HEAD'])).toEqual([
    ...SAFE_GIT_ARGS,
    'rev-parse',
    'HEAD'
  ]);
  expect(safeGitArgs(['status'], { gitDir: '/tmp/repo/.git' })).toEqual([
    ...SAFE_GIT_ARGS,
    '--git-dir=/tmp/repo/.git',
    'status'
  ]);

  const standard = safeGitEnv({ env: { PATH: '/usr/bin', GIT_TERMINAL_PROMPT: '1', CUSTOM: 'kept' } });
  expect(standard).toEqual({ PATH: '/usr/bin', GIT_TERMINAL_PROMPT: '0', CUSTOM: 'kept' });

  const isolated = safeGitEnv({
    env: { PATH: '/usr/bin', HOME: '/tmp/home' },
    isolatedConfig: true,
    optionalLocks: false
  });
  expect(isolated).toEqual({
    PATH: '/usr/bin',
    HOME: '/tmp/home',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_GRAFT_FILE: '/dev/null',
    GIT_OPTIONAL_LOCKS: '0'
  });
});

it('ignores repository hooks and global gitconfig overrides in isolated mode for both async and sync calls', async () => {
  const root = await tempDir();
  const home = join(root, 'home');
  const repo = join(root, 'repo');
  const marker = join(root, 'hook-ran');
  await mkdir(home, { recursive: true, mode: 0o700 });
  await mkdir(repo, { recursive: true, mode: 0o700 });
  await writeFile(join(home, '.gitconfig'), '[user]\n\tname = Global Override\n\temail = global@example.invalid\n', { mode: 0o600 });

  await runSafeGit(['init', '-q'], { cwd: repo, isolatedConfig: true });
  await mkdir(join(repo, '.git', 'hooks'), { recursive: true, mode: 0o700 });
  const preCommit = join(repo, '.git', 'hooks', 'pre-commit');
  await writeFile(preCommit, `#!/bin/sh\necho ran > "${marker}"\nexit 1\n`, { mode: 0o700 });
  await chmod(preCommit, 0o700);

  await writeFile(join(repo, 'hello.txt'), 'hello\n', { mode: 0o600 });
  await runSafeGit(['add', 'hello.txt'], { cwd: repo, isolatedConfig: true });
  await runSafeGit(
    ['-c', 'user.name=Pinned', '-c', 'user.email=pinned@example.invalid', 'commit', '-qm', 'initial'],
    { cwd: repo, env: { PATH: process.env.PATH, HOME: home }, isolatedConfig: true }
  );

  await expect(readFile(marker, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });

  const syncHead = runSafeGitSync(['rev-parse', '--verify', 'HEAD'], {
    cwd: repo,
    env: { PATH: process.env.PATH, HOME: home },
    isolatedConfig: true,
    optionalLocks: false
  });
  expect(syncHead.stdout.trim()).toMatch(/^[0-9a-f]{40}$/);

  expect(() => runSafeGitSync(['config', '--get', 'user.name'], {
    cwd: repo,
    env: { PATH: process.env.PATH, HOME: home },
    isolatedConfig: true
  })).toThrow(/git exited with code 1/);
});
