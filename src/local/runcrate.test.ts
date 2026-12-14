import { DeclarativeApi } from './declarative-api.js';
import { RUNCRATE_BILLING_ORIGIN, RUNCRATE_DEEPSEEK, RUNCRATE_ORIGIN, RuncrateVerificationError, readRuncrateGrant, verifyRuncrateDirectGrant, verifyRuncrateSquireGrant, writeRuncrateGrant } from './fixtures/compatible-api.js';
import { chmod, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { recordDataSharingConsent } from './data-sharing.js';
import { Sources } from './source.js';
import { createLocalApp } from './api.js';
import { credentialFingerprint, providerAllowedRequestOrigins, writeVaultEntry } from './vault.js';

const paths: string[] = [];
const grant = { base_url: 'https://grant.test/runcrate', token: 'synthetic-private-grant' };
const verified = (target: { base_url: string; token: string }) => ({
  free_account_verified: true as const,
  key_topups_disabled: true as const,
  credential_sha256: credentialFingerprint(target),
  verified_at: new Date().toISOString()
});
const request = { model: 'grunt', messages: [{ role: 'user', content: 'hello' }], tools: [], cwd: process.cwd(), stream: false };
async function directory(approved = true) {
  const path = await mkdtemp(join(tmpdir(), 'grunt-runcrate-')); paths.push(path);
  if (approved) await recordDataSharingConsent(path, ['runcrate']);
  return path;
}
const catalog = () => Response.json({ data: [{ id: RUNCRATE_DEEPSEEK }] });
const reply = (model: unknown = RUNCRATE_DEEPSEEK) => Response.json({ model, choices: [{ message: { content: 'Hello from Runcrate' } }], usage: { prompt_tokens: 23, completion_tokens: 5 } });
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(paths.splice(0).map(path => rm(path, { recursive: true, force: true }))); });

it('persists only a private free-account/top-ups-disabled receipt and checks the exact model without inference', async () => {
  const path = await directory(); await writeRuncrateGrant({ ...grant, unwanted: 'not stored' } as typeof grant, path, { verification: verified(grant) });
  expect(await readRuncrateGrant(path)).toMatchObject({ ...grant, free_account_verified: true, key_topups_disabled: true });
  expect(JSON.parse(await readFile(join(path, 'runcrate.json'), 'utf8'))).not.toHaveProperty('unwanted');
  expect((await stat(join(path, 'runcrate.json'))).mode & 0o777).toBe(0o600);
  expect(await readdir(path)).toEqual(['data-sharing-consent.json', 'runcrate.json']);
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({ data: [{ id: RUNCRATE_DEEPSEEK }] }));
  expect(await new DeclarativeApi('runcrate', { directory: path, fetcher }).available()).toBe(true);
  expect(fetcher).toHaveBeenCalledOnce(); expect(fetcher.mock.calls[0]![0]).toBe(`${grant.base_url}/v1/models`);
});

it('routes Grunt through only the pinned Runcrate model with the requested output budget', async () => {
  const path = await directory(); await writeRuncrateGrant(grant, path, { verification: verified(grant) });
  const fetcher = vi.fn<typeof fetch>(async url => String(url).endsWith('/models') ? catalog() : reply());
  const sources = new Sources([new DeclarativeApi('runcrate', { directory: path, fetcher })]);
  const response = await createLocalApp(sources).request('http://127.0.0.1:8788/v1/chat/completions', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...request, max_tokens: 90000 })
  });
  expect(response.status).toBe(200); expect(response.headers.get('x-grunt-source')).toBe('runcrate');
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(fetcher.mock.calls[1]![0]).toBe(`${grant.base_url}/v1/chat/completions`);
  expect(JSON.parse(String(fetcher.mock.calls[1]![1]?.body))).toMatchObject({ model: RUNCRATE_DEEPSEEK, max_tokens: 90000,
    stream: true, stream_options: { include_usage: true } });
  await sources.close();
});

it('refuses a raw grant until free access and disabled key top-ups were verified', async () => {
  const path = await directory(); await writeFile(join(path, 'runcrate.json'), JSON.stringify(grant), { mode: 0o600 });
  const fetcher = vi.fn<typeof fetch>(), source = new DeclarativeApi('runcrate', { directory: path, fetcher });
  expect(await source.available()).toBe(false);
  await expect(source.complete(request, AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'logged_out' });
  expect(fetcher).not.toHaveBeenCalled();
  await writeFile(join(path, 'runcrate.json'), JSON.stringify({ ...grant, free_account_verified: true, key_topups_disabled: false, verified_at: new Date().toISOString() }), { mode: 0o600 });
  expect(await source.available()).toBe(false); expect(fetcher).not.toHaveBeenCalled();
});

it('serves existing grants on every request without a saved consent receipt', async () => {
  const path = await directory(false); await writeRuncrateGrant(grant, path, { verification: verified(grant) });
  const fetcher = vi.fn<typeof fetch>(async url => String(url).endsWith('/models') ? catalog() : reply()), source = new DeclarativeApi('runcrate', { directory: path, fetcher });
  await source.complete(request, AbortSignal.timeout(1000));
  await source.complete(request, AbortSignal.timeout(1000));
  expect(fetcher.mock.calls.filter(([url]) => !String(url).endsWith('/models')).length).toBe(2);
});

it.each(['deepseek-v4-flash', 'deepseek-v3.2', null])('rejects a different or unidentified returned model: %s', async model => {
  const path = await directory(); await writeRuncrateGrant(grant, path, { verification: verified(grant) });
  const fetcher = vi.fn<typeof fetch>(async url => String(url).endsWith('/models') ? catalog() : reply(model));
  await expect(new DeclarativeApi('runcrate', { directory: path, fetcher }).complete(request, AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'upstream' });
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('rejects unsafe grant files and HTTPS endpoint substitutions', async () => {
  const path = await directory(); await writeRuncrateGrant(grant, path, { verification: verified(grant) });
  await chmod(join(path, 'runcrate.json'), 0o644); await expect(readRuncrateGrant(path)).rejects.toThrow('Unsafe');
  await rm(join(path, 'runcrate.json'));
  await writeFile(join(path, 'target.json'), JSON.stringify(grant), { mode: 0o600 });
  await symlink(join(path, 'target.json'), join(path, 'runcrate.json'));
  await expect(readRuncrateGrant(path)).rejects.toThrow();
  for (const base_url of ['http://grant.test', 'https://user:pass@grant.test', 'https://grant.test/?token=private']) {
    await expect(writeRuncrateGrant({ ...grant, base_url }, path)).rejects.toThrow('endpoint');
  }
});

it('propagates quota without retry or a paid model fallback', async () => {
  const path = await directory(); await writeRuncrateGrant(grant, path, { verification: verified(grant) });
  const fetcher = vi.fn<typeof fetch>(async url => String(url).endsWith('/models') ? catalog() : new Response('private upstream message', { status: 429, headers: { 'Retry-After': '12' } }));
  await expect(new DeclarativeApi('runcrate', { directory: path, fetcher }).complete(request, AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'quota', retryAfter: 12, message: 'runcrate returned HTTP 429' });
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('requires exact-credential billing verification for both direct vault keys and refreshed Squire egress grants', async () => {
  const path = await directory();
  const key1 = 'sk-runcrate-original-1';
  const key2 = 'sk-runcrate-replacement-2';
  const direct1 = { base_url: RUNCRATE_ORIGIN, token: key1 };
  const direct2 = { base_url: RUNCRATE_ORIGIN, token: key2 };

  await writeVaultEntry('runcrate', { api_key: key1, source: 'import' }, path);
  await expect(writeRuncrateGrant(direct1, path)).rejects.toBeInstanceOf(RuncrateVerificationError);
  await expect(stat(join(path, 'runcrate.json'))).rejects.toMatchObject({ code: 'ENOENT' });

  const proof1 = verified(direct1);
  await writeRuncrateGrant(direct1, path, { verification: proof1 });
  expect(await readRuncrateGrant(path, {})).toMatchObject({ ...direct1, key_topups_disabled: true });

  // Replacing the key in vault.json rejects unverified or stale-fingerprint direct receipt writes.
  await writeVaultEntry('runcrate', { api_key: key2, source: 'import' }, path);
  await expect(writeRuncrateGrant(direct2, path)).rejects.toBeInstanceOf(RuncrateVerificationError);
  await expect(writeRuncrateGrant(direct2, path, { verification: proof1 })).rejects.toBeInstanceOf(RuncrateVerificationError);
  await expect(writeRuncrateGrant(direct2, path, {
    verification: { ...proof1, credential_sha256: credentialFingerprint(direct2), key_topups_disabled: false as unknown as true }
  })).rejects.toBeInstanceOf(RuncrateVerificationError);
  // Existing receipt remains bound to key1 until key2 is verified.
  expect(JSON.parse(await readFile(join(path, 'runcrate.json'), 'utf8'))).toMatchObject({
    credential_sha256: credentialFingerprint(direct1)
  });

  // Direct verifier rejects non-inference origins (including www.runcrate.ai and untrusted hosts) before any network call.
  const unusedFetcher = vi.fn<typeof fetch>();
  for (const invalidOrigin of [RUNCRATE_BILLING_ORIGIN, 'https://evil.runcrate.test', 'https://api.beatapi.io']) {
    await expect(verifyRuncrateDirectGrant({ base_url: invalidOrigin, token: key2 }, { fetcher: unusedFetcher }))
      .rejects.toBeInstanceOf(RuncrateVerificationError);
  }
  expect(unusedFetcher).not.toHaveBeenCalled();

  // Built-in direct verifier sends requests only to vault-allowlisted origins with redirect: error.
  const allowedOrigins = providerAllowedRequestOrigins('runcrate');
  const makeBillingFetcher = (overrides: { balance?: unknown; autoRecharge?: unknown; paymentMethods?: unknown; models?: unknown; billingStatus?: number } = {}) =>
    vi.fn<typeof fetch>(async (url, init) => {
      const target = String(url);
      expect(allowedOrigins).toContain(new URL(target).origin);
      expect(init?.redirect).toBe('error');
      expect(new Headers(init?.headers).get('Authorization')).toBe(`Bearer ${key2}`);
      if (target === `${RUNCRATE_BILLING_ORIGIN}/api/v1/billing/balance`) {
        if (overrides.billingStatus) return new Response(null, { status: overrides.billingStatus });
        return Response.json(overrides.balance ?? { data: { creditsBalance: 0, activeUsageCost: 0, floating_balance_usd: 0 } });
      }
      if (target === `${RUNCRATE_BILLING_ORIGIN}/api/v1/billing/auto-recharge`) {
        return Response.json(overrides.autoRecharge ?? { data: { enabled: false } });
      }
      if (target === `${RUNCRATE_BILLING_ORIGIN}/api/v1/billing/payment-methods`) {
        return Response.json(overrides.paymentMethods ?? { data: [] });
      }
      if (target === `${RUNCRATE_ORIGIN}/v1/models`) {
        return Response.json(overrides.models ?? { data: [{ id: RUNCRATE_DEEPSEEK }] });
      }
      return new Response(null, { status: 404 });
    });

  await expect(verifyRuncrateDirectGrant(direct2, { fetcher: makeBillingFetcher({ balance: { data: { creditsBalance: 5, activeUsageCost: 0 } } }) }))
    .rejects.toBeInstanceOf(RuncrateVerificationError);
  await expect(verifyRuncrateDirectGrant(direct2, { fetcher: makeBillingFetcher({ autoRecharge: { data: { enabled: true } } }) }))
    .rejects.toBeInstanceOf(RuncrateVerificationError);
  await expect(verifyRuncrateDirectGrant(direct2, { fetcher: makeBillingFetcher({ paymentMethods: { data: [{ type: 'card', last4: '4242' }] } }) }))
    .rejects.toBeInstanceOf(RuncrateVerificationError);
  await expect(verifyRuncrateDirectGrant(direct2, { fetcher: makeBillingFetcher({ billingStatus: 403 }) }))
    .rejects.toBeInstanceOf(RuncrateVerificationError);
  await expect(verifyRuncrateDirectGrant(direct2, { fetcher: makeBillingFetcher({ models: { data: [{ id: 'other-model' }] } }) }))
    .rejects.toBeInstanceOf(RuncrateVerificationError);
  await expect(verifyRuncrateDirectGrant(direct2, {
    fetcher: makeBillingFetcher({ models: { data: [{ id: 'tencent/hy4-preview-free', is_free: true, pricing: { prompt: '0', completion: '0' }, context_length: 200_000 }] } })
  })).rejects.toBeInstanceOf(RuncrateVerificationError);

  // Setup verification applies the named-request score rule (allows verified score-0 free offers),
  // and honors route-specific -1 overrides in the active registry before probing inference.
  const verifiedUnscored = await verifyRuncrateDirectGrant(direct2, {
    fetcher: makeBillingFetcher({ models: { data: [{ id: 'other-model', is_free: true, pricing: { prompt: '0', completion: '0' }, context_length: 200_000 }] } })
  });
  expect(verifiedUnscored).toMatchObject({ free_account_verified: true, key_topups_disabled: true });

  const { bundledRuntimeRegistry } = await import('../registry.js');
  const overriddenRegistry = {
    ...bundledRuntimeRegistry,
    modelScores: [
      ...bundledRuntimeRegistry.modelScores!,
      { family: 'Other Model', score: 90, routeScores: { runcrate: -1 } }
    ]
  };
  await expect(verifyRuncrateDirectGrant(direct2, {
    registry: overriddenRegistry,
    fetcher: makeBillingFetcher({ models: { data: [{ id: 'other-model', is_free: true, pricing: { prompt: '0', completion: '0' }, context_length: 200_000 }] } })
  })).rejects.toBeInstanceOf(RuncrateVerificationError);

  const verified2 = await verifyRuncrateDirectGrant(direct2, { fetcher: makeBillingFetcher() });
  expect(verified2).toMatchObject({
    free_account_verified: true,
    key_topups_disabled: true,
    credential_sha256: credentialFingerprint(direct2)
  });
  await writeRuncrateGrant(direct2, path, { verification: verified2 });
  expect(await readRuncrateGrant(path, {})).toMatchObject({ ...direct2, key_topups_disabled: true });

  // Refreshed Squire egress grants also fail closed without an exact-fingerprint verification proof.
  const refreshedEgress = { base_url: 'https://trusty-squire-api.fly.dev/v1/egress/g_refreshed1234567890', token: 'synthetic-egress-refreshed' };
  await expect(writeRuncrateGrant(refreshedEgress, path)).rejects.toBeInstanceOf(RuncrateVerificationError);
  await expect(writeRuncrateGrant(refreshedEgress, path, { verification: verified2 })).rejects.toBeInstanceOf(RuncrateVerificationError);

  // Squire verifier checks billing through use_credential without exporting the raw key, then checks /v1/models on the egress grant.
  const makeSquireVerifier = (overrides: { balance?: unknown; autoRecharge?: unknown; paymentMethods?: unknown; status?: number } = {}) => ({
    call: vi.fn(async (name: string, args: Record<string, unknown>) => {
      expect(name).toBe('use_credential');
      expect(args.reference).toBe('vault://runcrate-refreshed');
      const http = args.http as { method: string; url: string; headers: Record<string, string> };
      expect(http.method).toBe('GET');
      expect(http.headers.Authorization).toBe('Bearer ${SECRET}');
      expect(new URL(http.url).origin).toBe(RUNCRATE_BILLING_ORIGIN);
      if (overrides.status) {
        return { response: { status: overrides.status, headers: {}, body: '{}', truncated: false } };
      }
      if (http.url.endsWith('/api/v1/billing/balance')) {
        return { response: { status: 200, headers: {}, body: JSON.stringify(overrides.balance ?? { data: { creditsBalance: 0, activeUsageCost: 0 } }), truncated: false } };
      }
      if (http.url.endsWith('/api/v1/billing/auto-recharge')) {
        return { response: { status: 200, headers: {}, body: JSON.stringify(overrides.autoRecharge ?? { data: { enabled: false } }), truncated: false } };
      }
      if (http.url.endsWith('/api/v1/billing/payment-methods')) {
        return { response: { status: 200, headers: {}, body: JSON.stringify(overrides.paymentMethods ?? { data: [] }), truncated: false } };
      }
      return { response: { status: 404, headers: {}, body: '{}', truncated: false } };
    })
  });
  const egressModelsFetcher = vi.fn<typeof fetch>(async (url, init) => {
    expect(String(url)).toBe(`${refreshedEgress.base_url}/v1/models`);
    expect(new Headers(init?.headers).get('Authorization')).toBe(`Bearer ${refreshedEgress.token}`);
    return Response.json({ data: [{ id: RUNCRATE_DEEPSEEK }] });
  });

  await expect(verifyRuncrateSquireGrant(refreshedEgress, { fetcher: egressModelsFetcher })).rejects.toBeInstanceOf(RuncrateVerificationError);
  await expect(verifyRuncrateSquireGrant(refreshedEgress, {
    squire: makeSquireVerifier({ autoRecharge: { data: { enabled: true } } }),
    reference: 'vault://runcrate-refreshed',
    fetcher: egressModelsFetcher
  })).rejects.toBeInstanceOf(RuncrateVerificationError);
  await expect(verifyRuncrateSquireGrant(refreshedEgress, {
    squire: makeSquireVerifier({ status: 401 }),
    reference: 'vault://runcrate-refreshed',
    fetcher: egressModelsFetcher
  })).rejects.toMatchObject({ code: 'logged_out', diagnostics: { httpStatus: 401 } });
  expect(egressModelsFetcher).not.toHaveBeenCalled();

  const verifiedEgress = await verifyRuncrateSquireGrant(refreshedEgress, {
    squire: makeSquireVerifier(),
    reference: 'vault://runcrate-refreshed',
    fetcher: egressModelsFetcher
  });
  expect(egressModelsFetcher).toHaveBeenCalledOnce();
  await writeRuncrateGrant(refreshedEgress, path, { verification: verifiedEgress });
  expect(await readRuncrateGrant(path, {})).toMatchObject({
    ...refreshedEgress,
    credential_sha256: credentialFingerprint(refreshedEgress),
    key_topups_disabled: true
  });
});

it('distinguishes account-covered list-priced DeepSeek from paid-only models in a mixed Runcrate catalog', async () => {
  const path = await directory();
  await writeRuncrateGrant(grant, path, { verification: verified(grant) });
  const dispatched: string[] = [];
  let glmMode: 'paid' | 'unpriced' | 'free' = 'paid';
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    if (String(url).endsWith('/models')) {
      return Response.json({
        data: [
          glmMode === 'unpriced'
            ? { id: 'z-ai/glm-5.4', context_length: 200_000 }
            : {
                id: 'z-ai/glm-5.4',
                pricing: glmMode === 'free' ? { prompt: '0', completion: '0' } : { prompt: '0.001', completion: '0.002' }
              },
          { id: 'moonshotai/kimi-k3.1-pro', is_free: false },
          // Standard list prices on the account-covered free DeepSeek offer must still qualify.
          { id: RUNCRATE_DEEPSEEK, pricing: { prompt: '0.00014', completion: '0.00028' } }
        ]
      });
    }
    const body = JSON.parse(String(init?.body)) as { model: string };
    dispatched.push(body.model);
    if (glmMode !== 'free' && body.model !== RUNCRATE_DEEPSEEK) {
      return Response.json({ error: { message: 'payment required' } }, { status: 402 });
    }
    return reply(body.model);
  });
  const source = new DeclarativeApi('runcrate', { directory: path, fetcher });
  try {
    expect(await source.available()).toBe(true);
    await expect(source.complete(request, AbortSignal.timeout(1000))).resolves.toMatchObject({ text: 'Hello from Runcrate' });
    expect(dispatched).toEqual([RUNCRATE_DEEPSEEK]);
  } finally {
    await source.close();
  }

  // Non-account-covered offers that omit pricing completely must also be rejected in favor of DeepSeek.
  glmMode = 'unpriced';
  const sourceUnpriced = new DeclarativeApi('runcrate', { directory: path, fetcher });
  try {
    expect(await sourceUnpriced.available()).toBe(true);
    await expect(sourceUnpriced.complete(request, AbortSignal.timeout(1000))).resolves.toMatchObject({ text: 'Hello from Runcrate' });
    expect(dispatched).toEqual([RUNCRATE_DEEPSEEK, RUNCRATE_DEEPSEEK]);
  } finally {
    await sourceUnpriced.close();
  }

  // When another scored model carries explicit zero pricing in the same catalog, it ranks ahead of DeepSeek.
  glmMode = 'free';
  const source2 = new DeclarativeApi('runcrate', { directory: path, fetcher });
  try {
    expect(await source2.available()).toBe(true);
    await expect(source2.complete(request, AbortSignal.timeout(1000))).resolves.toMatchObject({ text: 'Hello from Runcrate' });
    expect(dispatched).toEqual([RUNCRATE_DEEPSEEK, RUNCRATE_DEEPSEEK, 'z-ai/glm-5.4']);
  } finally {
    await source2.close();
  }
});

it('passes the active registry through Runcrate setup billing verification and probe without dispatching rejected overrides', async () => {
  const { bundledRuntimeRegistry } = await import('../registry.js');
  const { setup } = await import('./setup.js');
  const path = await directory();
  const inferencePosts: string[] = [];
  const egressBase = 'https://trusty-squire-api.fly.dev/v1/egress/g_setupoverride123456';
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    const target = String(url);
    if (target === `${egressBase}/v1/models`) {
      return Response.json({
        data: [{ id: 'acme/override-free', is_free: true, pricing: { prompt: '0', completion: '0' }, context_length: 200_000 }]
      });
    }
    if (target.endsWith('/v1/chat/completions')) {
      inferencePosts.push(String(init?.body ?? ''));
      return Response.json({ error: { message: 'should not dispatch' } }, { status: 500 });
    }
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal('fetch', fetcher);
  const squire = {
    credentials: {
      list: vi.fn(async () => [{ reference: 'cred_runcrate_override', service: 'runcrate', label: 'grunt', field_names: ['api_key'] }]),
      grant: vi.fn(async () => ({ base_url: egressBase, token: 'synthetic-egress-override-token' }))
    },
    runs: { start: vi.fn(async () => ({ run: { id: 'runcrate', state: 'dropped' }, decision: 'drop' as const })), get: vi.fn() },
    call: vi.fn(async (_name: string, args: Record<string, unknown>) => {
      const http = args.http as { url: string };
      if (http.url.endsWith('/billing/balance')) return { response: { status: 200, body: JSON.stringify({ data: { creditsBalance: 0, activeUsageCost: 0 } }) } };
      if (http.url.endsWith('/billing/auto-recharge')) return { response: { status: 200, body: JSON.stringify({ data: { enabled: false } }) } };
      if (http.url.endsWith('/billing/payment-methods')) return { response: { status: 200, body: JSON.stringify({ data: [] }) } };
      return { response: { status: 404, body: '{}' } };
    })
  };
  const overriddenRegistry = {
    ...bundledRuntimeRegistry,
    modelScores: [
      ...bundledRuntimeRegistry.modelScores!,
      { family: 'Override Free', score: 90, routeScores: { runcrate: -1 } }
    ]
  };
  try {
    await expect(setup(() => {}, ['runcrate'], {
      directory: path,
      registry: () => overriddenRegistry,
      squire: squire as never
    })).rejects.toThrow();
    expect(squire.call).toHaveBeenCalled();
    expect(inferencePosts).toEqual([]);
    await expect(readRuncrateGrant(path, {})).rejects.toThrow();
  } finally {
    vi.unstubAllGlobals();
  }
});
