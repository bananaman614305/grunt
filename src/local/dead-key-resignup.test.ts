import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bundledRegistry } from '../registry.js';
import { createLocalApp } from './api.js';
import { recordDataSharingConsent } from './data-sharing.js';
import { hasDeadKey, isDeadGrant, isKeyAuthRejection, recordDeadKey } from './dead-key.js';
import { DiagnosticsStore } from './diagnostics.js';
import { FREE_API_PROVIDERS } from './free-api.js';
import { KILO_ORIGIN, KILO_PARTICLE, Kilo } from './kilo.js';
import { setupNumes } from './numes-setup.js';
import { RefusalSource } from './provider-refusal.js';
import { SourceRecovery } from './recovery.js';
import { bootstrapKilo, BrowserSquire } from './setup.js';
import type { SetupSquire } from './setup-squire.js';
import { SourceError, Sources } from './source.js';
import type { ModelRequest, Source } from './source-contract.js';
import { readVaultGrant, writeVaultEntry } from './vault.js';

let directory: string;

const kiloModel = () => ({
  id: KILO_PARTICLE,
  isFree: true,
  context_length: 131072,
  pricing: { prompt: '0', completion: '0' },
  supported_parameters: ['tools', 'max_tokens']
});

const kiloReply = (text = 'Hello.') => ({
  model: KILO_PARTICLE,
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

    const kilo = new Kilo({ directory, fetcher });
    const pool = new Sources([kilo]);
    const store = await DiagnosticsStore.open({ directory });
    pool.setDiagnostics(store);

    const setupSpy = vi.fn(async (options: { adapters?: string[]; kiloAccount?: boolean }) => {
      expect(options.adapters).toEqual(['kilo']);
      expect(options.kiloAccount).toBe(true);
      await writeVaultEntry('kilo', { api_key: 'fresh-kilo-key', origin: 'https://api.kilo.ai', source: 'squire' }, directory);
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
      registry: () => bundledRegistry,
      notify: () => {},
      setup: setupSpy as never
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

  it('dedupes repeated 401s into a single queued signup per source', async () => {
    let releaseSetup!: () => void;
    const setupStarted = new Promise<void>(resolve => {
      releaseSetup = resolve;
    });
    let unblock!: () => void;
    const gate = new Promise<void>(resolve => {
      unblock = resolve;
    });
    const setupSpy = vi.fn(async () => {
      releaseSetup();
      await gate;
      return { unavailable: [] };
    });

    const recovery = new SourceRecovery({
      directory,
      candidates: async () => [],
      open: async () => 5,
      registry: () => bundledRegistry,
      notify: () => {},
      setup: setupSpy as never
    });

    try {
      // Queue N times before and while a pass is in flight: deduped to 1 queue entry.
      expect(recovery.queueResignup('kilo')).toBe(true);
      expect(recovery.queueResignup('kilo')).toBe(false);
      expect(recovery.queueResignup('kilo')).toBe(false);
      expect(recovery.queuedResignups()).toEqual(['kilo']);

      await setupStarted;
      // After the active pass picked up 'kilo', further 401s before completion queue at most once.
      expect(recovery.queueResignup('kilo')).toBe(true);
      expect(recovery.queueResignup('kilo')).toBe(false);
      expect(recovery.queuedResignups()).toEqual(['kilo']);

      unblock();
      await vi.waitFor(() => expect(setupSpy).toHaveBeenCalledTimes(2));
    } finally {
      unblock();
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

  it('does not let a pre-existing dead vault key short-circuit BrowserSquire driveOnce checkCaptured', async () => {
    await writeVaultEntry('kilo', { api_key: 'dead-existing-kilo', origin: 'https://api.kilo.ai', source: 'local' }, directory);
    await recordDeadKey(directory, 'kilo', {
      grant: { base_url: 'https://api.kilo.ai', token: 'dead-existing-kilo' },
      httpStatus: 401
    });

    const squire = new BrowserSquire({ directory });
    squire.useBatchSignup();
    let driveCalls = 0;
    vi.spyOn(squire, 'call').mockImplementation(async (name, args) => {
      if (name === 'list_credentials') {
        return {
          credentials: [{
            service: 'kilo',
            label: 'grunt',
            reference: 'vault://grunt-local/kilo',
            allowed_hosts: ['api.kilo.ai'],
            field_names: ['api_key'],
            auth_strategy: 'api_key'
          }]
        };
      }
      if (name === 'operate_drive') {
        driveCalls++;
        // First turn pauses on low_confidence; with the old checkCaptured bug this closed immediately as 'completed'.
        if (driveCalls === 1) {
          return {
            status: 'low_confidence',
            session_id: 'kilo-tab',
            options: { k1: 'Continue with Google' },
            observation: { url: 'https://app.kilo.ai/users/sign_in' }
          };
        }
        expect(args.session_id).toBe('kilo-tab');
        return {
          status: 'complete',
          session_id: 'kilo-tab',
          captured: false,
          url: 'https://app.kilo.ai/users/sign_in?callbackPath=%2Fprofile',
          done: 'Turnstile solved',
          observation: { url: 'https://app.kilo.ai/users/sign_in?callbackPath=%2Fprofile', stage: 'sign_in' }
        };
      }
      return {};
    });

    try {
      const result = await squire.runs.start({
        service: 'kilo',
        plan: 'free',
        project_name: 'grunt',
        category: 'ai',
        cost_cents: 0,
        recurrence: 'none'
      });
      // Must NOT return completed on turn 1 because of the pre-existing dead key,
      // and must treat complete without captured key as dropped with last step reached.
      expect(result.run.state).toBe('dropped');
      expect(result.reason).toContain('signup completed without capturing a key');
      expect(result.reason).toContain('app.kilo.ai/users/sign_in');
    } finally {
      await squire.close();
    }
  });

  it('treats Squire complete without captured key on unsigned-in page as failure with last step reached', async () => {
    const squire = new BrowserSquire({ directory });
    vi.spyOn(squire, 'call').mockImplementation(async name => {
      if (name === 'operate_drive') {
        return {
          status: 'complete',
          session_id: 'kilo-early-stop',
          captured: false,
          url: 'https://app.kilo.ai/users/sign_in?callbackPath=%2Fprofile',
          done: 'Cloudflare Turnstile solved',
          observation: { url: 'https://app.kilo.ai/users/sign_in?callbackPath=%2Fprofile', stage: 'captcha_solved' }
        };
      }
      if (name === 'list_credentials') return { credentials: [] };
      return {};
    });

    try {
      const result = await squire.runs.start({
        service: 'kilo',
        plan: 'free',
        project_name: 'grunt',
        category: 'ai',
        cost_cents: 0,
        recurrence: 'none'
      });
      expect(result.run.state).toBe('dropped');
      expect(result.reason).toContain('signup completed without capturing a key');
      expect(result.reason).toContain('app.kilo.ai/users/sign_in');
      expect(result.reason).toContain('captcha_solved');
    } finally {
      await squire.close();
    }
  });

  it('does not mark a saved key dead on transient 5xx or timeout', async () => {
    await writeVaultEntry('kilo', { api_key: 'good-kilo-key', origin: 'https://api.kilo.ai', source: 'local' }, directory);
    const fetcher = vi.fn<typeof fetch>(async url => {
      if (String(url) === `${KILO_ORIGIN}/models`) return Response.json({ data: [kiloModel()] });
      return new Response(null, { status: 503 });
    });

    const kilo = new Kilo({ directory, fetcher });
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
});
