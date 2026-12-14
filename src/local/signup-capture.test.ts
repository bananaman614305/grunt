import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { persistCapturedCredential } from './signup-mcp.js';
import { defaultProviderOrigin, readVaultGrant } from './vault.js';
import type { VaultProvider } from './vault.js';

const fakeToken = 'fixture-key-012345678901234567890';

it.each(['zro', 'beatapi', 'pollinations', 'goedel'] satisfies VaultProvider[])(
  'writes the captured %s key to a private vault with the pinned API origin', async provider => {
    const directory = await mkdtemp(join(tmpdir(), 'grunt-native-capture-test-'));
    try {
      const result = await persistCapturedCredential({ provider, directory,
        credential: { kind: 'api_key', service: provider, url: 'https://provider-signup.example', fields: { api_key: fakeToken } } });
      expect(result).toEqual({ provider, origin: defaultProviderOrigin(provider), storedInVault: true });
      expect(await readVaultGrant(provider, directory)).toMatchObject({ base_url: defaultProviderOrigin(provider), token: fakeToken });
      expect((await stat(join(directory, 'vault.json'))).mode & 0o777).toBe(0o600);
      expect(JSON.stringify(result)).not.toContain(fakeToken);
    } finally { await rm(directory, { recursive: true, force: true }); }
  },
);

it('stages a new key privately until the provider grant can be verified', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-native-stage-test-'));
  const storeInMemory = vi.fn();
  try {
    const result = await persistCapturedCredential({
      provider: 'zro', directory, stageInMemory: true, storeInMemory,
      credential: { kind: 'api_key', service: 'zro', url: 'https://zro.moonmath.ai/overview', fields: { api_key: fakeToken } },
    });
    expect(result?.storedInVault).toBe(false);
    expect(storeInMemory).toHaveBeenCalledOnce();
    expect(storeInMemory.mock.calls[0]?.[0]).toMatchObject({ token: fakeToken, base_url: defaultProviderOrigin('zro') });
    await expect(stat(join(directory, 'vault.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

it('stages a legacy goedel machines capture under its canonical goedel vault provider and API origin', async () => {
  const service = 'goedel machines', provider = 'goedel', field = 'goedel_api_key';
  const directory = await mkdtemp(join(tmpdir(), 'grunt-legacy-stage-test-'));
  const storeInMemory = vi.fn();
  try {
    const result = await persistCapturedCredential({
      provider: service, directory, stageInMemory: true, storeInMemory,
      credential: { kind: 'api_key', service, url: 'https://provider-signup.example/keys', fields: { [field]: fakeToken } },
    });
    expect(result).toMatchObject({ provider, origin: defaultProviderOrigin(provider), storedInVault: false });
    expect(storeInMemory.mock.calls[0]?.[0]).toMatchObject({ provider, token: fakeToken, base_url: defaultProviderOrigin(provider) });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

it('pins OpenCode access without writing a Grunt provider vault entry', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-native-opencode-capture-test-'));
  const storeInMemory = vi.fn();
  try {
    const result = await persistCapturedCredential({
      provider: 'opencode', directory, storeInMemory,
      credential: { kind: 'api_key', service: 'opencode', url: 'https://opencode.ai/auth', fields: { api_key: fakeToken } },
    });
    expect(result).toEqual({ provider: 'opencode', origin: 'https://opencode.ai', storedInVault: false });
    expect(storeInMemory.mock.calls[0]?.[0]).toMatchObject({ token: fakeToken, allowed_hosts: ['opencode.ai'] });
    await expect(stat(join(directory, 'vault.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally { await rm(directory, { recursive: true, force: true }); }
});
