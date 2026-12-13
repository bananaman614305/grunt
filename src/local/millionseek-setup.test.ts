import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { recordDataSharingConsent } from './data-sharing.js';
import { DeclarativeApi, setupDeclarativeApi } from './declarative-api.js';
import { migratedAdapter } from './fixtures/declarative-transport.js';
import { setupFailureReason } from './setup-failure.js';

const millionseekAdapter = migratedAdapter('millionseek');
let directory: string;
const key = () => ({ service: '100milionseek', reference: 'vault://synthetic/key', allowed_hosts: ['100milionseek.top'], field_names: ['value'] });
function fixture() {
  const call = vi.fn(async () => ({ credentials: [key()] }));
  const signup = vi.fn(async () => {}), grant = vi.fn(async () => ({ base_url: 'https://100milionseek.top', token: 'synthetic' }));
  const squire = { call, signup, credentials: { list: vi.fn(async () => []), grant } };
  return { squire, options: { directory, squire, notify: vi.fn(), connect: vi.fn(async () => {}), background: false } };
}
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), 'millionseek-setup-')); });
afterEach(async () => { vi.restoreAllMocks(); await rm(directory, { recursive: true, force: true }); });
it('signs up a missing account in the background as in foreground', async () => {
  await recordDataSharingConsent(directory, ['millionseek']); vi.spyOn(DeclarativeApi.prototype, 'available').mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const { options, squire } = fixture(); squire.call.mockResolvedValueOnce({ credentials: [] }).mockResolvedValueOnce({ credentials: [key()] });
  await setupDeclarativeApi(millionseekAdapter, { ...options, background: true }); expect(squire.signup).toHaveBeenCalledTimes(1);
});
it('reuses a verified grant without browser or vault access', async () => {
  await recordDataSharingConsent(directory, ['millionseek']); vi.spyOn(DeclarativeApi.prototype, 'available').mockResolvedValue(true);
  const { options, squire } = fixture(); await setupDeclarativeApi(millionseekAdapter, options); expect(squire.call).not.toHaveBeenCalled(); expect(squire.signup).not.toHaveBeenCalled();
});
it('uses scoped metadata, verifies the sealed grant and saves it privately', async () => {
  await recordDataSharingConsent(directory, ['millionseek']); vi.spyOn(DeclarativeApi.prototype, 'available').mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const { options, squire } = fixture(); await setupDeclarativeApi(millionseekAdapter, options);
  expect(squire.call).toHaveBeenCalledWith('list_credentials', { service: '100milionseek', fields: 'summary' }); expect(squire.signup).not.toHaveBeenCalled(); expect(squire.credentials.grant).toHaveBeenCalledWith('vault://synthetic/key');
  expect(JSON.parse(await readFile(join(directory, 'millionseek.json'), 'utf8'))).toEqual({ base_url: 'https://100milionseek.top', token: 'synthetic' }); expect((await stat(join(directory, 'millionseek.json'))).mode & 0o777).toBe(0o600);
});
it('uses the first of several scoped keys that passes the free check', async () => {
  await recordDataSharingConsent(directory, ['millionseek']);
  vi.spyOn(DeclarativeApi.prototype, 'available').mockResolvedValueOnce(false).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const { options, squire } = fixture(); squire.call.mockResolvedValue({ credentials: [key(), { ...key(), reference: 'vault://synthetic/other' }] });
  await setupDeclarativeApi(millionseekAdapter, options);
  expect(squire.credentials.grant.mock.calls.map(([reference]) => reference)).toEqual(['vault://synthetic/key', 'vault://synthetic/other']);
  expect(squire.signup).not.toHaveBeenCalled();
});
it('stops when no scoped key passes the free check', async () => {
  await recordDataSharingConsent(directory, ['millionseek']); vi.spyOn(DeclarativeApi.prototype, 'available').mockResolvedValue(false);
  const { options, squire } = fixture(); squire.call.mockResolvedValue({ credentials: [key(), { ...key(), reference: 'vault://synthetic/other' }] });
  const failure = await setupDeclarativeApi(millionseekAdapter, options).catch(error => error as unknown);
  expect(failure).toBeInstanceOf(Error);
  expect(setupFailureReason(failure)).toBe('Free model catalog or API key could not be verified');
  expect(squire.credentials.grant).toHaveBeenCalledTimes(2);
  await expect(stat(join(directory, 'millionseek.json'))).rejects.toThrow();
});
it('reports when signup finishes without capturing a usable key', async () => {
  await recordDataSharingConsent(directory, ['millionseek']);
  vi.spyOn(DeclarativeApi.prototype, 'available').mockResolvedValue(false);
  const { options, squire } = fixture();
  squire.call.mockResolvedValue({ credentials: [] });
  const failure = await setupDeclarativeApi(millionseekAdapter, options).catch(error => error as unknown);
  expect(failure).toBeInstanceOf(Error);
  expect(setupFailureReason(failure)).toBe('No usable API key was captured');
  expect(squire.credentials.grant).not.toHaveBeenCalled();
});
it('recaptures an existing account key once when every saved key returns unauthorized', async () => {
  await recordDataSharingConsent(directory, ['millionseek']);
  const { options, squire } = fixture();
  const fetcher = vi.fn(async () => new Response('{}', { status: 401 }));
  await expect(setupDeclarativeApi(millionseekAdapter, { ...options, fetcher })).rejects.toThrow('HTTP 401');
  expect(squire.signup).toHaveBeenCalledOnce();
  expect(squire.signup.mock.calls[0]).toContainEqual(expect.stringContaining('existing account only'));
  expect(fetcher).toHaveBeenCalledTimes(2);
});
it('completes one guarded Squire signup then checks newly captured metadata', async () => {
  await recordDataSharingConsent(directory, ['millionseek']); vi.spyOn(DeclarativeApi.prototype, 'available').mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const { options, squire } = fixture(); squire.call.mockResolvedValueOnce({ credentials: [] }).mockResolvedValueOnce({ credentials: [key()] });
  await setupDeclarativeApi(millionseekAdapter, options); expect(squire.signup).toHaveBeenCalledTimes(1); expect(squire.signup).toHaveBeenCalledWith('100milionseek', 'https://100milionseek.top/signup', expect.stringContaining('Do not add a card')); expect(squire.call).toHaveBeenCalledTimes(2);
});
it.each([429, 'deadline', 401, 403])('persists a newly captured key when the first check ends with %s only if it can be retried', async status => {
  await recordDataSharingConsent(directory, ['millionseek']);
  const { options, squire } = fixture();
  squire.call.mockResolvedValueOnce({ credentials: [] }).mockResolvedValueOnce({ credentials: [key()] });
  const fetcher = vi.fn(async () => {
    if (status === 'deadline') throw new DOMException('Synthetic deadline', 'TimeoutError');
    return new Response('{}', { status, headers: { 'Retry-After': '6546' } });
  });
  const setup = setupDeclarativeApi(millionseekAdapter, { ...options, fetcher });
  const file = join(directory, 'millionseek.json');
  if (status === 401 || status === 403) {
    await expect(setup).rejects.toThrow();
    await expect(stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
  } else {
    await expect(setup).resolves.toBeUndefined();
    expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({ token: 'synthetic' });
  }
  expect(squire.signup).toHaveBeenCalledOnce();
  expect(fetcher).toHaveBeenCalledOnce();
});
it('recovers an existing account before giving up on paused sign-ups', async () => {
  await recordDataSharingConsent(directory, ['millionseek']); vi.spyOn(DeclarativeApi.prototype, 'available').mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const { options, squire } = fixture(); squire.call.mockResolvedValueOnce({ credentials: [] }).mockResolvedValueOnce({ credentials: [key()] });
  await setupDeclarativeApi(millionseekAdapter, options);
  const [, , goal, ...rest] = squire.signup.mock.calls[0] as unknown as [string, string, string, ...unknown[]];
  expect(rest).toEqual([]);
  expect(goal).toContain("Reuse this user's 100milionseek account");
  expect(goal).toContain('If an existing key is lost, recover access to that same account by email');
  expect(goal).toContain('if new sign-ups are closed and the account does not already exist');
  expect(goal).not.toContain("Stop if the page says signups are closed or paused");
});
