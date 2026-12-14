import { readVaultGrant } from './vault.js';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { recordDataSharingConsent } from './data-sharing.js';
import { Ifm, IFM_DOCUMENTED_CONTEXT, IFM_MODEL } from './ifm.js';
import { setupIfm } from './ifm-setup.js';
import { withDataSharingOptOut } from './fixtures/data-sharing-opt-out.js';
import { readDeadKeys } from './dead-key.js';
import { readProviderRefusal } from './provider-refusal.js';

let directory: string;
const key = (extra = {}) => ({ service: 'ifm', label: 'Grunt Free', reference: 'vault://synthetic/key', allowed_hosts: ['api.ifm.ai'], field_names: ['value'], ...extra });
function fixture(credentials: unknown[] = [key()]) {
  const call = vi.fn(async () => ({ credentials }));
  const signup = vi.fn(async () => {});
  const grant = vi.fn(async (_reference: string) => ({ base_url: 'https://api.ifm.ai', token: 'synthetic' }));
  const squire = { call, signup, credentials: { grant } };
  return { squire, options: { directory, squire: squire as never, notify: vi.fn(), connect: vi.fn(async () => {}), background: false } };
}
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), 'ifm-setup-')); });
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllGlobals(); await rm(directory, { recursive: true, force: true }); });

it('stays off under the setup opt-out before touching the vault', async () => {
  await withDataSharingOptOut(async () => {
    const { options, squire } = fixture();
    await expect(setupIfm(options)).rejects.toThrow('approval');
    expect(squire.call).not.toHaveBeenCalled();
  });
});

it('connects a key the person stored, verifies the sealed grant and saves it privately', async () => {
  await recordDataSharingConsent(directory, ['ifm']);
  vi.spyOn(Ifm.prototype, 'available').mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const { options, squire } = fixture();
  await setupIfm(options);
  expect(squire.call).toHaveBeenCalledWith('list_credentials', { service: 'ifm', fields: 'summary' });
  expect(squire.credentials.grant).toHaveBeenCalledWith('vault://synthetic/key');
  expect(await readVaultGrant('ifm', directory)).toMatchObject({ base_url: 'https://api.ifm.ai', token: 'synthetic' });
  await expect(stat(join(directory, 'ifm.json'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('never signs up: without a stored key it stops and says so', async () => {
  await recordDataSharingConsent(directory, ['ifm']);
  vi.spyOn(Ifm.prototype, 'available').mockResolvedValue(false);
  const { options, squire } = fixture([]);
  await expect(setupIfm(options)).rejects.toThrow('create');
  expect(squire.signup).not.toHaveBeenCalled();
});

it.each([
  ['another label', { label: 'other' }],
  ['an extra host', { allowed_hosts: ['api.ifm.ai', 'example.com'] }],
  ['a login credential', { auth_strategy: 'username_password' }]
])('ignores a vault entry with %s', async (_name, extra) => {
  await recordDataSharingConsent(directory, ['ifm']);
  vi.spyOn(Ifm.prototype, 'available').mockResolvedValue(false);
  const { options, squire } = fixture([key(extra)]);
  await expect(setupIfm(options)).rejects.toThrow();
  expect(squire.credentials.grant).not.toHaveBeenCalled();
});

it('reuses an already verified route without vault access', async () => {
  await recordDataSharingConsent(directory, ['ifm']);
  vi.spyOn(Ifm.prototype, 'available').mockResolvedValue(true);
  const { options, squire } = fixture();
  await setupIfm(options);
  expect(squire.call).not.toHaveBeenCalled();
});

it.each([
  ['a bare 401', 401, {}, { dead: true }],
  ['an invalid-key 403', 403, { error: { message: 'Invalid API key provided' } }, { dead: true }],
  ['a banned-account 403', 403, { error: { message: 'Your account has been banned' } }, { refusal: { account_banned: true, http_status: 403 } }],
  ['a no-credit 402', 402, { error: { code: 'billing_required', message: 'Your account has no available credit balance' } }, { refusal: { account_no_credit: true, http_status: 402 } }]
] as const)('records %s from IFM verification and passes the setup signal to it', async (_name, status, body, expected) => {
  await recordDataSharingConsent(directory, ['ifm']);
  const fetcher = vi.fn<typeof fetch>(async () => Response.json(body, { status }));
  vi.stubGlobal('fetch', fetcher);
  const available = vi.spyOn(Ifm.prototype, 'available');
  const signal = AbortSignal.timeout(5000);
  const { options } = fixture();
  await expect(setupIfm({ ...options, signal })).rejects.toThrow();
  expect(fetcher).toHaveBeenCalled();
  expect(available.mock.calls.every(([caller]) => caller === signal)).toBe(true);
  if ('dead' in expected) {
    expect(await readDeadKeys(directory, 'ifm')).toBeDefined();
    expect(await readProviderRefusal(directory, 'ifm')).toBeUndefined();
  } else {
    expect(await readDeadKeys(directory, 'ifm')).toBeUndefined();
    expect(await readProviderRefusal(directory, 'ifm')).toMatchObject(expected.refusal);
  }
});

it.each([
  ['a temporary billing error (HTTP 402)', () => Response.json({ error: { message: 'Billing service temporarily unavailable' } }, { status: 402 })],
  ['a 403 whose error body stalls', () => new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('{"error":')); } }), { status: 403 })]
] as const)('moves on to the next stored key after %s', async (_name, first) => {
  await recordDataSharingConsent(directory, ['ifm']);
  const catalog = { data: [{ id: IFM_MODEL, owned_by: 'MBZUAI', context_length: IFM_DOCUMENTED_CONTEXT }] };
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (_url, init) =>
    new Headers(init?.headers).get('authorization') === 'Bearer first-key' ? first() : Response.json(catalog)));
  const { options, squire } = fixture([key({ reference: 'vault://synthetic/first' }), key({ reference: 'vault://synthetic/second' })]);
  squire.credentials.grant.mockImplementation(async (reference: string) => ({ base_url: 'https://api.ifm.ai', token: reference.endsWith('first') ? 'first-key' : 'second-key' }));
  await setupIfm({ ...options, signal: AbortSignal.timeout(8000) });
  expect(await readVaultGrant('ifm', directory)).toMatchObject({ token: 'second-key' });
  expect(await readProviderRefusal(directory, 'ifm')).toBeUndefined();
}, 10000);
