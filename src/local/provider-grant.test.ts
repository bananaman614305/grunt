import { AccountBanError } from './provider-error.js';
import { expect, it, vi } from 'vitest';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { firstWorkingGrant, resolveProviderCredential, resolveSquireGrant } from './provider-grant.js';
import { SetupOwnerAction } from './setup-failure.js';
import { SourceError } from './source.js';
import { credentialFingerprint, defaultProviderOrigin, vaultEnvKeyName, writeVaultEntry } from './vault.js';

const valid = { base_url: 'https://egress.example.test', token: 'synthetic-token' };

it.each(['grant', 'validation', 'availability'] as const)('tries a later key after a candidate %s failure', async failure => {
  const grant = vi.fn(async (reference: string) => {
    if (reference === 'first') {
      if (failure === 'grant') throw new Error('unavailable credential');
      if (failure === 'validation') return { base_url: 'http://invalid.test', token: 'invalid' };
      return { ...valid, token: 'exhausted' };
    }
    return valid;
  });
  const works = vi.fn(async (candidate: typeof valid) => {
    if (candidate.token === 'exhausted') throw new SourceError('quota', 'Quota exhausted');
    return true;
  });
  expect(await firstWorkingGrant(['first', 'second'], grant, works)).toEqual(valid);
  expect(grant.mock.calls).toEqual([['first'], ['second']]);
});

it.each([new SetupOwnerAction('approval required'), new AccountBanError()])('stops probing other keys on $message', async error => {
  const grant = vi.fn(async () => valid);
  await expect(firstWorkingGrant(['first', 'second'], grant, async () => { throw error; })).rejects.toBe(error);
  expect(grant).toHaveBeenCalledOnce();
});

it('stops selecting keys when an availability check is cancelled', async () => {
  const controller = new AbortController();
  const reason = new Error('cancelled');
  const grant = vi.fn(async () => valid);
  await expect(firstWorkingGrant(['first', 'second'], grant, async () => {
    controller.abort(reason);
    throw reason;
  }, controller.signal)).rejects.toBe(reason);
  expect(grant).toHaveBeenCalledTimes(1);
});

it('stops at a pending owner approval instead of falling back to a Squire egress grant', async () => {
  const approval = new SetupOwnerAction('approval required', 'Squire passkey approval required to export beatapi key.');
  const grant = vi.fn(async () => valid);
  const squire = {
    credentials: { list: vi.fn(async () => []), grant },
    materializeDirectVaultGrant: vi.fn(async () => { throw approval; })
  };
  await expect(resolveSquireGrant('beatapi', 'vault://beatapi', squire, { background: true, exportToVault: true })).rejects.toBe(approval);
  expect(squire.materializeDirectVaultGrant).toHaveBeenCalledTimes(1);
  expect(grant).not.toHaveBeenCalled();
});

it('resolves an interrupted staged rotation to the vault key with the receipt bound to it', async () => {
  const location = await mkdtemp(join(tmpdir(), 'grunt-provider-grant-'));
  const origin = defaultProviderOrigin('runcrate');
  const vaulted = { base_url: origin, token: 'sk-runcrate-still-in-vault' };
  const staged = { base_url: origin, token: 'sk-runcrate-staged-replacement' };
  await writeVaultEntry('runcrate', { api_key: vaulted.token, source: 'local' }, location);
  await writeFile(join(location, 'runcrate.json'), JSON.stringify({
    base_url: origin, credential_source: 'vault', free_account_verified: true, verified_at: '2026-12-01T00:00:00.000Z',
    credential_sha256: credentialFingerprint(staged), previous_sha256: credentialFingerprint(vaulted)
  }), { mode: 0o600 });
  const config = { requiredTrue: ['free_account_verified'], allowPreviousCredential: true };
  expect(await resolveProviderCredential('runcrate', location, { kind: 'receipt', config }, { env: {} })).toMatchObject({
    grant: vaulted, origin, source: 'vault', fingerprint: credentialFingerprint(vaulted),
    proof: { matched: 'previous', credential_sha256: credentialFingerprint(vaulted), fields: ['free_account_verified'] }
  });
  const env = { [vaultEnvKeyName('runcrate')]: vaulted.token };
  expect(await resolveProviderCredential('runcrate', location, { kind: 'receipt', config }, { env })).toMatchObject({ source: 'env' });
});
