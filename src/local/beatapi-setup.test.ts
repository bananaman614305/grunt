import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setupBeatAPI } from './beatapi-setup.js';
import { SetupOwnerAction, SignupCaptchaRequired } from './setup-failure.js';
import { BEATAPI_MODEL, BEATAPI_MODELS, BEATAPI_ORIGIN, beatapiGrantPath, readBeatAPIGrant, writeBeatAPIGrant } from './beatapi.js';
import { BeatAPI } from './beatapi.js';
import { RefusalSource, clearProviderRefusal, readProviderRefusal } from './provider-refusal.js';
import { Sources } from './source.js';
import { bundledRegistry } from '../registry.js';
import { recordDataSharingConsent } from './data-sharing.js';
import { setupFallbacks } from './fallback-setup.js';
import { planSteps } from './fixtures/key-only-goal.js';
let directory: string;
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), 'grunt-beatapi-setup-test-')); await recordDataSharingConsent(directory, ['beatapi']); });
afterEach(async () => { await rm(directory, { recursive: true, force: true }); });
const credential = { service: 'beatapi', label: 'grunt', reference: 'vault://synthetic-beatapi', field_names: ['value'], allowed_hosts: ['api.beatapi.io'] };
const modelList = (ids: readonly string[] = BEATAPI_MODELS) => Response.json({ data: ids.map(id => ({ id })) });
const freeUsage = () => Response.json({ data: { object: 'usage', credit_balance: 2, credits_settled: 0 } });
function fixture() {
  // Squire lists the Grunt key once a signup has run; a saved key is covered by its own tests.
  const signup = vi.fn(async (..._args: unknown[]) => {});
  const squire = { signup, call: vi.fn(async (..._args: unknown[]) => ({ credentials: signup.mock.calls.length ? [credential] : [] as typeof credential[] })), credentials: { list: vi.fn(async () => []), grant: vi.fn(async () => ({ base_url: 'https://trusty-squire-api.fly.dev/v1/egress/g_abcdefghijklmnop', token: 'synthetic-secret-grant' })) } };
  const fetcher = vi.fn(async (input: Parameters<typeof fetch>[0]) => String(input).endsWith('/v1/models') ? modelList() : freeUsage());
  return { squire, fetcher };
}
it('reuses fresh vault metadata after browser free-account/key verification', async () => {
  const f = fixture(); await setupBeatAPI({ directory, ...f }); expect(f.squire.call).toHaveBeenCalledTimes(2); expect(f.squire.credentials.list).not.toHaveBeenCalled(); expect(f.squire.credentials.grant).toHaveBeenCalledExactlyOnceWith(credential.reference);
  expect(f.squire.signup).toHaveBeenCalledWith('beatapi', 'https://beatapi.io/dashboard/apikeys', expect.stringContaining('Go straight to API keys; do not open Credits & billing'));
  expect(planSteps(String((f.squire.signup.mock.calls[0] as unknown[])[2]))).toEqual([]);
  expect(f.squire.signup).toHaveBeenCalledWith('beatapi', 'https://beatapi.io/dashboard/apikeys', expect.stringContaining(`Usage restrictions to allow only verified free (-free) models offered on the account (such as ${BEATAPI_MODELS.join(' and ')})`));
  expect((await readBeatAPIGrant(directory))).toMatchObject({ version: 2, lifetime_paid: 0, baseline_balance: 2, credit_provenance: 'signup', model: BEATAPI_MODEL, models: BEATAPI_MODELS });
  expect(f.fetcher.mock.calls.map(([url]) => String(url).split('/').at(-1))).toEqual(['usage', 'models']);
});
it('preserves the human verification stop from the signup browser', async () => {
  const f = fixture();
  f.squire.signup.mockRejectedValueOnce(new SignupCaptchaRequired());
  await expect(setupBeatAPI({ directory, ...f })).rejects.toThrow('Provider requires captcha');
  expect(f.squire.credentials.grant).not.toHaveBeenCalled();
});

it('stores a newly captured key when none existed', async () => {
  const f = fixture(); f.squire.call.mockResolvedValueOnce({ credentials: [] }); await setupBeatAPI({ directory, ...f }); expect(f.squire.credentials.grant).toHaveBeenCalledWith(credential.reference);
});
it('provisions a new DeepSeek-only receipt when GLM is unavailable', async () => {
  const f = fixture(), notify = vi.fn();
  f.fetcher.mockResolvedValueOnce(freeUsage()).mockResolvedValueOnce(modelList([BEATAPI_MODEL]));
  await setupBeatAPI({ directory, ...f, notify });
  expect(await readBeatAPIGrant(directory)).toMatchObject({ version: 1, model: BEATAPI_MODEL });
  expect(await readBeatAPIGrant(directory)).not.toHaveProperty('models');
  expect(notify).toHaveBeenCalledWith(expect.stringContaining('GLM 5.3 Flash is unavailable'));
});
it('refuses an unlabeled or substituted capture', async () => {
  const f = fixture(); f.squire.call.mockResolvedValueOnce({ credentials: [] }).mockResolvedValueOnce({ credentials: [{ ...credential, label: 'personal' }] });
  await expect(setupBeatAPI({ directory, ...f })).rejects.toThrow('verification did not complete');
  // The saved key no longer works, so setup signs up; the capture then names a different key.
  f.squire.credentials.grant.mockRejectedValueOnce(new Error('revoked'));
  f.squire.call.mockResolvedValueOnce({ credentials: [credential] }).mockResolvedValueOnce({ credentials: [{ ...credential, reference: 'vault://other-beatapi' }] });
  await expect(setupBeatAPI({ directory, ...f })).rejects.toThrow('verification did not complete');
  expect(f.squire.credentials.grant).toHaveBeenCalledExactlyOnceWith(credential.reference);
});
it('refuses a new receipt if the captured key can reach another model', async () => {
  const f = fixture(); f.fetcher.mockImplementation(async input => String(input).endsWith('/v1/models')
    ? modelList([...BEATAPI_MODELS, 'paid-model']) : freeUsage());
  await expect(setupBeatAPI({ directory, ...f })).rejects.toThrow('verification did not complete');
  await expect(readBeatAPIGrant(directory)).rejects.toBeDefined();
});
it.each([false, true])('preserves an earlier receipt when fresh signup is refused (background=%s)', async background => {
  const before = await savedReceipt(), f = fixture();
  f.fetcher.mockRejectedValueOnce(new Error('temporarily unavailable')); f.squire.signup.mockRejectedValueOnce(new Error('sk-browser-secret'));
  await expect(setupBeatAPI({ directory, ...f, background })).rejects.toThrow('BeatAPI free account or key verification did not complete'); expect(await readFile(beatapiGrantPath(directory), 'utf8')).toBe(before); expect(f.squire.credentials.grant).not.toHaveBeenCalled();
});
it('rejects changed account usage without issuing a receipt', async () => {
  const f = fixture(); f.fetcher.mockResolvedValueOnce(new Response(JSON.stringify({ data: { object: 'usage', credit_balance: 12, credits_settled: 0 } })));
  await expect(setupBeatAPI({ directory, ...f })).rejects.toThrow('verification did not complete'); await expect(readBeatAPIGrant(directory)).rejects.toBeDefined();
});
it('cancels a stalled signup and leaves no eligible receipt', async () => {
  const f = fixture(), controller = new AbortController(); f.squire.signup.mockImplementationOnce(async () => new Promise(() => {})); const pending = setupBeatAPI({ directory, ...f, signal: controller.signal }); await vi.waitFor(() => expect(f.squire.signup).toHaveBeenCalled()); controller.abort('sk-cancel-secret'); await expect(pending).rejects.toThrow('verification did not complete'); await expect(readBeatAPIGrant(directory)).rejects.toBeDefined();
});
it('refuses a key whose first allowed host could route the grant elsewhere', async () => {
  const f = fixture(); f.squire.call.mockResolvedValue({ credentials: [{ ...credential, allowed_hosts: ['beatapi.io', 'api.beatapi.io'] }] }); await expect(setupBeatAPI({ directory, ...f })).rejects.toThrow('verification did not complete'); expect(f.squire.credentials.grant).not.toHaveBeenCalled();
});

async function savedReceipt() {
  await writeBeatAPIGrant({ version: 1, base_url: 'https://trusty-squire-api.fly.dev/v1/egress/g_abcdefghijklmnop', token: 'synthetic-secret-grant', upstream_origin: BEATAPI_ORIGIN,
    model: BEATAPI_MODEL, verified_at: new Date().toISOString(), free_account_verified: true, lifetime_paid: 0, payment_method_present: false, auto_recharge: false,
    credit_provenance: 'signup', baseline_balance: 2 }, directory);
  return readFile(beatapiGrantPath(directory), 'utf8');
}
function noProvisioning(f: ReturnType<typeof fixture>) {
  expect(f.squire.signup).not.toHaveBeenCalled(); expect(f.squire.call).not.toHaveBeenCalled(); expect(f.squire.credentials.list).not.toHaveBeenCalled();
  expect(f.squire.credentials.grant).not.toHaveBeenCalled();
}
it.each([false, true])('reuses a healthy saved grant with no browser or vault operations (background=%s)', async background => {
  const original = await savedReceipt(), f = fixture();
  await expect(setupBeatAPI({ directory, ...f, background })).resolves.toBe('reused');
  noProvisioning(f); expect(f.fetcher).toHaveBeenCalledTimes(1); expect(await readFile(beatapiGrantPath(directory), 'utf8')).toBe(original);
});
it('relays reuse of the installed BeatAPI grant through fallback setup', async () => {
  await savedReceipt();
  const f = fixture(), onAttemptResult = vi.fn();
  vi.stubGlobal('fetch', f.fetcher);
  try {
    await expect(setupFallbacks({ directory, squire: f.squire, adapters: ['beatapi'], background: true, acquire: true,
      connect: async () => {}, run: vi.fn(), notify: vi.fn(), onAttemptResult })).resolves.toEqual({ unavailable: [] });
    expect(onAttemptResult).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'beatapi', status: 'reused' }));
    expect(f.squire.signup).not.toHaveBeenCalled();
  } finally { vi.unstubAllGlobals(); }
});
it('migrates explicit legacy setup without browser or vault operations after an exact key model check', async () => {
  await savedReceipt();
  const original = await readBeatAPIGrant(directory), f = fixture();
  await setupBeatAPI({ directory, ...f, upgradeExisting: true });
  noProvisioning(f);
  expect((await readBeatAPIGrant(directory))).toMatchObject({ version: 2, models: BEATAPI_MODELS, verified_at: original.verified_at });
});
it('verifies a legacy DeepSeek-only key in the browser before adding GLM', async () => {
  const original = await savedReceipt(), f = fixture();
  f.fetcher.mockResolvedValueOnce(freeUsage()).mockResolvedValueOnce(modelList([BEATAPI_MODEL]));
  f.squire.signup.mockImplementationOnce(async () => { expect(await readFile(beatapiGrantPath(directory), 'utf8')).toBe(original); });
  await setupBeatAPI({ directory, ...f, upgradeExisting: true });
  expect(f.squire.signup).toHaveBeenCalledOnce();
  expect((await readBeatAPIGrant(directory))).toMatchObject({ version: 2, models: BEATAPI_MODELS });
});
it('preserves a verified legacy receipt after unsuccessful browser verification', async () => {
  const original = await savedReceipt(), f = fixture();
  f.fetcher.mockResolvedValueOnce(freeUsage()).mockResolvedValueOnce(modelList([BEATAPI_MODEL]));
  f.squire.signup.mockRejectedValueOnce(new Error('sk-browser-secret'));
  await expect(setupBeatAPI({ directory, ...f, upgradeExisting: true })).rejects.toThrow('verification did not complete');
  expect(await readFile(beatapiGrantPath(directory), 'utf8')).toBe(original);
});
it('preserves a verified legacy receipt when GLM is still unavailable after browser verification', async () => {
  const original = await savedReceipt(), f = fixture(), notify = vi.fn();
  f.fetcher.mockResolvedValueOnce(freeUsage()).mockResolvedValueOnce(modelList([BEATAPI_MODEL]));
  f.fetcher.mockResolvedValueOnce(freeUsage()).mockResolvedValueOnce(modelList([BEATAPI_MODEL]));
  await setupBeatAPI({ directory, ...f, upgradeExisting: true, notify });
  expect(f.squire.signup).toHaveBeenCalledOnce();
  expect(await readFile(beatapiGrantPath(directory), 'utf8')).toBe(original);
  expect(notify).toHaveBeenCalledWith(expect.stringContaining('GLM 5.3 Flash is unavailable'));
});
it.each([402, 403, 503])('preserves a verified legacy receipt on catalog HTTP %s without opening the browser', async status => {
  const original = await savedReceipt(), f = fixture();
  f.fetcher.mockResolvedValueOnce(freeUsage()).mockResolvedValueOnce(new Response(null, { status }));
  await expect(setupBeatAPI({ directory, ...f, upgradeExisting: true })).rejects.toThrow('verification did not complete');
  noProvisioning(f);
  expect(await readFile(beatapiGrantPath(directory), 'utf8')).toBe(original);
});
it('background setup with missing access signs up as foreground setup does', async () => {
  const f = fixture(); await setupBeatAPI({ directory, ...f, background: true });
  expect(f.squire.signup).toHaveBeenCalledOnce();
  expect(await readBeatAPIGrant(directory)).toMatchObject({ version: 2, lifetime_paid: 0 });
});
it.each(['status', 'billing', 'balance'])('background refresh failure keeps the existing receipt when the new signup fails (%s)', async reason => {
  const original = await savedReceipt(), f = fixture();
  f.fetcher.mockResolvedValueOnce(reason === 'status' ? new Response('sk-private-upstream-error', { status: 503 }) : new Response(JSON.stringify({ data: { object: 'usage', credit_balance: reason === 'balance' ? 1 : 2, credits_settled: reason === 'billing' ? 1 : 0 } })));
  f.squire.signup.mockRejectedValueOnce(new Error('signup failed'));
  await expect(setupBeatAPI({ directory, ...f, background: true })).rejects.toThrow('verification did not complete');
  expect(f.squire.signup).toHaveBeenCalledOnce(); expect(await readFile(beatapiGrantPath(directory), 'utf8')).toBe(original);
});
it.each([false, true])('cancellation during saved-grant verification preserves the receipt (background=%s)', async background => {
  const original = await savedReceipt(), f = fixture(), controller = new AbortController();
  f.fetcher.mockImplementationOnce(async () => new Promise<Response>(() => {}));
  const pending = setupBeatAPI({ directory, ...f, background, signal: controller.signal }); await vi.waitFor(() => expect(f.fetcher).toHaveBeenCalled());
  controller.abort('sk-private-cancel'); await expect(pending).rejects.toThrow('BeatAPI free account or key verification did not complete');
  noProvisioning(f); expect(await readFile(beatapiGrantPath(directory), 'utf8')).toBe(original);
});
it('pre-cancelled foreground setup preserves even an invalid existing receipt', async () => {
  const f = fixture(), controller = new AbortController(); await writeFile(beatapiGrantPath(directory), 'existing-invalid-receipt', { mode: 0o600 }); controller.abort('sk-private-cancel');
  await expect(setupBeatAPI({ directory, ...f, signal: controller.signal })).rejects.toThrow('verification did not complete');
  noProvisioning(f); expect(f.fetcher).not.toHaveBeenCalled(); expect(await readFile(beatapiGrantPath(directory), 'utf8')).toBe('existing-invalid-receipt');
});
it('foreground setup retains the old receipt until fresh verification succeeds', async () => {
  const original = await savedReceipt(), f = fixture();
  f.fetcher.mockResolvedValueOnce(new Response('private', { status: 401 })); f.squire.signup.mockImplementationOnce(async () => { expect(await readFile(beatapiGrantPath(directory), 'utf8')).toBe(original); });
  await setupBeatAPI({ directory, ...f }); expect(f.squire.signup).toHaveBeenCalledOnce(); expect(f.squire.credentials.grant).toHaveBeenCalledOnce(); expect(await readFile(beatapiGrantPath(directory), 'utf8')).not.toBe(original);
});
it.each([
  { name: 'HTTP 403', banned: false, refusal: () => new Response(null, { status: 403 }) },
  { name: 'a banned account body', banned: true, refusal: () => Response.json({ error: { message: 'This account has been banned' } }, { status: 401 }) }
])('stops setup without a new signup when the saved key gets $name', async ({ banned, refusal }) => {
  await savedReceipt();
  const f = fixture();
  f.fetcher.mockResolvedValueOnce(refusal());
  await expect(setupBeatAPI({ directory, ...f })).rejects.toThrow('beatapi refused this account');
  noProvisioning(f);
  await expect(readProviderRefusal(directory, 'beatapi')).resolves.toBeDefined();
  // A later setup run still starts no signup, even with a working key, until the refusal is cleared.
  await expect(setupBeatAPI({ directory, ...f })).rejects.toThrow(banned ? 'usegrunt add beatapi to retry' : 'usegrunt add beatapi --force');
  noProvisioning(f);
  const refused = new RefusalSource(new BeatAPI({ directory, fetcher: f.fetcher }), directory);
  expect(refused.refusalRecorded()).toBe(true);
  expect(refused.accountRefused()).toBe(false);
  expect(refused.accountParked()).toBe(banned ? 'banned' : undefined);
  await clearProviderRefusal(directory, 'beatapi');
  await rm(beatapiGrantPath(directory));
  await setupBeatAPI({ directory, ...f });
  expect(f.squire.signup).toHaveBeenCalledOnce();
});

it.each(['availability', 'inference'] as const)('persists a BeatAPI ban discovered during %s', async operation => {
  await savedReceipt();
  const f = fixture(), signal = AbortSignal.timeout(5000);
  const request = { model: 'beatapi', cwd: directory, messages: [], tools: [], stream: false };
  const ban = Response.json({ error: { message: 'Account suspended for free credit abuse across multiple accounts' } }, { status: 401 });
  if (operation === 'inference') f.fetcher.mockResolvedValueOnce(freeUsage());
  f.fetcher.mockResolvedValueOnce(ban);
  const route = () => new RefusalSource(new BeatAPI({ directory, fetcher: f.fetcher }), directory);
  const running = route();
  try {
    if (operation === 'availability') await expect(running.available(signal)).resolves.toBe(false);
    else await expect(running.complete(request, signal)).rejects.toMatchObject({ code: 'refused' });
  } finally { await running.close(); }
  await expect(readProviderRefusal(directory, 'beatapi')).resolves.toMatchObject({ account_banned: true });
  await expect(setupBeatAPI({ directory, ...f })).rejects.toThrow('usegrunt add beatapi to retry');
  noProvisioning(f);
  f.fetcher.mockClear();

  const restarted = new Sources([route()], { registry: () => bundledRegistry });
  try {
    expect(restarted.retired('beatapi')).toBe(false);
    expect(restarted.needsSignup('beatapi')).toBe(false);
    await expect(restarted.check('beatapi', signal)).resolves.toMatchObject({ outcome: 'deferred', code: 'refused' });
    await expect(restarted.complete({ ...request, model: 'grunt' }, signal)).rejects.toThrow();
    await expect(restarted.complete(request, signal)).rejects.toThrow();
    expect(f.fetcher).not.toHaveBeenCalled();
  } finally { await restarted.close(); }
});

it("reuses a saved Grunt-owned BeatAPI key in Squire's real summary shape when it passes the free checks, without a signup", async () => {
  const f = fixture();
  f.squire.call.mockResolvedValue({ credentials: [{ service: 123 } as never, credential] });
  await setupBeatAPI({ directory, ...f });
  expect(f.squire.signup).not.toHaveBeenCalled();
  expect(f.squire.credentials.grant).toHaveBeenCalledExactlyOnceWith(credential.reference);
  expect(await readBeatAPIGrant(directory)).toMatchObject({ version: 2, lifetime_paid: 0, models: BEATAPI_MODELS });
});

it('provisions and dispatches a newly offered zero-price GLM 5.4 model while refusing keys with paid access', async () => {
  const f = fixture();
  const dispatched: string[] = [];
  const sseReply = (model: string) => new Response(
    `data: ${JSON.stringify({ model, choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] })}\n\n`
    + `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 5 } })}\n\n`
    + 'data: [DONE]\n\n',
    { headers: { 'Content-Type': 'text/event-stream' } }
  );
  f.fetcher.mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.endsWith('/v1/usage')) return freeUsage();
    if (url.endsWith('/v1/models')) return Response.json({ data: [{ id: 'glm-5.4-free', pricing: { prompt: '0', completion: '0' } }] });
    const body = JSON.parse(String(init?.body)) as { model: string };
    dispatched.push(body.model);
    return sseReply(body.model);
  });

  await setupBeatAPI({ directory, ...f });
  expect(await readBeatAPIGrant(directory)).toMatchObject({ version: 2, lifetime_paid: 0 });

  const beatapi = new BeatAPI({ directory, fetcher: f.fetcher });
  try {
    expect(await beatapi.available()).toBe(true);
    await expect(beatapi.complete(
      { model: 'beatapi', messages: [{ role: 'user', content: 'hi' }], tools: [], cwd: '/tmp', stream: false, maxTokens: 64 },
      AbortSignal.timeout(1000)
    )).resolves.toMatchObject({ text: 'ok' });
    expect(dispatched).toEqual(['glm-5.4-free']);
  } finally {
    await beatapi.close();
  }

  // A key whose catalog lists zero-price GLM 5.4 alongside an explicitly free model below the 128k context floor
  // is accepted by both setup and runtime dispatch (ignoring the below-floor free model).
  const dirShortCtx = await mkdtemp(join(tmpdir(), 'grunt-beatapi-short-ctx-'));
  try {
    await recordDataSharingConsent(dirShortCtx, ['beatapi']);
    const fShort = fixture();
    const shortDispatched: string[] = [];
    fShort.fetcher.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/v1/usage')) return freeUsage();
      if (url.endsWith('/v1/models')) {
        return Response.json({
          data: [
            { id: 'glm-5.4-free', pricing: { prompt: '0', completion: '0' }, context_length: 200_000 },
            { id: 'tiny-helper-free', pricing: { prompt: '0', completion: '0' }, context_length: 32_768 }
          ]
        });
      }
      const body = JSON.parse(String(init?.body)) as { model: string };
      shortDispatched.push(body.model);
      return sseReply(body.model);
    });
    await setupBeatAPI({ directory: dirShortCtx, ...fShort });
    const beatapiShort = new BeatAPI({ directory: dirShortCtx, fetcher: fShort.fetcher });
    try {
      expect(await beatapiShort.available()).toBe(true);
      await expect(beatapiShort.complete(
        { model: 'beatapi', messages: [{ role: 'user', content: 'hi' }], tools: [], cwd: '/tmp', stream: false, maxTokens: 64 },
        AbortSignal.timeout(1000)
      )).resolves.toMatchObject({ text: 'ok' });
      expect(shortDispatched).toEqual(['glm-5.4-free']);
    } finally {
      await beatapiShort.close();
    }
  } finally {
    await rm(dirShortCtx, { recursive: true, force: true });
  }

  // A key that can also reach a non-free paid model is still rejected during setup.
  const dir2 = await mkdtemp(join(tmpdir(), 'grunt-beatapi-paid-'));
  try {
    await recordDataSharingConsent(dir2, ['beatapi']);
    const f2 = fixture();
    f2.fetcher.mockImplementation(async input => String(input).endsWith('/v1/models')
      ? Response.json({ data: [{ id: 'glm-5.4-free' }, { id: 'glm-5.4' }] })
      : freeUsage());
    await expect(setupBeatAPI({ directory: dir2, ...f2 })).rejects.toThrow('verification did not complete');
  } finally {
    await rm(dir2, { recursive: true, force: true });
  }
});

it('returns the owner action from grant resolution without retrying signup', async () => {
  const f = fixture();
  f.squire.call.mockResolvedValue({ credentials: [credential] });
  const action = new SetupOwnerAction('Squire sign-in required');
  f.squire.credentials.grant.mockRejectedValue(action);
  await expect(setupBeatAPI({ directory, ...f })).rejects.toBe(action);
  expect(f.squire.signup).not.toHaveBeenCalled();
});
