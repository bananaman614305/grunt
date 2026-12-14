import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { localVaultReference } from './provider-grant.js';
import { BrowserSquire, setup } from './setup.js';
import type { InMemoryCapturedGrant } from './signup-mcp.js';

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

it('drops a cached staged grant once its capture is discarded', async () => {
  const squire = new BrowserSquire({ directory: await privateDirectory() });
  const staged = squire as unknown as { capturedInMemory: Map<string, InMemoryCapturedGrant> };
  const reference = localVaultReference('zro');
  await squire.withStagedCapture('zro', async () => {
    staged.capturedInMemory.set('zro', { provider: 'zro', base_url: 'https://zro.moonmath.ai', token: 'sk-staged-zro', label: 'grunt', allowed_hosts: ['zro.moonmath.ai'] });
    await expect(squire.credentials.grant(reference)).resolves.toMatchObject({ token: 'sk-staged-zro' });
  });
  await expect(squire.credentials.grant(reference)).rejects.toThrow('No stored local Grunt vault key for zro');
});

it.each(['ifm', 'zro'])('connects a caller-supplied browser Squire before %s looks up its key', async provider => {
  const connect = vi.fn(async () => { throw new Error('Squire connect stub'); });
  const directory = await privateDirectory();
  const squire = new BrowserSquire({ directory, signupRuntime: { connect } });
  await expect(setup(() => {}, [provider], { squire, directory, skipPreflight: true })).rejects.toThrow('Could not connect Grunt to Trusty Squire');
  expect(connect).toHaveBeenCalledOnce();
});
