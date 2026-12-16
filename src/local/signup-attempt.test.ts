import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import type { OpenClientSessionOptions, SquireClientSession } from '@trusty-squire/mcp/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bundledRegistry, isDeclarativeAppAdapter, resolveRegistryMigrations } from '../registry.js';
import { createLocalApp } from './api.js';
import * as sandbox from './app-sandbox.js';
import { BEATAPI_MODEL, BEATAPI_ORIGIN, beatapiGrantPath, readBeatAPIGrant, writeBeatAPIGrant } from './beatapi.js';
import { recordDataSharingConsent } from './data-sharing.js';
import { clearDeadKeysIfUnchanged, hasDeadKey, isDeadGrant, isDeadReference, readDeadKeyHash, recordDeadKey } from './dead-key.js';
import { setupFallbacks } from './fallback-setup.js';
import { FreePi, FREEPI_BASE, FREEPI_MODEL } from './freepi.js';
import { KILO_FIXTURE_MODEL, legacyKiloRegistry } from './fixtures/kilo-registry.js';
import { Kilo, KILO_ORIGIN } from './kilo.js';
import { LiveKit, LIVEKIT_DEEPSEEK, livekitPaths, writeLiveKitFreeBuildReceipt } from './livekit.js';
import { Nous, NOUS_FREE_MODEL, nousHermesPaths, withNousAuthStoreLock } from './nous.js';
import { Nvidia, NVIDIA_DEEPSEEK } from './nvidia.js';
import { openCodeApp } from './opencode-app.js';
import { OPENCODE_RUNTIME_READY_FILE } from './opencode-runtime-plugin.js';
import { hashFileBuffer, removePrivateFile, restorePrivateFileIfCurrent, serializePrivateFile, withLockedPrivateFiles, writePrivateFileAtomic } from './private-file.js';
import { registerProviderCredentialDescriptor } from './provider-grant.js';
import { RefusalSource } from './provider-refusal.js';
import { SourceRecovery } from './recovery.js';
import { beginSetupSession, readSetupSession } from './setup-session.js';
import type { SetupSession } from './setup-session.js';
import { BrowserSquire } from './setup.js';
import type { SetupSquire } from './setup-squire.js';
import { readEffectiveCredentialVersion, runSignupAttempt } from './signup-attempt.js';
import type { SignupAttemptContext, SignupAttemptResult } from './signup-attempt.js';
import { SourceError, Sources } from './source.js';
import type { Source } from './source-contract.js';
import { credentialFingerprint, readVaultGrant, withVaultLock, writeVaultEntry } from './vault.js';
import { checkFallbackServices, wizard } from './wizard.js';

const directories: string[] = [];
const sessions: SetupSession[] = [];
const originalOpenCodeConfig = process.env.OPENCODE_CONFIG;

async function tempDir(prefix = 'grunt-signup-attempt-'): Promise<string> {
  const dir = await mkdtemp(join(resolve(tmpdir()), prefix));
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

  const nativeLoginFiles = [
    ['perch', ['perch', 'auth', 'cli-auth-session.json']],
    ['mistral-vibe', ['mistral-vibe', '.env']]
  ] as const;
  // What another process (or a native CLI writing the live file directly) does.
  const writeDirectly = async (file: string, content: string) => {
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(file, content, { mode: 0o600 });
  };
  const attemptWrites = {
    'private-file': (_tracker: SignupAttemptContext['tracker'], file: string, content: string) => writePrivateFileAtomic(file, content),
    staged: async (tracker: SignupAttemptContext['tracker'], file: string, content: string) => {
      const staged = await tracker.stageCredentialFile(file);
      await writeFile(staged.path, content, { mode: 0o600 });
      expect(await staged.publish()).toBe(true);
    }
  };
  describe.each(Object.keys(attemptWrites) as (keyof typeof attemptWrites)[])('through the %s write path', writePath => {
    const write = attemptWrites[writePath];
    it.each(nativeLoginFiles)('rolls back a new %s login file after a failed attempt', async (id, parts) => {
      const dir = await tempDir();
      await recordDataSharingConsent(dir, [id]);
      const file = join(dir, ...parts);
      const result = await runSignupAttempt({
        id,
        directory: dir,
        acquire: async ({ tracker }) => { await write(tracker, file, 'attempt-login'); },
        verify: async () => ({ ok: false, reason: 'key test failed' })
      });
      expect(result.status).toBe('failed');
      await expect(access(file)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it.each(nativeLoginFiles)('restores the prior %s login file after a failed attempt', async (id, parts) => {
      const dir = await tempDir();
      await recordDataSharingConsent(dir, [id]);
      const file = join(dir, ...parts);
      await writeDirectly(file, 'prior-login');
      const result = await runSignupAttempt({
        id,
        directory: dir,
        acquire: async ({ tracker }) => { await write(tracker, file, 'attempt-login'); },
        verify: async () => ({ ok: false, reason: 'key test failed' })
      });
      expect(result.status).toBe('failed');
      expect(await readFile(file, 'utf8')).toBe('prior-login');
    });

    it.each(nativeLoginFiles)('keeps a newer %s login written independently before acquisition returns', async (id, parts) => {
      const dir = await tempDir();
      await recordDataSharingConsent(dir, [id]);
      const file = join(dir, ...parts);
      await writeDirectly(file, 'prior-login');
      const result = await runSignupAttempt({
        id,
        directory: dir,
        acquire: async ({ tracker }) => {
          await write(tracker, file, 'attempt-login');
          await writeDirectly(file, 'newer-login');
        },
        verify: async () => ({ ok: false, reason: 'key test failed' })
      });
      expect(result.status).toBe('failed');
      expect(await readFile(file, 'utf8')).toBe('newer-login');
    });

    it.each(nativeLoginFiles)('keeps a %s login file that changed again during verification', async (id, parts) => {
      const dir = await tempDir();
      await recordDataSharingConsent(dir, [id]);
      const file = join(dir, ...parts);
      await writeDirectly(file, 'prior-login');
      const result = await runSignupAttempt({
        id,
        directory: dir,
        acquire: async ({ tracker }) => { await write(tracker, file, 'attempt-login'); },
        verify: async () => {
          await writeDirectly(file, 'newer-login');
          return { ok: false, reason: 'key test failed' };
        }
      });
      expect(result.status).toBe('failed');
      expect(await readFile(file, 'utf8')).toBe('newer-login');
    });

    it.each(nativeLoginFiles)('rolls a %s login back only to an independent write made between two attempt writes', async (id, parts) => {
      const dir = await tempDir();
      await recordDataSharingConsent(dir, [id]);
      const file = join(dir, ...parts);
      await writeDirectly(file, 'prior-login');
      const result = await runSignupAttempt({
        id,
        directory: dir,
        acquire: async ({ tracker }) => {
          await write(tracker, file, 'attempt-login-1');
          await writeDirectly(file, 'newer-login');
          await write(tracker, file, 'attempt-login-2');
        },
        verify: async () => ({ ok: false, reason: 'key test failed' })
      });
      expect(result.status).toBe('failed');
      expect(await readFile(file, 'utf8')).toBe('newer-login');
    });

    it('rolls back a top-level non-JSON file declared by a registered provider descriptor', async () => {
      const dir = await tempDir();
      const id = `declared-${writePath}`;
      await recordDataSharingConsent(dir, [id]);
      registerProviderCredentialDescriptor(id, { files: directory => [join(directory, `${id}.env`)] });
      const file = join(dir, `${id}.env`);
      const result = await runSignupAttempt({
        id,
        directory: dir,
        skipPreflight: true,
        acquire: async ({ tracker }) => { await write(tracker, file, 'TOKEN=attempt'); },
        verify: async () => ({ ok: false, reason: 'key test failed' })
      });
      expect(result.status).toBe('failed');
      await expect(access(file)).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });

  it.each(nativeLoginFiles)('never rolls back a %s login file the attempt did not write through a tracked path', async (id, parts) => {
    const dir = await tempDir();
    await recordDataSharingConsent(dir, [id]);
    const file = join(dir, ...parts);
    await writeDirectly(file, 'prior-login');
    const result = await runSignupAttempt({
      id,
      directory: dir,
      acquire: async () => { await writeDirectly(file, 'unowned-login'); },
      verify: async () => ({ ok: false, reason: 'key test failed' })
    });
    expect(result.status).toBe('failed');
    expect(await readFile(file, 'utf8')).toBe('unowned-login');
  });

  it.each(nativeLoginFiles)('does not publish a staged %s login over a live file that changed after staging', async (id, parts) => {
    const dir = await tempDir();
    await recordDataSharingConsent(dir, [id]);
    const file = join(dir, ...parts);
    await writeDirectly(file, 'prior-login');
    let stagingPath = '';
    const result = await runSignupAttempt({
      id,
      directory: dir,
      acquire: async ({ tracker }) => {
        const staged = await tracker.stageCredentialFile(file);
        stagingPath = staged.path;
        await writeFile(staged.path, 'attempt-login', { mode: 0o600 });
        await writeDirectly(file, 'newer-login');
        expect(await staged.publish()).toBe(false);
      },
      verify: async () => ({ ok: false, reason: 'key test failed' })
    });
    expect(result.status).toBe('failed');
    expect(await readFile(file, 'utf8')).toBe('newer-login');
    await expect(access(dirname(stagingPath))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps a published staged credential after a verified attempt and removes the staging directory', async () => {
    const dir = await tempDir();
    await recordDataSharingConsent(dir, ['perch']);
    const file = join(dir, 'perch', 'auth', 'cli-auth-session.json');
    let stagingPath = '';
    const result = await runSignupAttempt({
      id: 'perch',
      directory: dir,
      acquire: async ({ tracker }) => {
        const staged = await tracker.stageCredentialFile(file);
        stagingPath = staged.path;
        await writeFile(staged.path, 'attempt-login', { mode: 0o600 });
        expect(await staged.publish()).toBe(true);
      },
      verify: async () => ({ ok: true, credentialVersion: await readEffectiveCredentialVersion('perch', dir) })
    });
    expect(result.status).toBe('opened');
    expect(await readFile(file, 'utf8')).toBe('attempt-login');
    await expect(access(dirname(stagingPath))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses to publish a staged path that is a symlink to another file', async () => {
    const dir = await tempDir();
    await recordDataSharingConsent(dir, ['perch']);
    const file = join(dir, 'perch', 'auth', 'cli-auth-session.json');
    await writeDirectly(file, 'prior-login');
    const fixture = join(dir, 'outside-fixture.json');
    await writeFile(fixture, 'outside-secret', { mode: 0o600 });
    let publishError: unknown;
    const result = await runSignupAttempt({
      id: 'perch',
      directory: dir,
      acquire: async ({ tracker }) => {
        const staged = await tracker.stageCredentialFile(file);
        await symlink(fixture, staged.path);
        publishError = await staged.publish().then(() => undefined, error => error as unknown);
        throw publishError ?? new Error('published through a symlink');
      },
      verify: async () => ({ ok: true })
    });
    expect(result.status).toBe('failed');
    expect(String(publishError)).toContain('Unsafe staged credential file');
    expect(await readFile(file, 'utf8')).toBe('prior-login');
  });

  it('does not resurrect a receipt revoked without attempt tracking when the attempt rolls back', async () => {
    const dir = await tempDir();
    await recordDataSharingConsent(dir, ['mistral-vibe']);
    const receipt = join(dir, 'mistral-vibe', 'free-plan.json');
    await writeDirectly(receipt, 'stale-receipt');
    const result = await runSignupAttempt({
      id: 'mistral-vibe',
      directory: dir,
      acquire: async () => { await removePrivateFile(receipt, { trackAttempt: false }); },
      verify: async () => ({ ok: false, reason: 'key test failed' })
    });
    expect(result.status).toBe('failed');
    await expect(access(receipt)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses to stage over a live credential path that is not a regular file, without blocking on it', async () => {
    const dir = await tempDir();
    await recordDataSharingConsent(dir, ['mistral-vibe']);
    const file = join(dir, 'mistral-vibe', '.env');
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    execFileSync('mkfifo', ['-m', '600', file]);
    let stageError: unknown;
    const result = await runSignupAttempt({
      id: 'mistral-vibe',
      directory: dir,
      acquire: async ({ tracker }) => {
        stageError = await tracker.stageCredentialFile(file, { seed: true }).then(() => undefined, error => error as unknown);
        throw stageError ?? new Error('staged a FIFO');
      }
    });
    expect(result.status).toBe('failed');
    expect(String(stageError)).toContain('Unsafe live credential file');
  }, 10000);

  it('refuses to stage a file the active provider does not declare', async () => {
    const dir = await tempDir();
    await recordDataSharingConsent(dir, ['perch']);
    const result = await runSignupAttempt({
      id: 'perch',
      directory: dir,
      acquire: async ({ tracker }) => { await tracker.stageCredentialFile(join(dir, 'mistral-vibe', '.env')); }
    });
    expect(result.status).toBe('failed');
  });

  it('rejects a gemini free-account receipt that changes during verification', async () => {
    const dir = await tempDir();
    await recordDataSharingConsent(dir, ['gemini']);
    const result = await runSignupAttempt({
      id: 'gemini',
      directory: dir,
      acquire: async () => {},
      verify: async () => {
        await writeFile(join(dir, 'gemini-free.json'), '{"credential_sha256":"changed"}', { mode: 0o600 });
        return { ok: true };
      }
    });
    expect(result).toMatchObject({ status: 'failed', reason: 'credential changed during verification' });
  });

  it('rolls a vault entry back only to an independent write made between two attempt writes', async () => {
    const dir = await tempDir();
    await recordDataSharingConsent(dir, ['kilo']);
    await writeVaultEntry('kilo', { api_key: 'prior-kilo-key', origin: 'https://api.kilo.ai', source: 'local' }, dir);
    // Created outside the attempt's async context, like a concurrent setup.
    let startIndependent!: () => void;
    const independent = new Promise<void>(resolve => { startIndependent = resolve; })
      .then(() => writeVaultEntry('kilo', { api_key: 'newer-kilo-key', origin: 'https://api.kilo.ai', source: 'import' }, dir));
    const result = await runSignupAttempt({
      id: 'kilo',
      directory: dir,
      acquire: async () => {
        await writeVaultEntry('kilo', { api_key: 'attempt-kilo-key-1', origin: 'https://api.kilo.ai', source: 'squire' }, dir);
        startIndependent();
        await independent;
        await writeVaultEntry('kilo', { api_key: 'attempt-kilo-key-2', origin: 'https://api.kilo.ai', source: 'squire' }, dir);
      },
      verify: async () => ({ ok: false, reason: 'key test failed' })
    });
    expect(result.status).toBe('failed');
    await expect(readVaultGrant('kilo', dir)).resolves.toMatchObject({ token: 'newer-kilo-key', source: 'import' });
  });

  it('restores prior vault entry on rollback only while the attempt write is still current', async () => {
    const dir = await tempDir();
    await recordDataSharingConsent(dir, ['kilo']);
    await writeVaultEntry('kilo', { api_key: 'prior-kilo-key', origin: 'https://api.kilo.ai', source: 'local' }, dir);

    // Case 1: attempt's write is still current -> restores prior key.
    const restored = await runSignupAttempt({
      id: 'kilo',
      directory: dir,
      acquire: async () => {
        await writeVaultEntry('kilo', { api_key: 'attempt-kilo-key', origin: 'https://api.kilo.ai', source: 'squire' }, dir);
      },
      verify: async () => ({ ok: false, reason: 'key test failed' })
    });
    expect(restored.status).toBe('failed');
    await expect(readVaultGrant('kilo', dir)).resolves.toMatchObject({ token: 'prior-kilo-key', source: 'local' });

    // Case 2: another writer updates the vault before rollback -> newer write is NOT clobbered.
    const preserved = await runSignupAttempt({
      id: 'kilo',
      directory: dir,
      acquire: async () => {
        await writeVaultEntry('kilo', { api_key: 'attempt-2-key', origin: 'https://api.kilo.ai', source: 'squire' }, dir);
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
      if (input.url.includes('AccountChooser')) {
        return {
          currentPage: async () => ({ ok: true, result: { contextId: 'c', pageId: 'p', docGen: 1, url: input.url, origin: 'https://accounts.google.com' } }),
          pages: async () => ({ ok: true, result: [] }),
          observe: async () => ({ ok: true, result: { elements: [] } }),
          close: async () => {}
        } as unknown as SquireClientSession;
      }
      throw new Error('reached provider page');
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
        checkFallbackServices: async (unavailable, _port, _notify, ids, wait) => {
          if (ids[0] === 'kilo' && ++kiloChecks === 1) {
            unavailable.push('kilo');
          } else if (ids[0] === 'kilo') {
            const version = await readEffectiveCredentialVersion('kilo', dir);
            if (version) wait?.onVerifiedCredential?.('kilo', version);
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

    const setupSpy = vi.fn<typeof setupFallbacks>();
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
        const credentialVersion = await readEffectiveCredentialVersion(id, dir);
        return { ok: true, ...(credentialVersion ? { credentialVersion } : {}) };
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

  it('rolls back Free-Pi nested credentials.json on failed verification and leaves independently written opencode-free.json intact', async () => {
    const dir = await tempDir();
    await recordDataSharingConsent(dir, ['freepi', 'opencode']);

    // 1. Free-Pi writes nested freepi/credentials.json via writePrivateFileAtomic during acquire.
    const freePiResult = await runSignupAttempt({
      id: 'freepi',
      directory: dir,
      acquire: async () => {
        await writePrivateFileAtomic(
          join(dir, 'freepi', 'credentials.json'),
          JSON.stringify({ token: 'synthetic-freepi-token', issuer: FREEPI_BASE })
        );
      },
      verify: async () => ({ ok: false, reason: 'key test failed' })
    });
    expect(freePiResult).toEqual({
      id: 'freepi',
      status: 'failed',
      reused: false,
      reason: 'key test failed',
      stage: 'verify'
    });
    await expect(access(join(dir, 'freepi', 'credentials.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(new FreePi({ directory: dir, fetcher: vi.fn() as unknown as typeof fetch }).available()).resolves.toBe(false);

    // 2. Independent process writes opencode-free.json during verification when the attempt did NOT write it.
    const independentPath = join(dir, 'opencode-free.json');
    const independentConfig = JSON.stringify({ provider: { opencode: { options: { apiKey: 'independent-writer-key' } } } });
    const ocResult = await runSignupAttempt({
      id: 'opencode',
      directory: dir,
      acquire: async () => {},
      verify: async () => {
        await writeFile(independentPath, independentConfig, { mode: 0o600 });
        return { ok: false, reason: 'key test failed' };
      }
    });
    expect(ocResult.status).toBe('failed');
    expect(await readFile(independentPath, 'utf8')).toBe(independentConfig);
  });

  it('keeps rejected Kilo key dead-key marker intact through rollback and clears it only after verified commit', async () => {
    const dir = await tempDir();
    await recordDataSharingConsent(dir, ['kilo']);
    const oldGrant = { base_url: 'https://api.kilo.ai', token: 'old-rejected-kilo-key' };
    await writeVaultEntry('kilo', { api_key: oldGrant.token, origin: oldGrant.base_url, source: 'local' }, dir);
    await recordDeadKey(dir, 'kilo', { grant: oldGrant, httpStatus: 401, reason: 'revoked' });

    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (String(url) === 'https://api.kilo.ai/api/profile') return Response.json({ ok: true });
      return realFetch(url, init);
    });

    const makeSquire = (token: string): SetupSquire & { signup: ReturnType<typeof vi.fn> } => {
      let captured = false;
      return {
        signup: vi.fn(),
        credentials: {
          list: vi.fn(async () => captured
            ? [{ service: 'kilo', reference: `vault://${token}`, field_names: ['api_key'], auth_strategy: 'api_key' }]
            : []),
          grant: vi.fn(async () => ({ base_url: 'https://api.kilo.ai', token }))
        },
        runs: {
          start: vi.fn(async () => {
            captured = true;
            return { run: { id: 'kilo', state: 'completed' }, decision: 'silent' as const };
          }),
          get: vi.fn(async () => ({ state: 'completed' }))
        }
      };
    };

    // Attempt 1: daemon rejects the replacement -> restores old key AND preserves its dead-key marker.
    const failedOutcome = await setupFallbacks({
      directory: dir,
      adapters: ['kilo'],
      kiloAccount: true,
      squire: makeSquire('new-bad-kilo-key'),
      registry: () => legacyKiloRegistry,
      connect: async () => {},
      run: async () => {},
      notify: () => {},
      verifyAttempt: async () => ({ ok: false, reason: 'key test failed' })
    });
    expect(failedOutcome).toEqual({ unavailable: ['kilo'] });
    await expect(readVaultGrant('kilo', dir)).resolves.toMatchObject({ token: oldGrant.token, source: 'local' });
    expect(await hasDeadKey(dir, 'kilo')).toBe(true);
    expect(await isDeadGrant(dir, 'kilo', oldGrant)).toBe(true);

    // Attempt 2: daemon verifies the replacement -> commits new key AND clears dead-key marker.
    const passedOutcome = await setupFallbacks({
      directory: dir,
      adapters: ['kilo'],
      kiloAccount: true,
      squire: makeSquire('new-good-kilo-key'),
      registry: () => legacyKiloRegistry,
      connect: async () => {},
      run: async () => {},
      notify: () => {},
      verifyAttempt: async () => ({
        ok: true,
        credentialVersion: await readEffectiveCredentialVersion('kilo', dir)
      })
    });
    expect(passedOutcome).toEqual({ unavailable: [] });
    await expect(readVaultGrant('kilo', dir)).resolves.toMatchObject({ token: 'new-good-kilo-key', source: 'squire' });
    expect(await hasDeadKey(dir, 'kilo')).toBe(false);
  });

  it('cancels the AccountChooser request with the attempt and frees the browser slot for the next signup', async () => {
    const dir = await tempDir();
    await recordDataSharingConsent(dir, ['opencode', 'zro']);

    let chooserEntered!: () => void;
    const entered = new Promise<void>(resolve => { chooserEntered = resolve; });
    let chooserAborted = false;
    let openCalls = 0;

    const openSession = vi.fn(async (input: OpenClientSessionOptions) => {
      openCalls++;
      if (input.url.includes('AccountChooser')) {
        if (openCalls === 1) {
          chooserEntered();
          await new Promise<void>((_resolve, reject) => {
            input.signal?.addEventListener('abort', () => {
              chooserAborted = true;
              reject(input.signal?.reason ?? new Error('aborted'));
            }, { once: true });
          });
        }
        return {
          currentPage: async () => ({ ok: true, result: { contextId: 'c', pageId: 'p', docGen: 1, url: input.url, origin: 'https://accounts.google.com' } }),
          pages: async () => ({ ok: true, result: [] }),
          observe: async () => ({ ok: true, result: { elements: [] } }),
          close: async () => {}
        } as unknown as SquireClientSession;
      }
      return {
        currentPage: async () => ({ ok: true, result: { contextId: 'c', pageId: 'p', docGen: 1, url: input.url, origin: new URL(input.url).origin } }),
        pages: async () => ({ ok: true, result: [] }),
        observe: async () => ({ ok: true, result: { elements: [], notices: [{ text: 'account suspended' }] } }),
        close: async () => {}
      } as unknown as SquireClientSession;
    });

    const squire = new BrowserSquire({
      directory: dir,
      signupRuntime: { connect: async () => ({ state: 'existing', openSession }) }
    });
    try {
      const controller = new AbortController();
      const pendingOpenCode = setupFallbacks({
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
      controller.abort(new Error('cancel-chooser'));
      await expect(pendingOpenCode).rejects.toThrow('cancel-chooser');
      expect(chooserAborted).toBe(true);

      // The next signup must be able to take a browser slot promptly without being blocked by the cancelled chooser.
      await expect(squire.signup('zro', 'https://zro.moonmath.ai/overview', 'Check account')).rejects.toThrow(/refused this account/);
      expect(openCalls).toBeGreaterThanOrEqual(3);
    } finally {
      await squire.close();
    }
  });

  it('preserves Squire sign-in verification stops as owner_action and keeps owner_action providers parked across reserve ticks', async () => {
    const dir = await tempDir();
    await recordDataSharingConsent(dir, ['kilo']);

    // 1. Squire browser sign-in verification stop (Google sign-in needs human verification) surfaces as owner_action.
    const signInSquire = new BrowserSquire({
      directory: dir,
      background: true,
      signupRuntime: {
        connect: async () => { throw new Error('Google sign-in needs human verification'); }
      }
    });
    const signInResults: SignupAttemptResult[] = [];
    try {
      const outcome = await setupFallbacks({
        directory: dir,
        adapters: ['kilo'],
        kiloAccount: true,
        squire: signInSquire,
        registry: () => legacyKiloRegistry,
        connect: async () => { await signInSquire.connect(); },
        run: async () => {},
        notify: () => {},
        onAttemptResult: r => { signInResults.push(r); }
      });
      expect(outcome).toEqual({ unavailable: ['kilo'] });
      expect(signInResults).toEqual([{
        id: 'kilo',
        status: 'owner_action',
        reused: false,
        reason: 'Squire sign-in required',
        stage: 'acquire'
      }]);
    } finally {
      await signInSquire.close();
    }

    // 2. Explicit needs_approval stop parks the provider across subsequent reserve and sync ticks until owner acts.
    const runsStart = vi.fn(async () => ({
      run: { id: 'kilo', state: 'awaiting_approval' },
      decision: 'needs_approval' as const,
      reason: 'requires passkey approval'
    }));
    const settled = vi.fn();
    const recovery = new SourceRecovery({
      directory: dir,
      candidates: async () => ['kilo'],
      open: async () => 0,
      registry: () => legacyKiloRegistry,
      notify: () => {},
      settled,
      createSquire: () => ({
        signup: vi.fn(),
        connect: async () => {},
        close: async () => {},
        credentials: { list: vi.fn(async () => []), grant: vi.fn() },
        runs: { start: runsStart, get: vi.fn() }
      })
    });
    try {
      // Trigger via queueResignup (account Kilo path).
      recovery.queueResignup('kilo');
      await vi.waitFor(() => expect(settled).toHaveBeenCalledWith('kilo', 'approval required'));
      await vi.waitFor(async () => expect(await readSetupSession(dir)).toBeUndefined());
      expect(runsStart).toHaveBeenCalledTimes(1);
      expect(recovery.ownerActionPending()).toEqual(['kilo']);

      // Subsequent reserve and sync ticks must NOT retry without owner input.
      recovery.trigger();
      await new Promise(resolve => setTimeout(resolve, 60));
      recovery.synced();
      await new Promise(resolve => setTimeout(resolve, 60));
      expect(runsStart).toHaveBeenCalledTimes(1);

      // Once the owner acts (clearOwnerAction), recovery may try again.
      recovery.clearOwnerAction('kilo');
      expect(recovery.ownerActionPending()).toEqual([]);
      recovery.trigger();
      await vi.waitFor(() => expect(runsStart).toHaveBeenCalledTimes(2));
    } finally {
      await recovery.close();
    }
  });

  it('rejects a bad Kilo account key during setup verification without silently falling back to the anonymous endpoint', async () => {
    const dir = await tempDir();
    await recordDataSharingConsent(dir, ['kilo']);
    await writeVaultEntry('kilo', { api_key: 'bad-account-key', origin: 'https://api.kilo.ai', source: 'squire' }, dir);

    let anonymousCalled = false;
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url) === `${KILO_ORIGIN}/models`) {
        return Response.json({
          data: [{
            id: KILO_FIXTURE_MODEL,
            isFree: true,
            context_length: 131072,
            pricing: { prompt: '0', completion: '0' },
            supported_parameters: ['tools', 'max_tokens']
          }]
        });
      }
      if (String(url) === 'https://api.kilo.ai/api/gateway/chat/completions') {
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer bad-account-key');
        return new Response(JSON.stringify({ error: 'Invalid token' }), { status: 401 });
      }
      if (String(url) === `${KILO_ORIGIN}/chat/completions`) {
        anonymousCalled = true;
        return Response.json({
          model: KILO_FIXTURE_MODEL,
          choices: [{ message: { role: 'assistant', content: 'anonymous reply' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 4, completion_tokens: 2, cost: 0, cost_details: { upstream_inference_cost: 0, upstream_inference_prompt_cost: 0, upstream_inference_completions_cost: 0 } }
        });
      }
      throw new Error(`Unexpected URL: ${String(url)}`);
    });

    const kilo = new Kilo({ registry: () => legacyKiloRegistry, directory: dir, fetcher, anonymous: () => false });
    const sources = new Sources([kilo], { registry: () => legacyKiloRegistry });
    sources.pending.add('kilo');
    sources.verifying.add('kilo');
    try {
      await expect(sources.complete({
        model: 'kilo',
        cwd: dir,
        messages: [{ role: 'user', content: 'Reply with one word: ready' }],
        tools: [],
        stream: false,
        maxTokens: 16
      }, AbortSignal.timeout(5000))).rejects.toMatchObject({ code: 'logged_out' });
      expect(anonymousCalled).toBe(false);
    } finally {
      await sources.close();
    }
  });

  it('marks an existing OpenCode Squire grant as reused even when setup installs the opencode CLI', async () => {
    const dir = await tempDir();
    await recordDataSharingConsent(dir, ['opencode']);
    const run = vi.fn(async (_binary: string, args: string[], _interactive?: boolean, _signal?: AbortSignal) => {
      if (args[0] === '--version') throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });
    const entry = { service: 'opencode', reference: 'vault://existing-oc', field_names: ['api_key'] };
    const squire = {
      signup: vi.fn(),
      credentials: {
        list: vi.fn(async () => [entry]),
        grant: vi.fn(async () => ({ base_url: 'https://grant.test/opencode', token: 'existing-oc-token' }))
      }
    };
    const verify = vi.fn()
      .mockRejectedValueOnce(new SourceError('logged_out', 'OpenCode returned HTTP 401'))
      .mockResolvedValue(undefined);
    const results: SignupAttemptResult[] = [];
    const outcome = await setupFallbacks({
      directory: dir,
      adapters: ['opencode'],
      squire,
      run,
      connect: async () => {},
      notify: () => {},
      verify,
      onAttemptResult: r => { results.push(r); }
    });
    expect(run).toHaveBeenCalledWith('opencode', ['--version'], false, expect.any(AbortSignal));
    expect(run).toHaveBeenCalledWith('npm', ['install', '--global', 'opencode-ai'], false, run.mock.calls[0]![3]);
    expect(outcome).toEqual({ unavailable: [] });
    expect(squire.signup).not.toHaveBeenCalled();
    expect(results).toEqual([{
      id: 'opencode',
      status: 'reused',
      reused: true,
      stage: 'commit'
    }]);
  });

  it('rolls back a newly captured BeatAPI grant file when verification rejects it', async () => {
    const dir = await tempDir();
    await recordDataSharingConsent(dir, ['beatapi']);
    const session = await beginSetupSession(dir, ['beatapi']);
    sessions.push(session);

    const result = await runSignupAttempt({
      id: 'beatapi',
      directory: dir,
      session,
      skipPreflight: true,
      acquire: async () => {
        await writeBeatAPIGrant({
          version: 1,
          base_url: 'https://trusty-squire-api.fly.dev/v1/egress/g_abcdefghijklmnop',
          token: 'beatapi-newly-captured-token',
          upstream_origin: BEATAPI_ORIGIN,
          model: BEATAPI_MODEL,
          verified_at: new Date().toISOString(),
          free_account_verified: true,
          lifetime_paid: 0,
          payment_method_present: false,
          auto_recharge: false,
          credit_provenance: 'signup',
          baseline_balance: 2
        }, dir);
        return { status: 'acquired' };
      },
      verify: async () => {
        expect((await readBeatAPIGrant(dir)).token).toBe('beatapi-newly-captured-token');
        return { ok: false, reason: 'key test failed' };
      }
    });

    expect(result).toEqual({
      id: 'beatapi',
      status: 'failed',
      reused: false,
      reason: 'key test failed',
      stage: 'verify'
    });
    await expect(readBeatAPIGrant(dir)).rejects.toThrow();
    expect((await readSetupSession(dir))?.pending.has('beatapi')).toBe(true);
  });

  it('preserves a Kilo vault key written independently while Squire grant lookup is pending', async () => {
    const dir = await tempDir();
    await recordDataSharingConsent(dir, ['kilo']);
    const session = await beginSetupSession(dir, ['kilo']);
    sessions.push(session);

    let releaseGrant!: () => void;
    const grantStarted = new Promise<void>(resolve => {
      releaseGrant = resolve;
    });
    let resumeGrant!: () => void;
    const grantGate = new Promise<void>(resolve => {
      resumeGrant = resolve;
    });

    const squire: SetupSquire = {
      credentials: {
        list: vi.fn(async () => [{ service: 'kilo', reference: 'vault://remote-kilo', field_names: ['api_key'] }]),
        grant: vi.fn(async () => {
          releaseGrant();
          await grantGate;
          return { base_url: 'https://trusty-squire-api.fly.dev/v1/egress/g_kilo_remote', token: 'remote-egress-token' };
        })
      },
      runs: { start: vi.fn(), get: vi.fn() }
    };

    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      data: [{ id: KILO_FIXTURE_MODEL, isFree: true }]
    })));
    const results: SignupAttemptResult[] = [];
    const pending = setupFallbacks({
      directory: dir,
      adapters: ['kilo'],
      kiloAccount: true,
      session,
      squire,
      registry: () => legacyKiloRegistry,
      connect: async () => {},
      run: async () => {},
      notify: () => {},
      verifyAttempt: async () => ({ ok: false, reason: 'key test failed' }),
      onAttemptResult: r => { results.push(r); }
    });

    await grantStarted;
    // Independent writer saves a fresh Kilo key into the vault while grant lookup is in flight.
    await writeVaultEntry('kilo', { api_key: 'independent-kilo-key', origin: 'https://api.kilo.ai', source: 'local' }, dir);
    resumeGrant();

    const outcome = await pending;
    expect(outcome).toEqual({ unavailable: ['kilo'] });
    expect(results).toEqual([{
      id: 'kilo',
      status: 'failed',
      reused: false,
      reason: 'key test failed',
      stage: 'verify'
    }]);
    // Rollback must remove the attempt's own kilo.json grant file while preserving the independently written vault key.
    await expect(access(join(dir, 'kilo.json'))).rejects.toThrow();
    const vaulted = await readVaultGrant('kilo', dir);
    expect(vaulted?.token).toBe('independent-kilo-key');
  });

  it('keeps Kilo dead-key marker intact when daemon setup probe returns an empty completion and clears it only after commit', async () => {
    const dir = await tempDir();
    await recordDataSharingConsent(dir, ['kilo']);
    const oldGrant = { base_url: 'https://api.kilo.ai', token: 'old-rejected-kilo-key' };
    await writeVaultEntry('kilo', { api_key: oldGrant.token, origin: oldGrant.base_url, source: 'squire' }, dir);
    await recordDeadKey(dir, 'kilo', { grant: oldGrant, httpStatus: 401 });
    expect(await hasDeadKey(dir, 'kilo')).toBe(true);

    let replyText = '';
    let innerCalls = 0;
    const inner: Source = {
      id: 'kilo',
      available: async () => true,
      complete: async () => {
        innerCalls++;
        return { text: replyText, source: 'kilo' };
      }
    };
    const wrapped = new RefusalSource(inner, dir);
    const sources = new Sources([wrapped], { registry: () => legacyKiloRegistry });
    const daemon = await startLoopbackDaemon(sources);
    const session = await beginSetupSession(dir, ['kilo']);
    sessions.push(session);

    try {
      // 1. Daemon setup probe returns an empty completion from RefusalSource -> Sources rejects it (503) -> verification fails -> rollback restores old key AND dead-key marker stays.
      const failed = await runSignupAttempt({
        id: 'kilo',
        directory: dir,
        session,
        skipPreflight: true,
        acquire: async () => {
          await writeVaultEntry('kilo', { api_key: 'empty-reply-replacement', origin: 'https://api.kilo.ai', source: 'squire' }, dir);
          return { status: 'acquired' };
        },
        verify: async ({ signal }) => {
          sources.pending.add('kilo');
          sources.verifying.add('kilo');
          try {
            const response = await fetch(`http://127.0.0.1:${daemon.port}/v1/chat/completions`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ model: 'kilo', cwd: dir, messages: [{ role: 'user', content: 'ready' }] }),
              signal
            });
            if (!response.ok) return { ok: false, reason: 'empty completion' };
            const body = await response.json() as { choices?: Array<{ message?: { content?: string } }> };
            const text = body.choices?.[0]?.message?.content?.trim() ?? '';
            const credentialVersion = await readEffectiveCredentialVersion('kilo', dir);
            return text ? { ok: true, ...(credentialVersion ? { credentialVersion } : {}) } : { ok: false, reason: 'empty completion' };
          } finally {
            sources.verifying.delete('kilo');
            sources.pending.delete('kilo');
          }
        }
      });

      expect(innerCalls).toBe(1);
      expect(failed).toEqual({
        id: 'kilo',
        status: 'failed',
        reused: false,
        reason: 'empty completion',
        stage: 'verify'
      });
      expect((await readVaultGrant('kilo', dir))?.token).toBe(oldGrant.token);
      expect(await hasDeadKey(dir, 'kilo')).toBe(true);
      expect(await isDeadGrant(dir, 'kilo', oldGrant)).toBe(true);

      // 2. Replacement key passes daemon verification and commits -> dead-key marker is cleared.
      replyText = 'ready';
      const succeeded = await runSignupAttempt({
        id: 'kilo',
        directory: dir,
        session,
        skipPreflight: true,
        acquire: async () => {
          await writeVaultEntry('kilo', { api_key: 'working-replacement-key', origin: 'https://api.kilo.ai', source: 'squire' }, dir);
          return { status: 'acquired' };
        },
        verify: async ({ signal }) => {
          sources.pending.add('kilo');
          sources.verifying.add('kilo');
          try {
            const response = await fetch(`http://127.0.0.1:${daemon.port}/v1/chat/completions`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ model: 'kilo', cwd: dir, messages: [{ role: 'user', content: 'ready' }] }),
              signal
            });
            expect(response.status).toBe(200);
            const body = await response.json() as { choices?: Array<{ message?: { content?: string } }> };
            const text = body.choices?.[0]?.message?.content?.trim() ?? '';
            const credentialVersion = await readEffectiveCredentialVersion('kilo', dir);
            return text ? { ok: true, ...(credentialVersion ? { credentialVersion } : {}) } : { ok: false, reason: 'empty completion' };
          } finally {
            sources.verifying.delete('kilo');
            sources.pending.delete('kilo');
          }
        }
      });

      expect(innerCalls).toBe(2);

      expect(succeeded).toEqual({
        id: 'kilo',
        status: 'opened',
        reused: false,
        stage: 'commit'
      });
      expect((await readVaultGrant('kilo', dir))?.token).toBe('working-replacement-key');
      expect(await hasDeadKey(dir, 'kilo')).toBe(false);
    } finally {
      await daemon.close();
      await sources.close();
    }
  });

  it('gives a signup started during cancelled AccountChooser teardown a fresh chooser', async () => {
    const dir = await tempDir();
    await recordDataSharingConsent(dir, ['opencode', 'zro']);

    let chooserStarts = 0;
    let providerOpens = 0;
    let firstChooserEntered!: () => void;
    const entered = new Promise<void>(resolve => { firstChooserEntered = resolve; });
    let finishFirstClose!: () => void;
    const firstCloseGate = new Promise<void>(resolve => { finishFirstClose = resolve; });
    let firstCloseStarted!: () => void;
    const closeStarted = new Promise<void>(resolve => { firstCloseStarted = resolve; });

    const openSession = vi.fn(async (input: OpenClientSessionOptions) => {
      if (input.url.includes('AccountChooser')) {
        chooserStarts++;
        if (chooserStarts === 1) {
          return {
            currentPage: async (opts?: { signal?: AbortSignal }) => {
              firstChooserEntered();
              return await new Promise<never>((_resolve, reject) => {
                if (opts?.signal?.aborted) {
                  reject(opts.signal.reason ?? new Error('aborted'));
                  return;
                }
                opts?.signal?.addEventListener('abort', () => {
                  reject(opts.signal?.reason ?? new Error('aborted'));
                }, { once: true });
              });
            },
            pages: async () => ({ ok: true, result: [] }),
            observe: async () => ({ ok: true, result: { elements: [] } }),
            close: async () => {
              firstCloseStarted();
              await firstCloseGate;
            }
          } as unknown as SquireClientSession;
        }
        return {
          currentPage: async () => ({ ok: true, result: { contextId: 'c2', pageId: 'p2', docGen: 1, url: input.url, origin: 'https://accounts.google.com' } }),
          pages: async () => ({ ok: true, result: [] }),
          observe: async () => ({ ok: true, result: { elements: [] } }),
          close: async () => {}
        } as unknown as SquireClientSession;
      }
      providerOpens++;
      return {
        currentPage: async () => ({ ok: true, result: { contextId: 'p', pageId: 'p', docGen: 1, url: input.url, origin: new URL(input.url).origin } }),
        pages: async () => ({ ok: true, result: [] }),
        observe: async () => ({ ok: true, result: { elements: [], notices: [{ text: 'account suspended' }] } }),
        close: async () => {}
      } as unknown as SquireClientSession;
    });

    const squire = new BrowserSquire({
      directory: dir,
      signupRuntime: { connect: async () => ({ state: 'existing', openSession }) }
    });
    try {
      const controller = new AbortController();
      const pendingOpenCode = setupFallbacks({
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
      controller.abort(new Error('cancel-during-teardown'));
      await closeStarted;
      await expect(pendingOpenCode).rejects.toThrow('cancel-during-teardown');

      // Start the next signup WHILE the cancelled chooser's browser.close() is still pending.
      await expect(squire.signup('zro', 'https://zro.moonmath.ai/overview', 'Check account')).rejects.toThrow(/refused this account/);
      expect(chooserStarts).toBe(2);
      expect(providerOpens).toBe(1);
    } finally {
      finishFirstClose();
      await squire.close();
    }
  });

  it('serializes BeatAPI receipt writes and rollback compare-and-restore across processes', async () => {
    const dir = await tempDir();
    const originalGrant = {
      version: 1 as const,
      base_url: 'https://trusty-squire-api.fly.dev/v1/egress/g_abcdefghijklmnop',
      token: 'attempt-beatapi-token',
      upstream_origin: BEATAPI_ORIGIN,
      model: BEATAPI_MODEL,
      verified_at: new Date().toISOString(),
      free_account_verified: true as const,
      lifetime_paid: 0 as const,
      payment_method_present: false as const,
      auto_recharge: false as const,
      credit_provenance: 'signup' as const,
      baseline_balance: 2
    };
    await writeBeatAPIGrant(originalGrant, dir);
    const grantFile = beatapiGrantPath(dir);
    const originalHash = hashFileBuffer(await readFile(grantFile));

    const beatapiModule = new URL('./beatapi.ts', import.meta.url).href;
    const privateFileModule = new URL('./private-file.ts', import.meta.url).href;
    // Child process writes a newer BeatAPI grant using the exact same cross-process lock
    // while parent holds the lock during rollback, proving the child waits instead of racing
    // between compare and delete, and its newer grant survives.
    const program = `
      import { BEATAPI_MODEL, BEATAPI_ORIGIN, writeBeatAPIGrant } from ${JSON.stringify(beatapiModule)};
      await writeBeatAPIGrant({
        version: 1,
        base_url: 'https://trusty-squire-api.fly.dev/v1/egress/g_zyxwvutsrqponmlk',
        token: 'second-process-newer-token',
        upstream_origin: BEATAPI_ORIGIN,
        model: BEATAPI_MODEL,
        verified_at: new Date().toISOString(),
        free_account_verified: true,
        lifetime_paid: 0,
        payment_method_present: false,
        auto_recharge: false,
        credit_provenance: 'signup',
        baseline_balance: 2
      }, process.argv[1]);
      process.stdout.write('written\\n');
    `;
    const holdProgram = `
      import { BEATAPI_MODEL, BEATAPI_ORIGIN, beatapiGrantPath } from ${JSON.stringify(beatapiModule)};
      import { serializePrivateFile } from ${JSON.stringify(privateFileModule)};
      import { writeFile, rename } from 'node:fs/promises';
      const dir = process.argv[1];
      const file = beatapiGrantPath(dir);
      await serializePrivateFile(file, async () => {
        process.stdout.write('locked\\n');
        await new Promise(resolve => setTimeout(resolve, 150));
        const tmp = file + '.child.tmp';
        await writeFile(tmp, JSON.stringify({
          version: 1,
          base_url: 'https://trusty-squire-api.fly.dev/v1/egress/g_zyxwvutsrqponmlk',
          token: 'child-locked-newer-token',
          upstream_origin: BEATAPI_ORIGIN,
          model: BEATAPI_MODEL,
          verified_at: new Date().toISOString(),
          free_account_verified: true,
          lifetime_paid: 0,
          payment_method_present: false,
          auto_recharge: false,
          credit_provenance: 'signup',
          baseline_balance: 2
        }), { mode: 0o600 });
        await rename(tmp, file);
      });
    `;

    // On Linux with a working bwrap sandbox, run both cross-process cases inside an
    // isolated filesystem with GRUNT_PRIVATE_FILE_LOCK_DIR unset so production lock
    // selection (not Vitest's test override) is exercised across differing HOME /
    // XDG_RUNTIME_DIR / TMPDIR without touching ~/.cache/usegrunt-private-file-locks.
    const backend = await sandbox.detectSandboxBackend();
    if (backend?.kind === 'bwrap') {
      const checkoutRoot = await realpath(process.cwd());
      const repoRoot = await realpath(fileURLToPath(new URL('../..', import.meta.url)));
      const roBindRoots = [...new Set([checkoutRoot, repoRoot])];
      const probeArgs = ['--ro-bind', '/', '/', '--tmpfs', '/tmp'];
      for (const bindRoot of roBindRoots) probeArgs.push('--ro-bind', bindRoot, bindRoot);
      probeArgs.push('--chdir', checkoutRoot, '--dev', '/dev', '--proc', '/proc', '--', process.execPath, '-e', '');
      const bwrapWorks = await new Promise<boolean>(resolveProbe => {
        const probe = spawn(backend.binary, probeArgs, { stdio: ['ignore', 'ignore', 'ignore'], cwd: checkoutRoot });
        probe.once('error', () => resolveProbe(false));
        probe.once('exit', code => resolveProbe(code === 0));
      });
      if (bwrapWorks) {
        const workRoot = await realpath(await tempDir('grunt-beatapi-iso-'));
        const isoConfigDir = join(workRoot, 'config');
        const parentHomeDir = join(workRoot, 'parent-home');
        const parentRuntimeDir = join(workRoot, 'parent-xdg');
        const parentTmpDir = join(workRoot, 'parent-tmp');
        const childHomeDir = join(workRoot, 'child-home');
        const childRuntimeDir = join(workRoot, 'child-xdg');
        const childTmpDir = join(workRoot, 'child-tmp');
        for (const p of [isoConfigDir, parentHomeDir, parentRuntimeDir, parentTmpDir, childHomeDir, childRuntimeDir, childTmpDir]) {
          await mkdir(p, { recursive: true, mode: 0o700 });
        }
        const driver = `
          import { spawn } from 'node:child_process';
          import { once } from 'node:events';
          import { readFile, rm } from 'node:fs/promises';
          import { beatapiGrantPath, readBeatAPIGrant, writeBeatAPIGrant } from ${JSON.stringify(beatapiModule)};
          import { ensureLockDirectory, hashFileBuffer, restorePrivateFileIfCurrent, serializePrivateFile } from ${JSON.stringify(privateFileModule)};

          if (process.env.GRUNT_PRIVATE_FILE_LOCK_DIR !== undefined) {
            throw new Error('expected GRUNT_PRIVATE_FILE_LOCK_DIR to be unset');
          }
          const expectedLockDir = \`/tmp/usegrunt-private-file-locks-\${process.getuid?.() ?? 'user'}\`;
          const selectedLockDir = await ensureLockDirectory();
          if (selectedLockDir !== expectedLockDir) {
            throw new Error(\`expected production fallback lock dir \${expectedLockDir}, got \${selectedLockDir}\`);
          }

          const dir = ${JSON.stringify(isoConfigDir)};
          const originalGrant = ${JSON.stringify(originalGrant)};
          await writeBeatAPIGrant(originalGrant, dir);
          const grantFile = beatapiGrantPath(dir);
          const originalHash = hashFileBuffer(await readFile(grantFile));

          const childEnv = {
            ...process.env,
            XDG_RUNTIME_DIR: ${JSON.stringify(childRuntimeDir)},
            HOME: ${JSON.stringify(childHomeDir)},
            TMPDIR: ${JSON.stringify(childTmpDir)}
          };
          delete childEnv.GRUNT_PRIVATE_FILE_LOCK_DIR;

          // Case 1: Parent holds production cross-process lock while child has different HOME / XDG_RUNTIME_DIR / TMPDIR.
          let child;
          let childDone;
          await serializePrivateFile(grantFile, async () => {
            child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', ${JSON.stringify(program)}, dir], {
              stdio: ['ignore', 'pipe', 'pipe'],
              cwd: ${JSON.stringify(checkoutRoot)},
              env: childEnv
            });
            childDone = new Promise((resolveDone, reject) => {
              let out = '';
              let err = '';
              child.stdout.on('data', chunk => { out += String(chunk); });
              child.stderr.on('data', chunk => { err += String(chunk); });
              child.once('error', reject);
              child.once('exit', code => code === 0 ? resolveDone(out) : reject(new Error(\`child exit \${code}: \${err}\`)));
            });
            await new Promise(resolveWait => setTimeout(resolveWait, 150));
            if (child.exitCode !== null) throw new Error(\`child exited early with \${child.exitCode}\`);
            await rm(grantFile, { force: true });
          });
          if ((await childDone).trim() !== 'written') throw new Error('expected child to write grant');
          if ((await readBeatAPIGrant(dir)).token !== 'second-process-newer-token') {
            throw new Error('expected second-process-newer-token');
          }

          // Case 2: Child holds production cross-process lock and replaces grant while parent rollback waits.
          await writeBeatAPIGrant(originalGrant, dir);
          const holder = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', ${JSON.stringify(holdProgram)}, dir], {
            stdio: ['ignore', 'pipe', 'pipe'],
            cwd: ${JSON.stringify(checkoutRoot)},
            env: childEnv
          });
          const holderExited = once(holder, 'exit');
          try {
            await new Promise((resolveReady, reject) => {
              holder.stdout.once('data', chunk => String(chunk).includes('locked') ? resolveReady() : reject(new Error(String(chunk))));
              holder.once('error', reject);
              holder.once('exit', code => reject(new Error(\`holder exited early: \${code}\`)));
            });
            const restored = await restorePrivateFileIfCurrent(grantFile, originalHash, undefined);
            if (restored !== false) throw new Error(\`expected restored=false, got \${restored}\`);
            await holderExited;
            if ((await readBeatAPIGrant(dir)).token !== 'child-locked-newer-token') {
              throw new Error('expected child-locked-newer-token');
            }
          } finally {
            if (holder.exitCode === null && holder.signalCode === null) holder.kill('SIGKILL');
          }
        `;
        const parentEnv = {
          ...process.env,
          XDG_RUNTIME_DIR: parentRuntimeDir,
          HOME: parentHomeDir,
          TMPDIR: parentTmpDir
        };
        delete parentEnv.GRUNT_PRIVATE_FILE_LOCK_DIR;
        const bwrapArgs = ['--ro-bind', '/', '/', '--tmpfs', '/tmp'];
        for (const bindRoot of roBindRoots) bwrapArgs.push('--ro-bind', bindRoot, bindRoot);
        bwrapArgs.push(
          '--bind', workRoot, workRoot,
          '--chdir', checkoutRoot,
          '--dev', '/dev',
          '--proc', '/proc',
          '--',
          process.execPath, '--import', 'tsx', '--input-type=module', '-e', driver
        );
        const bwrapChild = spawn(backend.binary, bwrapArgs, {
          stdio: ['ignore', 'pipe', 'pipe'],
          cwd: checkoutRoot,
          env: parentEnv
        });
        const result = await new Promise<{ code: number | null; stderr: string }>((resolveExit, reject) => {
          let stderr = '';
          bwrapChild.stderr!.on('data', chunk => { stderr += String(chunk); });
          bwrapChild.once('error', reject);
          bwrapChild.once('exit', code => resolveExit({ code, stderr }));
        });
        expect(result.stderr).toBe('');
        expect(result.code).toBe(0);
        return;
      }
    }

    // Fallback when bwrap is unavailable: exercise cross-process serialization under the active lock dir.
    const childRuntimeDir = await tempDir('grunt-child-xdg-');
    const childHomeDir = await tempDir('grunt-child-home-');
    const childTmpDir = await tempDir('grunt-child-tmp-');
    const childEnv = {
      ...process.env,
      XDG_RUNTIME_DIR: childRuntimeDir,
      HOME: childHomeDir,
      TMPDIR: childTmpDir
    };
    let child!: ReturnType<typeof spawn>;
    let childDone!: Promise<string>;
    await serializePrivateFile(grantFile, async () => {
      child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', program, dir], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: childEnv
      });
      childDone = new Promise<string>((resolve, reject) => {
        let out = '';
        let err = '';
        child.stdout!.on('data', chunk => { out += String(chunk); });
        child.stderr!.on('data', chunk => { err += String(chunk); });
        child.once('error', reject);
        child.once('exit', code => code === 0 ? resolve(out) : reject(new Error(`child exit ${code}: ${err}`)));
      });
      // Give child time to reach the cross-process lock; it must still be waiting despite different runtime dirs.
      await new Promise(resolve => setTimeout(resolve, 150));
      expect(child.exitCode).toBeNull();
      await rm(grantFile, { force: true });
    });
    expect((await childDone).trim()).toBe('written');
    expect((await readBeatAPIGrant(dir)).token).toBe('second-process-newer-token');

    // Case 2: Child process (with different XDG_RUNTIME_DIR / HOME / TMPDIR) holds the lock and replaces
    // the grant while parent's rollback waits on the lock; rollback must observe the newer grant hash and leave it intact.
    await writeBeatAPIGrant(originalGrant, dir);
    const holder = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', holdProgram, dir], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: childEnv
    });
    const holderExited = once(holder, 'exit');
    try {
      await new Promise<void>((resolve, reject) => {
        holder.stdout!.once('data', chunk => String(chunk).includes('locked') ? resolve() : reject(new Error(String(chunk))));
        holder.once('error', reject);
        holder.once('exit', code => reject(new Error(`holder exited early: ${code}`)));
      });
      const restored = await restorePrivateFileIfCurrent(grantFile, originalHash, undefined);
      expect(restored).toBe(false);
      await holderExited;
      expect((await readBeatAPIGrant(dir)).token).toBe('child-locked-newer-token');
    } finally {
      if (holder.exitCode === null && holder.signalCode === null) holder.kill('SIGKILL');
    }
  }, 20_000);

  it('keeps the lease held atomically when a grant changes or an unchanged grant is rejected during commit, and preserves renewed rejection records', async () => {
    const dir = await tempDir();
    await recordDataSharingConsent(dir, ['beatapi']);
    const oldRejected = { base_url: 'https://trusty-squire-api.fly.dev/v1/egress/g_0000000000000000', token: 'old-rejected-token' };
    await recordDeadKey(dir, 'beatapi', { grant: oldRejected, httpStatus: 401 });

    const attemptGrant = {
      version: 1 as const,
      base_url: 'https://trusty-squire-api.fly.dev/v1/egress/g_1111111111111111',
      token: 'attempt-verified-token',
      upstream_origin: BEATAPI_ORIGIN,
      model: BEATAPI_MODEL,
      verified_at: new Date().toISOString(),
      free_account_verified: true as const,
      lifetime_paid: 0 as const,
      payment_method_present: false as const,
      auto_recharge: false as const,
      credit_provenance: 'signup' as const,
      baseline_balance: 2
    };
    const newerGrant = {
      ...attemptGrant,
      base_url: 'https://trusty-squire-api.fly.dev/v1/egress/g_2222222222222222',
      token: 'newer-concurrent-token'
    };

    // 1. Replacement BeatAPI grant installed during release -> release guard refuses to publish state.json
    // so the lease is NEVER released even momentarily.
    const baseSession = await beginSetupSession(dir, ['beatapi']);
    sessions.push(baseSession);
    let pendingRightAfterRelease: boolean | undefined;
    const racingSession: SetupSession = {
      ...baseSession,
      release: async (id, opts) => {
        await writeBeatAPIGrant(newerGrant, dir);
        await recordDeadKey(dir, 'beatapi', { grant: newerGrant, httpStatus: 401 });
        const admitted = await baseSession.release(id, opts);
        pendingRightAfterRelease = (await readSetupSession(dir))?.pending.has('beatapi');
        return admitted;
      }
    };

    const replacedResult = await runSignupAttempt({
      id: 'beatapi',
      directory: dir,
      session: racingSession,
      skipPreflight: true,
      acquire: async () => {
        await writeBeatAPIGrant(attemptGrant, dir);
        return { status: 'acquired' };
      },
      verify: async () => ({ ok: true, credentialVersion: await readEffectiveCredentialVersion('beatapi', dir) })
    });

    expect(replacedResult).toEqual({
      id: 'beatapi',
      status: 'failed',
      reused: false,
      reason: 'credential changed during verification',
      stage: 'commit'
    });
    expect(pendingRightAfterRelease).toBe(true);
    expect((await readBeatAPIGrant(dir)).token).toBe('newer-concurrent-token');
    expect(await isDeadGrant(dir, 'beatapi', newerGrant)).toBe(true);
    expect((await readSetupSession(dir))?.pending.has('beatapi')).toBe(true);

    // 2. An UNCHANGED BeatAPI grant rejected during commit must NOT return opened or release the lease.
    const dir2 = await tempDir();
    await recordDataSharingConsent(dir2, ['beatapi']);
    const unchangedSession = await beginSetupSession(dir2, ['beatapi']);
    sessions.push(unchangedSession);
    let pendingAfterUnchangedReject: boolean | undefined;
    const rejectDuringCommitSession: SetupSession = {
      ...unchangedSession,
      release: async (id, opts) => {
        await recordDeadKey(dir2, 'beatapi', { grant: attemptGrant, httpStatus: 401 });
        const admitted = await unchangedSession.release(id, opts);
        pendingAfterUnchangedReject = (await readSetupSession(dir2))?.pending.has('beatapi');
        return admitted;
      }
    };

    const rejectedResult = await runSignupAttempt({
      id: 'beatapi',
      directory: dir2,
      session: rejectDuringCommitSession,
      skipPreflight: true,
      acquire: async () => {
        await writeBeatAPIGrant(attemptGrant, dir2);
        return { status: 'acquired' };
      },
      verify: async () => ({ ok: true, credentialVersion: await readEffectiveCredentialVersion('beatapi', dir2) })
    });

    expect(rejectedResult).toEqual({
      id: 'beatapi',
      status: 'failed',
      reused: false,
      reason: 'credential rejected during verification',
      stage: 'commit'
    });
    expect(pendingAfterUnchangedReject).toBe(true);
    expect((await readSetupSession(dir2))?.pending.has('beatapi')).toBe(true);
    expect(await isDeadGrant(dir2, 'beatapi', attemptGrant)).toBe(true);
    await expect(readBeatAPIGrant(dir2)).rejects.toThrow();

    // 3. Renewed rejection recording the exact same Squire reference again must NOT be removed by stale cleanup.
    const dir3 = await tempDir();
    await recordDeadKey(dir3, 'kilo', { reference: 'vault://renewed-ref', httpStatus: 401 });
    const snapshotHash = await readDeadKeyHash(dir3, 'kilo');
    expect(snapshotHash).toBeDefined();
    // Renew the exact same Squire reference (even within the same millisecond).
    await recordDeadKey(dir3, 'kilo', { reference: 'vault://renewed-ref', httpStatus: 401 });
    expect(await clearDeadKeysIfUnchanged(dir3, 'kilo', snapshotHash)).toBe(false);
    expect(await isDeadReference(dir3, 'kilo', 'vault://renewed-ref')).toBe(true);
    // Clearing with the current unchanged version removes it cleanly.
    const latestHash = await readDeadKeyHash(dir3, 'kilo');
    expect(await clearDeadKeysIfUnchanged(dir3, 'kilo', latestHash)).toBe(true);
    expect(await hasDeadKey(dir3, 'kilo')).toBe(false);
  });

  it('serializes overlapping background releases from the latest session state without re-adding released providers', async () => {
    const dir = await tempDir();
    await recordDataSharingConsent(dir, ['groq', 'cerebras']);
    await writeVaultEntry('groq', { api_key: 'gsk_groq_reused', origin: 'https://api.groq.com', source: 'local' }, dir);
    await writeVaultEntry('cerebras', { api_key: 'csk_cerebras_reused', origin: 'https://api.cerebras.ai', source: 'local' }, dir);

    const session = await beginSetupSession(dir, [], { background: true });
    sessions.push(session);

    let verifiedCount = 0;
    let releaseBoth!: () => void;
    const bothVerified = new Promise<void>(resolve => { releaseBoth = resolve; });

    const runOne = (id: string) => runSignupAttempt({
      id,
      directory: dir,
      session,
      claimLease: true,
      skipPreflight: true,
      acquire: async () => ({ reused: true }),
      verify: async () => {
        const credentialVersion = await readEffectiveCredentialVersion(id, dir);
        if (++verifiedCount === 2) releaseBoth();
        await bothVerified;
        return { ok: true, ...(credentialVersion ? { credentialVersion } : {}) };
      }
    });

    const [first, second] = await Promise.all([runOne('groq'), runOne('cerebras')]);
    expect(first).toEqual({ id: 'groq', status: 'reused', reused: true, stage: 'commit' });
    expect(second).toEqual({ id: 'cerebras', status: 'reused', reused: true, stage: 'commit' });

    const finalState = await readSetupSession(dir);
    expect(finalState).toBeDefined();
    expect([...finalState!.owned].sort()).toEqual(['cerebras', 'groq']);
    expect([...finalState!.pending]).toEqual([]);
    expect([...finalState!.verifying]).toEqual([]);
  });

  it('locks reused vault credentials through publication so a concurrent NVIDIA replacement is never admitted as reused', async () => {
    const dir = await tempDir();
    await recordDataSharingConsent(dir, ['nvidia']);
    await writeVaultEntry('nvidia', { api_key: 'nvapi-original-verified', origin: 'https://integrate.api.nvidia.com', source: 'local' }, dir);

    const session = await beginSetupSession(dir, ['nvidia']);
    sessions.push(session);

    let lockAcquired!: () => void;
    const lockHeld = new Promise<void>(resolve => { lockAcquired = resolve; });
    let releaseVaultLock!: () => void;
    const lockGate = new Promise<void>(resolve => { releaseVaultLock = resolve; });

    // Hold the vault lock across verify -> release transition, then replace the NVIDIA key under the lock before releasing it.
    const holder = withVaultLock(dir, async () => {
      lockAcquired();
      await lockGate;
      const store = JSON.parse(await readFile(join(dir, 'vault.json'), 'utf8')) as {
        version: 1;
        providers: Record<string, { api_key: string; origin: string; source: string; updated_at: string }>;
      };
      store.providers.nvidia = {
        api_key: 'nvapi-concurrent-replacement',
        origin: 'https://integrate.api.nvidia.com',
        source: 'local',
        updated_at: new Date().toISOString()
      };
      await writeFile(join(dir, 'vault.json'), JSON.stringify(store, null, 2), { mode: 0o600 });
    });
    await lockHeld;

    let verifyDone = false;
    const attemptPromise = runSignupAttempt({
      id: 'nvidia',
      directory: dir,
      session,
      skipPreflight: true,
      acquire: async () => ({ reused: true }),
      verify: async () => {
        const credentialVersion = await readEffectiveCredentialVersion('nvidia', dir);
        verifyDone = true;
        return { ok: true, ...(credentialVersion ? { credentialVersion } : {}) };
      }
    });

    await vi.waitFor(() => expect(verifyDone).toBe(true));
    // Give the attempt a tick to block on withVaultLock inside session.release.
    await new Promise(resolve => setTimeout(resolve, 40));
    expect((await readSetupSession(dir))?.pending.has('nvidia')).toBe(true);

    // Release the lock after the concurrent replacement is written; attempt must wait for the lock,
    // detect the replaced credential, refuse to report reused, and keep the lease held.
    releaseVaultLock();
    await holder;

    const result = await attemptPromise;
    expect(result).toEqual({
      id: 'nvidia',
      status: 'failed',
      reused: false,
      reason: 'credential changed during verification',
      stage: 'commit'
    });
    expect((await readSetupSession(dir))?.pending.has('nvidia')).toBe(true);
    expect((await readSetupSession(dir))?.verifying.has('nvidia')).toBe(false);
    expect((await readVaultGrant('nvidia', dir))?.token).toBe('nvapi-concurrent-replacement');
  });

  it('honors cancellation while waiting on a file lock to publish, runs rollback, and leaves the lease held', async () => {
    const dir = await tempDir();
    await recordDataSharingConsent(dir, ['beatapi']);
    const grant = {
      version: 1 as const,
      base_url: 'https://trusty-squire-api.fly.dev/v1/egress/g_abcdefghijklmnop',
      token: 'beatapi-cancel-publish-token',
      upstream_origin: BEATAPI_ORIGIN,
      model: BEATAPI_MODEL,
      verified_at: new Date().toISOString(),
      free_account_verified: true as const,
      lifetime_paid: 0 as const,
      payment_method_present: false as const,
      auto_recharge: false as const,
      credit_provenance: 'signup' as const,
      baseline_balance: 2
    };
    await writeBeatAPIGrant(grant, dir);

    const session = await beginSetupSession(dir, ['beatapi']);
    sessions.push(session);

    let lockHeldResolve!: () => void;
    const lockHeld = new Promise<void>(resolve => { lockHeldResolve = resolve; });
    let releaseFileLock!: () => void;
    const lockGate = new Promise<void>(resolve => { releaseFileLock = resolve; });

    const lockHolder = serializePrivateFile(beatapiGrantPath(dir), async () => {
      lockHeldResolve();
      await lockGate;
    });
    await lockHeld;

    const controller = new AbortController();
    let verifyFinished = false;
    let rolledBackCustom = false;
    const attemptPromise = runSignupAttempt({
      id: 'beatapi',
      directory: dir,
      session,
      signal: controller.signal,
      skipPreflight: true,
      acquire: async ({ tracker }) => {
        tracker.registerRollback(() => { rolledBackCustom = true; });
        return { reused: true };
      },
      verify: async () => {
        verifyFinished = true;
        return { ok: true };
      }
    });

    await vi.waitFor(() => expect(verifyFinished).toBe(true));
    // Give release a tick to enter the blocked file lock wait.
    await new Promise(resolve => setTimeout(resolve, 40));

    // Cancel WHILE the file lock is still held; attempt must settle promptly as cancelled without publishing the lease.
    controller.abort(new Error('cancelled while waiting on lock'));
    const result = await attemptPromise;
    expect(result).toEqual({
      id: 'beatapi',
      status: 'cancelled',
      reused: false,
      reason: 'cancelled',
      stage: 'commit'
    });
    expect(rolledBackCustom).toBe(true);
    expect(session.signal.aborted).toBe(false);
    expect((await readSetupSession(dir))?.pending.has('beatapi')).toBe(true);
    expect((await readSetupSession(dir))?.verifying.has('beatapi')).toBe(false);

    releaseFileLock();
    await lockHolder;
    // Even after the lock releases, the lease must stay held.
    expect((await readSetupSession(dir))?.pending.has('beatapi')).toBe(true);
  });

  it('refuses to admit a reused Free-Pi credential when its token changes after verification and before lease publication', async () => {
    const dir = await tempDir();
    const lockDir = await tempDir('grunt-freepi-lock-');
    await recordDataSharingConsent(dir, ['freepi']);
    const credsPath = join(dir, 'freepi', 'credentials.json');
    const verifiedToken = `x.${Buffer.from(JSON.stringify({ sub: 'freepi-verified-acct' })).toString('base64url')}.v1`;
    const replacementToken = `x.${Buffer.from(JSON.stringify({ sub: 'freepi-replacement-acct' })).toString('base64url')}.v2`;
    await writePrivateFileAtomic(credsPath, JSON.stringify({ token: verifiedToken, issuer: FREEPI_BASE }));

    const observedTokens: string[] = [];
    const now = Date.parse('2026-11-20T12:00:00Z');
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === '/client-version') {
        return Response.json({ latest: '0.6.30', min: '0.6.28', models: [{ id: FREEPI_MODEL, free: true, stats_id: 'deepseek/deepseek-v4.1-flash-1017' }] });
      }
      if (path === '/me/stats') {
        return Response.json({
          guest: false, lane: 'standard', refill_at: '2026-11-21T00:00:00Z',
          remaining_usd_today: 1.125, remaining_credits_today: 15000,
          credit_usd: 0, credit_credits: 0, bonus_credits: 0, bonus_wallet_credits: 0,
          premium_credits: 0, premium_bought_credits: 0, premium_gifted_credits: 0
        });
      }
      const auth = new Headers(init?.headers).get('authorization') ?? '';
      observedTokens.push(auth);
      return Response.json({
        model: 'deepseek-ai/deepseek-v41-flash-1017',
        choices: [{ message: { role: 'assistant', content: 'ready', tool_calls: null }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 4, completion_tokens: 2 }
      });
    });
    const freepi = new FreePi({ directory: dir, lockDirectory: lockDir, fetcher, now: () => now });
    const sources = new Sources([freepi]);
    const baseSession = await beginSetupSession(dir, ['freepi']);
    sessions.push(baseSession);

    try {
      const racingSession: SetupSession = {
        ...baseSession,
        release: async (id, opts) => {
          // Another writer replaces Free-Pi's token after verification and before lease publication.
          await writePrivateFileAtomic(credsPath, JSON.stringify({ token: replacementToken, issuer: FREEPI_BASE }));
          return baseSession.release(id, opts);
        }
      };

      const result = await runSignupAttempt({
        id: 'freepi',
        directory: dir,
        session: racingSession,
        skipPreflight: true,
        acquire: async () => ({ reused: true }),
        verify: async ({ signal }) => {
          sources.pending.add('freepi');
          sources.verifying.add('freepi');
          try {
            await sources.complete({
              model: 'freepi',
              cwd: dir,
              messages: [{ role: 'user', content: 'Reply with one word: ready' }],
              tools: [],
              stream: false,
              maxTokens: 16,
              publicContext: true
            }, signal);
            return { ok: true };
          } finally {
            sources.verifying.delete('freepi');
            sources.pending.delete('freepi');
          }
        }
      });

      expect(result).toEqual({
        id: 'freepi',
        status: 'failed',
        reused: false,
        reason: 'credential changed during verification',
        stage: 'commit'
      });
      expect(observedTokens).toEqual([`Bearer ${verifiedToken}`]);
      const lease = await readSetupSession(dir);
      expect(lease?.pending.has('freepi')).toBe(true);
      expect(lease?.verifying.has('freepi')).toBe(false);
    } finally {
      await sources.close();
    }
  });

  it('returns the committed outcome and preserves the verified BeatAPI grant when cancelled after lease publication', async () => {
    const dir = await tempDir();
    await recordDataSharingConsent(dir, ['beatapi']);
    const grant = {
      version: 1 as const,
      base_url: 'https://trusty-squire-api.fly.dev/v1/egress/g_abcdefghijklmnop',
      token: 'beatapi-post-publish-token',
      upstream_origin: BEATAPI_ORIGIN,
      model: BEATAPI_MODEL,
      verified_at: new Date().toISOString(),
      free_account_verified: true as const,
      lifetime_paid: 0 as const,
      payment_method_present: false as const,
      auto_recharge: false as const,
      credit_provenance: 'signup' as const,
      baseline_balance: 2
    };

    const baseSession = await beginSetupSession(dir, ['beatapi']);
    sessions.push(baseSession);
    const controller = new AbortController();

    const postPublishAbortSession: SetupSession = {
      ...baseSession,
      release: async (id, opts) => {
        const admitted = await baseSession.release(id, opts);
        // Abort fires AFTER state.json has already published the release.
        controller.abort(new Error('late-cancel-after-publish'));
        return admitted;
      }
    };

    const result = await runSignupAttempt({
      id: 'beatapi',
      directory: dir,
      session: postPublishAbortSession,
      signal: controller.signal,
      skipPreflight: true,
      acquire: async () => {
        await writeBeatAPIGrant(grant, dir);
        return { status: 'acquired' };
      },
      verify: async () => ({ ok: true, credentialVersion: await readEffectiveCredentialVersion('beatapi', dir) })
    });

    expect(result).toEqual({
      id: 'beatapi',
      status: 'opened',
      reused: false,
      stage: 'commit'
    });
    expect((await readBeatAPIGrant(dir)).token).toBe('beatapi-post-publish-token');
    expect((await readSetupSession(dir))?.pending.has('beatapi')).toBe(false);
  });

  it('refuses to admit a reused OpenCode native login when auth.json changes after verification and before release', async () => {
    const dir = await tempDir();
    const xdgData = await tempDir('grunt-oc-xdg-');
    vi.stubEnv('XDG_DATA_HOME', xdgData);
    vi.stubEnv('OPENCODE_AUTH_CONTENT', '');
    await recordDataSharingConsent(dir, ['opencode']);
    const authPath = join(xdgData, 'opencode', 'auth.json');
    await mkdir(join(xdgData, 'opencode'), { recursive: true, mode: 0o700 });
    await writeFile(authPath, JSON.stringify({ opencode: { type: 'api', key: 'oc-native-verified' } }), { mode: 0o600 });

    const baseSession = await beginSetupSession(dir, ['opencode']);
    sessions.push(baseSession);

    const racingSession: SetupSession = {
      ...baseSession,
      release: async (id, opts) => {
        await writeFile(authPath, JSON.stringify({ opencode: { type: 'api', key: 'oc-native-replacement' } }), { mode: 0o600 });
        return baseSession.release(id, opts);
      }
    };

    const result = await runSignupAttempt({
      id: 'opencode',
      directory: dir,
      session: racingSession,
      skipPreflight: true,
      acquire: async () => ({ reused: true }),
      verify: async () => ({ ok: true, credentialVersion: await readEffectiveCredentialVersion('opencode', dir) })
    });

    expect(result).toEqual({
      id: 'opencode',
      status: 'failed',
      reused: false,
      reason: 'credential changed during verification',
      stage: 'commit'
    });
    expect((await readSetupSession(dir))?.pending.has('opencode')).toBe(true);
  });

  it('refuses to admit Free-Pi original token when the probe actually succeeded with a temporary replacement (ABA)', async () => {
    const dir = await tempDir();
    const lockDir = await tempDir('grunt-freepi-aba-lock-');
    await recordDataSharingConsent(dir, ['freepi']);
    const credsPath = join(dir, 'freepi', 'credentials.json');
    const originalToken = `x.${Buffer.from(JSON.stringify({ sub: 'freepi-orig-aba' })).toString('base64url')}.t1`;
    const tempToken = `x.${Buffer.from(JSON.stringify({ sub: 'freepi-temp-aba' })).toString('base64url')}.t2`;
    await writePrivateFileAtomic(credsPath, JSON.stringify({ token: originalToken, issuer: FREEPI_BASE }));

    const observedTokens: string[] = [];
    const now = Date.parse('2026-11-20T12:00:00Z');
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === '/client-version') {
        return Response.json({ latest: '0.6.30', min: '0.6.28', models: [{ id: FREEPI_MODEL, free: true, stats_id: 'deepseek/deepseek-v4.1-flash-1017' }] });
      }
      if (path === '/me/stats') {
        return Response.json({
          guest: false, lane: 'standard', refill_at: '2026-11-21T00:00:00Z',
          remaining_usd_today: 1.125, remaining_credits_today: 15000,
          credit_usd: 0, credit_credits: 0, bonus_credits: 0, bonus_wallet_credits: 0,
          premium_credits: 0, premium_bought_credits: 0, premium_gifted_credits: 0
        });
      }
      observedTokens.push(new Headers(init?.headers).get('authorization') ?? '');
      return Response.json({
        model: 'deepseek-ai/deepseek-v41-flash-1017',
        choices: [{ message: { role: 'assistant', content: 'ready', tool_calls: null }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 4, completion_tokens: 2 }
      });
    });
    const freepi = new FreePi({ directory: dir, lockDirectory: lockDir, fetcher, now: () => now });
    const sources = new Sources([freepi]);
    const session = await beginSetupSession(dir, ['freepi']);
    sessions.push(session);

    try {
      const result = await runSignupAttempt({
        id: 'freepi',
        directory: dir,
        session,
        skipPreflight: true,
        acquire: async () => ({ reused: true }),
        verify: async ({ signal }) => {
          // Temporarily swap to tempToken for the probe, then restore originalToken before release (ABA).
          await writePrivateFileAtomic(credsPath, JSON.stringify({ token: tempToken, issuer: FREEPI_BASE }));
          sources.pending.add('freepi');
          sources.verifying.add('freepi');
          try {
            await sources.complete({
              model: 'freepi',
              cwd: dir,
              messages: [{ role: 'user', content: 'Reply with one word: ready' }],
              tools: [],
              stream: false,
              maxTokens: 16,
              publicContext: true
            }, signal);
          } finally {
            sources.verifying.delete('freepi');
            sources.pending.delete('freepi');
            await writePrivateFileAtomic(credsPath, JSON.stringify({ token: originalToken, issuer: FREEPI_BASE }));
          }
          return { ok: true };
        }
      });

      expect(observedTokens).toEqual([`Bearer ${tempToken}`]);
      expect(result).toEqual({
        id: 'freepi',
        status: 'failed',
        reused: false,
        reason: 'credential changed during verification',
        stage: 'commit'
      });
      expect((await readSetupSession(dir))?.pending.has('freepi')).toBe(true);
    } finally {
      await sources.close();
    }
  });

  it('keeps the committed outcome and verified BeatAPI grant when session.close runs immediately after state.json publishes release', async () => {
    const dir = await tempDir();
    await recordDataSharingConsent(dir, ['beatapi']);
    const grant = {
      version: 1 as const,
      base_url: 'https://trusty-squire-api.fly.dev/v1/egress/g_abcdefghijklmnop',
      token: 'beatapi-session-close-cutoff-token',
      upstream_origin: BEATAPI_ORIGIN,
      model: BEATAPI_MODEL,
      verified_at: new Date().toISOString(),
      free_account_verified: true as const,
      lifetime_paid: 0 as const,
      payment_method_present: false as const,
      auto_recharge: false as const,
      credit_provenance: 'signup' as const,
      baseline_balance: 2
    };

    const baseSession = await beginSetupSession(dir, ['beatapi']);
    sessions.push(baseSession);
    let closePromise: Promise<void> | undefined;

    const closeOnPublishSession: SetupSession = {
      ...baseSession,
      release: async (id, opts) => {
        return baseSession.release(id, {
          ...opts,
          onPublished: () => {
            opts?.onPublished?.();
            // Immediately close the session the instant rename(temporary, state.json) succeeds.
            closePromise = baseSession.close();
          }
        });
      }
    };

    const result = await runSignupAttempt({
      id: 'beatapi',
      directory: dir,
      session: closeOnPublishSession,
      skipPreflight: true,
      acquire: async () => {
        await writeBeatAPIGrant(grant, dir);
        return { status: 'acquired' };
      },
      verify: async () => ({ ok: true, credentialVersion: await readEffectiveCredentialVersion('beatapi', dir) })
    });

    await closePromise;
    expect(result).toEqual({
      id: 'beatapi',
      status: 'opened',
      reused: false,
      stage: 'commit'
    });
    expect((await readBeatAPIGrant(dir)).token).toBe('beatapi-session-close-cutoff-token');
  });

  it('refuses to admit NVIDIA original vault key when the probe dispatched a temporary replacement after RefusalSource (ABA)', async () => {
    const dir = await tempDir();
    await recordDataSharingConsent(dir, ['nvidia']);
    const originalGrant = { base_url: 'https://integrate.api.nvidia.com', token: 'nvapi-original-unverified' };
    const replacementGrant = { base_url: 'https://integrate.api.nvidia.com', token: 'nvapi-temporary-verified' };
    await writeVaultEntry('nvidia', { api_key: originalGrant.token, origin: originalGrant.base_url, source: 'local' }, dir);

    const observedAuth: string[] = [];
    let swapped = false;
    const nvidia = new Nvidia({
      directory: dir,
      loadGrant: async () => {
        // Swap right when Nvidia builds its request (after RefusalSource.complete already ran).
        if (!swapped) {
          swapped = true;
          await writeVaultEntry('nvidia', { api_key: replacementGrant.token, origin: replacementGrant.base_url, source: 'local' }, dir);
        }
        const vaulted = await readVaultGrant('nvidia', dir);
        if (!vaulted) throw new Error('missing vault entry');
        return { base_url: vaulted.base_url, token: vaulted.token };
      },
      fetcher: async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path.endsWith('/v1/models')) {
          return Response.json({ data: [{ id: NVIDIA_DEEPSEEK }] });
        }
        observedAuth.push(new Headers(init?.headers).get('authorization') ?? '');
        return Response.json({
          choices: [{ message: { role: 'assistant', content: 'ready' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 4, completion_tokens: 2 }
        });
      }
    });
    const sources = new Sources([new RefusalSource(nvidia, dir)]);
    const session = await beginSetupSession(dir, ['nvidia']);
    sessions.push(session);

    try {
      const result = await runSignupAttempt({
        id: 'nvidia',
        directory: dir,
        session,
        skipPreflight: true,
        acquire: async () => ({ reused: true }),
        verify: async ({ signal }) => {
          sources.pending.add('nvidia');
          sources.verifying.add('nvidia');
          try {
            await sources.complete({
              model: 'nvidia',
              cwd: dir,
              messages: [{ role: 'user', content: 'Reply with one word: ready' }],
              tools: [],
              stream: false,
              maxTokens: 16
            }, signal);
          } finally {
            sources.verifying.delete('nvidia');
            sources.pending.delete('nvidia');
            // Restore original unverified key before lease release (ABA).
            await writeVaultEntry('nvidia', { api_key: originalGrant.token, origin: originalGrant.base_url, source: 'local' }, dir);
          }
          return { ok: true };
        }
      });

      expect(observedAuth).toEqual([`Bearer ${replacementGrant.token}`]);
      expect(result).toEqual({
        id: 'nvidia',
        status: 'failed',
        reused: false,
        reason: 'credential changed during verification',
        stage: 'commit'
      });
      expect((await readSetupSession(dir))?.pending.has('nvidia')).toBe(true);
      expect(credentialFingerprint(originalGrant)).not.toBe(credentialFingerprint(replacementGrant));
    } finally {
      await sources.close();
    }
  });

  it('refuses to admit OpenCode original native login when launchEnv injected a temporary replacement (ABA)', async () => {
    const dir = await tempDir();
    const xdgData = await tempDir('grunt-oc-aba-xdg-');
    vi.stubEnv('XDG_DATA_HOME', xdgData);
    vi.stubEnv('OPENCODE_AUTH_CONTENT', '');
    await recordDataSharingConsent(dir, ['opencode']);
    const authPath = join(xdgData, 'opencode', 'auth.json');
    await mkdir(join(xdgData, 'opencode'), { recursive: true, mode: 0o700 });
    await writeFile(authPath, JSON.stringify({ opencode: { type: 'api', key: 'oc-orig-unverified' } }), { mode: 0o600 });

    const installed = resolveRegistryMigrations(bundledRegistry).adapters.find(adapter => adapter.id === 'opencode');
    if (!isDeclarativeAppAdapter(installed)) throw new Error('Missing OpenCode app adapter');
    const paths = await sandbox.prepareAppDirectories('opencode', dir);
    await mkdir(paths.pkg, { recursive: true, mode: 0o700 });
    const fakeBin = join(paths.pkg, 'opencode');
    const observedReplies: string[] = [];
    const fakeAcp = [
      '#!/usr/bin/env node',
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      'const readline = require("node:readline");',
      `fs.writeFileSync(path.join(process.cwd(), ${JSON.stringify(OPENCODE_RUNTIME_READY_FILE)}), "ready");`,
      'const auth = JSON.parse(process.env.OPENCODE_AUTH_CONTENT || "{}");',
      'const key = auth.opencode && auth.opencode.key || "";',
      'const rl = readline.createInterface({ input: process.stdin });',
      'rl.on("line", line => {',
      '  if (!line.trim()) return;',
      '  const msg = JSON.parse(line);',
      '  if (msg.method === "initialize") console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }));',
      '  else if (msg.method === "session/new") console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s1" } }));',
      '  else if (msg.method === "session/set_config_option") console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));',
      '  else if (msg.method === "session/prompt") {',
      '    console.log(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ready:" + key } } } }));',
      '    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }));',
      '  }',
      '});'
    ].join('\n');
    await writeFile(fakeBin, fakeAcp, { mode: 0o755 });
    await sandbox.writeAppState('opencode', {
      version: 1,
      binaryRelPath: 'opencode',
      installedAt: '2026-12-06T00:00:00Z',
      installerFingerprint: sandbox.installerFingerprint(installed.declarativeApp.installer)
    }, dir);

    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      opencode: {
        models: {
          'big-pickle': { id: 'big-pickle', cost: { input: 0, output: 0 }, limit: { context: 200000 } }
        }
      }
    })));

    const source = openCodeApp(dir, () => ['big-pickle']);
    const sources = new Sources([new RefusalSource(source, dir)]);
    const session = await beginSetupSession(dir, ['opencode']);
    sessions.push(session);

    try {
      const result = await runSignupAttempt({
        id: 'opencode',
        directory: dir,
        session,
        skipPreflight: true,
        acquire: async () => ({ reused: true }),
        verify: async ({ signal }) => {
          // Temporarily swap native auth.json for the probe, then restore original before release (ABA).
          await writeFile(authPath, JSON.stringify({ opencode: { type: 'api', key: 'oc-temp-verified' } }), { mode: 0o600 });
          sources.pending.add('opencode');
          sources.verifying.add('opencode');
          try {
            const reply = await sources.complete({
              model: 'opencode',
              cwd: dir,
              messages: [{ role: 'user', content: 'Reply with one word: ready' }],
              tools: [],
              stream: false,
              maxTokens: 16
            }, signal);
            observedReplies.push(reply.text);
            expect(reply.text).toBe('ready:oc-temp-verified');
          } finally {
            sources.verifying.delete('opencode');
            sources.pending.delete('opencode');
            await writeFile(authPath, JSON.stringify({ opencode: { type: 'api', key: 'oc-orig-unverified' } }), { mode: 0o600 });
          }
          return { ok: true };
        }
      });

      expect(observedReplies).toEqual(['ready:oc-temp-verified']);
      expect(result).toEqual({
        id: 'opencode',
        status: 'failed',
        reused: false,
        reason: 'credential changed during verification',
        stage: 'commit'
      });
      expect((await readSetupSession(dir))?.pending.has('opencode')).toBe(true);
    } finally {
      await sources.close();
    }
  });

  it('requires a dispatch-derived credential version for credential-backed admission', async () => {
    const dir = await tempDir();
    await recordDataSharingConsent(dir, ['nvidia']);
    await writeVaultEntry('nvidia', { api_key: 'nvapi-needs-dispatch-proof', origin: 'https://integrate.api.nvidia.com', source: 'local' }, dir);
    const session = await beginSetupSession(dir, ['nvidia']);
    sessions.push(session);

    const result = await runSignupAttempt({
      id: 'nvidia',
      directory: dir,
      session,
      skipPreflight: true,
      acquire: async () => ({ reused: true }),
      verify: async () => ({ ok: true })
    });

    expect(result).toEqual({
      id: 'nvidia',
      status: 'failed',
      reused: false,
      reason: 'credential verification did not report a dispatched version',
      stage: 'commit'
    });
    expect((await readSetupSession(dir))?.pending.has('nvidia')).toBe(true);
  });

  it('invalidates LiveKit cached token when native cli-config.yaml changes and binds admission to the minting login', async () => {
    const dir = await tempDir();
    const fakeHome = await tempDir('grunt-lk-home-');
    vi.stubEnv('HOME', fakeHome);
    await recordDataSharingConsent(dir, ['livekit']);

    const paths = livekitPaths(dir);
    await mkdir(paths.nativeHome, { recursive: true, mode: 0o700 });
    await writeFile(paths.nativeConfig, 'login: old-account\n', { mode: 0o600 });
    await writeLiveKitFreeBuildReceipt(dir, {
      version: 1,
      plan: 'Build',
      payAsYouGo: false,
      paymentMethodPresent: false,
      purchasedCredits: 0,
      projectSelector: 'test-free-project',
      projectId: 'p_synthetic',
      projectURL: 'wss://test-free-project.livekit.cloud',
      checkedAt: new Date().toISOString()
    });
    const fakeLk = join(paths.home, 'fake-lk.mjs');
    await writeFile(fakeLk, `#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
const args = process.argv.slice(2);
if (args.includes('project') && args.includes('list')) {
  process.stdout.write('| * test-free-project | p_synthetic | wss://test-free-project.livekit.cloud | synthetic-key |\\n');
  process.exit(0);
}
const cfgPath = join(process.env.HOME || '', '.livekit', 'cli-config.yaml');
const cfg = readFileSync(cfgPath, 'utf8').trim().replace(/[^a-zA-Z0-9_-]/g, '_');
process.stdout.write('eyJhbGciOiJub25lIn0.' + Buffer.from(cfg).toString('base64url') + '.sig');
`, { mode: 0o755 });

    const observedTokens: string[] = [];
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      observedTokens.push(new Headers(init?.headers).get('authorization') ?? '');
      return Response.json({
        model: LIVEKIT_DEEPSEEK,
        choices: [{ message: { content: 'ready' } }],
        usage: { prompt_tokens: 4, completion_tokens: 2 }
      });
    });

    const livekit = new LiveKit({ directory: dir, binary: fakeLk, fetcher });
    const sources = new Sources([new RefusalSource(livekit, dir)]);
    const session = await beginSetupSession(dir, ['livekit']);
    sessions.push(session);

    try {
      // 1. Prime cache with old-account token.
      await sources.complete({
        model: 'livekit',
        cwd: dir,
        messages: [{ role: 'user', content: 'prime' }],
        tools: [],
        stream: false,
        maxTokens: 16
      }, AbortSignal.timeout(5000));

      // 2. Replace native login -> cache MUST invalidate and mint a fresh token for new-account.
      await writeFile(paths.nativeConfig, 'login: new-account\n', { mode: 0o600 });
      const admitted = await runSignupAttempt({
        id: 'livekit',
        directory: dir,
        session,
        skipPreflight: true,
        acquire: async () => ({ reused: true }),
        verify: async ({ signal }) => {
          sources.pending.add('livekit');
          sources.verifying.add('livekit');
          try {
            await sources.complete({
              model: 'livekit',
              cwd: dir,
              messages: [{ role: 'user', content: 'verify' }],
              tools: [],
              stream: false,
              maxTokens: 16
            }, signal);
          } finally {
            sources.verifying.delete('livekit');
            sources.pending.delete('livekit');
          }
          return { ok: true };
        }
      });

      expect(admitted).toEqual({ id: 'livekit', status: 'reused', reused: true, stage: 'commit' });
      expect(observedTokens).toHaveLength(2);
      expect(observedTokens[1]).not.toBe(observedTokens[0]);

      // 3. ABA swap: probe uses temporary login -> original new-account restored before release -> refused!
      await session.hold('livekit');
      const aba = await runSignupAttempt({
        id: 'livekit',
        directory: dir,
        session,
        skipPreflight: true,
        acquire: async () => ({ reused: true }),
        verify: async ({ signal }) => {
          await writeFile(paths.nativeConfig, 'login: temp-account\n', { mode: 0o600 });
          sources.pending.add('livekit');
          sources.verifying.add('livekit');
          try {
            await sources.complete({
              model: 'livekit',
              cwd: dir,
              messages: [{ role: 'user', content: 'verify aba' }],
              tools: [],
              stream: false,
              maxTokens: 16
            }, signal);
          } finally {
            sources.verifying.delete('livekit');
            sources.pending.delete('livekit');
            await writeFile(paths.nativeConfig, 'login: new-account\n', { mode: 0o600 });
          }
          return { ok: true };
        }
      });

      expect(observedTokens).toHaveLength(3);
      expect(observedTokens[2]).not.toBe(observedTokens[1]);
      expect(aba).toEqual({
        id: 'livekit',
        status: 'failed',
        reused: false,
        reason: 'credential changed during verification',
        stage: 'commit'
      });
      expect((await readSetupSession(dir))?.pending.has('livekit')).toBe(true);
    } finally {
      await sources.close();
    }
  });

  it('captures the bearer Hermes sends on the successful upstream request (including 401 retry refresh) and rejects temporary-bearer swaps', async () => {
    const dir = await tempDir();
    await recordDataSharingConsent(dir, ['nous']);

    const env = { GRUNT_HERMES_ROOT: join(dir, 'hermes') };
    vi.stubEnv('GRUNT_HERMES_ROOT', env.GRUNT_HERMES_ROOT);
    const paths = nousHermesPaths(dir, env);
    const proxy = join(paths.root, 'hermes_cli', 'proxy');
    await mkdir(join(paths.root, 'venv', 'bin'), { recursive: true });
    await mkdir(join(proxy, 'adapters'), { recursive: true });
    await mkdir(paths.home, { mode: 0o700 });
    const python = execFileSync('python3', ['-I', '-c', 'import sys; print(sys.executable)'], { encoding: 'utf8', timeout: 5000 }).trim();
    await symlink(python, paths.python);
    const authPath = join(paths.home, 'auth.json');
    const modeFile = join(dir, 'hermes-mode.txt');
    const writeNousAuth = (token: string, agentKey = token) => writeFile(authPath, JSON.stringify({
      active_provider: 'nous',
      providers: { nous: { type: 'oauth', access_token: token, agent_key: agentKey } }
    }), { mode: 0o600 });
    await writeNousAuth('hermes-orig-bearer');
    await writeFile(modeFile, 'normal', { mode: 0o600 });

    await writeFile(join(proxy, '..', 'auth.py'), [
      "def get_provider_auth_state(_): return {'portal_base_url': 'https://portal.nousresearch.com'}",
      "def resolve_nous_access_token(**_): return 'synthetic-nous-bearer'"
    ].join('\n'));
    await writeFile(join(proxy, 'adapters', 'nous_portal.py'), `
import json, os
class NousPortalAdapter:
    def get_credential(self):
        mode = open(${JSON.stringify(modeFile)}).read().strip()
        if mode == 'temp_bearer':
            return {'api_key': 'hermes-temp-bearer'}
        data = json.load(open(os.path.join(os.environ['HERMES_HOME'], 'auth.json')))
        nous_state = data['providers']['nous']
        access_token = nous_state.get('access_token')
        if not isinstance(access_token, str) or not access_token:
            raise RuntimeError('No access token found for Nous Portal login.')
        return {'api_key': access_token}
    def get_retry_credential(self):
        auth_path = os.path.join(os.environ['HERMES_HOME'], 'auth.json')
        data = json.load(open(auth_path))
        data['providers']['nous']['access_token'] = 'hermes-refreshed-bearer'
        data['providers']['nous']['agent_key'] = 'hermes-refreshed-bearer'
        with open(auth_path, 'w') as fh:
            json.dump(data, fh)
        return {'api_key': 'hermes-refreshed-bearer'}
`);
    await writeFile(join(proxy, 'server.py'), 'def create_app(adapter): return adapter\n');
    await writeFile(join(paths.root, 'aiohttp.py'), `
import json
_active_adapter = [None]
class Response:
    def __init__(self, status=200, content_type='application/json', headers=None, payload=None, chunks=()):
        self.status, self.content_type, self.headers = status, content_type, headers or {}
        self.ok, self.payload, self.chunks = status < 300, payload, chunks
        self.content = self
    async def __aenter__(self): return self
    async def __aexit__(self, *_): pass
    async def json(self): return self.payload
    async def iter_chunked(self, _):
        if self.payload is not None:
            yield json.dumps(self.payload).encode()
            return
        for chunk in self.chunks:
            yield chunk
class _UpstreamCM:
    def __init__(self, session, method, url, headers=None):
        self._session, self._method, self._url, self._headers = session, method, url, headers
    async def __aenter__(self):
        return await self._session._request(self._method, self._url, headers=self._headers)
    async def __aexit__(self, *_): pass
class ClientSession:
    def __init__(self, **_): pass
    async def __aenter__(self): return self
    async def __aexit__(self, *_): pass
    def get(self, *_args, **_kwargs):
        access = dict.fromkeys(['allowed', 'paid_access', 'active_subscription_is_paid', 'has_active_subscription'], False)
        access.update(dict.fromkeys(['subscription_credits_remaining', 'purchased_credits_remaining', 'total_usable_credits'], 0))
        return Response(payload={'paid_service_access': access, 'purchased_credits_remaining': 0})
    async def _request(self, method, url, headers=None):
        mode = open(${JSON.stringify(modeFile)}).read().strip()
        auth = (headers or {}).get('Authorization', '')
        if mode == 'refresh_retry' and auth == 'Bearer hermes-orig-bearer':
            return Response(status=401)
        return Response(chunks=[json.dumps({'model': ${JSON.stringify(NOUS_FREE_MODEL)}, 'choices': [{'message': {'role': 'assistant', 'content': 'ready'}, 'finish_reason': 'stop'}], 'usage': {'prompt_tokens': 4, 'completion_tokens': 2}}).encode('utf-8')])
    def post(self, url, data, **_):
        if str(url).startswith('http://localhost/'):
            adapter = _active_adapter[0]
            class _ProxyCM:
                async def __aenter__(self_cm):
                    cred = adapter.get_credential()
                    async with _UpstreamCM(self, 'POST', 'https://inference-api.nousresearch.com/v1/chat/completions', headers={'Authorization': 'Bearer ' + cred['api_key']}) as up:
                        if up.status == 401:
                            retry_cred = adapter.get_retry_credential()
                            async with _UpstreamCM(self, 'POST', 'https://inference-api.nousresearch.com/v1/chat/completions', headers={'Authorization': 'Bearer ' + retry_cred['api_key']}) as up2:
                                return up2
                        return up
                async def __aexit__(self_cm, *_): pass
            return _ProxyCM()
        return _UpstreamCM(self, 'POST', url)
class ClientTimeout:
    def __init__(self, **_): pass
class UnixConnector:
    def __init__(self, **_): pass
class web:
    class AppRunner:
        def __init__(self, adapter, **_kwargs): _active_adapter[0] = adapter
        async def setup(self): pass
        async def cleanup(self): pass
    class UnixSite:
        def __init__(self, *_args, **_kwargs): pass
        async def start(self): pass
`);

    vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
      if (String(url).endsWith('/v1/models')) {
        return Response.json({
          data: [{
            id: NOUS_FREE_MODEL,
            pricing: { prompt: '0', completion: '0' },
            context_length: 262144,
            supported_parameters: ['tools']
          }]
        });
      }
      return new Response(null, { status: 404 });
    }));

    const nous = new Nous({ directory: dir, env });
    const sources = new Sources([new RefusalSource(nous, dir)]);
    const session = await beginSetupSession(dir, ['nous']);
    sessions.push(session);

    const runNousVerify = () => runSignupAttempt({
      id: 'nous',
      directory: dir,
      session,
      skipPreflight: true,
      acquire: async () => ({ reused: true }),
      verify: async ({ signal }) => {
        sources.pending.add('nous');
        sources.verifying.add('nous');
        try {
          await sources.complete({
            model: 'nous',
            cwd: dir,
            messages: [{ role: 'user', content: 'Reply with one word: ready' }],
            tools: [],
            stream: false,
            maxTokens: 16
          }, signal);
        } finally {
          sources.verifying.delete('nous');
          sources.pending.delete('nous');
        }
        return { ok: true };
      }
    });

    try {
      // 1. Normal probe: Hermes sends stored orig bearer -> admitted and lease released.
      const admitted = await runNousVerify();
      expect(admitted).toEqual({ id: 'nous', status: 'reused', reused: true, stage: 'commit' });
      expect((await readSetupSession(dir))?.pending.has('nous')).toBe(false);

      // 2. Temporary bearer sent by Hermes while auth.json holds orig -> refused and lease held.
      await session.hold('nous');
      await writeFile(modeFile, 'temp_bearer', { mode: 0o600 });
      const tempRejected = await runNousVerify();
      expect(tempRejected).toEqual({
        id: 'nous',
        status: 'failed',
        reused: false,
        reason: 'credential changed during verification',
        stage: 'commit'
      });
      expect((await readSetupSession(dir))?.pending.has('nous')).toBe(true);

      // 3. 401 refresh + retry: Hermes refreshes auth.json to hermes-refreshed-bearer and succeeds on retry -> admitted!
      await writeFile(modeFile, 'refresh_retry', { mode: 0o600 });
      const refreshedAdmitted = await runNousVerify();
      expect(refreshedAdmitted).toEqual({ id: 'nous', status: 'reused', reused: true, stage: 'commit' });
      expect((await readSetupSession(dir))?.pending.has('nous')).toBe(false);

      // 4. Changing access_token while leaving agent_key at its verified value under Hermes's auth.lock
      //    must be detected before release so the unverified access_token is never admitted.
      await session.hold('nous');
      await writeFile(modeFile, 'normal', { mode: 0o600 });
      await writeNousAuth('hermes-verified-tok', 'hermes-verified-tok');

      let releaseHermesLock!: () => void;
      const hermesLockGate = new Promise<void>(resolve => { releaseHermesLock = resolve; });
      let hermesLockAcquired!: () => void;
      const hermesLockReady = new Promise<void>(resolve => { hermesLockAcquired = resolve; });

      const racingSession: SetupSession = {
        ...session,
        release: async (id, opts) => {
          // Hold Hermes's auth.lock across release entry, rewrite ONLY access_token while keeping agent_key verified.
          const lockHolder = withNousAuthStoreLock(dir, async () => {
            hermesLockAcquired();
            await hermesLockGate;
            await writeNousAuth('hermes-unverified-access-token', 'hermes-verified-tok');
          }, { env });
          await hermesLockReady;
          const releasePromise = session.release(id, opts);
          // Release stays blocked behind Hermes's auth.lock until the writer finishes.
          await new Promise(resolve => setTimeout(resolve, 40));
          expect((await readSetupSession(dir))?.pending.has('nous')).toBe(true);
          releaseHermesLock();
          await lockHolder;
          return releasePromise;
        }
      };

      const mismatched = await runSignupAttempt({
        id: 'nous',
        directory: dir,
        session: racingSession,
        skipPreflight: true,
        acquire: async () => ({ reused: true }),
        verify: async ({ signal }) => {
          sources.pending.add('nous');
          sources.verifying.add('nous');
          try {
            await sources.complete({
              model: 'nous',
              cwd: dir,
              messages: [{ role: 'user', content: 'Reply with one word: ready' }],
              tools: [],
              stream: false,
              maxTokens: 16
            }, signal);
          } finally {
            sources.verifying.delete('nous');
            sources.pending.delete('nous');
          }
          return { ok: true };
        }
      });

      expect(mismatched).toEqual({
        id: 'nous',
        status: 'failed',
        reused: false,
        reason: 'credential changed during verification',
        stage: 'commit'
      });
      expect((await readSetupSession(dir))?.pending.has('nous')).toBe(true);

      // 5. Conversely, when access_token matches the verified bearer while agent_key holds a stale value,
      //    effective invoke-token selection still matches access_token and admits the provider.
      await writeNousAuth('hermes-verified-tok', 'hermes-stale-agent-key');
      const effectiveAccessTokenAdmitted = await runNousVerify();
      expect(effectiveAccessTokenAdmitted).toEqual({ id: 'nous', status: 'reused', reused: true, stage: 'commit' });
      expect((await readSetupSession(dir))?.pending.has('nous')).toBe(false);

      // 6. Removing access_token completely while leaving cached agent_key at its verified value
      //    must keep Nous on hold rather than falling back to agent_key.
      await session.hold('nous');
      await writeNousAuth('hermes-verified-tok', 'hermes-verified-tok');

      const missingAccessTokenSession: SetupSession = {
        ...session,
        release: async (id, opts) => {
          await withNousAuthStoreLock(dir, async () => {
            await writeFile(authPath, JSON.stringify({
              active_provider: 'nous',
              providers: { nous: { type: 'oauth', agent_key: 'hermes-verified-tok' } }
            }), { mode: 0o600 });
          }, { env });
          return session.release(id, opts);
        }
      };

      const missingAccessToken = await runSignupAttempt({
        id: 'nous',
        directory: dir,
        session: missingAccessTokenSession,
        skipPreflight: true,
        acquire: async () => ({ reused: true }),
        verify: async ({ signal }) => {
          sources.pending.add('nous');
          sources.verifying.add('nous');
          try {
            await sources.complete({
              model: 'nous',
              cwd: dir,
              messages: [{ role: 'user', content: 'Reply with one word: ready' }],
              tools: [],
              stream: false,
              maxTokens: 16
            }, signal);
          } finally {
            sources.verifying.delete('nous');
            sources.pending.delete('nous');
          }
          return { ok: true };
        }
      });

      expect(missingAccessToken).toEqual({
        id: 'nous',
        status: 'failed',
        reused: false,
        reason: 'credential changed during verification',
        stage: 'commit'
      });
      expect((await readSetupSession(dir))?.pending.has('nous')).toBe(true);
    } finally {
      await sources.close();
    }
  });

  it('cancels LiveKit snapshot lock wait on abort so daemon shutdown completes while a writer still holds the lock', async () => {
    const dir = await tempDir();
    const fakeHome = await tempDir('grunt-lk-lock-cancel-');
    vi.stubEnv('HOME', fakeHome);
    await recordDataSharingConsent(dir, ['livekit']);

    const paths = livekitPaths(dir);
    await mkdir(paths.nativeHome, { recursive: true, mode: 0o700 });
    await writeFile(paths.nativeConfig, 'login: lk-locked\n', { mode: 0o600 });
    await writeLiveKitFreeBuildReceipt(dir, {
      version: 1,
      plan: 'Build',
      payAsYouGo: false,
      paymentMethodPresent: false,
      purchasedCredits: 0,
      projectSelector: 'test-free-project',
      projectId: 'p_synthetic',
      projectURL: 'wss://test-free-project.livekit.cloud',
      checkedAt: new Date().toISOString()
    });
    const fakeLk = join(paths.home, 'fake-lk.mjs');
    await writeFile(fakeLk, '#!/usr/bin/env node\nprocess.exit(99);\n', { mode: 0o755 });

    const fetcher = vi.fn<typeof fetch>();
    const livekit = new LiveKit({ directory: dir, binary: fakeLk, fetcher });
    const sources = new Sources([new RefusalSource(livekit, dir)]);
    const session = await beginSetupSession(dir, ['livekit']);
    sessions.push(session);

    let lockAcquired!: () => void;
    const lockReady = new Promise<void>(resolve => { lockAcquired = resolve; });
    let releaseLock!: () => void;
    const lockGate = new Promise<void>(resolve => { releaseLock = resolve; });
    let writerHoldingLock = false;

    const lockHolder = withLockedPrivateFiles([paths.nativeConfig], async () => {
      writerHoldingLock = true;
      lockAcquired();
      await lockGate;
      writerHoldingLock = false;
    }, { createDir: false });

    try {
      await lockReady;
      const controller = new AbortController();
      let requestSettled = false;

      const attemptPromise = runSignupAttempt({
        id: 'livekit',
        directory: dir,
        session,
        signal: controller.signal,
        skipPreflight: true,
        acquire: async () => ({ reused: true }),
        verify: async ({ signal }) => {
          sources.pending.add('livekit');
          sources.verifying.add('livekit');
          try {
            await sources.complete({
              model: 'livekit',
              cwd: dir,
              messages: [{ role: 'user', content: 'verify' }],
              tools: [],
              stream: false,
              maxTokens: 16
            }, signal);
            return { ok: true };
          } finally {
            requestSettled = true;
            sources.verifying.delete('livekit');
            sources.pending.delete('livekit');
          }
        }
      });

      // Give LiveKit a tick to block on readLiveKitSnapshot's private file lock wait.
      await new Promise(resolve => setTimeout(resolve, 60));
      expect(requestSettled).toBe(false);
      expect(writerHoldingLock).toBe(true);

      // Cancel setup first: the request's abort signal cancels LiveKit's snapshot lock wait
      // while the writer still holds the lock, leaving no queued request behind.
      controller.abort(new Error('setup-cancelled'));
      const attemptResult = await attemptPromise;

      expect(writerHoldingLock).toBe(true);
      expect(requestSettled).toBe(true);
      expect(attemptResult).toEqual({
        id: 'livekit',
        status: 'cancelled',
        reused: false,
        reason: 'cancelled',
        stage: 'verify'
      });

      // Daemon shutdown completes immediately while the writer STILL holds the lock.
      await sources.close();
      expect(writerHoldingLock).toBe(true);
      expect(fetcher).not.toHaveBeenCalled();
    } finally {
      releaseLock();
      await lockHolder;
      await sources.close();
    }
  });

  it('classifies "Provider setup session ended" thrown from acquire as cancelled', async () => {
    const dir = await tempDir();
    const result = await runSignupAttempt({
      id: 'kilo',
      directory: dir,
      skipPreflight: true,
      acquire: async () => {
        throw new Error('Provider setup session ended');
      }
    });
    expect(result).toEqual({
      id: 'kilo',
      status: 'cancelled',
      reused: false,
      reason: 'cancelled',
      stage: 'acquire'
    });
  });
});
