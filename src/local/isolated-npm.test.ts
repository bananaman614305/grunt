import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { runIsolatedNpm } from './isolated-npm.js';

const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true }))); });
async function directory() { const path = await mkdtemp(join(tmpdir(), 'grunt-isolated-npm-')); directories.push(path); return path; }

it('runs the caller-chosen npm with blank configs and the caller runner result', async () => {
  const config = await directory();
  const calls: [string, string[]][] = [];
  const result = await runIsolatedNpm(config, ['ci', '--prefix', '/runtime'], '/usr/local/bin/npm', async (binary, args) => {
    calls.push([binary, args]);
    return 'done';
  });
  expect(result).toBe('done');
  expect(calls).toEqual([['/usr/local/bin/npm', ['ci', '--prefix', '/runtime', '--ignore-scripts', '--no-audit', '--no-fund',
    '--registry=https://registry.npmjs.org', '--userconfig', join(config, 'user.npmrc'), '--globalconfig', join(config, 'global.npmrc')]]]);
  expect(await readFile(join(config, 'user.npmrc'), 'utf8')).toBe('');
  expect(await readFile(join(config, 'global.npmrc'), 'utf8')).toBe('');
});

it.each(['linux', 'win32'] as const)('handles a Node runtime with no npm entry point on %s', async platform => {
  const config = await directory();
  const run = runIsolatedNpm(config, ['install'], { nodeRuntime: { execPath: join(config, 'node'), env: {}, platform } },
    async (program, programArgs) => [program, programArgs] as const);
  if (platform === 'win32') {
    await expect(run).rejects.toThrow('Could not locate npm-cli.js');
    return;
  }
  const [binary, args] = await run;
  expect(binary).toBe('npm');
  expect(args.slice(0, 2)).toEqual(['install', '--ignore-scripts']);
});

it('does not run npm when its isolated config already exists', async () => {
  const config = await directory();
  await runIsolatedNpm(config, ['install'], 'npm', async () => undefined);
  let ran = false;
  await expect(runIsolatedNpm(config, ['install'], 'npm', async () => { ran = true; })).rejects.toMatchObject({ code: 'EEXIST' });
  expect(ran).toBe(false);
});
