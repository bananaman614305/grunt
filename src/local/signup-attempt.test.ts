import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import type { OpenClientSessionOptions, SquireClientSession } from '@trusty-squire/mcp/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLocalApp } from './api.js';
import { recordDataSharingConsent } from './data-sharing.js';
import { setupFallbacks } from './fallback-setup.js';
import { legacyKiloRegistry } from './fixtures/kilo-registry.js';
import { SourceRecovery } from './recovery.js';
import { beginSetupSession, readSetupSession } from './setup-session.js';
import type { SetupSession } from './setup-session.js';
import { BrowserSquire } from './setup.js';
import type { SetupSquire } from './setup-squire.js';
import { runSignupAttempt } from './signup-attempt.js';
import type { SignupAttemptResult } from './signup-attempt.js';
import { SourceError, Sources } from './source.js';
import type { Source } from './source-contract.js';
import { readVaultGrant, writeVaultEntry } from './vault.js';
import { checkFallbackServices, wizard } from './wizard.js';

const directories: string[] = [];
const sessions: SetupSession[] = [];
const originalOpenCodeConfig = process.env.OPENCODE_CONFIG;

async function tempDir(prefix = 'grunt-signup-attempt-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  directories.push(dir);
  return dir;
}

async function startLoopbackDaemon(sources: Sources) {
  let port = 0;
  const app = createLocalApp(sources, { get port() { return port; } });
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
  await new Promise<void>(resolve => server.once('listening', resolve));
  port = (server.address() as AddressInfo).port;
  return {
    port,
    close: () => new Promise<void>(resolve => {
      server.closeAllConnections();
      server.close(() => resolve());
    })
  };
}

afterEach(async () => {
  await Promise.all(sessions.splice(0).map(session => session.close().catch(() => {})));
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  if (originalOpenCodeConfig === undefined) delete process.env.OPENCODE_CONFIG;
  else process.env.OPENCODE_CONFIG = originalOpenCodeConfig;
  await Promise.all(directories.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

describe('SignupAttempt unified lifecycle owner', () => {
  it('preserves pre-existing reused vault access on verification failure and holds lease', async () => {
    const dir = await tempDir();
    await recordDataSharingConsent(dir, ['kilo']);
    await writeVaultEntry('kilo', { api_key: 'existing-working-kilo-key', origin: 'https://api.kilo.ai', source: 'local' }, dir);
    const session = await beginSetupSession(dir, ['kilo']);
    sessions.push(session);

    const states: string[] = [];
    const result = await runSignupAttempt({
      id: 'kilo',
      directory: dir,
      session,
      acquire: async context => {
        context.markReused();
        states.push('acquired');
      },
      verify: async () => {
        const current = await readSetupSession(dir);
        expect(current?.verifying.has('kilo')).toBe(true);
        states.push('verified');
        return { ok: false, reason: 'key test failed' };
      }
    });

    expect(result).toEqual({
      id: 'kilo',
      status: 'failed',
      reused: false,
      reason: 'key test failed',
      stage: 'verify'
    });
    expect(states).toEqual(['acquired', 'verified']);
    // Pre-existing reused key must NEVER be deleted on downstream failure.
    await expect(readVaultGrant('kilo', dir)).resolves.toMatchObject({
      token: 'existing-working-kilo-key',
      base_url: 'https://api.kilo.ai'
    });
    const after = await readSetupSession(dir);
    expect(after?.pending.has('kilo')).toBe(true);
    expect(after?.verifying.size).toBe(0);
  });

  it('rolls back newly captured Kilo vault key when loopback daemon rejects verification and derives reused=false from provenance', async () => {
    const dir = await tempDir();
    await recordDataSharingConsent(dir, ['kilo']);
    const session = await beginSetupSession(dir, ['kilo']);
    sessions.push(session);

    // Mock Kilo profile verification to accept the newly captured key during acquisition,
    // while forwarding loopback daemon verification requests to realFetch.
    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (String(url) === 'https://api.kilo.ai/api/profile') {
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fresh-kilo-token-123');
        return Response.json({ ok: true });
      }
      return realFetch(url, init);
    });

    // Loopback daemon rejects Kilo during daemon verification.
    let daemonCalls = 0;
    const rejectingKilo: Source = {
      id: 'kilo',
      available: async () => true,
      complete: async () => {
        daemonCalls++;
        throw new SourceError('logged_out', 'Loopback daemon rejected Kilo key');
      }
    };
    const daemon = await startLoopbackDaemon(new Sources([rejectingKilo]));

    let captured = false;
    const squire: SetupSquire & { signup: ReturnType<typeof vi.fn> } = {
      signup: vi.fn(),
      credentials: {
        list: vi.fn(async () => captured
          ? [{ service: 'kilo', reference: 'vault://fresh-kilo', field_names: ['api_key'], auth_strategy: 'api_key' }]
          : []),
        grant: vi.fn(async () => ({ base_url: 'https://api.kilo.ai', token: 'fresh-kilo-token-123' }))
      },
      runs: {
        start: vi.fn(async () => {
          captured = true;
          return { run: { id: 'kilo', state: 'completed' }, decision: 'silent' as const };
        }),
        get: vi.fn(async () => ({ state: 'completed' }))
      }
    };

    const published: SignupAttemptResult[] = [];
    const onAccessReused = vi.fn();
    try {
      const outcome = await setupFallbacks({
        directory: dir,
        adapters: ['kilo'],
        kiloAccount: true,
        squire,
        session,
        registry: () => legacyKiloRegistry,
        connect: async () => {},
        run: async () => {},
        notify: () => {},
        onAccessReused,
        onAttemptResult: res => { published.push(res); },
        verifyAttempt: async ({ id, reused, signal }) => {
          // Provenance must mark newly provisioned Kilo as NOT reused.
          expect(reused).toBe(false);
          // At verification time, the newly written key is in the vault and the lease is in verifying.
          expect((await readVaultGrant('kilo', dir))?.token).toBe('fresh-kilo-token-123');
          expect((await readSetupSession(dir))?.verifying.has(id)).toBe(true);
          const unavailable: string[] = [];
          await checkFallbackServices(unavailable, daemon.port, () => {}, [id], { limit: 2000, interval: 10, signal, retryPreparing: false });
          return unavailable.includes(id) ? { ok: false, reason: 'key test failed' } : { ok: true };
        }
      });

      expect(outcome).toEqual({ unavailable: ['kilo'] });
      expect(daemonCalls).toBeGreaterThanOrEqual(1);
      expect(onAccessReused).not.toHaveBeenCalled();
      expect(published).toEqual([{
        id: 'kilo',
        status: 'failed',
        reused: false,
        reason: 'key test failed',
        stage: 'verify'
      }]);
      // Newly captured key MUST be rolled back from the vault after daemon verification rejects it.
      await expect(readVaultGrant('kilo', dir)).resolves.toBeUndefined();
      // Lease MUST be held (pending, not verifying, never released to routing).
      const after = await readSetupSession(dir);
      expect(after?.pending.has('kilo')).toBe(true);
      expect(after?.verifying.size).toBe(0);
    } finally {
      await daemon.close();
    }
  });

  it('restores prior vault entry on rollback only while the attempt write is still current', async () => {
    const dir = await tempDir();
    await recordDataSharingConsent(dir, ['kilo']);
    await writeVaultEntry('kilo', { api_key: 'prior-kilo-key', origin: 'https://api.kilo.ai', source: 'local' }, dir);

    // Case 1: attempt's write is still current -> restores prior key.
    const restored = await runSignupAttempt({
      id: 'kilo',
      directory: dir,
      acquire: async ({ tracker }) => {
        await tracker.trackVault('kilo', dir, () => writeVaultEntry('kilo', { api_key: 'attempt-kilo-key', origin: 'https://api.kilo.ai', source: 'squire' }, dir));
      },
      verify: async () => ({ ok: false, reason: 'key test failed' })
    });
    expect(restored.status).toBe('failed');
    await expect(readVaultGrant('kilo', dir)).resolves.toMatchObject({ token: 'prior-kilo-key', source: 'local' });

    // Case 2: another writer updates the vault before rollback -> newer write is NOT clobbered.
    const preserved = await runSignupAttempt({
      id: 'kilo',
      directory: dir,
      acquire: async ({ tracker }) => {
        await tracker.trackVault('kilo', dir, () => writeVaultEntry('kilo', { api_key: 'attempt-2-key', origin: 'https://api.kilo.ai', source: 'squire' }, dir));
      },
      verify: async () => {
        await writeVaultEntry('kilo', { api_key: 'concurrent-newer-key', origin: 'https://api.kilo.ai', source: 'import' }, dir);
        return { ok: false, reason: 'key test failed' };
      }
    });
    expect(preserved.status).toBe('failed');
    await expect(readVaultGrant('kilo', dir)).resolves.toMatchObject({ token: 'concurrent-newer-key', source: 'import' });
  });

  it('removes staged opencode-free.json and restores OPENCODE_CONFIG when cancelled right between staging and daemon verification', async () => {
    const dir = await tempDir();
    await recordDataSharingConsent(dir, ['opencode']);
    const session = await beginSetupSession(dir, ['opencode']);
    sessions.push(session);
    const controller = new AbortController();
    delete process.env.OPENCODE_CONFIG;

    const cancelSignup = vi.fn(async () => {});
    const entry = { service: 'opencode', reference: 'vault://oc', field_names: ['api_key'] };
    let signedUp = false;
    const squire = {
      signup: vi.fn(async () => { signedUp = true; }),
      cancelSignup,
      credentials: {
        list: vi.fn(async () => signedUp ? [entry] : []),
        grant: vi.fn(async () => ({ base_url: 'https://grant.test/opencode', token: 'staged-oc-token' }))
      }
    };
    const verify = vi.fn()
      .mockRejectedValueOnce(new SourceError('logged_out', 'OpenCode returned HTTP 401'))
      .mockImplementationOnce(async () => {
        // File exists right after staging; cancel right before daemon verify begins.
        const stagedPath = join(dir, 'opencode-free.json');
        expect(await readFile(stagedPath, 'utf8')).toContain('staged-oc-token');
        controller.abort(new Error('user cancelled'));
      });

    const published: SignupAttemptResult[] = [];
    const verifyAttempt = vi.fn(async () => ({ ok: true }));

    await expect(setupFallbacks({
      directory: dir,
      adapters: ['opencode'],
      squire,
      session,
      signal: controller.signal,
      connect: async () => {},
      run: async () => {},
      notify: () => {},
      verify,
      verifyAttempt,
      onAttemptResult: res => { published.push(res); }
    })).rejects.toThrow('user cancelled');

    expect(verifyAttempt).not.toHaveBeenCalled();
    expect(cancelSignup).toHaveBeenCalledWith('opencode');
    expect(published).toEqual([{
      id: 'opencode',
      status: 'cancelled',
      reused: false,
      reason: 'cancelled',
      stage: 'verify'
    }]);
    // Staged opencode-free.json must NOT remain on disk.
    await expect(access(join(dir, 'opencode-free.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(process.env.OPENCODE_CONFIG).toBeUndefined();
    // Session is still live, so the lease must remain held (never released to routing).
    const after = await readSetupSession(dir);
    expect(after?.pending.has('opencode')).toBe(true);
    expect(after?.verifying.size).toBe(0);
  });

  it('calls cancelSignup promptly while a pending OpenCode browser signup is still in flight', async () => {
    const dir = await tempDir();
    await recordDataSharingConsent(dir, ['opencode']);
    const controller = new AbortController();

    let signupEntered!: () => void;
    const entered = new Promise<void>(resolve => { signupEntered = resolve; });
    let releaseSignup!: () => void;
    const signupGate = new Promise<void>(resolve => { releaseSignup = resolve; });

    let cancelledWhilePending = false;
    let signupFinished = false;
    const squire = {
      signup: vi.fn(async () => {
        signupEntered();
        await signupGate;
        signupFinished = true;
      }),
      cancelSignup: vi.fn(async () => {
        cancelledWhilePending = !signupFinished;
        releaseSignup();
      }),
      credentials: {
        list: vi.fn(async () => []),
        grant: vi.fn()
      }
    };

    const runPromise = setupFallbacks({
      directory: dir,
      adapters: ['opencode'],
      squire,
      signal: controller.signal,
      connect: async () => {},
      run: async () => {},
      notify: () => {},
      verify: async () => { throw new SourceError('logged_out', 'OpenCode returned HTTP 401'); }
    });

    await entered;
    controller.abort(new Error('cancelled while pending'));
    await expect(runPromise).rejects.toThrow('cancelled while pending');
    expect(squire.cancelSignup).toHaveBeenCalledWith('opencode');
    expect(cancelledWhilePending).toBe(true);
  });

  it('scopes browser cancellation per attempt so a failed anonymous Kilo check never cancels the subsequent account Kilo signup', async () => {
    const dir = await tempDir();
    vi.stubEnv('GRUNT_CONFIG_DIR', dir);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await recordDataSharingConsent(dir, ['kilo']);

    const openedUrls: string[] = [];
    const openSession = vi.fn(async (input: OpenClientSessionOptions) => {
      openedUrls.push(input.url);
      return {
        currentPage: async () => ({ ok: true, result: { contextId: 'c', pageId: 'p', docGen: 1, url: input.url, origin: new URL(input.url).origin } }),
        pages: async () => ({ ok: true, result: [] }),
        observe: async () => ({ ok: true, result: { elements: [], notices: [{ text: 'Verifying that you are human' }] } }),
        close: async () => {}
      } as unknown as SquireClientSession;
    });
    const squire = new BrowserSquire({
      directory: dir,
      signupRuntime: { connect: async () => ({ state: 'existing', openSession }) }
    });

    try {
      // Simulate cancelling idle provider (as if an earlier attempt cleaned up) before starting a real drive.
      await squire.cancelSignup('kilo');

      // Now run revised wizard with anonymous Kilo failing verification -> falls back to account Kilo attempt.
      const tableStates: Array<[string, string]> = [];
      let kiloChecks = 0;
      const runWizard = wizard(undefined, {
        banner: async () => false,
        preflight: async () => {},
        connectSquire: async () => 'existing' as const,
        createSquire: () => squire,
        setup: async () => ({}),
        setupFallbacks: async opts => {
          tableStates.push(['account-kilo-started', String(opts.kiloAccount)]);
          // Verify that squire can still run a browser signup for kilo without throwing cancelled!
          await expect(squire.signup('kilo', 'https://app.kilo.ai/profile', 'Check account')).rejects.not.toThrow(/cancelled/i);
          return setupFallbacks({
            ...opts,
            squire: {
              signup: async () => {},
              credentials: {
                list: async () => [{ service: 'kilo', reference: 'vault://kilo-acct', field_names: ['api_key'] }],
                grant: async () => ({ base_url: 'https://api.kilo.ai', token: 'kilo-acct-token' })
              },
              runs: { start: vi.fn(), get: vi.fn() }
            },
            setupProvider: async () => ({})
          });
        },
        loadRegistry: async () => ({
          registry: { ...legacyKiloRegistry, adapters: legacyKiloRegistry.adapters.filter(a => a.id === 'kilo') },
          origin: 'remote' as const
        }),
        approveDataSharing: async () => ({ approved: ['kilo'], skipped: [] }),
        installedSources: async () => '',
        installService: async () => {},
        checkService: async () => {},
        checkServiceSources: async () => {},
        checkFallbackServices: async (unavailable, _port, _notify, ids) => {
          if (ids[0] === 'kilo' && ++kiloChecks === 1) {
            unavailable.push('kilo');
          }
        },
        smokeTest: async () => {},
        resumeBackground: async () => {},
        chooseHarness: async () => undefined
      });

      vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
        if (String(url) === 'https://api.kilo.ai/api/profile') return Response.json({ ok: true });
        return new Response(null, { status: 404 });
      });
      await runWizard;
      expect(tableStates).toContainEqual(['account-kilo-started', 'true']);
      expect(openedUrls).toContain('https://app.kilo.ai/profile');
    } finally {
      await squire.close();
    }
  }, 25000);

  it('preserves owner_action status and sanitized reason for Squire needs_approval and human-verification stops', async () => {
    const dir = await tempDir();
    await recordDataSharingConsent(dir, ['kilo', 'zro']);

    // Case 1: explicit needs_approval provisioning response with secret text in reason.
    const approvalSquire: SetupSquire & { signup: ReturnType<typeof vi.fn> } = {
      signup: vi.fn(),
      credentials: { list: vi.fn(async () => []), grant: vi.fn() },
      runs: {
        start: vi.fn(async () => ({
          run: { id: 'kilo', state: 'awaiting_approval' },
          decision: 'needs_approval' as const,
          approval_url: 'https://squire.example/approve/secret-id',
          reason: 'Provider requires passkey approval; Bearer sk-super-secret-token-value-1234567890'
        })),
        get: vi.fn()
      }
    };
    const session = await beginSetupSession(dir, ['kilo']);
    sessions.push(session);
    const approvalResults: SignupAttemptResult[] = [];
    const approvalOutcome = await setupFallbacks({
      directory: dir,
      adapters: ['kilo'],
      kiloAccount: true,
      squire: approvalSquire,
      session,
      registry: () => legacyKiloRegistry,
      connect: async () => {},
      run: async () => {},
      notify: () => {},
      onAttemptResult: r => { approvalResults.push(r); }
    });
    expect(approvalOutcome).toEqual({ unavailable: ['kilo'] });
    expect(approvalResults).toEqual([{
      id: 'kilo',
      status: 'owner_action',
      reused: false,
      reason: 'approval required',
      stage: 'acquire'
    }]);
    expect(approvalResults[0]!.reason).not.toContain('sk-super-secret');
    expect((await readSetupSession(dir))?.pending.has('kilo')).toBe(true);
    await session.close();

    // Case 2: Squire human-verification stop surfaces as owner_action through SourceRecovery.
    const humanVerifySquire = new BrowserSquire({ directory: dir });
    vi.spyOn(humanVerifySquire.runs, 'start').mockResolvedValue({
      run: { id: 'kilo', state: 'dropped' },
      decision: 'drop',
      reason: 'Provider human-verification did not pass in Squire (https://app.kilo.ai/login). Diagnostic file "/tmp/diag.json"',
      ownerAction: true
    });
    const notifications: string[] = [];
    const settled = vi.fn();
    const recovery = new SourceRecovery({
      directory: dir,
      candidates: async () => ['kilo'],
      open: async () => 0,
      registry: () => legacyKiloRegistry,
      notify: line => notifications.push(line),
      settled,
      createSquire: () => Object.assign(humanVerifySquire, { connect: async () => {} })
    });
    // Force account Kilo path via dead-key marker? Better: queueResignup('kilo') sets kiloAccount=true!
    recovery.queueResignup('kilo');
    await vi.waitFor(() => expect(settled).toHaveBeenCalledWith('kilo', 'human verification required'));
    expect(notifications).toContain('grunt routes: kilo needs owner action (human verification required)');
    await recovery.close();
  });

  it('defers background recovery cleanly while foreground SetupSession holds lease, then transitions background lease on recovery', async () => {
    const dir = await tempDir();
    await recordDataSharingConsent(dir, ['kilo']);

    // 1. Foreground setup holds lease -> recovery tick defers cleanly without running attempts.
    const fgSession = await beginSetupSession(dir, ['kilo']);
    sessions.push(fgSession);

    const setupSpy = vi.fn(async () => ({ unavailable: [] }));
    const blockedRecovery = new SourceRecovery({
      directory: dir,
      candidates: async () => ['kilo'],
      open: async () => 0,
      notify: () => {},
      setup: setupSpy
    });
    blockedRecovery.trigger();
    await new Promise(resolve => setTimeout(resolve, 80));
    expect(setupSpy).not.toHaveBeenCalled();
    expect((await readSetupSession(dir))?.owned).toEqual(new Set(['kilo']));
    await blockedRecovery.close();
    await fgSession.close();

    // 2. Once foreground releases its lease, recovery transitions background lease through claim -> verify -> release
    //    and accurately counts newly opened Kilo as 'opened' (NOT 'existing access reused').
    vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
      if (String(url) === 'https://api.kilo.ai/api/profile') return Response.json({ ok: true });
      return new Response(null, { status: 404 });
    });

    let captured = false;
    const squire = {
      signup: vi.fn(),
      connect: async () => {},
      close: async () => {},
      credentials: {
        list: vi.fn(async () => captured
          ? [{ service: 'kilo', reference: 'vault://bg-kilo', field_names: ['api_key'], auth_strategy: 'api_key' }]
          : []),
        grant: vi.fn(async () => ({ base_url: 'https://api.kilo.ai', token: 'bg-fresh-kilo-token' }))
      },
      runs: {
        start: vi.fn(async () => {
          captured = true;
          return { run: { id: 'kilo', state: 'completed' }, decision: 'silent' as const };
        }),
        get: vi.fn(async () => ({ state: 'completed' }))
      }
    };

    const leaseSnapshots: Array<{ owned: string[]; pending: string[]; verifying: string[]; background?: true }> = [];
    const lines: string[] = [];
    const recovery = new SourceRecovery({
      directory: dir,
      candidates: async () => [],
      open: async () => 0,
      registry: () => legacyKiloRegistry,
      notify: line => lines.push(line),
      createSquire: () => squire,
      verifyAttempt: async ({ id, reused }) => {
        expect(id).toBe('kilo');
        expect(reused).toBe(false);
        const state = await readSetupSession(dir);
        if (state) {
          leaseSnapshots.push({
            owned: [...state.owned],
            pending: [...state.pending],
            verifying: [...state.verifying],
            ...(state.background ? { background: true } : {})
          });
        }
        return { ok: true };
      }
    });
    recovery.queueResignup('kilo');
    await vi.waitFor(() => expect(lines).toContain('grunt routes: kilo opened'));
    expect(lines).not.toContain('grunt routes: kilo existing access reused');
    expect(leaseSnapshots).toEqual([{
      owned: ['kilo'],
      pending: ['kilo'],
      verifying: ['kilo'],
      background: true
    }]);
    await vi.waitFor(async () => expect(await readSetupSession(dir)).toBeUndefined());
    await recovery.close();
  });

  it('sanitizes raw secrets and bearer tokens out of failure reasons', async () => {
    const dir = await tempDir();
    await recordDataSharingConsent(dir, ['zro']);

    const result = await runSignupAttempt({
      id: 'zro',
      directory: dir,
      squire: {
        signupFailure: () => 'Provider stopped with Bearer gsk_superSecretTokenValue1234567890abcdef and sk-anotherSecretKeyValue9876543210'
      },
      acquire: async () => { throw new Error('raw upstream secret nvapi-topsecretkey1234567890abcdef'); }
    });

    expect(result.status).toBe('failed');
    expect(result.reason).toBeDefined();
    expect(result.reason).not.toContain('gsk_superSecretTokenValue');
    expect(result.reason).not.toContain('sk-anotherSecretKeyValue');
    expect(result.reason).not.toContain('nvapi-topsecretkey');
  });
});
