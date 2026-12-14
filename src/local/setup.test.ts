import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { BrowserSquire } from './setup.js';

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

async function privateDirectory() {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-setup-'));
  directories.push(directory);
  return directory;
}

it('lists no local credentials when the vault is missing', async () => {
  const squire = new BrowserSquire({ directory: await privateDirectory() });
  await expect(squire.call('list_credentials', { fields: 'summary' })).resolves.toEqual({ credentials: [] });
});

it('reports a corrupt local vault instead of listing no credentials', async () => {
  const directory = await privateDirectory();
  await writeFile(join(directory, 'vault.json'), '{"version":1,"providers":{"unknown":{}}}', { mode: 0o600 });
  const squire = new BrowserSquire({ directory });
  await expect(squire.call('list_credentials', { fields: 'summary' })).rejects.toThrow('Invalid local vault format');
});
