import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type * as FsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { hashFileBuffer, publishPrivateFileIfCurrent, restorePrivateFileIfCurrent } from './private-file.js';

// Runs once the replacement's temporary file is written, before the rename.
const staged = vi.hoisted(() => ({ hook: undefined as ((path: string) => Promise<void>) | undefined }));
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof FsPromises>();
  const writeFileWithHook = (async (...args: Parameters<typeof actual.writeFile>) => {
    await actual.writeFile(...args);
    const hook = staged.hook;
    if (hook && typeof args[0] === 'string' && args[0].endsWith('.tmp')) { staged.hook = undefined; await hook(args[0]); }
  }) as typeof actual.writeFile;
  return { ...actual, writeFile: writeFileWithHook, default: { ...actual, writeFile: writeFileWithHook } };
});

const directories: string[] = [];
afterEach(async () => {
  staged.hook = undefined;
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});
async function credentialFile(content: string) {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-private-publish-'));
  directories.push(directory);
  const file = join(directory, 'credential.json');
  await writeFile(file, content, { mode: 0o600 });
  return file;
}

it('does not publish over an independent write made while the replacement is being staged', async () => {
  const file = await credentialFile('prior');
  staged.hook = async () => { await writeFile(file, 'independent', { mode: 0o600 }); };
  expect(await publishPrivateFileIfCurrent(file, hashFileBuffer(Buffer.from('prior')), Buffer.from('attempt'))).toBe(false);
  expect(await readFile(file, 'utf8')).toBe('independent');
});

it('does not restore over an independent write made while the restored contents are being staged', async () => {
  const file = await credentialFile('attempt');
  staged.hook = async () => { await writeFile(file, 'independent', { mode: 0o600 }); };
  expect(await restorePrivateFileIfCurrent(file, hashFileBuffer(Buffer.from('attempt')), Buffer.from('prior'))).toBe(false);
  expect(await readFile(file, 'utf8')).toBe('independent');
});

it('publishes and restores when the live file is unchanged', async () => {
  const file = await credentialFile('prior');
  expect(await publishPrivateFileIfCurrent(file, hashFileBuffer(Buffer.from('prior')), Buffer.from('attempt'))).toEqual({ prior: Buffer.from('prior') });
  expect(await restorePrivateFileIfCurrent(file, hashFileBuffer(Buffer.from('attempt')), Buffer.from('prior'))).toBe(true);
  expect(await readFile(file, 'utf8')).toBe('prior');
});
