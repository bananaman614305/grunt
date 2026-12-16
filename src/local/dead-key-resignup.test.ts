import { execFileSync } from 'node:child_process';
import type { setupFallbacks } from './fallback-setup.js';
import { KILO_FIXTURE_MODEL, legacyKiloRegistry } from './fixtures/kilo-registry.js';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DECLARATIVE_APP_INSTALL } from '../registry.js';
import type { DeclarativeAppAdapter, Registry } from '../registry.js';
import { appSandboxPaths, detectSandboxBackend } from './app-sandbox.js';
import { createLocalApp } from './api.js';
import { setupCrowLLM } from './crowllm-setup.js';
import { declarativeAppDataSharingPolicy, recordDataSharingConsent } from './data-sharing.js';
import { DeclarativeApp, setupDeclarativeApp } from './declarative-app.js';
import { attachCredentialFingerprint, clearDeadKeys, hasDeadKey, isDeadGrant, isKeyAuthRejection, recordDeadKey } from './dead-key.js';
import { DiagnosticsStore } from './diagnostics.js';
import { FREE_API_PROVIDERS } from './free-api.js';
import { KILO_ORIGIN, Kilo } from './kilo.js';
import { setupNumes } from './numes-setup.js';
import { setupPollinations } from './pollinations-setup.js';
import { POLLINATIONS_MODEL, pollinationsGrantPath, readPollinationsGrant, writePollinationsGrant } from './pollinations.js';
import { readProviderRefusal, RefusalSource } from './provider-refusal.js';
import { SourceRecovery } from './recovery.js';
import { bootstrapKilo, BrowserSquire, setup } from './setup.js';
import type { SetupSquire } from './setup-squire.js';
import { guardedSignupChoice } from './signup-mcp.js';
import { signupPlanner } from './fixtures/signup-planner.js';
import { SourceError, Sources } from './source.js';
import type { ModelRequest, Source } from './source-contract.js';
import { readVaultGrant, writeVaultEntry } from './vault.js';
import { DeclarativeApi } from './declarative-api.js';

type SetupOptions = Parameters<typeof setupFallbacks>[0];
let directory: string;

const kiloModel = () => ({
  id: KILO_FIXTURE_MODEL,
  isFree: true,
  context_length: 131072,
  pricing: { prompt: '0', completion: '0' },
  supported_parameters: ['tools', 'max_tokens']
});

const kiloReply = (text = 'Hello.') => ({
  model: KILO_FIXTURE_MODEL,
  choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 4, completion_tokens: 2, cost: 0, cost_details: { upstream_inference_cost: 0, upstream_inference_prompt_cost: 0, upstream_inference_completions_cost: 0 } }
});

const chatRequest = (model = 'kilo'): ModelRequest => ({
  model,
  cwd: directory,
  messages: [{ role: 'user', content: 'Say hello' }],
  tools: [],
  stream: false
});

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'grunt-dead-key-'));
  await recordDataSharingConsent(directory, ['kilo', 'numes', 'crowllm']);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await rm(directory, { recursive: true, force: true });
});

describe('dead key detection, background resignup queue, and verification before save', () => {
  it('queues background signup and marks key dead when Kilo gets 401 then answers anonymously', async () => {
    await writeVaultEntry('kilo', { api_key: 'revoked-kilo-key', origin: 'https://api.kilo.ai', source: 'local' }, directory);
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url) === `${KILO_ORIGIN}/models`) return Response.json({ data: [kiloModel()] });
      if (String(url) === 'https://api.kilo.ai/api/gateway/chat/completions') {
        return new Headers(init?.headers).get('authorization') === 'Bearer fresh-kilo-key'
          ? Response.json(kiloReply('Signed-in answer.'))
          : new Response(JSON.stringify({ error: 'Invalid token' }), { status: 401 });
      }
      if (String(url) === `${KILO_ORIGIN}/chat/completions`) {
        return Response.json(kiloReply('Anonymous answer.'));
      }
      throw new Error(`Unexpected URL: ${String(url)}`);
    });

    const kilo = new Kilo({ registry: () => legacyKiloRegistry, directory, fetcher });
    const pool = new Sources([kilo]);
    const store = await DiagnosticsStore.open({ directory });
    pool.setDiagnostics(store);

    const setupSpy = vi.fn(async (options: SetupOptions) => {
      expect(options.adapters).toEqual(['kilo']);
      expect(options.kiloAccount).toBe(true);
      await writeVaultEntry('kilo', { api_key: 'fresh-kilo-key', origin: 'https://api.kilo.ai', source: 'squire' }, directory);
      await options.onAttemptResult?.({ id: 'kilo', status: 'opened', reused: false, stage: 'commit' });
      return { unavailable: [] };
    });

    // Even when the pool already meets its reserve target (4+ open routes) and
    // the source is trial-tier (not in recommended reserve eligible()),
    // a rejected saved key must still queue background replacement.
    const recovery = new SourceRecovery({
      directory,
      candidates: async () => [],
      open: async () => 5,
      eligible: () => false,
      resignupEligible: id => id === 'kilo',
      registry: () => legacyKiloRegistry,
      notify: () => {},
      setup: setupSpy
    });

    const warnSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    pool.setRouteDropped(id => {
      if (pool.needsKeyReplacement(id)) recovery.queueResignup(id);
    });

    try {
      const app = createLocalApp(pool);
      const first = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(chatRequest('kilo'))
      });
      expect(first.status).toBe(200);
      expect(first.headers.get('X-Grunt-Source')).toBe('kilo');
      expect((await first.json() as { choices: { message: { content: string } }[] }).choices[0]!.message.content).toBe('Anonymous answer.');

      // Dead key was persisted and reported even though anonymous fallback answered.
      expect(await hasDeadKey(directory, 'kilo')).toBe(true);
      expect(await isDeadGrant(directory, 'kilo', { base_url: 'https://api.kilo.ai', token: 'revoked-kilo-key' })).toBe(true);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('kilo saved API key rejected; queuing background signup'));

      // Background signup ran on the existing recovery loop without blocking the request.
      await vi.waitFor(() => expect(setupSpy).toHaveBeenCalledOnce());

      // Next request uses the new signed-in key directly and clears the dead-key marker.
      const second = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(chatRequest('kilo'))
      });
      expect(second.status).toBe(200);
      expect((await second.json() as { choices: { message: { content: string } }[] }).choices[0]!.message.content).toBe('Signed-in answer.');
      expect(await hasDeadKey(directory, 'kilo')).toBe(false);
    } finally {
      await recovery.close();
      await pool.close();
      await store.close();
    }
  });

  it('dedupes in-flight rejections to one active signup, retains failed replacements, and retries on next sync even with a full pool', async () => {
    let releaseFirst!: () => void;
    const firstStarted = new Promise<void>(resolve => { releaseFirst = resolve; });
    let unblockFirst!: () => void;
    const firstGate = new Promise<void>(resolve => { unblockFirst = resolve; });
    let attempt = 0;
    const setupSpy = vi.fn(async (options: SetupOptions) => {
      attempt++;
      if (attempt === 1) {
        releaseFirst();
        await firstGate;
        // First replacement fails verification.
        await options.onAttemptResult?.({ id: 'kilo', status: 'failed', reused: false, stage: 'verify' });
        return { unavailable: ['kilo'] };
      }
      // Second attempt (triggered by next registry sync) succeeds.
      await options.onAttemptResult?.({ id: 'kilo', status: 'opened', reused: false, stage: 'commit' });
      return { unavailable: [] };
    });

    const recovery = new SourceRecovery({
      directory,
      candidates: async () => [],
      open: async () => 5,
      eligible: () => false,
      resignupEligible: id => id === 'kilo',
      registry: () => legacyKiloRegistry,
      notify: () => {},
      setup: setupSpy
    });

    try {
      // Queue N times before and while attempt 1 is in flight: strictly deduped to 1 active signup.
      expect(recovery.queueResignup('kilo')).toBe(true);
      expect(recovery.queueResignup('kilo')).toBe(false);
      expect(recovery.queuedResignups()).toEqual(['kilo']);

      await firstStarted;
      expect(recovery.queueResignup('kilo')).toBe(false);
      expect(recovery.queuedResignups()).toEqual(['kilo']);

      unblockFirst();
      await vi.waitFor(() => expect(setupSpy).toHaveBeenCalledTimes(1));
      // Give the microtask queue a moment to confirm no immediate tight-loop duplicate runs.
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(setupSpy).toHaveBeenCalledTimes(1);
      // Failed replacement stays pending for the next sync pass.
      expect(recovery.queuedResignups()).toEqual(['kilo']);

      // Next registry sync retries automatically with a full route pool and no new user request.
      recovery.synced();
      await vi.waitFor(() => expect(setupSpy).toHaveBeenCalledTimes(2));
      // Retired only after verified installation succeeds.
      await vi.waitFor(() => expect(recovery.queuedResignups()).toEqual([]));

      // Subsequent sync does not retry a retired replacement.
      recovery.synced();
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(setupSpy).toHaveBeenCalledTimes(2);
    } finally {
      unblockFirst();
      await recovery.close();
    }
  });

  it('does not save a newly captured key when its authenticated test call fails and keeps old state', async () => {
    await writeVaultEntry('kilo', { api_key: 'old-dead-key', origin: 'https://api.kilo.ai', source: 'local' }, directory);
    await recordDeadKey(directory, 'kilo', {
      grant: { base_url: 'https://api.kilo.ai', token: 'old-dead-key' },
      httpStatus: 401
    });

    let signedUp = false;
    const squire: SetupSquire = {
      credentials: {
        list: vi.fn(async () => signedUp
          ? [{ service: 'kilo', reference: 'vault://new-bad-kilo', field_names: ['api_key'], auth_strategy: 'api_key' }]
          : []),
        grant: vi.fn(async () => ({ base_url: 'https://api.kilo.ai', token: 'new-bad-key' }))
      },
      runs: {
        start: vi.fn(async () => {
          signedUp = true;
          return { run: { id: 'kilo', state: 'completed' }, decision: 'silent' as const };
        }),
        get: vi.fn(async () => ({ state: 'completed' }))
      }
    };

    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toBe('https://api.kilo.ai/api/profile');
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer new-bad-key');
      return new Response(JSON.stringify({ error: 'Invalid token', success: false }), { status: 401 });
    });

    const notes: string[] = [];
    await expect(bootstrapKilo(squire, directory, line => notes.push(line), { fetcher })).rejects.toThrow('no verified Kilo credential');

    expect(fetcher).toHaveBeenCalledOnce();
    // Old vault entry is preserved untouched; the bad key was never saved.
    expect(await readVaultGrant('kilo', directory)).toMatchObject({
      base_url: 'https://api.kilo.ai',
      token: 'old-dead-key'
    });
    expect(notes.some(line => line.includes('HTTP 401'))).toBe(true);
    expect(await hasDeadKey(directory, 'kilo')).toBe(true);
  });

  it('ignores an existing dead key in listSquireApiKeyCredentials callers and runs signup instead of short-circuiting', async () => {
    const deadRef = 'vault://dead-numes-key';
    const freshRef = 'vault://fresh-numes-key';
    await recordDeadKey(directory, 'numes', { reference: deadRef, httpStatus: 401 });

    let signedUp = false;
    const squire = {
      call: vi.fn(async () => ({
        credentials: [
          { reference: deadRef, service: 'numes', label: 'Grunt Free', field_names: ['api_key'], allowed_hosts: ['api.numes.ai'] },
          ...(signedUp ? [{ reference: freshRef, service: 'numes', label: 'Grunt Free', field_names: ['api_key'], allowed_hosts: ['api.numes.ai'] }] : [])
        ]
      })),
      signup: vi.fn(async () => { signedUp = true; }),
      credentials: {
        list: vi.fn(async () => []),
        grant: vi.fn(async (ref: string) => ({
          base_url: 'https://api.numes.ai',
          token: ref === freshRef ? 'numes-working-key' : 'numes-dead-key'
        }))
      },
      runs: {
        start: vi.fn(async () => { throw new Error('unused'); }),
        get: vi.fn(async () => { throw new Error('unused'); })
      }
    };

    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (url, init) => {
      if (new Headers(init?.headers).get('authorization') !== 'Bearer numes-working-key') {
        return new Response(null, { status: 401 });
      }
      return String(url).endsWith('/api/v1/key')
        ? Response.json({ data: { disabled: false, is_management_key: false, limit: 0, limit_remaining: 0 } })
        : Response.json({
            data: [{
              id: FREE_API_PROVIDERS.numes.model,
              context_length: 1_048_576,
              pricing: { prompt: '0', completion: '0' },
              supported_parameters: ['tools']
            }]
          });
    }));

    await setupNumes({ directory, squire, notify: () => {}, background: true });
    expect(squire.signup).toHaveBeenCalledOnce();
    expect(squire.credentials.grant).toHaveBeenCalledExactlyOnceWith(freshRef);
    expect(await readVaultGrant('numes', directory)).toMatchObject({ token: 'numes-working-key' });
    expect(await hasDeadKey(directory, 'numes')).toBe(false);
  });

  it.each(['missing', 'dead', 'existing'] as const)('requires a capture from this signup with a %s local key', async saved => {
    if (saved !== 'missing') await writeVaultEntry('kilo', { api_key: 'existing-kilo-key', origin: 'https://api.kilo.ai', source: 'local' }, directory);
    if (saved === 'dead') await recordDeadKey(directory, 'kilo', {
      grant: { base_url: 'https://api.kilo.ai', token: 'existing-kilo-key' }, httpStatus: 401,
    });
    const planner = await signupPlanner({ directory, registry: () => legacyKiloRegistry, action: { action: 'done' },
      url: 'https://app.kilo.ai/users/sign-in?state=private-callback-fixture' });
    try {
      const result = await planner.squire.runs.start({
        service: 'kilo', plan: 'free', project_name: 'grunt', category: 'ai', cost_cents: 0, recurrence: 'none',
      });
      expect(result.run.state).toBe('dropped');
      expect(result.reason).toContain('Signup completed without capturing a key (https://app.kilo.ai/users/sign-in)');
      expect(result.reason).not.toContain('private-callback-fixture');
      expect(planner.requests.length).toBeGreaterThan(1);
    } finally { await planner.close(); }
  });

  it('does not mark a saved key dead on transient 5xx or timeout', async () => {
    await writeVaultEntry('kilo', { api_key: 'good-kilo-key', origin: 'https://api.kilo.ai', source: 'local' }, directory);
    const fetcher = vi.fn<typeof fetch>(async url => {
      if (String(url) === `${KILO_ORIGIN}/models`) return Response.json({ data: [kiloModel()] });
      return new Response(null, { status: 503 });
    });

    const kilo = new Kilo({ registry: () => legacyKiloRegistry, directory, fetcher });
    const wrapped = new RefusalSource(kilo, directory);
    const pool = new Sources([wrapped]);
    const dropped: string[] = [];
    pool.setRouteDropped(id => dropped.push(id));

    try {
      await expect(pool.complete(chatRequest('kilo'), new AbortController().signal)).rejects.toMatchObject({ code: 'upstream' });
      expect(kilo.signInRejected()).toBe(false);
      expect(await hasDeadKey(directory, 'kilo')).toBe(false);
      expect(pool.needsKeyReplacement('kilo')).toBe(false);
      expect(dropped).toEqual([]);

      // Verify classifier directly for 5xx, timeout, quota, account ban 403 vs auth 401/403.
      expect(isKeyAuthRejection(new SourceError('upstream', '503', undefined, undefined, { httpStatus: 503 }))).toBe(false);
      expect(isKeyAuthRejection(new SourceError('timeout', 'timed out'))).toBe(false);
      expect(isKeyAuthRejection(new SourceError('quota', '429', 60, undefined, { httpStatus: 429 }))).toBe(false);
      expect(isKeyAuthRejection(new SourceError('refused', 'banned', undefined, undefined, { httpStatus: 403 }))).toBe(false);
      expect(isKeyAuthRejection(new SourceError('logged_out', '401', undefined, undefined, { httpStatus: 401 }))).toBe(true);
      const auth403 = new SourceError('logged_out', '403 invalid api key', undefined, undefined, { httpStatus: 403 });
      auth403.failureCause = 'auth_invalid';
      expect(isKeyAuthRejection(auth403)).toBe(true);
      const unconfigured = new SourceError('logged_out', 'zro access is not configured');
      unconfigured.failureCause = 'unconfigured';
      expect(isKeyAuthRejection(unconfigured)).toBe(false);
    } finally {
      await pool.close();
    }
  });

  it('does not queue key replacement when an unconfigured source fails a cold maintenance check', async () => {
    const zro = new DeclarativeApi('zro', { directory, registry: () => legacyKiloRegistry });
    const wrapped = new RefusalSource(zro, directory);
    const pool = new Sources([wrapped], { registry: () => legacyKiloRegistry });
    const queued: string[] = [];
    pool.setRouteDropped(id => {
      if (pool.needsKeyReplacement(id)) queued.push(id);
    });

    try {
      const check = await pool.check('zro', AbortSignal.timeout(1000));
      expect(check).toMatchObject({ outcome: 'failed', code: 'logged_out' });
      expect(pool.failureCause('zro')).toBe('unconfigured');
      expect(pool.needsKeyReplacement('zro')).toBe(false);
      expect(queued).toEqual([]);
    } finally {
      await pool.close();
    }
  });

  it('queues background resignup for a generic non-fallback source on HTTP 401', async () => {
    await writeVaultEntry('crowllm', { api_key: 'dead-crow-key', origin: 'https://crowllm.com', source: 'local' }, directory);
    const raw: Source = {
      id: 'crowllm',
      supportsFunctionTools: true,
      available: async () => true,
      complete: async () => {
        throw new SourceError('logged_out', 'CrowLLM returned HTTP 401', undefined, undefined, { httpStatus: 401 });
      }
    };
    const source = new RefusalSource(raw, directory);
    const pool = new Sources([source]);
    const queued: string[] = [];
    pool.setRouteDropped(id => {
      if (pool.needsKeyReplacement(id)) queued.push(id);
    });

    try {
      await expect(pool.complete(chatRequest('crowllm'), new AbortController().signal)).rejects.toMatchObject({ code: 'logged_out' });
      expect(await hasDeadKey(directory, 'crowllm')).toBe(true);
      expect(await isDeadGrant(directory, 'crowllm', { base_url: 'https://crowllm.com', token: 'dead-crow-key' })).toBe(true);
      expect(queued).toEqual(['crowllm']);
      // Saved dead key file is preserved on disk (only marked dead, not deleted before replacement).
      expect(JSON.parse(await readFile(join(directory, 'vault.json'), 'utf8')).providers.crowllm.api_key).toBe('dead-crow-key');
    } finally {
      await pool.close();
    }
  });

  it('asks the signup model to create a fresh key when the saved key was rejected', async () => {
    await writeVaultEntry('kilo', { api_key: 'revoked-kilo-key', origin: 'https://api.kilo.ai', source: 'local' }, directory);
    await recordDeadKey(directory, 'kilo', { grant: { base_url: 'https://api.kilo.ai', token: 'revoked-kilo-key' }, httpStatus: 401 });
    const planner = await signupPlanner({ directory, registry: () => legacyKiloRegistry });
    try {
      await planner.squire.runs.start({
        service: 'kilo', plan: 'free', project_name: 'grunt', category: 'ai', cost_cents: 0, recurrence: 'none',
      });
      const goal = String(planner.requests[0]?.messages[0]?.content);
      expect(goal).toContain('Create a fresh API key for grunt. The previously saved key was rejected.');
      expect(goal).not.toContain('revoked-kilo-key');
    } finally { await planner.close(); }
  });

  it('classifies auth-invalid HTTP 403 as dead key (not account ban), account-ban 403 as refusal, and transient 503 without marking keys dead', async () => {
    await writeVaultEntry('kilo', { api_key: 'auth-403-kilo-key', origin: 'https://api.kilo.ai', source: 'local' }, directory);
    const auth403Fetcher = vi.fn<typeof fetch>(async url => {
      if (String(url) === `${KILO_ORIGIN}/models`) return Response.json({ data: [kiloModel()] });
      if (String(url) === 'https://api.kilo.ai/api/gateway/chat/completions') {
        return new Response(JSON.stringify({ error: 'Invalid API token' }), { status: 403 });
      }
      return Response.json(kiloReply('Anonymous fallback after auth 403'));
    });
    const kiloAuth = new RefusalSource(new Kilo({ registry: () => legacyKiloRegistry, directory, fetcher: auth403Fetcher }), directory);
    const reply = await kiloAuth.complete(chatRequest('kilo'), new AbortController().signal);
    expect(reply.text).toBe('Anonymous fallback after auth 403');
    expect(await hasDeadKey(directory, 'kilo')).toBe(true);
    expect(await readProviderRefusal(directory, 'kilo')).toBeUndefined();
    await kiloAuth.close();

    // Separate directory for account-ban 403 -> recorded as account refusal, NOT dead key.
    const banDir = await mkdtemp(join(tmpdir(), 'grunt-ban-403-'));
    try {
      await recordDataSharingConsent(banDir, ['kilo']);
      await writeVaultEntry('kilo', { api_key: 'banned-kilo-key', origin: 'https://api.kilo.ai', source: 'local' }, banDir);
      const banFetcher = vi.fn<typeof fetch>(async url => {
        if (String(url) === `${KILO_ORIGIN}/models`) return Response.json({ data: [kiloModel()] });
        return new Response(JSON.stringify({ error: 'Account banned for abuse' }), { status: 403 });
      });
      const kiloBan = new RefusalSource(new Kilo({ registry: () => legacyKiloRegistry, directory: banDir, fetcher: banFetcher }), banDir);
      await expect(kiloBan.complete(chatRequest('kilo'), new AbortController().signal)).rejects.toMatchObject({ code: 'refused' });
      expect(await readProviderRefusal(banDir, 'kilo')).toBeDefined();
      expect(await hasDeadKey(banDir, 'kilo')).toBe(false);
      await kiloBan.close();
    } finally {
      await rm(banDir, { recursive: true, force: true });
    }

    // RefusalSource with an explicitly classified auth-invalid HTTP 403 marks dead key, not account refusal.
    const auth403Dir = await mkdtemp(join(tmpdir(), 'grunt-refusal-auth403-'));
    try {
      await writeVaultEntry('crowllm', { api_key: 'crow-auth-403', origin: 'https://crowllm.com', source: 'local' }, auth403Dir);
      const raw: Source = {
        id: 'crowllm',
        supportsFunctionTools: true,
        available: async () => true,
        complete: async () => {
          const err = new SourceError('logged_out', 'Invalid API key', undefined, undefined, { httpStatus: 403 });
          err.failureCause = 'auth_invalid';
          throw err;
        }
      };
      const wrapped = new RefusalSource(raw, auth403Dir);
      await expect(wrapped.complete(chatRequest('crowllm'), new AbortController().signal)).rejects.toMatchObject({ code: 'logged_out' });
      expect(await hasDeadKey(auth403Dir, 'crowllm')).toBe(true);
      expect(await readProviderRefusal(auth403Dir, 'crowllm')).toBeUndefined();
    } finally {
      await rm(auth403Dir, { recursive: true, force: true });
    }

    // CrowLLM and Numes do NOT mark candidates dead or trigger signup on transient HTTP 503.
    const transientSquire = (service: string, host: string) => ({
      call: vi.fn(async () => ({
        credentials: [{ reference: `vault://${service}-saved`, service, label: 'Grunt Free', field_names: ['api_key'], allowed_hosts: [host] }]
      })),
      signup: vi.fn(async () => {}),
      credentials: {
        list: vi.fn(async () => []),
        grant: vi.fn(async () => ({ base_url: `https://${host}`, token: `${service}-good-key` }))
      },
      runs: { start: vi.fn(), get: vi.fn() }
    });
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => new Response(null, { status: 503 })));
    const numesSq = transientSquire('numes', 'api.numes.ai');
    await expect(setupNumes({ directory, squire: numesSq, notify: () => {}, background: true })).rejects.toThrow('unavailable');
    expect(numesSq.signup).not.toHaveBeenCalled();
    expect(await hasDeadKey(directory, 'numes')).toBe(false);

    const crowSq = transientSquire('crowllm', 'crowllm.com');
    await expect(setupCrowLLM({ directory, squire: crowSq, notify: () => {}, background: true })).rejects.toThrow('could not be verified');
    expect(crowSq.signup).not.toHaveBeenCalled();
    expect(await hasDeadKey(directory, 'crowllm')).toBe(false);
  });

  it('does not commit compatible-API verified grant on transient probe failure and preserves Pollinations receipt on failed dead-key replacement', async () => {
    // Compatible API (runcrate uses addVerifiedGrant): transient 502 probe must NOT write vault or receipt.
    await recordDataSharingConsent(directory, ['runcrate', 'pollinations']);
    vi.spyOn(DeclarativeApi.prototype, 'available').mockResolvedValue(false);
    vi.spyOn(DeclarativeApi.prototype, 'complete').mockRejectedValue(
      new SourceError('upstream', 'runcrate returned HTTP 502', undefined, undefined, { httpStatus: 502 })
    );
    vi.spyOn(BrowserSquire.prototype, 'connect').mockResolvedValue();
    vi.spyOn(BrowserSquire.prototype, 'close').mockResolvedValue();
    vi.spyOn(BrowserSquire.prototype, 'call').mockImplementation(async (name, args) => {
      if (name === 'list_credentials') {
        return { credentials: [{ service: 'runcrate', reference: 'vault://runcrate-new', field_names: ['api_key'], allowed_hosts: ['api.runcrate.ai', 'www.runcrate.ai'] }] };
      }
      if (name === 'grant_app_access') return { base_url: 'https://egress.squire.test/runcrate', token: 'candidate-runcrate-key' };
      if (name === 'use_credential') {
        const url = String((args.http as { url?: unknown } | undefined)?.url ?? '');
        if (url.endsWith('/api/v1/billing/balance')) return { response: { status: 200, headers: {}, body: JSON.stringify({ data: { creditsBalance: 0, activeUsageCost: 0 } }), truncated: false } };
        if (url.endsWith('/api/v1/billing/auto-recharge')) return { response: { status: 200, headers: {}, body: JSON.stringify({ data: { enabled: false } }), truncated: false } };
        if (url.endsWith('/api/v1/billing/payment-methods')) return { response: { status: 200, headers: {}, body: JSON.stringify({ data: [] }), truncated: false } };
      }
      return {};
    });
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({ data: [{ id: 'deepseek-ai/DeepSeek-V4.1-Flash' }] })));
    await expect(setup(() => {}, ['runcrate'], { directory })).rejects.toMatchObject({ code: 'upstream' });
    await expect(stat(join(directory, 'runcrate.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readVaultGrant('runcrate', directory)).toBeUndefined();

    // Pollinations: failed replacement during dead-key recovery preserves existing receipt and dead-key marker.
    const oldPollinations = {
      version: 1 as const,
      base_url: 'https://trusty-squire-api.fly.dev/v1/egress/g_oldpollinations123',
      token: 'old-pollinations-token',
      upstream_origin: 'https://gen.pollinations.ai' as const,
      model: POLLINATIONS_MODEL,
      verified_at: new Date().toISOString(),
      free_account_verified: true as const,
      key_zero_budget_verified: true as const,
      quest_pollen_only: true as const
    };
    await writePollinationsGrant(oldPollinations, directory);
    await recordDeadKey(directory, 'pollinations', {
      grant: { base_url: oldPollinations.base_url, token: oldPollinations.token },
      httpStatus: 401
    });
    const polSquire = {
      approveDataSharing: vi.fn(),
      signup: vi.fn(async () => {}),
      credentials: {
        list: vi.fn(async () => [{
          service: 'pollinations',
          reference: 'vault://pollinations-candidate',
          field_names: ['api_key'],
          label: 'grunt-free-pollinations',
          auth_strategy: 'api_key',
          allowed_hosts: ['gen.pollinations.ai']
        }]),
        grant: vi.fn(async () => ({ base_url: 'https://trusty-squire-api.fly.dev/v1/egress/g_newpollinations456', token: 'bad-new-pollinations-token' }))
      }
    };
    const polFetcher = vi.fn<typeof fetch>(async () => new Response(null, { status: 401 }));
    await expect(setupPollinations({ directory, squire: polSquire, fetcher: polFetcher })).rejects.toThrow('did not complete');
    // Old receipt and dead-key marker are both preserved intact.
    expect(await readPollinationsGrant(directory)).toMatchObject({ token: 'old-pollinations-token' });
    expect(await stat(pollinationsGrantPath(directory))).toBeDefined();
    expect(await hasDeadKey(directory, 'pollinations')).toBe(true);
  });

  it('does not mark a newly installed replacement key dead when a late 401 arrives for an older in-flight request', async () => {
    await writeVaultEntry('crowllm', { api_key: 'old-crow-key', origin: 'https://crowllm.com', source: 'local' }, directory);
    let releaseInFlight!: () => void;
    const inFlightGate = new Promise<void>(resolve => { releaseInFlight = resolve; });
    const raw: Source = {
      id: 'crowllm',
      supportsFunctionTools: true,
      available: async () => true,
      complete: async () => {
        await inFlightGate;
        throw new SourceError('logged_out', 'CrowLLM returned HTTP 401', undefined, undefined, { httpStatus: 401 });
      }
    };
    const source = new RefusalSource(raw, directory);
    const pool = new Sources([source]);
    const queued: string[] = [];
    pool.setRouteDropped(id => { if (pool.needsKeyReplacement(id)) queued.push(id); });

    try {
      const pending = pool.complete(chatRequest('crowllm'), new AbortController().signal);
      // Wait for complete() to enter and snapshot old-crow-key, then install replacement key.
      await new Promise(resolve => setTimeout(resolve, 15));
      await writeVaultEntry('crowllm', { api_key: 'fresh-crow-key', origin: 'https://crowllm.com', source: 'squire' }, directory);
      await clearDeadKeys(directory, 'crowllm');

      releaseInFlight();
      await expect(pending).rejects.toMatchObject({ code: 'logged_out' });

      // Replacement key must NOT be fingerprinted as dead, and no duplicate re-signup is queued.
      expect(await hasDeadKey(directory, 'crowllm')).toBe(false);
      expect(await isDeadGrant(directory, 'crowllm', { base_url: 'https://crowllm.com', token: 'fresh-crow-key' })).toBe(false);
      expect(queued).toEqual([]);
    } finally {
      await pool.close();
    }
  });

  it('defers queued replacements to the next sync when session creation or pre-signup fails instead of looping continuously', async () => {
    await writeVaultEntry('kilo', { api_key: 'dead-kilo-retry', origin: 'https://api.kilo.ai', source: 'local' }, directory);
    await recordDeadKey(directory, 'kilo', { grant: { base_url: 'https://api.kilo.ai', token: 'dead-kilo-retry' }, httpStatus: 401 });

    let sessionCalls = 0;
    let setupCalls = 0;
    let phase: 'no_session' | 'session_throw' | 'signup_throw' | 'succeed' = 'no_session';
    const recovery = new SourceRecovery({
      directory,
      maxOpenRoutes: 1,
      registry: () => legacyKiloRegistry,
      candidates: async () => [],
      open: async () => 1,
      notify: () => {},
      beginSession: async () => {
        sessionCalls++;
        if (phase === 'no_session') return undefined;
        if (phase === 'session_throw') throw new Error('broker unavailable');
        return {
          squire: { useRegistry: () => {}, close: async () => {} } as unknown as SetupSquire & { useRegistry: () => void; close: () => Promise<void> },
          signal: new AbortController().signal,
          close: async () => {}
        } as unknown as Awaited<ReturnType<NonNullable<ConstructorParameters<typeof SourceRecovery>[0]['beginSession']>>>;
      },
      setup: async options => {
        if (phase === 'signup_throw') throw new Error('signup unavailable');
        setupCalls++;
        await writeVaultEntry('kilo', { api_key: 'verified-kilo-after-defer', origin: 'https://api.kilo.ai', source: 'squire' }, directory);
        await clearDeadKeys(directory, 'kilo');
        await options.onAttemptResult?.({ id: 'kilo', status: 'opened', reused: false, stage: 'commit' });
        return { unavailable: [] };
      }
    });

    try {
      // Pre-signup failure 1: beginSession returns undefined -> attempts once and stops until next sync.
      recovery.queueResignup('kilo');
      await vi.waitFor(() => expect(sessionCalls).toBe(1));
      await new Promise(resolve => setTimeout(resolve, 60));
      expect(sessionCalls).toBe(1);
      expect(setupCalls).toBe(0);
      expect(recovery.queuedResignups()).toEqual(['kilo']);

      // Pre-signup failure 2: beginSession throws on next sync -> attempts once and stops until next sync.
      phase = 'session_throw';
      recovery.synced();
      await vi.waitFor(() => expect(sessionCalls).toBe(2));
      await new Promise(resolve => setTimeout(resolve, 60));
      expect(sessionCalls).toBe(2);
      expect(setupCalls).toBe(0);
      expect(recovery.queuedResignups()).toEqual(['kilo']);

      // The signup fails after session creation. Retry on the next sync.
      phase = 'signup_throw';
      recovery.synced();
      await vi.waitFor(() => expect(sessionCalls).toBe(3));
      await new Promise(resolve => setTimeout(resolve, 60));
      expect(sessionCalls).toBe(3);
      expect(setupCalls).toBe(0);
      expect(recovery.queuedResignups()).toEqual(['kilo']);

      // Next sync succeeds -> installs verified replacement and retires queue entry.
      phase = 'succeed';
      recovery.synced();
      await vi.waitFor(() => expect(recovery.queuedResignups()).toEqual([]));
      expect(sessionCalls).toBe(4);
      expect(setupCalls).toBe(1);
      expect(await hasDeadKey(directory, 'kilo')).toBe(false);
    } finally {
      await recovery.close();
    }
  });

  it('limits key-replacement rotation strictly to the full rejected key identity from the observed control label', () => {
    // Account, plan, and destructive controls are blocked with and without allowKeyReplacement.
    for (const opts of [{}, { allowKeyReplacement: true, replacementKeyNames: ['grunt-free-kilo'] }] as const) {
      expect(guardedSignupChoice('Close account', opts)).toBe(false);
      expect(guardedSignupChoice('Cancel plan', opts)).toBe(false);
      expect(guardedSignupChoice('Delete account', opts)).toBe(false);
      expect(guardedSignupChoice('Delete API key', opts)).toBe(false);
      expect(guardedSignupChoice('Revoke API key', opts)).toBe(false);
      expect(guardedSignupChoice('Upgrade plan', opts)).toBe(false);
    }

    // Creating a new key stays allowed even when no rotation identity is established.
    expect(guardedSignupChoice('Create new API key', { allowKeyReplacement: true })).toBe(true);
    expect(guardedSignupChoice('Create API key')).toBe(true);

    // Without an established rejected key identity, all rotations are blocked.
    expect(guardedSignupChoice('Rotate API key for grunt-free-kilo', { allowKeyReplacement: true })).toBe(false);
    expect(guardedSignupChoice('Rotate API key for grunt', { allowKeyReplacement: true })).toBe(false);
    expect(guardedSignupChoice('Rotate API key', { allowKeyReplacement: true })).toBe(false);
    expect(guardedSignupChoice('Regenerate API key', { allowKeyReplacement: true })).toBe(false);

    // Partial prefix matches and separator changes (hyphen vs underscore vs space) must NEVER authorize rotation.
    expect(guardedSignupChoice('Rotate API key for grunt QA', { allowKeyReplacement: true, replacementKeyNames: ['grunt-free-kilo'] })).toBe(false);
    expect(guardedSignupChoice('Rotate API key for grunt QA', { allowKeyReplacement: true, replacementKeyNames: ['grunt'] })).toBe(false);
    expect(guardedSignupChoice('Rotate API key for grunt_free_kilo', { allowKeyReplacement: true, replacementKeyNames: ['grunt-free-kilo'] })).toBe(false);
    expect(guardedSignupChoice('Rotate API key for grunt free kilo', { allowKeyReplacement: true, replacementKeyNames: ['grunt-free-kilo'] })).toBe(false);
    expect(guardedSignupChoice('Rotate API key for analytics', { allowKeyReplacement: true, replacementKeyNames: ['grunt'] })).toBe(false);
    expect(guardedSignupChoice('Rotate API key for analytics', { allowKeyReplacement: true, replacementKeyNames: ['grunt-free-kilo'] })).toBe(false);
    expect(guardedSignupChoice('Rotate API key', { allowKeyReplacement: true, replacementKeyNames: ['grunt'] })).toBe(false);

    // Unrelated account controls and other named keys stay blocked.
    expect(guardedSignupChoice('Reset password', { allowKeyReplacement: true, replacementKeyNames: ['grunt'] })).toBe(false);
    expect(guardedSignupChoice('Reset 2FA', { allowKeyReplacement: true, replacementKeyNames: ['grunt'] })).toBe(false);
    expect(guardedSignupChoice('Reset account', { allowKeyReplacement: true, replacementKeyNames: ['grunt'] })).toBe(false);
    expect(guardedSignupChoice('Reset', { allowKeyReplacement: true, replacementKeyNames: ['grunt'] })).toBe(false);
    expect(guardedSignupChoice('Reset settings', { allowKeyReplacement: true, replacementKeyNames: ['grunt'] })).toBe(false);
    expect(guardedSignupChoice('Rotate API key for production', { allowKeyReplacement: true, replacementKeyNames: ['grunt'] })).toBe(false);
    expect(guardedSignupChoice('Rotate API key for staging', { allowKeyReplacement: true, replacementKeyNames: ['grunt'] })).toBe(false);
    expect(guardedSignupChoice('Rotate personal API key', { allowKeyReplacement: true, replacementKeyNames: ['grunt'] })).toBe(false);

    // Exact full-identity matches from the observed control label are permitted ONLY when allowKeyReplacement is true.
    expect(guardedSignupChoice('Regenerate grunt API key', { allowKeyReplacement: true, replacementKeyNames: ['grunt'] })).toBe(true);
    expect(guardedSignupChoice('Rotate API key for grunt-free-kilo', { allowKeyReplacement: true, replacementKeyNames: ['grunt-free-kilo'] })).toBe(true);
    expect(guardedSignupChoice('Reset grunt-free-kilo key', { allowKeyReplacement: true, replacementKeyNames: ['grunt-free-kilo'] })).toBe(true);
    expect(guardedSignupChoice('grunt-free-kilo: Rotate API key', { allowKeyReplacement: true, replacementKeyNames: ['grunt-free-kilo'] })).toBe(true);
    expect(guardedSignupChoice('Regenerate grunt API key', { replacementKeyNames: ['grunt'] })).toBe(false);
    expect(guardedSignupChoice('Reset grunt-free-kilo key', { replacementKeyNames: ['grunt-free-kilo'] })).toBe(false);
  });

  it('does not mark a replacement key dead when no snapshot existed at dispatch or when transport carries an older fingerprint', async () => {
    // Subcase A: no saved key existed at dispatch; a replacement is installed mid-flight, then a 401 arrives with unknown sent credential.
    let releaseNoSnap!: () => void;
    const noSnapGate = new Promise<void>(resolve => { releaseNoSnap = resolve; });
    const rawNoSnap: Source = {
      id: 'crowllm',
      supportsFunctionTools: true,
      available: async () => true,
      complete: async () => {
        await noSnapGate;
        throw new SourceError('logged_out', 'CrowLLM returned HTTP 401', undefined, undefined, { httpStatus: 401 });
      }
    };
    const poolA = new Sources([new RefusalSource(rawNoSnap, directory)]);
    const queuedA: string[] = [];
    poolA.setRouteDropped(id => { if (poolA.needsKeyReplacement(id)) queuedA.push(id); });
    try {
      const pending = poolA.complete(chatRequest('crowllm'), new AbortController().signal);
      await new Promise(resolve => setTimeout(resolve, 15));
      await writeVaultEntry('crowllm', { api_key: 'fresh-replacement-key', origin: 'https://crowllm.com', source: 'squire' }, directory);
      releaseNoSnap();
      await expect(pending).rejects.toMatchObject({ code: 'logged_out' });
      expect(await hasDeadKey(directory, 'crowllm')).toBe(false);
      expect(await isDeadGrant(directory, 'crowllm', { base_url: 'https://crowllm.com', token: 'fresh-replacement-key' })).toBe(false);
      expect(queuedA).toEqual([]);
    } finally {
      await poolA.close();
    }

    // Subcase B: transport attaches the exact grant sent over the wire; if it matches current disk key, it marks dead and queues re-signup.
    const rawWithTransport: Source = {
      id: 'crowllm',
      supportsFunctionTools: true,
      available: async () => true,
      complete: async () => {
        const err = new SourceError('logged_out', 'CrowLLM returned HTTP 401', undefined, undefined, { httpStatus: 401 });
        attachCredentialFingerprint(err, { base_url: 'https://crowllm.com', token: 'fresh-replacement-key' });
        throw err;
      }
    };
    const poolB = new Sources([new RefusalSource(rawWithTransport, directory)]);
    const queuedB: string[] = [];
    poolB.setRouteDropped(id => { if (poolB.needsKeyReplacement(id)) queuedB.push(id); });
    try {
      await expect(poolB.complete(chatRequest('crowllm'), new AbortController().signal)).rejects.toMatchObject({ code: 'logged_out' });
      expect(await hasDeadKey(directory, 'crowllm')).toBe(true);
      expect(await isDeadGrant(directory, 'crowllm', { base_url: 'https://crowllm.com', token: 'fresh-replacement-key' })).toBe(true);
      expect(queuedB).toEqual(['crowllm']);
    } finally {
      await poolB.close();
    }
  });

  it.each([false, true])('requires an exact rejected credential label before allowing rotation (present: %s)', async labeled => {
    await recordDeadKey(directory, 'kilo', { reference: 'vault://dead-kilo', httpStatus: 401 });
    const planner = await signupPlanner({ directory, registry: () => legacyKiloRegistry,
      controls: ['Rotate API key for grunt_free_kilo', 'Rotate API key for grunt-free-kilo', 'Create new API key'],
      action: turn => turn <= 3 ? { action: 'click', control: turn } : { action: 'blocked', wall: 'phone' },
    });
    vi.spyOn(planner.squire.credentials, 'list').mockResolvedValue(labeled
      ? [{ service: 'kilo', label: 'grunt-free-kilo', reference: 'vault://dead-kilo', field_names: ['api_key'] }]
      : []);
    try {
      await planner.squire.runs.start({
        service: 'kilo', plan: 'free', project_name: 'grunt', category: 'ai', cost_cents: 0, recurrence: 'none',
      });
      expect(planner.click.mock.calls.map(([target]) => target)).toEqual(labeled
        ? [{ kind: 'ref', ref: '2' }, { kind: 'ref', ref: '3' }]
        : [{ kind: 'ref', ref: '3' }]);
    } finally { await planner.close(); }
  });

  it('does not count old remote metadata as a new capture for a custom goal', async () => {
    const planner = await signupPlanner({ directory, registry: () => legacyKiloRegistry, action: { action: 'done' } });
    vi.spyOn(planner.squire.credentials, 'list').mockResolvedValue([{
      service: 'kilo', label: 'grunt', reference: 'vault://remote-kilo', field_names: ['api_key'],
    }]);
    try {
      await expect(planner.squire.signup('kilo', 'https://app.kilo.ai/profile', 'Sign in and capture a Kilo API key.'))
        .rejects.toThrow('Signup completed without capturing a key');
    } finally { await planner.close(); }
  });

  it('Reproduction declarative-app-stale-reauth: re-authenticates a logged_out declarative app via both queueResignup and sync-time candidates()', async ctx => {
    const backend = await detectSandboxBackend();
    if (backend?.kind !== 'bwrap') return ctx.skip('needs a real bwrap sandbox');
    const cliDir = await mkdtemp(join(tmpdir(), 'grunt-reauth-cli-'));
    try {
      const cliScript = [
        '#!/usr/bin/env node',
        'const fs = require("node:fs");',
        'const path = require("node:path");',
        'const credPath = path.join(process.env.HOME, ".config/manicode/credentials.json");',
        'const args = process.argv.slice(2);',
        'if (args[0] === "login") {',
        '  if (fs.existsSync(credPath)) { console.error("stale authFile still present"); process.exit(2); }',
        '  console.log("Open https://freebuff.example/login?auth_code=reauth123");',
        '  setTimeout(() => {',
        '    fs.mkdirSync(path.dirname(credPath), { recursive: true, mode: 0o700 });',
        '    fs.writeFileSync(credPath, JSON.stringify({ token: "fresh-token" }));',
        '    process.exit(0);',
        '  }, 60);',
        '} else {',
        '  const raw = fs.existsSync(credPath) ? fs.readFileSync(credPath, "utf8") : "";',
        '  if (!raw.includes("fresh-token")) { console.error("not logged in"); process.exit(1); }',
        '  console.log("ready");',
        '}'
      ].join('\n') + '\n';
      await writeFile(join(cliDir, 'demo-freebuff'), cliScript, { mode: 0o755 });
      const tarPath = join(cliDir, 'demo-freebuff.tar.gz');
      execFileSync('tar', ['-czf', tarPath, '-C', cliDir, 'demo-freebuff']);
      const archive = await readFile(tarPath);

      const adapter: DeclarativeAppAdapter = {
        id: 'freebuff-reauth-fixture',
        kind: 'model',
        modalities: ['text'],
        model: 'demo-model',
        install: DECLARATIVE_APP_INSTALL,
        declarativeApp: {
          execution: 'inference',
          installer: {
            type: 'archive',
            urls: { 'linux-x64': 'https://freebuff.example/demo-freebuff.tar.gz', 'linux-arm64': 'https://freebuff.example/demo-freebuff.tar.gz' },
            bin: 'demo-freebuff'
          },
          auth: {
            type: 'browser-url',
            command: ['login'],
            allowedOrigins: ['https://freebuff.example'],
            urlPattern: '^https://freebuff\\.example/login\\?auth_code=',
            authFile: '.config/manicode/credentials.json'
          },
          transport: {
            type: 'oneshot-exec',
            args: ['{{prompt}}'],
            promptInput: 'arg',
            output: { format: 'plain' },
            errors: { loggedOut: 'not logged in' }
          },
          disclosure: 'Freebuff reauth fixture',
          policyVersion: '2026-12-01',
          policyUrl: 'https://freebuff.example/privacy',
          name: 'Freebuff Fixture'
        }
      };
      const registry: Registry = { published: '2026-12-15T00:00:00Z', adapters: [adapter] };
      await recordDataSharingConsent(directory, [adapter.id], [declarativeAppDataSharingPolicy(adapter)]);
      const paths = appSandboxPaths(adapter.id, directory);
      const credPath = join(paths.home, '.config/manicode/credentials.json');

      await setupDeclarativeApp(adapter, {
        directory,
        backend,
        squire: { signup: async () => {} },
        notify: () => {},
        background: false,
        fetcher: async () => new Response(archive, { status: 200 })
      });

      const source = new DeclarativeApp(adapter.id, { directory, adapter: () => adapter, backend });
      const pool = new Sources([source]);
      const logs: string[] = [];
      const signup = vi.fn(async () => {});
      const recovery = new SourceRecovery({
        directory,
        candidates: async () => await pool.signupCandidate(source) ? [adapter.id] : [],
        open: async () => 0,
        needsReauth: id => pool.needsKeyReplacement(id),
        registry: () => registry,
        notify: line => logs.push(line),
        createSquire: () => ({
          signup,
          credentials: { list: async () => [], grant: async () => { throw new Error('unused'); } },
          close: async () => {}
        }),
        verifyAttempt: async ({ id, signal }) => {
          try {
            await pool.complete({ model: id, cwd: directory, messages: [{ role: 'user', content: 'ready' }], tools: [], stream: false }, signal);
            return { ok: true };
          } catch (error) {
            return { ok: false, reason: error instanceof Error ? error.message : String(error) };
          }
        }
      });

      try {
        // 1. Hot-path logged_out -> queueResignup re-authenticates and passes verification.
        await writeFile(credPath, JSON.stringify({ token: 'expired-1' }), { mode: 0o600 });
        await expect(pool.complete(chatRequest(adapter.id), AbortSignal.timeout(10_000))).rejects.toMatchObject({ code: 'logged_out' });
        expect(pool.needsKeyReplacement(adapter.id)).toBe(true);
        recovery.queueResignup(adapter.id);
        await vi.waitFor(() => expect(signup).toHaveBeenCalledTimes(1), { timeout: 15_000 });
        await vi.waitFor(() => expect(pool.needsKeyReplacement(adapter.id)).toBe(false), { timeout: 15_000 });
        expect(JSON.parse(await readFile(credPath, 'utf8'))).toEqual({ token: 'fresh-token' });
        expect(logs.some(line => line.includes('reused existing login'))).toBe(false);

        // 2. Cold/sync-time logged_out -> candidates() + needsReauth re-authenticates and passes verification.
        await writeFile(credPath, JSON.stringify({ token: 'expired-2' }), { mode: 0o600 });
        await expect(pool.complete(chatRequest(adapter.id), AbortSignal.timeout(10_000))).rejects.toMatchObject({ code: 'logged_out' });
        expect(pool.needsKeyReplacement(adapter.id)).toBe(true);
        recovery.synced();
        await vi.waitFor(() => expect(signup).toHaveBeenCalledTimes(2), { timeout: 15_000 });
        await vi.waitFor(() => expect(pool.needsKeyReplacement(adapter.id)).toBe(false), { timeout: 15_000 });
        expect(JSON.parse(await readFile(credPath, 'utf8'))).toEqual({ token: 'fresh-token' });
        expect(logs.some(line => line.includes('reused existing login'))).toBe(false);
      } finally {
        await recovery.close();
        await pool.close();
      }
    } finally {
      await rm(cliDir, { recursive: true, force: true });
    }
  }, 30_000);
});
