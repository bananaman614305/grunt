import { chmod, mkdtemp, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { readDeadKeys, readSavedGrantSnapshot, recordCurrentKeyDead } from './dead-key.js';
import { SourceError } from './source-contract.js';
import { credentialFingerprint, defaultProviderOrigin, vaultEnvKeyName, writeVaultEntry } from './vault.js';

const directory = () => mkdtemp(join(tmpdir(), 'grunt-dead-key-'));
const rejection = () => new SourceError('logged_out', 'invalid api key', undefined, undefined, { httpStatus: 401 });
const kilo = (token: string) => ({ base_url: defaultProviderOrigin('kilo'), token });

it('reads the active key from the environment override passed in', async () => {
  const path = await directory();
  await writeVaultEntry('kilo', { api_key: 'sk-kilo-vault-key', source: 'local' }, path);
  expect(await readSavedGrantSnapshot(path, 'kilo', { [vaultEnvKeyName('kilo')]: 'sk-kilo-env-key' })).toEqual(kilo('sk-kilo-env-key'));
  expect(await recordCurrentKeyDead(path, 'kilo', rejection(), kilo('sk-kilo-vault-key'), { [vaultEnvKeyName('kilo')]: 'sk-kilo-env-key' })).toBe(false);
  expect(await readDeadKeys(path, 'kilo')).toBeUndefined();
});

it.each(['loose permissions', 'symlink'] as const)('does not trust a grant file with %s as the active key', async kind => {
  const path = await directory();
  const file = join(path, 'acme.json');
  const other = JSON.stringify({ base_url: 'https://api.acme.example', token: 'sk-other-key' });
  if (kind === 'symlink') {
    await writeFile(join(path, 'target.json'), other, { mode: 0o600 });
    await symlink(join(path, 'target.json'), file);
  } else {
    await writeFile(file, other, { mode: 0o600 });
    await chmod(file, 0o644);
  }
  expect(await readSavedGrantSnapshot(path, 'acme', {})).toBeUndefined();
  const sent = { base_url: 'https://api.acme.example', token: 'sk-sent-key' };
  expect(await recordCurrentKeyDead(path, 'acme', rejection(), sent, {})).toBe(true);
  expect((await readDeadKeys(path, 'acme'))?.fingerprints).toEqual([credentialFingerprint(sent)]);
});

it('treats an inline account token as active over the vault key, as account grant loading does', async () => {
  const path = await directory();
  const inline = { base_url: defaultProviderOrigin('cloudflare'), token: 'cf-inline-token' };
  await writeFile(join(path, 'cloudflare.json'), JSON.stringify({ ...inline, account_id: 'a'.repeat(32) }), { mode: 0o600 });
  await writeVaultEntry('cloudflare', { api_key: 'cf-vault-token', source: 'local' }, path);
  expect(await readSavedGrantSnapshot(path, 'cloudflare', {})).toEqual(inline);
  expect(await recordCurrentKeyDead(path, 'cloudflare', rejection(), { ...inline, token: 'cf-vault-token' }, {})).toBe(false);
  expect(await recordCurrentKeyDead(path, 'cloudflare', rejection(), inline, {})).toBe(true);
});
