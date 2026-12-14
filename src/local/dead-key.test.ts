import { chmod, mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { BEATAPI_MODEL, BEATAPI_ORIGIN, BeatAPI, resolveBeatAPIGrant, writeBeatAPIGrant, writeBeatAPIVaultReceipt } from './beatapi.js';
import { recordDataSharingConsent } from './data-sharing.js';
import { attachCredentialFingerprint, deadKeyMarkerPath, isStaleAuthRejection, readDeadKeys, recordCurrentKeyDead } from './dead-key.js';
import { readPrivateFileHash } from './private-file.js';
import { DeclarativeApi, bundledDeclarativeEntry } from './declarative-api.js';
import { writeCloudflareGrant, writeZroGrant } from './fixtures/compatible-api.js';
import { historicalRegistry } from './fixtures/declarative-transport.js';
import { POLLINATIONS_MODEL, POLLINATIONS_ORIGIN, Pollinations, resolvePollinationsGrant, writePollinationsGrant, writePollinationsVaultReceipt } from './pollinations.js';
import { accountScopedGrant, activeProviderCredential, installedCredentialFingerprint, readDeclarativeProviderGrant, registerAdapterGrantReader, validateProviderGrant, writeDeclarativeProviderGrant } from './provider-grant.js';
import { RefusalSource } from './provider-refusal.js';
import { SourceError } from './source-contract.js';
import { credentialFingerprint, defaultProviderOrigin, vaultEnvKeyName, writeVaultEntry } from './vault.js';

const readSavedGrantSnapshot = async (path: string, id: string, env: NodeJS.ProcessEnv) => (await activeProviderCredential(id, path, { env }))?.grant;
const directory = () => mkdtemp(join(tmpdir(), 'grunt-dead-key-'));
const rejection = () => new SourceError('logged_out', 'invalid api key', undefined, undefined, { httpStatus: 401 });
const kilo = (token: string) => ({ base_url: defaultProviderOrigin('kilo'), token });

it('reads the active key from the environment override passed in', async () => {
  const path = await directory();
  await writeVaultEntry('kilo', { api_key: 'sk-kilo-vault-key', source: 'local' }, path);
  expect(await readSavedGrantSnapshot(path, 'kilo', { [vaultEnvKeyName('kilo')]: 'sk-kilo-env-key' })).toEqual(kilo('sk-kilo-env-key'));
  expect(await recordCurrentKeyDead(path, 'kilo', rejection(), kilo('sk-kilo-vault-key'),
    await installedCredentialFingerprint('kilo', path, { env: { [vaultEnvKeyName('kilo')]: 'sk-kilo-env-key' } }))).toBe(false);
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
  expect(await recordCurrentKeyDead(path, 'acme', rejection(), sent, await installedCredentialFingerprint('acme', path, { env: {} }))).toBe(true);
  expect((await readDeadKeys(path, 'acme'))?.fingerprints).toEqual([credentialFingerprint(sent)]);
});

const request = (cwd: string) => ({ model: 'grunt', messages: [{ role: 'user' as const, content: 'hi' }], tools: [], cwd, stream: false });
const unauthorized = () => new Response(JSON.stringify({ error: { message: 'invalid api key' } }), { status: 401, headers: { 'Content-Type': 'application/json' } });

async function rejectThroughAdapter(id: string, path: string, beforeResponse: () => Promise<void> = async () => {}) {
  const fetcher = async () => { await beforeResponse(); return unauthorized(); };
  const source = new RefusalSource(new DeclarativeApi(id, { registry: historicalRegistry, directory: path, fetcher }), path);
  const error = await source.complete(request(path), AbortSignal.timeout(5000)).then(() => undefined, (failure: unknown) => failure);
  expect(error).toBeInstanceOf(SourceError);
  return { stale: isStaleAuthRejection(error), dead: (await readDeadKeys(path, id))?.fingerprints ?? [] };
}

const account = '6e97e79c389234e4c8aa7837ee3e2a94';
const cloudflareOrigin = defaultProviderOrigin('cloudflare');
async function cloudflare(stored: 'inline' | 'vault') {
  const path = await directory();
  await recordDataSharingConsent(path, ['cloudflare']);
  if (stored === 'inline') {
    await writeCloudflareGrant({ base_url: cloudflareOrigin, token: 'cf-key-1', account_id: account }, path);
  } else {
    await writeVaultEntry('cloudflare', { api_key: 'cf-key-1', source: 'local' }, path);
    await writeFile(join(path, 'cloudflare.json'), JSON.stringify({ account_id: account }), { mode: 0o600 });
  }
  return path;
}

it.each(['inline', 'vault'] as const)('records a rejected %s Cloudflare key as dead through the adapter', async stored => {
  const path = await cloudflare(stored);
  expect(await rejectThroughAdapter('cloudflare', path)).toEqual({ stale: false, dead: [expect.stringMatching(/^[a-f0-9]{64}$/)] });
});

it('records only the inline Cloudflare key, scoped to its account, when the vault holds a different key', async () => {
  const path = await cloudflare('inline');
  await writeVaultEntry('cloudflare', { api_key: 'cf-vault-key', source: 'local' }, path);
  const accountPath = bundledDeclarativeEntry('cloudflare')!.declarative.compatibleApi!.accountPath!;
  const inline = accountScopedGrant({ base_url: cloudflareOrigin, token: 'cf-key-1' }, account, accountPath);
  expect(await rejectThroughAdapter('cloudflare', path)).toEqual({ stale: false, dead: [credentialFingerprint(inline)] });
});

it.each(['inline', 'vault'] as const)('keeps a replaced %s Cloudflare key from being marked dead by a late rejection', async stored => {
  const path = await cloudflare(stored);
  const replace = stored === 'inline'
    ? () => writeCloudflareGrant({ base_url: cloudflareOrigin, token: 'cf-key-2', account_id: account }, path)
    : async () => { await writeVaultEntry('cloudflare', { api_key: 'cf-key-2', source: 'local' }, path); };
  expect(await rejectThroughAdapter('cloudflare', path, replace)).toEqual({ stale: true, dead: [] });
});

it('treats a late Zro rejection as stale when the replacement key awaits its receipt', async () => {
  const path = await directory();
  await recordDataSharingConsent(path, ['zro']);
  const origin = defaultProviderOrigin('zro');
  await writeVaultEntry('zro', { api_key: 'zro-key-1', source: 'local' }, path);
  await writeZroGrant({ base_url: origin, token: 'zro-key-1' }, path, {});
  const replace = async () => { await writeVaultEntry('zro', { api_key: 'zro-key-2', source: 'local' }, path); };
  expect(await rejectThroughAdapter('zro', path, replace)).toEqual({ stale: true, dead: [] });
  // The replacement is still not dispatched until its receipt matches.
  expect(await readSavedGrantSnapshot(path, 'zro', {})).toBeUndefined();
});

const receiptAdapters = {
  beatapi: {
    adapter: (path: string) => new BeatAPI({ directory: path }),
    writeReceipt: (token: string, path: string) => writeBeatAPIVaultReceipt({
      version: 1, base_url: BEATAPI_ORIGIN, token, upstream_origin: BEATAPI_ORIGIN, model: BEATAPI_MODEL, verified_at: new Date().toISOString(),
      free_account_verified: true, lifetime_paid: 0, payment_method_present: false, auto_recharge: false, credit_provenance: 'signup', baseline_balance: 2
    }, path),
    resolve: resolveBeatAPIGrant,
    writeEgress: (token: string, path: string) => writeBeatAPIGrant({
      version: 1, base_url: 'https://trusty-squire-api.fly.dev/v1/egress/g_abcdefghijklmnop', token, upstream_origin: BEATAPI_ORIGIN, model: BEATAPI_MODEL,
      verified_at: new Date().toISOString(), free_account_verified: true, lifetime_paid: 0, payment_method_present: false, auto_recharge: false,
      credit_provenance: 'signup', baseline_balance: 2
    }, path, {})
  },
  pollinations: {
    adapter: (path: string) => new Pollinations({ directory: path }),
    writeReceipt: (token: string, path: string) => writePollinationsVaultReceipt({
      base_url: POLLINATIONS_ORIGIN, token, version: 1, upstream_origin: POLLINATIONS_ORIGIN, model: POLLINATIONS_MODEL,
      verified_at: new Date().toISOString(), free_account_verified: true, key_zero_budget_verified: true, quest_pollen_only: true
    }, path),
    resolve: resolvePollinationsGrant,
    writeEgress: (token: string, path: string) => writePollinationsGrant({
      base_url: `https://trusty-squire-api.fly.dev/v1/egress/g_${'a'.repeat(24)}`, token, version: 1, upstream_origin: POLLINATIONS_ORIGIN,
      model: POLLINATIONS_MODEL, verified_at: new Date().toISOString(), free_account_verified: true, key_zero_budget_verified: true, quest_pollen_only: true
    }, path, {})
  }
} as const;

it.each([
  ['beatapi', 'missing'], ['beatapi', 'mismatched'], ['beatapi', 'matching'],
  ['pollinations', 'missing'], ['pollinations', 'mismatched'], ['pollinations', 'matching']
] as const)('agrees with the %s adapter about a vault key with a %s receipt', async (id, receipt) => {
  const path = await directory();
  const { adapter, writeReceipt } = receiptAdapters[id];
  await writeVaultEntry(id, { api_key: `${id}-key-1`, source: 'local' }, path);
  if (receipt !== 'missing') await writeReceipt(receipt === 'matching' ? `${id}-key-1` : `${id}-other-key`, path);
  const configured = await adapter(path).hasConfiguredAccess();
  expect(configured).toBe(receipt === 'matching');
  expect(await readSavedGrantSnapshot(path, id, {})).toEqual(configured ? { base_url: defaultProviderOrigin(id), token: `${id}-key-1` } : undefined);
});

it('treats a BeatAPI rejection as stale when the vault key is replaced right after the receipt reader reads it', async () => {
  const path = await directory();
  const old = { base_url: BEATAPI_ORIGIN, token: 'beatapi-key-1' };
  await writeVaultEntry('beatapi', { api_key: old.token, source: 'local' }, path);
  await receiptAdapters.beatapi.writeReceipt(old.token, path);
  let reads = 0;
  // The second read is refusal tracking's installed-key check after the rejection.
  registerAdapterGrantReader('beatapi', async (location, env) => {
    const resolved = await resolveBeatAPIGrant(location, env);
    if (++reads === 2) await writeVaultEntry('beatapi', { api_key: 'beatapi-key-2', source: 'local' }, path);
    return resolved;
  });
  try {
    const source = new RefusalSource({ id: 'beatapi', available: async () => true, complete: async () => { throw rejection(); } }, path);
    const error = await source.complete(request(path), AbortSignal.timeout(5000)).then(() => undefined, (failure: unknown) => failure);
    expect(reads).toBe(2);
    expect(isStaleAuthRejection(error)).toBe(true);
    expect(await readDeadKeys(path, 'beatapi')).toBeUndefined();
  } finally {
    registerAdapterGrantReader('beatapi', resolveBeatAPIGrant);
  }
});

it.each(['beatapi', 'pollinations'] as const)('treats a %s rejection as stale when a verified vault key replaces the in-flight egress grant', async id => {
  const path = await directory();
  const { resolve, writeEgress, writeReceipt } = receiptAdapters[id];
  await writeEgress(`${id}-egress-grant`, path);
  let reads = 0;
  // The second read is refusal tracking's installed-key check after the rejection.
  registerAdapterGrantReader(id, async (location, env) => {
    const resolved = await resolve(location, env);
    if (++reads === 2) {
      await writeVaultEntry(id, { api_key: `${id}-vault-key`, source: 'local' }, path);
      await writeReceipt(`${id}-vault-key`, path);
    }
    return resolved;
  });
  try {
    const source = new RefusalSource({ id, available: async () => true, complete: async () => { throw rejection(); } }, path);
    const error = await source.complete(request(path), AbortSignal.timeout(5000)).then(() => undefined, (failure: unknown) => failure);
    expect(reads).toBe(2);
    expect(isStaleAuthRejection(error)).toBe(true);
    expect(await readDeadKeys(path, id)).toBeUndefined();
  } finally {
    registerAdapterGrantReader(id, resolve);
  }
});

it('records the file token of a file-only declarative route as dead even when the vault holds a different key', async () => {
  const path = await directory();
  const origin = defaultProviderOrigin('groq');
  await writeDeclarativeProviderGrant('groq', { base_url: origin, token: 'groq-file-token' }, path);
  await writeVaultEntry('groq', { api_key: 'groq-vault-key', source: 'local' }, path);
  // The declarative adapter's own reader: the route is not migrated, so it dispatches the file token.
  const sent = validateProviderGrant(await readDeclarativeProviderGrant('groq', path));
  expect(sent.token).toBe('groq-file-token');
  expect(await readSavedGrantSnapshot(path, 'groq', {})).toEqual(sent);
  const source = new RefusalSource({ id: 'groq', available: async () => true, complete: async () => { throw attachCredentialFingerprint(rejection(), sent); } }, path);
  const error = await source.complete(request(path), AbortSignal.timeout(5000)).then(() => undefined, (failure: unknown) => failure);
  expect(isStaleAuthRejection(error)).toBe(false);
  expect((await readDeadKeys(path, 'groq'))?.fingerprints).toEqual([credentialFingerprint(sent)]);
});

it('surfaces an unreadable dead-key marker instead of treating it as absent and tolerates malformed JSON', async () => {
  const path = await directory();
  const marker = deadKeyMarkerPath(path, 'kilo');
  await mkdir(marker, { recursive: true });
  await expect(readDeadKeys(path, 'kilo')).rejects.toMatchObject({ code: 'EISDIR' });
  await expect(readPrivateFileHash(marker)).rejects.toMatchObject({ code: 'EISDIR' });

  const corruptDir = await directory();
  const corruptMarker = deadKeyMarkerPath(corruptDir, 'kilo');
  await mkdir(join(corruptDir, 'dead-keys'), { recursive: true, mode: 0o700 });
  await writeFile(corruptMarker, '{corrupt', { mode: 0o600 });
  await expect(readDeadKeys(corruptDir, 'kilo')).resolves.toBeUndefined();
});
