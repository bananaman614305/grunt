import { ZRO_DEEPSEEK, readZroGrant, RUNCRATE_BILLING_ORIGIN, RUNCRATE_DEEPSEEK, RUNCRATE_ORIGIN, RuncrateVerificationError, readRuncrateGrant } from './fixtures/compatible-api.js';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SignupOperator, SignupRunRuntime, SignupSession } from '@trusty-squire/mcp/signup';
import { recordDataSharingConsent } from './data-sharing.js';
import { BrowserSquire, setup } from './setup.js';
import { GRUNT_SIGNUP_SESSION_FILE, runEmbeddedSignup } from './signup-mcp.js';
import { SQUIRE_EGRESS_ORIGIN, credentialFingerprint, readVaultEntry, vaultPath } from './vault.js';
import { BEATAPI_MODELS, BEATAPI_ORIGIN, beatapiGrantPath, readBeatAPIGrant } from './beatapi.js';
import { setupBeatAPI } from './beatapi-setup.js';
import { POLLINATIONS_MODEL, POLLINATIONS_ORIGIN, pollinationsGrantPath, readPollinationsGrant } from './pollinations.js';
import { setupPollinations } from './pollinations-setup.js';
import { DeclarativeApi, setupDeclarativeApi } from './declarative-api.js';
import { historicalRegistry, legacyGoedelRegistry, legacyPollinationsRegistry, migratedAdapter } from './fixtures/declarative-transport.js';

let directory: string;

const embeddedSession: SignupSession = {
  apiBaseUrl: 'https://trusty-squire-api.fly.dev',
  accountId: 'acct_grunt_embedded',
  agentSessionToken: 'tok_grunt_embedded_secret',
  machineToken: 'mach_grunt_embedded_secret',
  savedAt: '2026-11-26T00:00:00.000Z',
  consentOperatorInboxOtp: true
};

// What Grunt's kit sends to the machine's broker for one operate_drive.
interface DriveArgs {
  url?: string;
  session_id?: string;
  goal: string;
  facts?: Record<string, string>;
  answer?: string;
  max_steps?: number;
  max_seconds?: number;
}
interface DriveContext {
  signal?: AbortSignal;
  // The broker hands a captured key back to the kit (delivered_credentials).
  persistCredentials: (extracted: { url: string; credentials: Record<string, string>; sources?: unknown[] }) => Promise<void>;
}
interface DriveDeps {
  startSession(opts: { serviceUrl: string }): Promise<{ session_id: string }>;
}
interface BrokerState {
  // Broker connections the kit opened and closed (one per signup session).
  browserStarts: number;
  browserCloses: number;
  // Broker tabs a drive opened, and operate_finish calls.
  harnessStarts: number;
  finishCalls: number;
  forceFinishCalls: number;
  activeSessionId?: string;
  sessions: SignupSession[];
  invokedCommands: string[];
}
type ActFn = (sessionId: string, action: { kind: 'click'; target: string }) => Promise<Record<string, unknown>>;

/**
 * A stand-in for the machine's one Squire broker: the kit's `createOperator`
 * returns a connection whose commands reach these handlers, so no test ever
 * reaches the real broker or a browser.
 */
function createRealSessionRuntime(input: {
  onDrive: (args: DriveArgs, context: DriveContext, deps: DriveDeps, state: BrokerState) => Promise<Record<string, unknown>>;
  onAct?: ActFn;
  onClick?: (args: Record<string, unknown>) => Promise<Record<string, unknown>>;
  onExtract?: (args: Record<string, unknown>) => Promise<Record<string, unknown>>;
  onType?: (args: Record<string, unknown>) => Promise<Record<string, unknown>>;
  onNavigate?: (args: Record<string, unknown>) => Promise<Record<string, unknown>>;
  onObserve?: (sessionId: string) => Promise<Record<string, unknown>>;
  onStartHarness?: (opts: { serviceUrl: string }, sessionId: string) => void;
  onBrowserClose?: () => void;
  onFinish?: (sessionId: string) => void;
}) {
  let seq = 0;
  const state: BrokerState = { browserStarts: 0, browserCloses: 0, harnessStarts: 0, finishCalls: 0, forceFinishCalls: 0, sessions: [], invokedCommands: [] };
  const createOperator = (session: SignupSession): SignupOperator => {
    state.browserStarts += 1;
    state.sessions.push(session);
    return {
      invoke: async (name, args, _requestId, signal) => {
        state.invokedCommands.push(name);
        if (name === 'operate_drive') {
          const delivered: { kind: 'api_key'; url: string; fields: Record<string, string> }[] = [];
          const result = await input.onDrive(args as unknown as DriveArgs, {
            ...(signal ? { signal } : {}),
            persistCredentials: async extracted => { delivered.push({ kind: 'api_key', url: extracted.url, fields: { ...extracted.credentials } }); }
          }, {
            startSession: async opts => {
              state.harnessStarts += 1;
              const sessionId = `prov-session-${++seq}`;
              state.activeSessionId = sessionId;
              input.onStartHarness?.(opts, sessionId);
              return { session_id: sessionId };
            }
          }, state);
          return { ...result, delivered_credentials: delivered };
        }
        if (name === 'operate_finish') {
          const sessionId = String(args.session_id);
          state.finishCalls += 1;
          if (state.activeSessionId === sessionId) delete state.activeSessionId;
          input.onFinish?.(sessionId);
          return { closed: true, session_id: sessionId };
        }
        if (name === 'operate_click' && input.onClick) return await input.onClick(args);
        if (name === 'operate_click' && input.onAct) return { observation: await input.onAct(String(args.session_id), { kind: 'click', target: String(args.ref) }) };
        if (name === 'operate_observe' && input.onObserve) return await input.onObserve(String(args.session_id));
        if (name === 'operate_extract') return input.onExtract ? await input.onExtract(args) : { credentials: {} };
        if (name === 'operate_type' && input.onType) return await input.onType(args);
        if (name === 'operate_navigate' && input.onNavigate) return await input.onNavigate(args);
        throw new Error(`unexpected broker command ${name}`);
      },
      close: async () => {
        state.browserCloses += 1;
        input.onBrowserClose?.();
      }
    };
  };
  const signupRuntime: SignupRunRuntime = { createOperator };
  return { signupRuntime, state };
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'grunt-embedded-signup-'));
  vi.stubEnv('GRUNT_CONFIG_DIR', directory);
  vi.stubEnv('GRUNT_SETUP_NO_HUMAN', '');
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(directory, { recursive: true, force: true });
});

it('signs in and drives through the machine broker without a Grunt browser profile', async () => {
  const ensureSession = vi.fn(async (options: Record<string, unknown>) => {
    expect(options).not.toHaveProperty('profileDir');
    expect(options).not.toHaveProperty('cdpEndpoint');
    expect(options.sessionPath).toBe(join(directory, GRUNT_SIGNUP_SESSION_FILE));
    return { status: 'already_connected' as const, session: embeddedSession, providers: ['google' as const], browserLocation: { kind: 'none' as const } };
  });
  const { signupRuntime, state } = createRealSessionRuntime({
    onDrive: async (args, context, deps) => {
      expect(args).not.toHaveProperty('store');
      expect(args).not.toHaveProperty('capture');
      const obs = await deps.startSession({ serviceUrl: args.url! });
      await context.persistCredentials({ url: 'https://opencode.ai/auth', credentials: { api_key: 'sk-opencode-broker-key-123456' } });
      return { status: 'complete', session_id: obs.session_id, steps: 1, seconds: 1, jev_calls: 1, trajectory: [] };
    }
  });
  const squire = new BrowserSquire({ directory, embeddedRuntime: { ensureSession, signupRuntime } });
  try {
    await squire.connect();
    await squire.signup('opencode', 'https://opencode.ai/auth', 'Capture OpenCode Zen API key');
  } finally {
    await squire.close();
  }
  expect(ensureSession).toHaveBeenCalledOnce();
  // The drive used the connected account's session on the broker connection.
  expect(state.sessions).toEqual([embeddedSession]);
  expect(state.finishCalls).toBe(1);
  expect(state.browserCloses).toBe(1);
  await expect(stat(join(directory, 'browser-profile'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('captures a Zro API key via onCredentialCaptured into vault.json and dispatches directly over HTTPS without leaking secrets', async () => {
  const secret = 'sk-zro-embedded-capture-secret-998877';
  const seenUrls: string[] = [];
  const seenAuth: string[] = [];
  const stdoutSpy = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

  const ensureSession = vi.fn(async (options: Record<string, unknown>) => {
    expect(options.sessionPath).toBe(join(directory, GRUNT_SIGNUP_SESSION_FILE));
    expect(options.agentIdentity).toBe('grunt');
    return {
      status: 'connected' as const,
      session: embeddedSession,
      providers: ['google' as const],
      browserLocation: { kind: 'host_screen' as const }
    };
  });

  const { signupRuntime, state } = createRealSessionRuntime({
    onDrive: async (args, context, deps) => {
      const obs = await deps.startSession({ serviceUrl: args.url! });
      await context.persistCredentials!({
        url: 'https://zro.moonmath.ai/overview',
        credentials: { api_key: secret },
        sources: []
      } as Parameters<NonNullable<typeof context.persistCredentials>>[0]);
      return {
        status: 'complete',
        session_id: obs.session_id,
        done: `Captured key ${secret}`,
        remaining: '',
        reason: `Stored ${secret}`,
        steps: 3,
        seconds: 1.2,
        jev_calls: 2,
        trajectory: [],
        observation: { session_id: obs.session_id, url: 'https://zro.moonmath.ai/overview', safe_table: [] }
      };
    }
  });

  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (url, init) => {
    const href = String(url);
    seenUrls.push(href);
    seenAuth.push(new Headers(init?.headers).get('Authorization') ?? '');
    return Response.json({
      id: 'chatcmpl-zro-direct',
      model: ZRO_DEEPSEEK,
      choices: [{ message: { role: 'assistant', content: 'ready' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 4, completion_tokens: 1 }
    });
  }));

  const squire = new BrowserSquire({ directory, embeddedRuntime: { ensureSession, signupRuntime } });
  const notes: string[] = [];
  try {
    await squire.connect();
    await setup(line => notes.push(line), ['zro'], { squire, directory });
  } finally {
    await squire.close();
  }

  expect(ensureSession).toHaveBeenCalledOnce();
  expect(state.browserStarts).toBe(1);
  expect(state.browserCloses).toBe(1);
  expect(state.finishCalls).toBe(1);

  expect(await readVaultEntry('zro', directory)).toMatchObject({
    api_key: secret,
    origin: 'https://zro.moonmath.ai',
    source: 'squire'
  });
  expect((await stat(vaultPath(directory))).mode & 0o777).toBe(0o600);

  // zro.json receipt stays bound to vault without embedding raw secret.
  const zroReceiptRaw = await readFile(join(directory, 'zro.json'), 'utf8');
  expect(zroReceiptRaw).not.toContain(secret);
  expect(JSON.parse(zroReceiptRaw)).toMatchObject({
    base_url: 'https://zro.moonmath.ai',
    credential_source: 'vault',
    credential_sha256: credentialFingerprint({ base_url: 'https://zro.moonmath.ai', token: secret }),
    free_account_verified: true
  });
  expect(await readZroGrant(directory, {})).toMatchObject({ base_url: 'https://zro.moonmath.ai', token: secret });

  // Direct HTTPS dispatch to pinned Zro origin (never Squire egress proxy).
  const zro = new DeclarativeApi('zro', { directory });
  try {
    const completion = await zro.complete({
      model: 'zro', cwd: directory, messages: [{ role: 'user', content: 'hello' }], tools: [], stream: false
    }, new AbortController().signal);
    expect(completion.text).toBe('ready');
  } finally {
    await zro.close();
  }
  expect(seenUrls.every(href => href.startsWith('https://zro.moonmath.ai/') && !href.includes(SQUIRE_EGRESS_ORIGIN))).toBe(true);
  expect(seenAuth.every(header => header === `Bearer ${secret}`)).toBe(true);

  // Captured secret never leaked to notifications, stdout, stderr, or console.
  const allOutput = [
    ...notes,
    ...stdoutSpy.mock.calls.map(c => String(c[0])),
    ...stderrSpy.mock.calls.map(c => String(c[0])),
    ...logSpy.mock.calls.flat().map(String),
    ...errSpy.mock.calls.flat().map(String)
  ].join('\n');
  expect(allOutput).not.toContain(secret);
});

it('verifies Runcrate billing invariants on embedded capture and deletes unsafe captured keys from vault.json', async () => {
  await recordDataSharingConsent(directory, ['runcrate']);
  const safeKey = 'rc_live_embedded_safe_free_key_12345';
  const unsafeKey = 'rc_live_embedded_unsafe_paid_key_67890';
  let activeKey = unsafeKey;
  let autoRechargeEnabled = true;
  const seenUrls: string[] = [];

  const { signupRuntime } = createRealSessionRuntime({
    onDrive: async (args, context, deps) => {
      const obs = await deps.startSession({ serviceUrl: args.url! });
      await context.persistCredentials!({
        url: 'https://www.runcrate.ai/dashboard/api-keys',
        credentials: { api_key: activeKey },
        sources: []
      } as Parameters<NonNullable<typeof context.persistCredentials>>[0]);
      return {
        status: 'complete',
        session_id: obs.session_id,
        done: 'captured',
        remaining: '',
        steps: 2,
        seconds: 1,
        jev_calls: 1,
        trajectory: [],
        observation: { session_id: obs.session_id, url: 'https://www.runcrate.ai/dashboard/api-keys', safe_table: [] }
      };
    }
  });

  const ensureSession = vi.fn(async () => ({
    status: 'already_connected' as const,
    session: embeddedSession,
    providers: ['google' as const],
    browserLocation: { kind: 'none' as const }
  }));

  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (url, init) => {
    const href = String(url);
    seenUrls.push(href);
    expect(new Headers(init?.headers).get('Authorization')).toBe(`Bearer ${activeKey}`);
    if (href === `${RUNCRATE_BILLING_ORIGIN}/api/v1/billing/balance`) {
      return Response.json({ data: { creditsBalance: 0, activeUsageCost: 0 } });
    }
    if (href === `${RUNCRATE_BILLING_ORIGIN}/api/v1/billing/auto-recharge`) {
      return Response.json({ data: { enabled: autoRechargeEnabled } });
    }
    if (href === `${RUNCRATE_BILLING_ORIGIN}/api/v1/billing/payment-methods`) {
      return Response.json({ data: [] });
    }
    if (href === `${RUNCRATE_ORIGIN}/v1/models`) {
      return Response.json({ data: [{ id: RUNCRATE_DEEPSEEK }] });
    }
    if (href === `${RUNCRATE_ORIGIN}/v1/chat/completions`) {
      return Response.json({
        id: 'chatcmpl-runcrate-direct',
        model: RUNCRATE_DEEPSEEK,
        choices: [{ message: { role: 'assistant', content: 'ready' }, finish_reason: 'stop' }]
      });
    }
    return new Response('not found', { status: 404 });
  }));

  // 1. Unsafe captured key (auto-recharge enabled) is rejected and deleted from vault.json.
  const unsafeSquire = new BrowserSquire({ directory, embeddedRuntime: { ensureSession, signupRuntime } });
  try {
    await unsafeSquire.connect();
    await expect(setup(() => {}, ['runcrate'], { squire: unsafeSquire, directory, dataSharingApproved: ['runcrate'] }))
      .rejects.toBeInstanceOf(RuncrateVerificationError);
  } finally {
    await unsafeSquire.close();
  }
  expect(await readVaultEntry('runcrate', directory)).toBeUndefined();
  await expect(readRuncrateGrant(directory, {})).rejects.toThrow();

  // 2. Safe captured key (free account + top-ups disabled) persists to vault.json and writes vault-backed receipt.
  activeKey = safeKey;
  autoRechargeEnabled = false;
  seenUrls.length = 0;
  const safeSquire = new BrowserSquire({ directory, embeddedRuntime: { ensureSession, signupRuntime } });
  try {
    await safeSquire.connect();
    await setup(() => {}, ['runcrate'], { squire: safeSquire, directory, dataSharingApproved: ['runcrate'] });
  } finally {
    await safeSquire.close();
  }

  expect(await readVaultEntry('runcrate', directory)).toMatchObject({
    api_key: safeKey,
    origin: RUNCRATE_ORIGIN,
    source: 'squire'
  });
  const receiptRaw = await readFile(join(directory, 'runcrate.json'), 'utf8');
  expect(receiptRaw).not.toContain(safeKey);
  expect(JSON.parse(receiptRaw)).toMatchObject({
    base_url: RUNCRATE_ORIGIN,
    credential_source: 'vault',
    credential_sha256: credentialFingerprint({ base_url: RUNCRATE_ORIGIN, token: safeKey }),
    free_account_verified: true,
    key_topups_disabled: true
  });
  expect(seenUrls).toEqual([
    `${RUNCRATE_BILLING_ORIGIN}/api/v1/billing/balance`,
    `${RUNCRATE_BILLING_ORIGIN}/api/v1/billing/auto-recharge`,
    `${RUNCRATE_BILLING_ORIGIN}/api/v1/billing/payment-methods`,
    `${RUNCRATE_ORIGIN}/v1/models`,
    `${RUNCRATE_ORIGIN}/v1/models`,
    `${RUNCRATE_ORIGIN}/v1/chat/completions`
  ]);
  expect(await new DeclarativeApi('runcrate', { directory }).available()).toBe(true);
});

it('wires embedded capture into local Grunt vault for BeatAPI, Pollinations, and Goedel without Squire egress', async () => {
  await recordDataSharingConsent(directory, ['beatapi', 'pollinations', 'goedel']);
  const keys = {
    beatapi: 'sk-beatapi-embedded-direct-key-111',
    pollinations: 'sk-poll-embedded-direct-key-222',
    goedel: 'sk-gm-free-embedded-direct-key-333'
  };

  const ensureSession = vi.fn(async () => ({
    status: 'already_connected' as const,
    session: embeddedSession,
    providers: ['google' as const],
    browserLocation: { kind: 'none' as const }
  }));

  const { signupRuntime } = createRealSessionRuntime({
    onDrive: async (args, context, deps) => {
      const obs = await deps.startSession({ serviceUrl: args.url! });
      const service = args.url!.includes('beatapi') ? 'beatapi' : args.url!.includes('pollinations') ? 'pollinations' : 'goedel';
      await context.persistCredentials!({
        url: args.url!,
        credentials: { api_key: keys[service] },
        sources: []
      } as Parameters<NonNullable<typeof context.persistCredentials>>[0]);
      return {
        status: 'complete',
        session_id: obs.session_id,
        done: 'captured',
        remaining: '',
        steps: 2,
        seconds: 1,
        jev_calls: 1,
        trajectory: [],
        observation: { session_id: obs.session_id, url: args.url!, safe_table: [] }
      };
    }
  });

  const squire = new BrowserSquire({ directory, embeddedRuntime: { ensureSession, signupRuntime } });
  try {
    await squire.connect();

    // BeatAPI
    const beatFetcher = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url).startsWith(BEATAPI_ORIGIN)).toBe(true);
      expect(new Headers(init?.headers).get('Authorization')).toBe(`Bearer ${keys.beatapi}`);
      return String(url).endsWith('/v1/models')
        ? Response.json({ data: BEATAPI_MODELS.map(id => ({ id })) })
        : Response.json({ data: { object: 'usage', credit_balance: 0, credits_settled: 0 } });
    });
    await setupBeatAPI({ directory, squire, fetcher: beatFetcher, dataSharingApproved: ['beatapi'] });
    expect(await readVaultEntry('beatapi', directory)).toMatchObject({ api_key: keys.beatapi, origin: BEATAPI_ORIGIN });
    expect(await readFile(beatapiGrantPath(directory), 'utf8')).not.toContain(keys.beatapi);
    expect(await readBeatAPIGrant(directory, {})).toMatchObject({ base_url: BEATAPI_ORIGIN, token: keys.beatapi, version: 2 });

    // Pollinations
    squire.useRegistry(() => legacyPollinationsRegistry);
    const pollFetcher = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url).startsWith(POLLINATIONS_ORIGIN)).toBe(true);
      expect(new Headers(init?.headers).get('Authorization')).toBe(`Bearer ${keys.pollinations}`);
      const route = String(url).slice(POLLINATIONS_ORIGIN.length);
      if (route === '/account/key') return Response.json({ valid: true, type: 'secret', expiresAt: null, pollenBudget: 0, questPollenOnly: true, permissions: { models: null, account: ['usage'] } });
      if (route === '/account/balance') return Response.json({ balance: 0, accountBalance: { total: 0.25, tier: 0.25, paid: 0 } });
      return Response.json({ id: POLLINATIONS_MODEL, object: 'model', owned_by: 'OSAII', category: 'text', community: true, paid_only: false, pricing: { currency: 'pollen' }, supported_endpoints: ['/v1/chat/completions'] });
    });
    await setupPollinations({ directory, squire, fetcher: pollFetcher, dataSharingApproved: ['pollinations'] });
    expect(await readVaultEntry('pollinations', directory)).toMatchObject({ api_key: keys.pollinations, origin: POLLINATIONS_ORIGIN });
    expect(await readFile(pollinationsGrantPath(directory), 'utf8')).not.toContain(keys.pollinations);
    expect(await readPollinationsGrant(directory, {})).toMatchObject({ base_url: POLLINATIONS_ORIGIN, token: keys.pollinations });

    // Goedel (stores directly in vault.json and does not leave a legacy goedel.json file)
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-11-29T12:00:00Z'));
    squire.useRegistry(() => legacyGoedelRegistry);
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toBe('https://api.goedelmachines.com/v1/key');
      expect(new Headers(init?.headers).get('Authorization')).toBe(`Bearer ${keys.goedel}`);
      return Response.json({ data: { tier: 'free' } }, { headers: { 'X-Data-Policy': 'retained' } });
    });
    const adapter = migratedAdapter('goedel'), goedelNotes: string[] = [];
    await setupDeclarativeApi(adapter, { directory, squire, fetcher, registry: () => legacyGoedelRegistry, notify: line => goedelNotes.push(line), background: false });
    expect(await readVaultEntry('goedel', directory)).toMatchObject({ api_key: keys.goedel, origin: 'https://api.goedelmachines.com' });
    await expect(readFile(join(directory, 'goedel.json'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    expect(goedelNotes.join('\n')).toContain('local Grunt vault');
    expect(goedelNotes.join('\n')).not.toContain(keys.goedel);
    expect(await new DeclarativeApi('goedel', { directory, fetcher, registry: () => legacyGoedelRegistry }).available()).toBe(true);
  } finally {
    await squire.close();
  }
});

it('redacts captured secrets from embedded signup transcripts and failure reasons', async () => {
  const leaked = 'sk-super-secret-transcript-token-987654321';
  const { signupRuntime, state } = createRealSessionRuntime({
    onDrive: async (args, context, deps) => {
      const obs = await deps.startSession({ serviceUrl: args.url! });
      await context.persistCredentials!({
        url: args.url!,
        credentials: { api_key: leaked },
        sources: []
      } as Parameters<NonNullable<typeof context.persistCredentials>>[0]);
      return {
        status: 'stuck',
        session_id: obs.session_id,
        done: '',
        remaining: `Check ${leaked}`,
        reason: `Upstream echoed ${leaked} in error`,
        question: `Did you save ${leaked}?`,
        steps: 2,
        seconds: 1,
        jev_calls: 1,
        trajectory: [],
        observation: {
          session_id: obs.session_id,
          url: args.url!,
          safe_table: [['e1', 't', `Revealed ${leaked}`]]
        }
      };
    }
  });

  const { driveResult, signupResult } = await runEmbeddedSignup(
    {
      provider: 'groq',
      url: 'https://console.groq.com/keys',
      goal: 'Create a free Groq API key',
      directory,
      session: embeddedSession
    },
    { signupRuntime }
  );

  expect(state.browserStarts).toBe(1);
  expect(state.browserCloses).toBe(1);
  expect(state.finishCalls).toBe(1);
  expect(JSON.stringify(driveResult)).not.toContain(leaked);
  expect(JSON.stringify(signupResult)).not.toContain(leaked);
  expect(await readVaultEntry('groq', directory)).toMatchObject({
    api_key: leaked,
    origin: 'https://api.groq.com',
    source: 'squire'
  });
});

it('returns a staged free-account key from the broker without writing it to the vault', async () => {
  const apiKey = 'synthetic-free-account-key';
  const url = 'https://aistudio.google.com/apikey';
  const { signupRuntime } = createRealSessionRuntime({
    onDrive: async (args, context, deps) => {
      const obs = await deps.startSession({ serviceUrl: args.url! });
      await context.persistCredentials!({
        url, credentials: { api_key: apiKey }, sources: []
      } as Parameters<NonNullable<typeof context.persistCredentials>>[0]);
      return {
        status: 'complete', session_id: obs.session_id, done: 'captured', remaining: '',
        steps: 2, seconds: 1, jev_calls: 1, trajectory: [],
        observation: { session_id: obs.session_id, url, safe_table: [] }
      };
    }
  });
  const ensureSession = vi.fn(async () => ({
    status: 'already_connected' as const,
    session: embeddedSession,
    providers: ['google' as const],
    browserLocation: { kind: 'none' as const }
  }));
  const squire = new BrowserSquire({ directory, registry: historicalRegistry, embeddedRuntime: { ensureSession, signupRuntime } });
  try {
    await squire.connect();
    await expect(squire.captureGeminiKey(url, 'Verify Free and capture the key')).resolves.toMatchObject({
      base_url: 'https://generativelanguage.googleapis.com', token: apiKey
    });
    expect(await readVaultEntry('gemini', directory)).toBeUndefined();
    expect((await squire.credentials.list()).some(entry => entry.service === 'gemini')).toBe(false);
  } finally { await squire.close(); }
});

it('captures OpenCode API keys in-process without Squire cloud vault and clears in-memory secrets on close', async () => {
  const opencodeSecret = 'sk-opencode-embedded-secret-445566';
  const { signupRuntime } = createRealSessionRuntime({
    onDrive: async (args, context, deps) => {
      const obs = await deps.startSession({ serviceUrl: args.url! });
      await context.persistCredentials!({
        url: 'https://opencode.ai/auth',
        credentials: { api_key: opencodeSecret },
        sources: []
      } as Parameters<NonNullable<typeof context.persistCredentials>>[0]);
      return {
        status: 'complete',
        session_id: obs.session_id,
        done: 'captured',
        remaining: '',
        steps: 2,
        seconds: 1,
        jev_calls: 1,
        trajectory: [],
        observation: { session_id: obs.session_id, url: 'https://opencode.ai/auth', safe_table: [] }
      };
    }
  });
  const ensureSession = vi.fn(async () => ({
    status: 'already_connected' as const,
    session: embeddedSession,
    providers: ['google' as const],
    browserLocation: { kind: 'none' as const }
  }));

  const squire = new BrowserSquire({ directory, embeddedRuntime: { ensureSession, signupRuntime } });
  await squire.connect();
  await squire.signup('opencode', 'https://opencode.ai/auth', 'Capture OpenCode Zen API key');
  const listed = await squire.credentials.list();
  const match = listed.find(item => item.service === 'opencode');
  expect(match).toBeDefined();
  expect(JSON.stringify(listed)).not.toContain(opencodeSecret);
  expect(await squire.credentials.grant(match!.reference)).toEqual({
    base_url: 'https://opencode.ai',
    token: opencodeSecret
  });
  await squire.close();
});

it('answers a key-name needs_value prompt inside the same open dialog and live browser session before writing to vault.json', async () => {
  const secret = 'sk-zro-same-dialog-live-key-991122';
  let dialogSeq = 0;
  let openDialog: { id: string; sessionId: string; submittedKeyName?: string } | undefined;
  let turnCount = 0;
  const seenDriveArgs: DriveArgs[] = [];

  const ensureSession = vi.fn(async () => ({
    status: 'already_connected' as const,
    session: embeddedSession,
    providers: ['google' as const],
    browserLocation: { kind: 'none' as const }
  }));

  const { signupRuntime, state } = createRealSessionRuntime({
    onStartHarness: (_opts, sessionId) => {
      // Transient modal dialog state that only exists on this live page instance.
      openDialog = { id: `key-dialog-${++dialogSeq}`, sessionId };
    },
    onBrowserClose: () => {
      // Closing Chrome destroys transient open dialog state.
      openDialog = undefined;
    },
    onFinish: () => {
      // Finishing the provision session closes the tab and destroys transient dialog state.
      openDialog = undefined;
    },
    onDrive: async (args, context, deps, runtimeState) => {
      turnCount += 1;
      seenDriveArgs.push({ ...args, ...(args.facts ? { facts: { ...args.facts } } : {}) });

      if (turnCount === 1) {
        expect(args.url).toBe('https://zro.moonmath.ai/overview');
        expect(args.session_id).toBeUndefined();
        const obs = await deps.startSession({ serviceUrl: args.url! });
        expect(openDialog).toEqual({ id: 'key-dialog-1', sessionId: obs.session_id });
        return {
          status: 'needs_value',
          session_id: obs.session_id,
          field: 'Alias',
          question: 'Enter a name for the new API key',
          options: { key_name: 'key_name' },
          done: 'Opened Create API Key dialog',
          remaining: 'Fill Alias field and submit dialog',
          reason: 'Missing value for Alias field',
          steps: 4,
          seconds: 1.5,
          jev_calls: 2,
          trajectory: [],
          observation: {
            session_id: obs.session_id,
            url: 'https://zro.moonmath.ai/api-keys',
            safe_table: [['e1', 't', 'Alias|in=Create API Key dialog']]
          }
        };
      }

      // Turn 2 must arrive on the EXACT SAME live browser, provision session, and open dialog.
      expect(runtimeState.browserStarts).toBe(1);
      expect(runtimeState.browserCloses).toBe(0);
      expect(runtimeState.harnessStarts).toBe(1);
      expect(runtimeState.finishCalls).toBe(0);
      expect(runtimeState.forceFinishCalls).toBe(0);
      expect(args.url).toBeUndefined();
      expect(args.session_id).toBe(runtimeState.activeSessionId);
      expect(openDialog).toBeDefined();
      expect(openDialog!.id).toBe('key-dialog-1');
      expect(openDialog!.sessionId).toBe(args.session_id);
      expect(args.answer).toBe('key_name');
      expect(args.facts?.Alias).toBe(args.facts?.key_name);

      // Submit the answered key name directly into the same open dialog and mint the key.
      openDialog!.submittedKeyName = args.facts!.Alias;
      await context.persistCredentials!({
        url: 'https://zro.moonmath.ai/api-keys',
        credentials: { api_key: secret },
        sources: []
      } as Parameters<NonNullable<typeof context.persistCredentials>>[0]);

      return {
        status: 'complete',
        session_id: args.session_id!,
        done: `Created key ${openDialog!.submittedKeyName} in ${openDialog!.id}`,
        remaining: '',
        steps: 2,
        seconds: 0.8,
        jev_calls: 1,
        trajectory: [],
        observation: {
          session_id: args.session_id!,
          url: 'https://zro.moonmath.ai/api-keys',
          safe_table: []
        }
      };
    }
  });

  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (url, init) => {
    expect(String(url)).toBe('https://zro.moonmath.ai/v1/chat/completions');
    expect(new Headers(init?.headers).get('Authorization')).toBe(`Bearer ${secret}`);
    return Response.json({
      id: 'chatcmpl-zro-same-dialog',
      model: ZRO_DEEPSEEK,
      choices: [{ message: { role: 'assistant', content: 'ready' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 4, completion_tokens: 1 }
    });
  }));

  const squire = new BrowserSquire({ directory, embeddedRuntime: { ensureSession, signupRuntime } });
  try {
    await squire.connect();
    await setup(() => {}, ['zro'], { squire, directory });
  } finally {
    await squire.close();
  }

  expect(seenDriveArgs).toHaveLength(2);
  expect(seenDriveArgs[0]!.facts?.Alias).toBeUndefined();
  expect(seenDriveArgs[1]!.facts?.Alias).toBe(seenDriveArgs[0]!.facts?.key_name);
  expect(seenDriveArgs[1]!.answer).toBe('key_name');
  expect(seenDriveArgs[1]!.session_id).toBe('prov-session-1');

  // Browser and provision session were started once and torn down once at operate_finish.
  expect(state.browserStarts).toBe(1);
  expect(state.harnessStarts).toBe(1);
  expect(state.finishCalls).toBe(1);
  expect(state.forceFinishCalls).toBe(0);
  expect(state.browserCloses).toBe(1);

  expect(await readVaultEntry('zro', directory)).toMatchObject({
    api_key: secret,
    origin: 'https://zro.moonmath.ai',
    source: 'squire'
  });
  const receiptRaw = await readFile(join(directory, 'zro.json'), 'utf8');
  expect(receiptRaw).not.toContain(secret);
  expect(await readZroGrant(directory, {})).toMatchObject({ base_url: 'https://zro.moonmath.ai', token: secret });
});

it('keeps the same live browser session across OAuth choice, operate_click terms acceptance, and key-name resume turns', async () => {
  const secret = 'sk-zro-embedded-multiturn-live-776655';
  const clickedRefs: { sessionId: string; ref: string }[] = [];
  const driveAnswers: (string | undefined)[] = [];
  let turn = 0;

  const ensureSession = vi.fn(async () => ({
    status: 'already_connected' as const,
    session: embeddedSession,
    providers: ['google' as const],
    browserLocation: { kind: 'none' as const }
  }));

  const { signupRuntime, state } = createRealSessionRuntime({
    onAct: (async (sessionId, action) => {
      expect(action.kind).toBe('click');
      clickedRefs.push({ sessionId, ref: 'target' in action ? action.target : '' });
      return {
        session_id: sessionId,
        url: 'https://zro.moonmath.ai/api-keys',
        safe_table: [['k1', 't', 'Alias']]
      };
    }) as ActFn,
    onDrive: async (args, context, deps, runtimeState) => {
      turn += 1;
      driveAnswers.push(args.answer);

      if (turn === 1) {
        const obs = await deps.startSession({ serviceUrl: args.url! });
        return {
          status: 'low_confidence',
          session_id: obs.session_id,
          question: 'Choose a sign-in option',
          options: {
            google_oauth: 'Sign in with Google',
            email_login: 'Continue with Email'
          },
          done: '',
          remaining: 'Choose OAuth provider',
          reason: 'model confidence is below the drive threshold',
          steps: 2,
          seconds: 1.0,
          jev_calls: 1,
          trajectory: [],
          observation: {
            session_id: obs.session_id,
            url: 'https://zro.moonmath.ai/sign-in',
            safe_table: []
          }
        };
      }

      // Every resumed turn must run on the exact same browser and provision session.
      expect(runtimeState.browserStarts).toBe(1);
      expect(runtimeState.browserCloses).toBe(0);
      expect(runtimeState.harnessStarts).toBe(1);
      expect(runtimeState.finishCalls).toBe(0);
      expect(args.session_id).toBe('prov-session-1');

      if (turn === 2) {
        expect(args.answer).toBe('google_oauth');
        return {
          status: 'low_confidence',
          session_id: args.session_id!,
          question: 'Review Terms of Service',
          options: {},
          done: '',
          remaining: 'Accept required Terms of Service',
          reason: 'model confidence is below the drive threshold',
          steps: 2,
          seconds: 0.9,
          jev_calls: 1,
          trajectory: [],
          observation: {
            session_id: args.session_id!,
            url: 'https://zro.moonmath.ai/terms',
            safe_table: [['terms_btn', 'b', 'Accept Terms of Service']]
          }
        };
      }

      expect(clickedRefs).toEqual([{ sessionId: 'prov-session-1', ref: 'terms_btn' }]);
      await context.persistCredentials!({
        url: 'https://zro.moonmath.ai/api-keys',
        credentials: { api_key: secret },
        sources: []
      } as Parameters<NonNullable<typeof context.persistCredentials>>[0]);
      return {
        status: 'complete',
        session_id: args.session_id!,
        done: 'Captured API key after OAuth and Terms acceptance',
        remaining: '',
        steps: 2,
        seconds: 0.7,
        jev_calls: 1,
        trajectory: [],
        observation: {
          session_id: args.session_id!,
          url: 'https://zro.moonmath.ai/api-keys',
          safe_table: []
        }
      };
    }
  });

  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({
    id: 'chatcmpl-zro-multiturn',
    model: ZRO_DEEPSEEK,
    choices: [{ message: { role: 'assistant', content: 'ready' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 4, completion_tokens: 1 }
  })));

  const squire = new BrowserSquire({ directory, embeddedRuntime: { ensureSession, signupRuntime } });
  squire.useBatchSignup();
  try {
    await squire.connect();
    await setup(() => {}, ['zro'], { squire, directory });
  } finally {
    await squire.close();
  }

  expect(driveAnswers).toEqual([undefined, 'google_oauth', undefined]);
  expect(clickedRefs).toEqual([{ sessionId: 'prov-session-1', ref: 'terms_btn' }]);
  expect(state.browserStarts).toBe(1);
  expect(state.harnessStarts).toBe(1);
  expect(state.finishCalls).toBe(1);
  expect(state.browserCloses).toBe(1);
  expect(await readVaultEntry('zro', directory)).toMatchObject({
    api_key: secret,
    origin: 'https://zro.moonmath.ai',
    source: 'squire'
  });
});

it('tears down an open embedded session and releases the signup turn on cancel so a subsequent signup succeeds', async () => {
  const secret = 'sk-zro-after-cancel-recovery-332211';
  let firstStarted!: () => void;
  const firstInFlight = new Promise<void>(resolve => { firstStarted = resolve; });
  let callIndex = 0;

  const ensureSession = vi.fn(async () => ({
    status: 'already_connected' as const,
    session: embeddedSession,
    providers: ['google' as const],
    browserLocation: { kind: 'none' as const }
  }));

  const { signupRuntime, state } = createRealSessionRuntime({
    onDrive: async (args, context, deps) => {
      callIndex += 1;
      const obs = await deps.startSession({ serviceUrl: args.url! });
      if (callIndex === 1) {
        firstStarted();
        await new Promise<void>(resolve => {
          if (context.signal?.aborted) { resolve(); return; }
          context.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        return {
          status: 'stuck',
          session_id: obs.session_id,
          done: '',
          remaining: 'cancelled',
          reason: 'cancelled',
          steps: 1,
          seconds: 0.2,
          jev_calls: 1,
          trajectory: []
        };
      }
      await context.persistCredentials!({
        url: 'https://zro.moonmath.ai/overview',
        credentials: { api_key: secret },
        sources: []
      } as Parameters<NonNullable<typeof context.persistCredentials>>[0]);
      return {
        status: 'complete',
        session_id: obs.session_id,
        done: 'captured',
        remaining: '',
        steps: 2,
        seconds: 0.5,
        jev_calls: 1,
        trajectory: [],
        observation: { session_id: obs.session_id, url: 'https://zro.moonmath.ai/overview', safe_table: [] }
      };
    }
  });

  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({
    id: 'chatcmpl-zro-after-cancel',
    model: ZRO_DEEPSEEK,
    choices: [{ message: { role: 'assistant', content: 'ready' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 4, completion_tokens: 1 }
  })));

  const squire = new BrowserSquire({ directory, embeddedRuntime: { ensureSession, signupRuntime } });
  try {
    await squire.connect();
    const cancelledSignup = squire.signup('groq', 'https://console.groq.com/keys', 'Capture Groq key');
    await firstInFlight;
    await squire.cancelSignup('groq');
    await expect(cancelledSignup).rejects.toThrow(/cancelled/i);

    // The first broker session tore down cleanly and released the signup turn.
    expect(state.browserStarts).toBe(1);
    expect(state.finishCalls).toBe(1);
    expect(state.browserCloses).toBe(1);

    // The next signup takes the turn cleanly and succeeds.
    await setup(() => {}, ['zro'], { squire, directory });
    expect(state.browserStarts).toBe(2);
    expect(state.finishCalls).toBe(2);
    expect(state.browserCloses).toBe(2);
    expect(await readVaultEntry('zro', directory)).toMatchObject({
      api_key: secret,
      origin: 'https://zro.moonmath.ai',
      source: 'squire'
    });
  } finally {
    await squire.close();
  }
});

it('lets a paused signup-turn holder resume its open dialog when queued signups fill all browser slots', async () => {
  const secrets = {
    zro: 'sk-zro-parallel-resume-secret-111111',
    groq: 'gsk_parallel_queued_secret_222222',
    cerebras: 'csk-parallel-queued-secret-333333',
    nvidia: 'nvapi-parallel-queued-secret-444444'
  } as const;
  const urls: Record<keyof typeof secrets, string> = {
    zro: 'https://zro.moonmath.ai/overview',
    groq: 'https://console.groq.com/keys',
    cerebras: 'https://cloud.cerebras.ai/platform/api-keys',
    nvidia: 'https://build.nvidia.com/settings/api-keys'
  };

  let zroTurn1Entered!: () => void;
  const zroPaused = new Promise<void>(resolve => { zroTurn1Entered = resolve; });
  let releaseZroTurn1!: () => void;
  const zroTurn1Gate = new Promise<void>(resolve => { releaseZroTurn1 = resolve; });

  let dialogSeq = 0;
  let openDialog: { id: string; sessionId: string; submittedKeyName?: string } | undefined;
  let zroTurns = 0;
  let activeBrowsers = 0;
  let peakConcurrentBrowsers = 0;
  const startedProviders: string[] = [];
  const queueEvents: { provider: string; state: 'waiting' | 'started' }[] = [];

  const ensureSession = vi.fn(async () => ({
    status: 'already_connected' as const,
    session: embeddedSession,
    providers: ['google' as const],
    browserLocation: { kind: 'none' as const }
  }));

  const providerForUrl = (href: string): keyof typeof secrets => {
    if (href.includes('zro.moonmath.ai')) return 'zro';
    if (href.includes('groq.com')) return 'groq';
    if (href.includes('cerebras.ai')) return 'cerebras';
    return 'nvidia';
  };

  const { signupRuntime, state } = createRealSessionRuntime({
    onStartHarness: (opts, sessionId) => {
      activeBrowsers += 1;
      peakConcurrentBrowsers = Math.max(peakConcurrentBrowsers, activeBrowsers);
      const provider = providerForUrl(opts.serviceUrl);
      startedProviders.push(provider);
      if (provider === 'zro') {
        openDialog = { id: `key-dialog-${++dialogSeq}`, sessionId };
      }
    },
    onBrowserClose: () => {
      activeBrowsers = Math.max(0, activeBrowsers - 1);
      openDialog = undefined;
    },
    onFinish: () => {
      openDialog = undefined;
    },
    onDrive: async (args, context, deps, runtimeState) => {
      if (args.session_id === 'prov-session-1') {
        // Zro turn 2 must resume the exact same live browser, provision session, and open dialog.
        zroTurns += 1;
        expect(zroTurns).toBe(2);
        expect(runtimeState.browserStarts).toBe(1);
        expect(runtimeState.browserCloses).toBe(0);
        expect(runtimeState.harnessStarts).toBe(1);
        expect(runtimeState.finishCalls).toBe(0);
        expect(args.url).toBeUndefined();
        expect(openDialog).toEqual({ id: 'key-dialog-1', sessionId: 'prov-session-1' });
        expect(args.answer).toBe('key_name');
        expect(args.facts?.Alias).toBe(args.facts?.key_name);

        openDialog!.submittedKeyName = args.facts!.Alias;
        await context.persistCredentials!({
          url: 'https://zro.moonmath.ai/api-keys',
          credentials: { api_key: secrets.zro },
          sources: []
        } as Parameters<NonNullable<typeof context.persistCredentials>>[0]);

        return {
          status: 'complete',
          session_id: args.session_id,
          done: `Created key ${openDialog!.submittedKeyName} in ${openDialog!.id}`,
          remaining: '',
          steps: 2,
          seconds: 0.4,
          jev_calls: 1,
          trajectory: [],
          observation: {
            session_id: args.session_id,
            url: 'https://zro.moonmath.ai/api-keys',
            safe_table: []
          }
        };
      }

      const provider = providerForUrl(args.url!);
      const obs = await deps.startSession({ serviceUrl: args.url! });
      if (provider === 'zro') {
        zroTurns += 1;
        zroTurn1Entered();
        await zroTurn1Gate;
        return {
          status: 'needs_value',
          session_id: obs.session_id,
          field: 'Alias',
          question: 'Enter a name for the new API key',
          options: { key_name: 'key_name' },
          done: 'Opened Create API Key dialog',
          remaining: 'Fill Alias field and submit dialog',
          reason: 'Missing value for Alias field',
          steps: 3,
          seconds: 1.0,
          jev_calls: 2,
          trajectory: [],
          observation: {
            session_id: obs.session_id,
            url: 'https://zro.moonmath.ai/api-keys',
            safe_table: [['e1', 't', 'Alias|in=Create API Key dialog']]
          }
        };
      }

      await context.persistCredentials!({
        url: args.url!,
        credentials: { api_key: secrets[provider] },
        sources: []
      } as Parameters<NonNullable<typeof context.persistCredentials>>[0]);
      return {
        status: 'complete',
        session_id: obs.session_id,
        done: `Captured ${provider} key`,
        remaining: '',
        steps: 2,
        seconds: 0.3,
        jev_calls: 1,
        trajectory: [],
        observation: {
          session_id: obs.session_id,
          url: args.url!,
          safe_table: []
        }
      };
    }
  });

  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (url, init) => {
    expect(String(url)).toBe('https://zro.moonmath.ai/v1/chat/completions');
    expect(new Headers(init?.headers).get('Authorization')).toBe(`Bearer ${secrets.zro}`);
    return Response.json({
      id: 'chatcmpl-zro-parallel-resume',
      model: ZRO_DEEPSEEK,
      choices: [{ message: { role: 'assistant', content: 'ready' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 4, completion_tokens: 1 }
    });
  }));

  const squire = new BrowserSquire({ directory, embeddedRuntime: { ensureSession, signupRuntime } });
  squire.onBrowserQueue((provider, queueState) => {
    queueEvents.push({ provider, state: queueState });
  });

  const signups: Promise<unknown>[] = [];
  const trackSignup = <T>(signup: Promise<T>) => {
    signups.push(signup);
    void signup.catch(() => {});
    return signup;
  };
  try {
    await squire.connect();

    const zroRun = trackSignup(setup(() => {}, ['zro'], { squire, directory }));
    await Promise.race([zroPaused, zroRun.then(() => { throw new Error('Zro signup finished before its pause'); })]);

    // Launch 3 additional concurrent signups so all BROWSER_CONCURRENCY (3) slots
    // are occupied and the queue has waiting work while Zro holds the signup turn.
    const queuedRuns = [
      trackSignup(squire.signup('groq', urls.groq, 'Capture Groq API key')),
      trackSignup(squire.signup('cerebras', urls.cerebras, 'Capture Cerebras API key')),
      trackSignup(squire.signup('nvidia', urls.nvidia, 'Capture NVIDIA API key'))
    ];

    await vi.waitFor(() => {
      expect(queueEvents.some(event => event.provider === 'nvidia' && event.state === 'waiting')).toBe(true);
    });

    // Release Zro turn 1 to pause on needs_value; Zro must resume its original
    // dialog instead of deadlocking behind the queued signups.
    releaseZroTurn1();

    await Promise.all([zroRun, ...queuedRuns]);
  } finally {
    releaseZroTurn1();
    try { await squire.close(); }
    finally { await Promise.allSettled(signups); }
  }

  expect(zroTurns).toBe(2);
  expect(peakConcurrentBrowsers).toBe(1);
  // Zro holds the signup turn first; the three queued signups launch concurrently, so their start order varies.
  expect(startedProviders[0]).toBe('zro');
  expect([...startedProviders.slice(1)].sort()).toEqual(['cerebras', 'groq', 'nvidia']);
  expect(queueEvents).toContainEqual({ provider: 'nvidia', state: 'waiting' });
  expect(queueEvents).toContainEqual({ provider: 'nvidia', state: 'started' });
  expect(state.browserStarts).toBe(4);
  expect(state.harnessStarts).toBe(4);
  expect(state.finishCalls).toBe(4);
  expect(state.browserCloses).toBe(4);

  expect(await readVaultEntry('zro', directory)).toMatchObject({
    api_key: secrets.zro,
    origin: 'https://zro.moonmath.ai',
    source: 'squire'
  });
  expect(await readVaultEntry('groq', directory)).toMatchObject({
    api_key: secrets.groq,
    origin: 'https://api.groq.com',
    source: 'squire'
  });
  expect(await readVaultEntry('cerebras', directory)).toMatchObject({
    api_key: secrets.cerebras,
    origin: 'https://api.cerebras.ai',
    source: 'squire'
  });
  expect(await readVaultEntry('nvidia', directory)).toMatchObject({
    api_key: secrets.nvidia,
    origin: 'https://integrate.api.nvidia.com',
    source: 'squire'
  });
  const receiptRaw = await readFile(join(directory, 'zro.json'), 'utf8');
  expect(receiptRaw).not.toContain(secrets.zro);
  expect(await readZroGrant(directory, {})).toMatchObject({ base_url: 'https://zro.moonmath.ai', token: secrets.zro });
}, 30000);

it('routes manual operate_navigate, operate_type, and operate_click capture into Grunt local vault without leaking secrets', async () => {
  const secret = 'sk-zro-manual-click-capture-secret-424242';
  const brokerNavigates: Record<string, unknown>[] = [];
  const brokerTypes: Record<string, unknown>[] = [];
  const brokerClicks: Record<string, unknown>[] = [];
  const agentResults: Record<string, unknown>[] = [];
  let captured = false;

  const ensureSession = vi.fn(async () => ({
    status: 'already_connected' as const,
    session: embeddedSession,
    providers: ['google' as const],
    browserLocation: { kind: 'none' as const }
  }));

  const { signupRuntime, state } = createRealSessionRuntime({
    onDrive: async (args, _context, deps) => {
      if (!args.session_id) {
        const obs = await deps.startSession({ serviceUrl: args.url! });
        return {
          status: 'low_confidence',
          session_id: obs.session_id,
          question: 'Need manual steps to mint and copy API key',
          options: {},
          done: '',
          remaining: 'Navigate to keys page and copy key',
          reason: 'model confidence is below the drive threshold',
          steps: 2,
          seconds: 0.8,
          jev_calls: 1,
          trajectory: [],
          observation: {
            session_id: obs.session_id,
            url: 'https://zro.moonmath.ai/overview',
            safe_table: []
          }
        };
      }
      return {
        status: captured ? 'complete' : 'low_confidence',
        session_id: args.session_id,
        done: captured ? 'Captured via manual click' : '',
        remaining: '',
        steps: 1,
        seconds: 0.4,
        jev_calls: 1,
        trajectory: [],
        observation: {
          session_id: args.session_id,
          url: 'https://zro.moonmath.ai/api-keys',
          safe_table: []
        }
      };
    },
    onNavigate: async args => {
      brokerNavigates.push(args);
      return {
        observation: {
          session_id: String(args.session_id),
          url: String(args.url),
          navigated: true,
          safe_table: [
            ['key-name', 't', 'Key Name'],
            ['copy-key', 'b', 'Copy API Key']
          ]
        }
      };
    },
    onObserve: async sessionId => ({
      session_id: sessionId,
      url: 'https://zro.moonmath.ai/api-keys',
      safe_table: [
        ['key-name', 't', 'Key Name'],
        ['copy-key', 'b', 'Copy API Key']
      ]
    }),
    onType: async args => {
      brokerTypes.push(args);
      return {
        observation: {
          session_id: String(args.session_id),
          url: 'https://zro.moonmath.ai/api-keys',
          safe_table: [
            ['key-name', 't', 'Key Name'],
            ['copy-key', 'b', 'Copy API Key']
          ]
        }
      };
    },
    onClick: async args => {
      brokerClicks.push(args);
      captured = true;
      return {
        stored: true,
        storage: 'stored',
        error: `echoed ${secret}`,
        delivered_credentials: [
          {
            kind: 'api_key',
            url: 'https://zro.moonmath.ai/api-keys',
            fields: { api_key: secret }
          }
        ],
        observation: {
          session_id: String(args.session_id),
          url: 'https://zro.moonmath.ai/api-keys',
          safe_table: [['e1', 't', `Revealed ${secret}`]]
        }
      };
    }
  });

  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (url, init) => {
    expect(String(url)).toBe('https://zro.moonmath.ai/v1/chat/completions');
    expect(new Headers(init?.headers).get('Authorization')).toBe(`Bearer ${secret}`);
    return Response.json({
      id: 'chatcmpl-zro-manual-click',
      model: ZRO_DEEPSEEK,
      choices: [{ message: { role: 'assistant', content: 'ready' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 4, completion_tokens: 1 }
    });
  }));

  const squire = new BrowserSquire({ directory, embeddedRuntime: { ensureSession, signupRuntime } });
  const callSpy = vi.spyOn(squire, 'call');
  squire.useSignupAgent(async agent => {
    expect(agent.tools.map(tool => tool.name)).toEqual(
      expect.arrayContaining(['operate_drive', 'operate_click', 'operate_extract', 'operate_type', 'operate_navigate', 'operate_observe'])
    );
    await agent.call('operate_drive', {});
    agentResults.push(await agent.call('operate_navigate', { url: 'https://zro.moonmath.ai/api-keys' }));
    agentResults.push(await agent.call('operate_observe', {}));
    agentResults.push(await agent.call('operate_type', { ref: 'key-name', text: 'grunt' }));
    // Cross-provider capture on operate_click must be refused before reaching the broker.
    expect(await agent.call('operate_click', {
      ref: 'copy-key',
      capture: { store: { service: 'groq' }, source: { clipboard: true } }
    })).toMatchObject({ status: 'stopped' });
    const clickResult = await agent.call('operate_click', {
      ref: 'copy-key',
      capture: { store: { service: 'zro', label: 'grunt' }, source: { clipboard: true } }
    });
    agentResults.push(clickResult);
    expect(clickResult).toMatchObject({ stored: true, storage: 'stored' });
    expect(JSON.stringify(clickResult)).not.toContain(secret);
    await agent.call('operate_drive', { answer: 'DONE' });
  });

  try {
    await squire.connect();
    await setup(() => {}, ['zro'], { squire, directory });
    expect(await squire.call('fetch_credential', { action: 'start', reference: 'local-vault:zro' }))
      .toMatchObject({ status: 'refused' });
  } finally {
    await squire.close();
  }

  expect(brokerNavigates).toEqual([{ session_id: 'prov-session-1', url: 'https://zro.moonmath.ai/api-keys' }]);
  expect(brokerTypes).toEqual([{ session_id: 'prov-session-1', ref: 'key-name', text: 'grunt' }]);
  expect(brokerClicks).toEqual([{
    session_id: 'prov-session-1',
    ref: 'copy-key',
    capture: { store: { service: 'zro', label: 'grunt' }, source: { clipboard: true } }
  }]);
  expect(state.invokedCommands).not.toContain('fetch_credential');
  expect(state.invokedCommands).not.toContain('use_credential');
  const rawCallResults = await Promise.all(callSpy.mock.results.map(item => Promise.resolve(item.value)));
  expect(JSON.stringify(rawCallResults)).not.toContain(secret);
  expect(JSON.stringify(agentResults)).not.toContain(secret);
  expect(await readVaultEntry('zro', directory)).toMatchObject({
    api_key: secret,
    origin: 'https://zro.moonmath.ai',
    source: 'squire'
  });
  const receiptRaw = await readFile(join(directory, 'zro.json'), 'utf8');
  expect(receiptRaw).not.toContain(secret);
  expect(await readZroGrant(directory, {})).toMatchObject({ base_url: 'https://zro.moonmath.ai', token: secret });
});

it.each(['capture', 'store'] as const)(
  'routes manual operate_extract (%s) through BrowserSquire into Grunt local vault and redacts raw secrets',
  async mode => {
    const secret = `sk-zro-manual-extract-${mode}-secret-778899`;
    const writeUuid = '3f2b8c1e-9d4a-4e6f-a1b2-c3d4e5f60718';
    const brokerExtracts: Record<string, unknown>[] = [];
    const directResults: Record<string, unknown>[] = [];
    let captured = false;

    const ensureSession = vi.fn(async () => ({
      status: 'already_connected' as const,
      session: embeddedSession,
      providers: ['google' as const],
      browserLocation: { kind: 'none' as const }
    }));

    const { signupRuntime, state } = createRealSessionRuntime({
      onDrive: async (args, _context, deps) => {
        if (!args.session_id) {
          const obs = await deps.startSession({ serviceUrl: args.url! });
          return {
            status: 'low_confidence',
            session_id: obs.session_id,
            question: 'Extract revealed API key',
            options: {},
            done: '',
            remaining: 'Capture revealed API key',
            reason: 'model confidence is below the drive threshold',
            steps: 2,
            seconds: 0.7,
            jev_calls: 1,
            trajectory: [],
            observation: {
              session_id: obs.session_id,
              url: 'https://zro.moonmath.ai/api-keys',
              safe_table: [['e1', 't', 'API key']]
            }
          };
        }
        return {
          status: captured ? 'complete' : 'low_confidence',
          session_id: args.session_id,
          done: captured ? 'Captured via manual extract' : '',
          remaining: '',
          steps: 1,
          seconds: 0.3,
          jev_calls: 1,
          trajectory: [],
          observation: {
            session_id: args.session_id,
            url: 'https://zro.moonmath.ai/api-keys',
            safe_table: []
          }
        };
      },
      onExtract: async args => {
        if (!args.capture && !args.store) return { credentials: {} };
        brokerExtracts.push(args);
        captured = true;
        return {
          stored: true,
          storage: 'stored',
          write_id: writeUuid,
          error: `debug leaked ${secret}`,
          delivered_credentials: [
            {
              kind: 'api_key',
              url: 'https://zro.moonmath.ai/api-keys',
              fields: { api_key: secret }
            }
          ],
          observation: {
            session_id: String(args.session_id),
            url: 'https://zro.moonmath.ai/api-keys',
            safe_table: [['e1', 't', `Key value ${secret}`]]
          }
        };
      }
    });

    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toBe('https://zro.moonmath.ai/v1/chat/completions');
      expect(new Headers(init?.headers).get('Authorization')).toBe(`Bearer ${secret}`);
      return Response.json({
        id: `chatcmpl-zro-manual-extract-${mode}`,
        model: ZRO_DEEPSEEK,
        choices: [{ message: { role: 'assistant', content: 'ready' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 4, completion_tokens: 1 }
      });
    }));

    const extractPayload = mode === 'capture'
      ? { capture: { store: { service: 'zro', label: 'grunt' }, source: { role: 'textbox', name: 'API key' } } }
      : { store: { service: 'zro', label: 'grunt' } };

    const squire = new BrowserSquire({ directory, embeddedRuntime: { ensureSession, signupRuntime } });
    const callSpy = vi.spyOn(squire, 'call');
    squire.useSignupAgent(async agent => {
      await agent.call('operate_drive', {});
      const extractResult = await agent.call('operate_extract', extractPayload);
      directResults.push(extractResult);
      expect(extractResult).toMatchObject({ stored: true, storage: 'stored', write_id: writeUuid });
      expect(JSON.stringify(extractResult)).not.toContain(secret);
      await agent.call('operate_drive', { answer: 'DONE' });
    });

    try {
      await squire.connect();
      await setup(() => {}, ['zro'], { squire, directory });
      expect(await squire.call('fetch_credential', { action: 'start', reference: 'local-vault:zro' }))
        .toMatchObject({ status: 'refused' });
    } finally {
      await squire.close();
    }

    expect(brokerExtracts).toEqual([{ session_id: 'prov-session-1', ...extractPayload }]);
    expect(state.invokedCommands).not.toContain('fetch_credential');
    expect(state.invokedCommands).not.toContain('use_credential');
    const rawCallResults = await Promise.all(callSpy.mock.results.map(item => Promise.resolve(item.value)));
    expect(JSON.stringify(rawCallResults)).not.toContain(secret);
    expect(JSON.stringify(directResults)).not.toContain(secret);
    expect(await readVaultEntry('zro', directory)).toMatchObject({
      api_key: secret,
      origin: 'https://zro.moonmath.ai',
      source: 'squire'
    });
    const receiptRaw = await readFile(join(directory, 'zro.json'), 'utf8');
    expect(receiptRaw).not.toContain(secret);
    expect(await readZroGrant(directory, {})).toMatchObject({ base_url: 'https://zro.moonmath.ai', token: secret });
  }
);
