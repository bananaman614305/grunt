import { setupFallbacks } from './fallback-setup.js';
import { readVaultEntry } from './vault.js';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { localVaultReference } from './provider-grant.js';
import { BrowserSquire, setup } from './setup.js';

const directories: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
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
  vi.stubEnv('GRUNT_SIGNUP_EMAIL', 'fixture@example.org');
  const squire = new BrowserSquire({
    directory: await privateDirectory(),
    signupRuntime: { connect: async () => ({
      state: 'existing',
      openSession: async ({ captureDestination }) => {
        if (captureDestination?.kind !== 'caller_sink') throw new Error('Missing capture sink');
        await captureDestination.sink.store({
          operationId: 'capture', kind: 'api_key', name: 'zro', origin: 'https://zro.moonmath.ai',
          fields: { api_key: 'sk-staged-zro' }, createOnly: true
        });
        throw new Error('Browser closed after capture');
      }
    }) }
  });
  const reference = localVaultReference('zro');
  try {
    await squire.withStagedCapture('zro', async () => {
      await expect(squire.signup('zro', 'https://zro.moonmath.ai/overview', 'Capture a key')).rejects.toThrow();
      await expect(squire.credentials.grant(reference)).resolves.toMatchObject({ token: 'sk-staged-zro' });
    });
    await expect(squire.credentials.grant(reference)).rejects.toThrow('No stored local Grunt vault key for zro');
  } finally { await squire.close(); }
});

it.each(['ifm', 'zro'])('connects a caller-supplied browser Squire before %s looks up its key', async provider => {
  const connect = vi.fn(async () => { throw new Error('Squire connect stub'); });
  const directory = await privateDirectory();
  const squire = new BrowserSquire({ directory, signupRuntime: { connect } });
  await expect(setup(() => {}, [provider], { squire, directory, skipPreflight: true })).rejects.toThrow('Could not connect Grunt to Trusty Squire');
  expect(connect).toHaveBeenCalledOnce();
});

it('exports into the browser configuration directory by default', async () => {
  const directory = await privateDirectory();
  vi.stubEnv('GRUNT_CONFIG_DIR', await privateDirectory());
  const squire = new BrowserSquire({ directory });
  vi.spyOn(squire, 'call').mockResolvedValue({ status: 'credential_fetched', fields: { api_key: 'sk-exported' } });
  await squire.materializeDirectVaultGrant('groq', 'vault://groq');
  expect(await readVaultEntry('groq', directory)).toMatchObject({ api_key: 'sk-exported' });
});

it('returns the validated grant endpoint', async () => {
  const squire = new BrowserSquire({ directory: await privateDirectory() });
  vi.spyOn(squire, 'call').mockResolvedValue({ base_url: 'https://example.com/api/', token: 'fixture' });
  await expect(squire.credentials.grant('vault://groq')).resolves.toEqual({ base_url: 'https://example.com/api', token: 'fixture' });
});

it('leaves OpenCode configuration alone when setting up other adapters', async () => {
  const directory = await privateDirectory();
  vi.stubEnv('OPENCODE_CONFIG', 'original');
  await writeFile(join(directory, 'opencode-free.json'), '{}');
  await setupFallbacks({ directory, adapters: ['zro'], run: vi.fn(), notify: vi.fn(), setupProvider: vi.fn(),
    squire: { signup: vi.fn(), credentials: { list: vi.fn(), grant: vi.fn() } } });
  expect(process.env.OPENCODE_CONFIG).toBe('original');
});

it.each([
  Object.assign(new Error('permission denied'), { code: 'EACCES' }),
  new Error('missing'),
  Object.assign(new Error('missing'), { name: 'AbortError' }),
  Object.assign(new Error('missing'), { name: 'AbortError', code: 'ENOENT' })
])('forwards the attempt signal and skips installation after an OpenCode probe fails with %s', async error => {
  const run = vi.fn().mockRejectedValueOnce(error);
  const result = await setupFallbacks({ directory: await privateDirectory(), run, notify: vi.fn(), verify: vi.fn(),
    squire: { signup: vi.fn(), credentials: { list: vi.fn(), grant: vi.fn() } } });
  expect(run).toHaveBeenCalledExactlyOnceWith('opencode', ['--version'], false, expect.any(AbortSignal));
  expect(result.unavailable).toEqual(['opencode']);
});
