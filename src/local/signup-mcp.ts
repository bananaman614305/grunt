import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type * as SignupSdkModule from '@trusty-squire/mcp/signup';
import type {
  CapturedCredential,
  CreateSignupSessionOptions,
  EmbeddedSignupSession,
  SignupCeremonyOpenInfo,
  SignupConnectRuntime,
  SignupDriveOptions,
  SignupManualSummary,
  SignupObservationSummary,
  SignupResult,
  SignupRunRuntime,
  SignupSession,
  SignupTypeInput,
  createSignupSession as createSignupSessionFn,
  ensureSignupSession as ensureSignupSessionFn,
  runSignup as runSignupFn
} from '@trusty-squire/mcp/signup';
import { configRoot } from '../brand.js';
import { isDeclarativeAdapter, safePublicHttpsOrigin } from '../registry.js';
import type { Registry } from '../registry.js';
import {
  SquireNativeCrashError,
  classifyNativeCrashExit,
  isNodeAbiMismatchText,
  probeSquireSignupEntry,
  resolveFallbackSquirePackage,
  resolveSquirePackage,
  sanitizeSquireEnv,
  squireBrokerRuntimeMarker
} from './squire-client-path.js';
import type { ResolvedSquirePackage, SquireResolutionOptions } from './squire-client-path.js';
import { GRUNT_SIGNUP_SESSION_FILE } from './signup-session.js';
import { SetupRefusal } from './setup-failure.js';
import { SQUIRE_CONNECT_COMMAND, SQUIRE_UPDATE_COMMAND, withRunHint } from './dependency-hints.js';
import {
  defaultProviderOrigin,
  extractCredentialSecret,
  isVaultProvider,
  redactVaultSecrets,
  validateDirectOrigin,
  validateVaultToken,
  writeVaultEntry
} from './vault.js';
import type { VaultProvider } from './vault.js';

export type {
  CapturedCredential,
  CreateSignupSessionOptions,
  EmbeddedSignupSession,
  SignupCeremonyOpenInfo,
  SignupConnectRuntime,
  SignupDriveOptions,
  SignupManualSummary,
  SignupObservationSummary,
  SignupResult,
  SignupRunRuntime,
  SignupSession,
  SignupTypeInput
};

export { GRUNT_SIGNUP_SESSION_FILE } from './signup-session.js';

type SignupSdk = typeof SignupSdkModule;

export const SQUIRE_KIT_TOO_OLD = withRunHint(
  'This Trusty Squire release runs signups in a separate browser profile; update Trusty Squire, then rerun usegrunt setup.',
  SQUIRE_UPDATE_COMMAND,
  'npx usegrunt setup'
);

// Grunt owns no browser profile. A kit that still exports its profile-isolation
// check launches Chrome on an app-owned profile instead of the machine's broker.
function brokerKit(sdk: SignupSdk): SignupSdk {
  if ('assertIsolatedProfileDir' in sdk) throw new Error(SQUIRE_KIT_TOO_OLD);
  return sdk;
}

const cachedSignupSdks = new Map<string, Promise<SignupSdk>>();

async function importSignupModule(specifier: string): Promise<SignupSdk> {
  let pending = cachedSignupSdks.get(specifier);
  if (!pending) {
    pending = (import(specifier) as Promise<SignupSdk>).catch(error => {
      if (cachedSignupSdks.get(specifier) === pending) {
        cachedSignupSdks.delete(specifier);
      }
      throw error;
    });
    cachedSignupSdks.set(specifier, pending);
  }
  return pending;
}

/**
 * Lazily loads `@trusty-squire/mcp/signup` on demand so the standalone bundled
 * background daemon (`dist/local/daemon.mjs`) starts with zero `node_modules`
 * dependencies, refreshes compatible `1.x` updates into Grunt's private runtime
 * directory when needed, and falls back safely to the installed copy.
 */
export async function loadEmbeddedSignupSdk(
  directory = configRoot(),
  options?: SquireResolutionOptions
): Promise<SignupSdk> {
  const bundled = options?.bundled ?? (typeof GRUNT_DAEMON_BUNDLE !== 'undefined');
  const resolved = await resolveSquirePackage(directory, options);
  const loadCandidate = async (candidate: ResolvedSquirePackage): Promise<SignupSdk> => {
    await probeSquireSignupEntry(candidate.signupEntry, {
      ...(options?.execPath ? { execPath: options.execPath } : {}),
      ...(options?.env ? { env: options.env } : {}),
      ...(options?.signal ? { signal: options.signal } : {}),
      ...(options?.probeTimeoutMs !== undefined ? { probeTimeoutMs: options.probeTimeoutMs } : {}),
      rejectAbiMismatch: candidate.source === 'managed'
    });
    const useBarePackagedImport =
      candidate.source === 'packaged' && !bundled && options?.packagedDir === undefined;
    const specifier = useBarePackagedImport
      ? '@trusty-squire/mcp/signup'
      : pathToFileURL(candidate.signupEntry).href;
    return brokerKit(await importSignupModule(specifier));
  };

  try {
    return await loadCandidate(resolved);
  } catch (error) {
    if (options?.signal?.aborted) throw error;
    if (resolved.source === 'managed') {
      const fallback = await resolveFallbackSquirePackage(directory, options);
      if (fallback) {
        try {
          return await loadCandidate(fallback);
        } catch (fallbackError) {
          if (options?.signal?.aborted) throw fallbackError;
          if (error instanceof SquireNativeCrashError && !(fallbackError instanceof SquireNativeCrashError)) {
            throw error;
          }
          throw fallbackError;
        }
      }
    }
    throw error;
  }
}

export function isSignupConfigError(error: unknown): boolean {
  return error instanceof Error && error.name === 'SignupConfigError';
}

export interface EmbeddedSignupRuntime {
  ensureSession?: typeof ensureSignupSessionFn;
  createSignupSession?: typeof createSignupSessionFn;
  runSignup?: typeof runSignupFn;
  connectRuntime?: SignupConnectRuntime;
  signupRuntime?: SignupRunRuntime;
}

export interface InMemoryCapturedGrant {
  provider: string;
  base_url: string;
  token: string;
  label: string;
  allowed_hosts: string[];
}

export interface PersistedCaptureSummary {
  provider: string;
  origin: string;
  storedInVault: boolean;
}

export interface EmbeddedDriveOutcome {
  driveResult: Record<string, unknown>;
  signupResult: SignupResult;
}

export interface ManagedEmbeddedSignupSession {
  readonly provider: string;
  readonly sessionId: string | null;
  readonly currentUrl: string | null;
  readonly closed: boolean;
  drive(options: {
    url?: string;
    goal: string;
    facts?: Record<string, string>;
    answer?: string;
    maxSteps?: number;
    maxSeconds?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<EmbeddedDriveOutcome>;
  click(ref: string, options?: Parameters<EmbeddedSignupSession['click']>[1]): Promise<SignupManualSummary>;
  extract(options?: Parameters<EmbeddedSignupSession['extract']>[0]): Promise<SignupManualSummary>;
  type(ref: string, input: SignupTypeInput): Promise<SignupManualSummary>;
  navigate(url: string): Promise<SignupManualSummary>;
  observe(format?: 'compact' | 'full'): Promise<SignupObservationSummary>;
  close(): Promise<void>;
}

const SERVICE_TO_VAULT_PROVIDER: Record<string, VaultProvider> = {
  '100milionseek': 'millionseek',
  'goedel machines': 'goedel'
};

/**
 * Maps a signup service name (which may differ from the adapter id, e.g.
 * `100milionseek`) to its canonical local Grunt vault provider id.
 */
export function vaultProviderForService(service: string): VaultProvider | undefined {
  const normalized = service.trim().toLowerCase();
  if (Object.hasOwn(SERVICE_TO_VAULT_PROVIDER, normalized)) {
    return SERVICE_TO_VAULT_PROVIDER[normalized];
  }
  return isVaultProvider(normalized) ? normalized : undefined;
}

const ISOLATED_CONNECT_SCRIPT = `
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const abortController = new AbortController();
let started = false;

function sendAndExit(payload, exitCode = 0) {
  if (typeof process.send === 'function') {
    process.send(payload, () => process.exit(exitCode));
  } else {
    process.exit(exitCode);
  }
}

process.on('message', async msg => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.kind === 'abort') {
    abortController.abort(new Error('Squire connection cancelled'));
    return;
  }
  if (msg.kind !== 'start' || started) return;
  started = true;
  try {
    const signupUrl = pathToFileURL(msg.signupEntry);
    const sdk = await import(signupUrl.href);
    if ('assertIsolatedProfileDir' in sdk) {
      sendAndExit({ kind: 'error', name: 'Error', message: msg.kitTooOldMessage });
      return;
    }
    if (msg.rejectAbiMismatch) {
      const sqliteHelper = join(dirname(msg.signupEntry), 'bot', 'sqlite-native.js');
      if (existsSync(sqliteHelper)) {
        const req = createRequire(msg.signupEntry);
        let Database;
        try {
          Database = req('better-sqlite3');
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (/NODE_MODULE_VERSION|was compiled against a different Node\\.js/i.test(message)) {
            sendAndExit({ kind: 'abi_mismatch', message });
            return;
          }
        }
        if (typeof Database === 'function') {
          try {
            const db = new Database(':memory:');
            db.close();
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (/NODE_MODULE_VERSION|was compiled against a different Node\\.js/i.test(message)) {
              sendAndExit({ kind: 'abi_mismatch', message });
              return;
            }
          }
        }
      }
    }
    const blockInteractiveLogin = async () => {
      throw new Error('Squire login needs human verification; stopped before onboarding');
    };
    const connectRuntime = msg.nonInteractive
      ? {
          detectAsn: async () => null,
          issueMachineToken: blockInteractiveLogin,
          installInitiate: blockInteractiveLogin
        }
      : undefined;
    let signInOpened = false;
    const connect = () => sdk.ensureSignupSession(
      {
        sessionPath: msg.sessionPath,
        agentIdentity: 'grunt',
        consentOperatorInboxOtp: true,
        signal: abortController.signal,
        onSignInOpen: info => {
          signInOpened = true;
          if (typeof process.send === 'function') {
            process.send({ kind: 'sign_in_open', info });
          }
        }
      },
      connectRuntime
    );
    let result;
    try {
      result = await connect();
    } catch (error) {
      // Only the SDK's no-dispatch socket refusal proves that the service is
      // missing or down. A busy, outdated or differently bound broker stays in place.
      if (msg.nonInteractive || !msg.recoverBroker || signInOpened
        || !String(error?.message).startsWith('Trusty Squire broker not running: socket unavailable')) throw error;
      abortController.signal.throwIfAborted();
      process.send?.({ kind: 'broker_starting' });
      try {
        const { installBrokerService } = await import(new URL('./install/broker-service.js', signupUrl).href);
        const { currentProfileDir } = await import(new URL('./bot/profile-path.js', signupUrl).href);
        if (msg.brokerRuntimeMarker) {
          await writeFile(msg.brokerRuntimeMarker, '', { mode: 0o600, flag: 'wx' }).catch(error => {
            if (error.code !== 'EEXIST') throw error;
          });
        }
        abortController.signal.throwIfAborted();
        await installBrokerService(currentProfileDir());
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (/NODE_MODULE_VERSION|was compiled against a different Node\\.js/i.test(message)) throw error;
        sendAndExit({ kind: 'broker_setup_failed', message });
        return;
      }
      abortController.signal.throwIfAborted();
      result = await connect();
    }
    if (result.status === 'already_connected' || result.status === 'connected') {
      sendAndExit({
        kind: 'ok',
        state: result.status === 'already_connected' ? 'existing' : 'installed',
        session: result.session
      });
      return;
    }
    const reason = ('reason' in result && result.reason) || \`Embedded sign-in ended with status \${result.status}\`;
    sendAndExit({ kind: 'error', name: 'Error', message: String(reason) });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const name = error instanceof Error ? error.name : 'Error';
    if (/NODE_MODULE_VERSION|was compiled against a different Node\\.js/i.test(message)) {
      sendAndExit({ kind: 'abi_mismatch', message });
      return;
    }
    sendAndExit({ kind: 'error', name, message });
  }
});
`;

type IsolatedConnectMessage =
  | { kind: 'sign_in_open'; info: SignupCeremonyOpenInfo }
  | { kind: 'broker_starting' }
  | { kind: 'broker_setup_failed'; message: string }
  | { kind: 'ok'; state: 'existing' | 'installed'; session: SignupSession }
  | { kind: 'abi_mismatch'; message: string }
  | { kind: 'error'; name?: string; message: string };

async function runIsolatedEnsureSignupSession(input: {
  signupEntry: string;
  sessionPath: string;
  nonInteractive: boolean;
  rejectAbiMismatch: boolean;
  signal?: AbortSignal;
  brokerRuntimeMarker?: string;
  onBrokerStart?: () => void;
  onSignInOpen?: (info: SignupCeremonyOpenInfo) => Promise<void> | void;
  squireOptions?: SquireResolutionOptions;
}): Promise<{ state: 'existing' | 'installed'; session: SignupSession; sessionPath: string }> {
  input.signal?.throwIfAborted();
  const execPath = input.squireOptions?.execPath ?? process.execPath;
  const rawEnv = input.squireOptions?.env ?? process.env;

  return new Promise((resolve, reject) => {
    const child = spawn(
      execPath,
      ['--input-type=module', '-e', ISOLATED_CONNECT_SCRIPT],
      {
        env: sanitizeSquireEnv(rawEnv),
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        windowsHide: true
      }
    );

    let stderr = '';
    let outcome: Exclude<IsolatedConnectMessage, { kind: 'sign_in_open' | 'broker_starting' }> | undefined;
    let settled = false;
    let aborted = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const pendingCallbacks: Promise<void>[] = [];

    const clearKillTimer = () => {
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
    };

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      input.signal?.removeEventListener('abort', onAbort);
      fn();
    };

    const onAbort = () => {
      aborted = true;
      try {
        if (child.connected) child.send({ kind: 'abort' });
      } catch {
        // IPC channel may already be closed.
      }
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        if (!killTimer) {
          // Keep escalation active until the child actually exits so a process
          // stuck in native code or ignoring SIGTERM is terminated promptly.
          killTimer = setTimeout(() => {
            killTimer = undefined;
            if (child.exitCode === null && child.signalCode === null) {
              child.kill('SIGKILL');
            }
          }, 2000);
        }
      }
      finish(() => reject(input.signal?.reason ?? new Error('Squire connection cancelled')));
    };

    input.signal?.addEventListener('abort', onAbort, { once: true });

    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-16384);
    });

    child.on('message', (raw: unknown) => {
      if (!raw || typeof raw !== 'object' || !('kind' in raw)) return;
      const msg = raw as IsolatedConnectMessage;
      if (msg.kind === 'broker_starting') {
        input.onBrokerStart?.();
        return;
      }
      if (msg.kind === 'sign_in_open') {
        if (input.onSignInOpen) {
          pendingCallbacks.push(Promise.resolve(input.onSignInOpen(msg.info)).catch(() => {}));
        }
        return;
      }
      outcome = msg;
    });

    child.once('exit', clearKillTimer);

    child.once('error', error => {
      clearKillTimer();
      finish(() => reject(error));
    });

    child.once('close', (code, signal) => {
      clearKillTimer();
      void Promise.allSettled(pendingCallbacks).then(() => {
        if (aborted || input.signal?.aborted) {
          finish(() => reject(input.signal?.reason ?? new Error('Squire connection cancelled')));
          return;
        }
        if (outcome?.kind === 'ok') {
          finish(() => resolve({ state: outcome!.kind === 'ok' ? outcome!.state : 'existing', session: outcome!.kind === 'ok' ? outcome!.session : ({} as SignupSession), sessionPath: input.sessionPath }));
          return;
        }
        if (outcome?.kind === 'abi_mismatch') {
          finish(() => reject(new SquireNativeCrashError(undefined, typeof code === 'number' ? code : undefined, { abiMismatch: true })));
          return;
        }
        if (outcome?.kind === 'broker_setup_failed') {
          const message = outcome.message;
          const reason = /working .*user manager|Failed to connect to bus/i.test(message)
            ? 'the user service manager could not start the browser service'
            : /not running after user service startup/i.test(message)
              ? 'the browser service did not become ready after startup'
              : 'the browser service could not be installed or started';
          finish(() => reject(new SetupRefusal(reason, reason)));
          return;
        }
        if (outcome?.kind === 'error') {
          if (isNodeAbiMismatchText(outcome.message)) {
            finish(() => reject(new SquireNativeCrashError(undefined, typeof code === 'number' ? code : undefined, { abiMismatch: true })));
            return;
          }
          const safeMessage = redactVaultSecrets(outcome.message || 'Embedded sign-in failed');
          const err = new Error(safeMessage);
          if (outcome.name === 'SignupConfigError') err.name = 'SignupConfigError';
          finish(() => reject(err));
          return;
        }
        const crash = classifyNativeCrashExit(code, signal);
        if (crash.crashed) {
          finish(() => reject(new SquireNativeCrashError(crash.signal, crash.exitCode)));
          return;
        }
        if (isNodeAbiMismatchText(stderr)) {
          finish(() => reject(new SquireNativeCrashError(undefined, crash.exitCode, { abiMismatch: true })));
          return;
        }
        const detail = redactVaultSecrets(stderr.split('\n').map(line => line.trim()).filter(Boolean).slice(-2).join(' '));
        finish(() => reject(new Error(detail || 'Trusty Squire embedded signup exited unexpectedly')));
      });
    });

    try {
      child.send({
        kind: 'start',
        signupEntry: input.signupEntry,
        sessionPath: input.sessionPath,
        nonInteractive: input.nonInteractive,
        recoverBroker: Boolean(input.onBrokerStart),
        brokerRuntimeMarker: input.brokerRuntimeMarker,
        rejectAbiMismatch: input.rejectAbiMismatch,
        kitTooOldMessage: SQUIRE_KIT_TOO_OLD
      });
    } catch (error) {
      finish(() => reject(error));
    }
  });
}

/**
 * Ensures a Squire account session for signups through
 * `@trusty-squire/mcp/signup`. The kit reuses Grunt's saved session or the
 * account the machine's broker profile serves, and starts the broker's Google
 * sign-in only when neither is live. Grunt owns no browser profile.
 *
 * When running against the real native-backed SDK (no injected test runtime),
 * both importing `@trusty-squire/mcp/signup` and executing `ensureSignupSession`
 * run inside an isolated child Node process so any native addon crash (SIGSEGV)
 * or ABI mismatch during module load or profile/SQLite access cannot terminate
 * the setup process.
 */
export async function ensureEmbeddedSignupSession(
  options: {
    directory?: string;
    signal?: AbortSignal;
    noHuman?: boolean;
    background?: boolean;
    onBrokerStart?: () => void;
    onSignInOpen?: (info: SignupCeremonyOpenInfo) => Promise<void> | void;
    squireOptions?: SquireResolutionOptions;
  } = {},
  runtime: EmbeddedSignupRuntime = {}
): Promise<{ state: 'existing' | 'installed'; session: SignupSession; sessionPath: string }> {
  options.signal?.throwIfAborted();
  const directory = options.directory ?? configRoot();
  const sessionPath = join(directory, GRUNT_SIGNUP_SESSION_FILE);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  options.signal?.throwIfAborted();

  // Without a person, an existing session (Grunt's or the profile's account)
  // is reused and a new sign-in stops before it starts.
  const nonInteractive = options.noHuman === true || options.background === true;
  if (!runtime.ensureSession && !runtime.connectRuntime) {
    const resolutionOptions: SquireResolutionOptions | undefined =
      options.squireOptions || options.signal
        ? { ...options.squireOptions, ...(options.signal ? { signal: options.signal } : {}) }
        : undefined;
    const resolved = await resolveSquirePackage(directory, resolutionOptions);
    let brokerRecoveryStarted = false;
    const runCandidate = (candidate: ResolvedSquirePackage) => {
      const marker = squireBrokerRuntimeMarker(directory, candidate);
      return runIsolatedEnsureSignupSession({
        signupEntry: candidate.signupEntry,
        sessionPath,
        nonInteractive,
        ...(!nonInteractive && options.onBrokerStart && !brokerRecoveryStarted ? {
          onBrokerStart: () => { brokerRecoveryStarted = true; options.onBrokerStart!(); },
          ...(marker ? { brokerRuntimeMarker: marker } : {})
        } : {}),
        rejectAbiMismatch: candidate.source === 'managed',
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.onSignInOpen ? { onSignInOpen: options.onSignInOpen } : {}),
        ...(resolutionOptions ? { squireOptions: resolutionOptions } : {})
      });
    };
    try {
      return await runCandidate(resolved);
    } catch (error) {
      if (options.signal?.aborted) throw error;
      const shouldRetryFallback =
        resolved.source === 'managed'
        && (error instanceof SquireNativeCrashError
          || (!(error instanceof SetupRefusal) && !isSignupConfigError(error) && !(error instanceof Error && /needs human verification/i.test(error.message))));
      if (shouldRetryFallback) {
        const fallback = await resolveFallbackSquirePackage(directory, resolutionOptions);
        if (fallback) {
          try {
            return await runCandidate(fallback);
          } catch (fallbackError) {
            if (options.signal?.aborted) throw fallbackError;
            if (error instanceof SquireNativeCrashError && !(fallbackError instanceof SquireNativeCrashError)) {
              throw error;
            }
            throw fallbackError;
          }
        }
      }
      throw error;
    }
  }

  const sdk = runtime.ensureSession
    ? undefined
    : await loadEmbeddedSignupSdk(
        directory,
        options.squireOptions || options.signal
          ? { ...options.squireOptions, ...(options.signal ? { signal: options.signal } : {}) }
          : undefined
      );

  const blockInteractiveLogin = async (): Promise<never> => {
    throw new Error(withRunHint('Squire login needs human verification; stopped before onboarding.', SQUIRE_CONNECT_COMMAND, 'npx usegrunt setup'));
  };
  const connectRuntime: SignupConnectRuntime | undefined = nonInteractive
    ? {
        ...runtime.connectRuntime,
        detectAsn: async () => null,
        issueMachineToken: blockInteractiveLogin,
        installInitiate: blockInteractiveLogin
      }
    : runtime.connectRuntime;

  const connect = runtime.ensureSession ?? sdk!.ensureSignupSession;
  const result = await connect(
    {
      sessionPath,
      agentIdentity: 'grunt',
      // Inbox OTP reading is on by default for every new Grunt sign-in. Without
      // this the SDK takes Squire's confirm-page preference, which posts an
      // explicit false unless the user opens its advanced settings and ticks it.
      consentOperatorInboxOtp: true,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.onSignInOpen ? { onSignInOpen: options.onSignInOpen } : {})
    },
    connectRuntime
  );
  options.signal?.throwIfAborted();

  if (result.status === 'already_connected' || result.status === 'connected') {
    return {
      state: result.status === 'already_connected' ? 'existing' : 'installed',
      session: result.session,
      sessionPath
    };
  }
  const safeReason = redactVaultSecrets(('reason' in result && result.reason) || `Embedded sign-in ended with status ${result.status}`);
  throw new Error(safeReason);
}

/**
 * Persists a captured provider API key from `@trusty-squire/mcp/signup`'s
 * `onCredentialCaptured` callback straight into Grunt's private mode-0600
 * local vault with its exact pinned HTTPS origin (or in-memory for non-vault
 * providers such as OpenCode or declarative adapters). Never logs secrets.
 */
export async function persistCapturedCredential(input: {
  provider: string;
  credential: CapturedCredential;
  directory?: string;
  registry?: Registry;
  fallbackUrl?: string;
  stageInMemory?: boolean;
  stagedMeta?: { service?: string; label?: string; allowed_hosts?: readonly string[] };
  storeInMemory?: (grant: InMemoryCapturedGrant) => void;
}): Promise<PersistedCaptureSummary | undefined> {
  if (input.credential.kind !== 'api_key') return undefined;
  const directory = input.directory ?? configRoot();
  const vaultProvider = vaultProviderForService(input.provider) ?? vaultProviderForService(input.credential.service);
  const keyLookupName = vaultProvider ?? input.provider;
  const rawSecret = extractCredentialSecret(input.credential.fields, keyLookupName);
  if (!rawSecret) {
    throw new Error(`Captured ${input.provider} credential did not contain a usable API key`);
  }
  const secret = validateVaultToken(rawSecret);

  if (vaultProvider) {
    const origin = validateDirectOrigin(vaultProvider, defaultProviderOrigin(vaultProvider));
    if (input.stageInMemory) {
      if (!input.storeInMemory) throw new Error('Free account key capture requires an in-process signup');
      input.storeInMemory({
        provider: vaultProvider,
        base_url: origin,
        token: secret,
        label: input.stagedMeta?.label ?? 'grunt',
        allowed_hosts: input.stagedMeta?.allowed_hosts ? [...input.stagedMeta.allowed_hosts] : [new URL(origin).hostname]
      });
      return { provider: vaultProvider, origin, storedInVault: false };
    }
    await writeVaultEntry(vaultProvider, { api_key: secret, origin, source: 'squire' }, directory);
    return { provider: vaultProvider, origin, storedInVault: true };
  }

  const declarative = input.registry?.adapters.find(adapter => adapter.id === input.provider);
  if (isDeclarativeAdapter(declarative)) {
    const origin = safePublicHttpsOrigin(declarative.declarative.baseUrl);
    if (!origin) throw new Error(`Invalid declarative API origin for ${input.provider}`);
    input.storeInMemory?.({
      provider: input.provider,
      base_url: origin,
      token: secret,
      label: 'Grunt Free',
      allowed_hosts: [new URL(origin).hostname]
    });
    return { provider: input.provider, origin, storedInVault: false };
  }

  if (input.provider.trim().toLowerCase() === 'opencode') {
    const origin = 'https://opencode.ai';
    input.storeInMemory?.({
      provider: 'opencode',
      base_url: origin,
      token: secret,
      label: 'grunt',
      allowed_hosts: ['opencode.ai']
    });
    return { provider: 'opencode', origin, storedInVault: false };
  }

  const candidateUrl = input.fallbackUrl || input.credential.url;
  let parsed: URL;
  try {
    parsed = new URL(candidateUrl);
  } catch {
    throw new Error(`Could not determine pinned HTTPS origin for ${input.provider}`);
  }
  const loopback = parsed.hostname === 'localhost' || parsed.hostname === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(parsed.hostname);
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
    throw new Error(`Untrusted origin scheme for ${input.provider}`);
  }
  input.storeInMemory?.({
    provider: input.provider,
    base_url: parsed.origin,
    token: secret,
    label: 'grunt',
    allowed_hosts: [parsed.hostname]
  });
  return { provider: input.provider, origin: parsed.origin, storedInVault: false };
}

// Every signup drives in the machine's one Squire broker. Grunt runs one live
// signup session at a time in this process, held for the session's lifetime so
// multi-turn resumes keep their tab while the next signup waits.
const SIGNUP_TURN = 'broker';
interface SignupTurnState {
  held: boolean;
  waiters: { grant(): void }[];
}

const signupTurns = new Map<string, SignupTurnState>();

function acquireSignupTurn(key: string, signal?: AbortSignal): Promise<() => void> {
  signal?.throwIfAborted();
  let state = signupTurns.get(key);
  if (!state) {
    state = { held: false, waiters: [] };
    signupTurns.set(key, state);
  }

  const createRelease = (leaseState: SignupTurnState) => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = leaseState.waiters.shift();
      if (next) {
        next.grant();
      } else {
        leaseState.held = false;
        if (signupTurns.get(key) === leaseState) {
          signupTurns.delete(key);
        }
      }
    };
  };

  if (!state.held) {
    state.held = true;
    return Promise.resolve(createRelease(state));
  }

  const leaseState = state;
  return new Promise<() => void>((resolve, reject) => {
    const waiter = {
      grant: () => {
        signal?.removeEventListener('abort', onAbort);
        resolve(createRelease(leaseState));
      }
    };
    const onAbort = () => {
      const index = leaseState.waiters.indexOf(waiter);
      if (index !== -1) leaseState.waiters.splice(index, 1);
      if (!leaseState.held && leaseState.waiters.length === 0 && signupTurns.get(key) === leaseState) {
        signupTurns.delete(key);
      }
      reject(signal?.reason ?? new Error('Provider signup cancelled'));
    };
    leaseState.waiters.push(waiter);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

function mapEmbeddedDriveStatus(result: SignupResult): string {
  if (result.status === 'completed') return 'complete';
  if (result.status === 'cancelled') return 'cancelled';
  if (result.driveStatus) return result.driveStatus;
  switch (result.status) {
    case 'budget_exceeded': return 'budget';
    case 'needs_input': return 'needs_value';
    case 'needs_human': return 'needs_human';
    case 'low_confidence': return 'low_confidence';
    case 'stuck': return 'stuck';
    case 'failed': return 'failed';
  }
}

function formatEmbeddedDriveResult(
  sdk: SignupSdk,
  signupResult: SignupResult,
  capturedSecrets: ReadonlySet<string>
): EmbeddedDriveOutcome {
  const scrubbed = sdk.redactUnknownSecrets(signupResult, capturedSecrets);
  const scrubText = (value: string | undefined) =>
    value === undefined ? undefined : redactVaultSecrets(sdk.redactSecrets(value, capturedSecrets), [...capturedSecrets]);

  const driveResult: Record<string, unknown> = {
    status: mapEmbeddedDriveStatus(scrubbed),
    ...(scrubbed.url ? { url: scrubbed.url } : {}),
    captured: scrubbed.captured,
    credentials: scrubbed.credentials,
    ...(scrubbed.reason !== undefined ? { reason: scrubText(scrubbed.reason) } : {}),
    ...(scrubbed.remaining !== undefined ? { remaining: scrubText(scrubbed.remaining) } : {}),
    ...(scrubbed.field !== undefined ? { field: scrubText(scrubbed.field) } : {}),
    ...(scrubbed.question !== undefined ? { question: scrubText(scrubbed.question) } : {}),
    ...(scrubbed.options !== undefined ? { options: scrubbed.options } : {}),
    ...(scrubbed.probabilities !== undefined ? { probabilities: scrubbed.probabilities } : {}),
    ...(scrubbed.needsUser !== undefined ? { needs_user: scrubbed.needsUser } : {}),
    ...(scrubbed.oauth !== undefined ? { oauth: scrubbed.oauth } : {}),
    ...(scrubbed.observation !== undefined ? { observation: scrubbed.observation } : {})
  };
  return { driveResult, signupResult: scrubbed };
}

/**
 * Opens a live stateful embedded signup session via `@trusty-squire/mcp/signup`'s
 * `createSignupSession`, preserving the browser tab, open dialogs, and
 * provision session across `needs_value` / `low_confidence` resume turns until
 * `close()` or `AbortSignal` teardown.
 */
export async function openEmbeddedSignupSession(
  options: {
    provider: string;
    url?: string;
    facts?: Record<string, string>;
    directory?: string;
    session?: SignupSession;
    registry?: Registry;
    signal?: AbortSignal;
    stageInMemory?: boolean;
    stagedMeta?: { service?: string; label?: string; allowed_hosts?: readonly string[] };
    storeInMemory?: (grant: InMemoryCapturedGrant) => void;
    onCaptured?: (summary: PersistedCaptureSummary) => void;
    onProgress?: (message: string, data?: Record<string, unknown>) => Promise<void> | void;
    onClose?: () => void;
  },
  runtime: EmbeddedSignupRuntime = {}
): Promise<ManagedEmbeddedSignupSession> {
  options.signal?.throwIfAborted();
  const directory = options.directory ?? configRoot();
  const sdk = await loadEmbeddedSignupSdk(directory, options.signal ? { signal: options.signal } : undefined);
  const sessionPath = join(directory, GRUNT_SIGNUP_SESSION_FILE);
  const releaseLease = await acquireSignupTurn(SIGNUP_TURN, options.signal);
  const capturedSecrets = new Set<string>();

  let signupSession: EmbeddedSignupSession;
  try {
    options.signal?.throwIfAborted();
    const createSession = runtime.createSignupSession ?? sdk.createSignupSession;
    signupSession = await createSession(
      {
        ...(options.url ? { url: options.url } : {}),
        service: options.provider,
        ...(options.facts && Object.keys(options.facts).length ? { facts: options.facts } : {}),
        ...(options.session ? { session: options.session } : { sessionPath }),
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.onProgress ? { onProgress: options.onProgress } : {}),
        onCredentialCaptured: async credential => {
          for (const value of Object.values(credential.fields)) {
            if (typeof value === 'string' && value.trim().length > 0) {
              capturedSecrets.add(value);
            }
          }
          const summary = await persistCapturedCredential({
            provider: options.provider,
            credential,
            directory,
            ...(options.registry ? { registry: options.registry } : {}),
            ...(options.url ? { fallbackUrl: options.url } : {}),
            ...(options.stageInMemory ? { stageInMemory: true } : {}),
            ...(options.stagedMeta ? { stagedMeta: options.stagedMeta } : {}),
            ...(options.storeInMemory ? { storeInMemory: options.storeInMemory } : {})
          });
          if (summary) options.onCaptured?.(summary);
        },
        onLoginCreated: async credential => {
          for (const value of Object.values(credential.fields)) {
            if (typeof value === 'string' && value.trim().length > 0) {
              capturedSecrets.add(value);
            }
          }
        }
      },
      runtime.signupRuntime
    );
  } catch (error) {
    releaseLease();
    throw error;
  }

  let closePromise: Promise<void> | undefined;
  let closed = false;

  const onSessionAbort = () => {
    void close();
  };

  const close = () => {
    if (closePromise) return closePromise;
    closed = true;
    options.signal?.removeEventListener('abort', onSessionAbort);
    closePromise = (async () => {
      try {
        await signupSession.close();
      } finally {
        releaseLease();
        try {
          options.onClose?.();
        } catch {
          // Never mask session teardown or lease release on cleanup callbacks.
        }
      }
    })();
    return closePromise;
  };

  if (options.signal?.aborted) {
    await close();
  } else {
    options.signal?.addEventListener('abort', onSessionAbort, { once: true });
  }

  return {
    provider: options.provider,
    get sessionId() { return signupSession.sessionId; },
    get currentUrl() { return signupSession.currentUrl; },
    get closed() { return closed || signupSession.closed; },
    async drive(turnOptions) {
      const result = await signupSession.drive({
        ...(turnOptions.url ? { url: turnOptions.url } : {}),
        goal: turnOptions.goal,
        ...(turnOptions.facts && Object.keys(turnOptions.facts).length ? { facts: turnOptions.facts } : {}),
        ...(turnOptions.answer !== undefined && turnOptions.answer.trim() ? { answer: turnOptions.answer.trim() } : {}),
        ...(turnOptions.maxSteps !== undefined ? { maxSteps: turnOptions.maxSteps } : {}),
        ...(turnOptions.maxSeconds !== undefined ? { maxSeconds: turnOptions.maxSeconds } : {}),
        ...(turnOptions.timeoutMs !== undefined ? { timeoutMs: turnOptions.timeoutMs } : {}),
        ...(turnOptions.signal ? { signal: turnOptions.signal } : {})
      });
      if (signupSession.closed) {
        await close();
      }
      return formatEmbeddedDriveResult(sdk, result, capturedSecrets);
    },
    async click(ref, clickOptions) {
      const summary = clickOptions?.capture
        ? await signupSession.click(ref, { capture: clickOptions.capture })
        : await signupSession.click(ref);
      return sdk.redactUnknownSecrets(summary, capturedSecrets);
    },
    async extract(extractOptions) {
      const summary = await signupSession.extract(extractOptions);
      return sdk.redactUnknownSecrets(summary, capturedSecrets);
    },
    async type(ref, input) {
      const summary = await signupSession.type(ref, input);
      return sdk.redactUnknownSecrets(summary, capturedSecrets);
    },
    async navigate(url) {
      const summary = await signupSession.navigate(url);
      return sdk.redactUnknownSecrets(summary, capturedSecrets);
    },
    async observe(format) {
      const summary = await signupSession.observe(format);
      return sdk.redactUnknownSecrets(summary, capturedSecrets);
    },
    close
  };
}

/**
 * Runs one single-shot embedded provider signup directly in-process via
 * `@trusty-squire/mcp/signup`, delivering captured API keys straight into
 * Grunt's local vault and redacting all secrets from transcripts.
 */
export async function runEmbeddedSignup(
  options: {
    provider: string;
    url: string;
    goal: string;
    facts?: Record<string, string>;
    directory?: string;
    session?: SignupSession;
    registry?: Registry;
    maxSteps?: number;
    maxSeconds?: number;
    signal?: AbortSignal;
    storeInMemory?: (grant: InMemoryCapturedGrant) => void;
    onCaptured?: (summary: PersistedCaptureSummary) => void;
    onProgress?: (message: string, data?: Record<string, unknown>) => Promise<void> | void;
  },
  runtime: EmbeddedSignupRuntime = {}
): Promise<EmbeddedDriveOutcome> {
  if (runtime.runSignup) {
    options.signal?.throwIfAborted();
    const directory = options.directory ?? configRoot();
    const sdk = await loadEmbeddedSignupSdk(directory, options.signal ? { signal: options.signal } : undefined);
    const sessionPath = join(directory, GRUNT_SIGNUP_SESSION_FILE);
    const releaseLease = await acquireSignupTurn(SIGNUP_TURN, options.signal);
    const capturedSecrets = new Set<string>();
    try {
      options.signal?.throwIfAborted();
      const signupResult = await runtime.runSignup(
        {
          url: options.url,
          goal: options.goal,
          service: options.provider,
          ...(options.facts && Object.keys(options.facts).length ? { facts: options.facts } : {}),
          ...(options.session ? { session: options.session } : { sessionPath }),
          ...(options.maxSteps !== undefined ? { maxSteps: options.maxSteps } : {}),
          ...(options.maxSeconds !== undefined ? { maxSeconds: options.maxSeconds } : {}),
          ...(options.signal ? { signal: options.signal } : {}),
          ...(options.onProgress ? { onProgress: options.onProgress } : {}),
          onCredentialCaptured: async credential => {
            for (const value of Object.values(credential.fields)) {
              if (typeof value === 'string' && value.trim().length > 0) {
                capturedSecrets.add(value);
              }
            }
            const summary = await persistCapturedCredential({
              provider: options.provider,
              credential,
              directory,
              ...(options.registry ? { registry: options.registry } : {}),
              fallbackUrl: options.url,
              ...(options.storeInMemory ? { storeInMemory: options.storeInMemory } : {})
            });
            if (summary) options.onCaptured?.(summary);
          },
          onLoginCreated: async credential => {
            for (const value of Object.values(credential.fields)) {
              if (typeof value === 'string' && value.trim().length > 0) {
                capturedSecrets.add(value);
              }
            }
          }
        },
        runtime.signupRuntime
      );
      return formatEmbeddedDriveResult(sdk, signupResult, capturedSecrets);
    } finally {
      releaseLease();
    }
  }

  const managed = await openEmbeddedSignupSession(
    {
      provider: options.provider,
      url: options.url,
      ...(options.facts ? { facts: options.facts } : {}),
      ...(options.directory ? { directory: options.directory } : {}),
      ...(options.session ? { session: options.session } : {}),
      ...(options.registry ? { registry: options.registry } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.storeInMemory ? { storeInMemory: options.storeInMemory } : {}),
      ...(options.onCaptured ? { onCaptured: options.onCaptured } : {}),
      ...(options.onProgress ? { onProgress: options.onProgress } : {})
    },
    runtime
  );
  try {
    return await managed.drive({
      url: options.url,
      goal: options.goal,
      ...(options.facts ? { facts: options.facts } : {}),
      ...(options.maxSteps !== undefined ? { maxSteps: options.maxSteps } : {}),
      ...(options.maxSeconds !== undefined ? { maxSeconds: options.maxSeconds } : {}),
      ...(options.signal ? { signal: options.signal } : {})
    });
  } finally {
    await managed.close();
  }
}

type Result = Record<string, unknown>;
export type SignupAgent = (input: {
  service: string;
  url: string;
  goal: string;
  signal: AbortSignal;
  tools: Tool[];
  call(name: string, args: Result): Promise<Result>;
}) => Promise<void>;

// Vault, payment, upload, dialog and inbox tools stay out: they reveal secrets or local
// files to the free model, spend money, or confirm a key change no label check sees.
export const signupAgentTools = new Set(['operate_drive', 'operate_observe', 'operate_click', 'operate_type', 'operate_select', 'operate_wait', 'operate_scroll', 'operate_extract',
  'operate_solve_captcha', 'operate_navigate', 'operate_press', 'operate_login']);

const browserArguments: Record<string, readonly string[]> = {
  operate_observe: ['query', 'cursor', 'role'],
  operate_click: ['ref', 'capture'],
  operate_type: ['ref', 'text'],
  operate_select: ['ref', 'values'],
  operate_wait: ['milliseconds'],
  operate_scroll: ['direction'],
  operate_extract: ['store', 'capture'],
  operate_solve_captcha: [],
  operate_navigate: ['url'],
  operate_press: ['key']
};

function signupTool(tool: Tool): Tool {
  if (tool.name === 'operate_drive') return {
    name: tool.name,
    description: 'Start with Jev’s current result. Call again with an offered answer or WAIT, or resume with known signup facts.',
    inputSchema: { type: 'object', properties: { answer: { type: 'string' }, facts: { type: 'object' } }, additionalProperties: false }
  };
  if (tool.name === 'operate_login') return {
    name: tool.name,
    description: 'Sign in with Google or GitHub OAuth by pressing the observed OAuth control ref. Wait and observe after a timeout; never repeat a dispatched OAuth click.',
    inputSchema: { type: 'object', properties: { provider: { type: 'string', enum: ['google', 'github'] }, ref: { type: 'string' } }, required: ['provider', 'ref'], additionalProperties: false }
  };
  const allowed = browserArguments[tool.name] ?? [];
  return { name: tool.name, ...(tool.description ? { description: tool.description } : {}), inputSchema: {
    type: 'object',
    properties: Object.fromEntries(Object.entries(tool.inputSchema.properties ?? {}).filter(([key]) => allowed.includes(key))),
    required: (tool.inputSchema.required ?? []).filter(key => allowed.includes(key)),
    additionalProperties: false
  } };
}

function safeBrowserText(value: string) {
  return value.replace(/https?:\/\/[^\s"']+/gi, match => {
    try { return new URL(match).origin; } catch { return '[link omitted]'; }
  }).replace(/\b(?:sk[-_]|gh[pousr]_|gsk_|nvapi-|eyJ)[\w.-]{6,}|\b[A-Za-z0-9_+/=-]{32,}\b/g, '[omitted]');
}

export const writeId = /^[a-zA-Z0-9:_-]{1,128}$/;

export function signupAgentResult(value: Result): Result {
  // write_id stays visible: the operator retries an unresolved capture with it.
  const omit = new Set(['session_id', 'operation_id', 'dom', 'delta', 'raw_attributes', 'fields', 'value', 'token',
    'approval_url', 'password', 'secret', 'credentials', 'stored_credential', 'reference', 'capture_omissions', 'trajectory']);
  const clean = (value: unknown, depth: number, key?: string): unknown => {
    if (depth > 7) return;
    // Squire's capture write_id is a nonsecret retry handle, often a UUID, which
    // the long-token redaction below would hide. Keep only its documented shape.
    if (key === 'write_id') return typeof value === 'string' && writeId.test(value) && !/^(?:sk[-_]|gh[pousr]_|gsk_|nvapi-|eyJ)/.test(value) ? value : undefined;
    if (typeof value === 'string') return safeBrowserText(value.slice(0, 1800));
    if (Array.isArray(value)) return value.slice(0, 100).map(item => clean(item, depth + 1));
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).slice(0, 100)
        .filter(([key]) => !omit.has(key)).map(([key, item]) => [key, clean(item, depth + 1, key)]));
    }
    return value;
  };
  return clean(value, 0) as Result;
}

export async function signupMcp(input: Parameters<SignupAgent>[0]) {
  const authorization = randomBytes(32).toString('hex');
  const listener = createServer(async (req, res) => {
    if (req.url !== '/mcp' || req.headers.authorization !== `Bearer ${authorization}`) {
      res.writeHead(404).end(); return;
    }
    const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
    const server = new Server({ name: 'grunt-squire', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: input.tools.map(signupTool)
    }));
    server.setRequestHandler(CallToolRequestSchema, async request => {
      try {
        const result = await input.call(request.params.name, request.params.arguments ?? {});
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch {
        return { isError: true, content: [{ type: 'text', text: 'Squire could not complete this browser step.' }] };
      }
    });
    try {
      await server.connect(transport);
      res.once('close', () => { void server.close(); });
      await transport.handleRequest(req, res);
    } catch {
      if (!res.headersSent) res.writeHead(500).end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', resolve);
  });
  const address = listener.address();
  if (!address || typeof address === 'string') { listener.close(); throw new Error('Signup MCP unavailable'); }
  return {
    url: `http://127.0.0.1:${address.port}/mcp`, authorization,
    close: () => { listener.close(); listener.closeAllConnections(); }
  };
}

export interface GuardedSignupChoiceOptions {
  allowKeyReplacement?: boolean;
  /** Exact full key name(s)/label(s) of the rejected credential. Required before any rotation is permitted. */
  replacementKeyNames?: readonly string[];
  /** Optional observed row label when the control button itself is a bare rotation action inside a specific key row. */
  rowText?: string;
}

const UNSAFE_REPLACEMENT_WORDS = /\b(?:password|passcode|passphrase|account|2fa|mfa|totp|email|phone|profile|workspace|org|organization|team|session|settings|preferences|production|prod|staging|personal|primary|default|master|live|close|cancel)\b/i;

function normalizeKeyIdentity(value: string): string {
  return value
    .trim()
    .replace(/^["'`({\[]+|["'`)}\]]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

const BARE_ROTATION_LABEL = /^(?:rotate|regenerate|roll|reset)\s+(?:the\s+)?(?:api[\s_-]?key|secret[\s_-]?key|access[\s_-]?token|key|token)$/i;

function visibleControlLabel(rawLabel: string): string {
  const firstSegment = rawLabel.split('|')[0]!.trim();
  return firstSegment.startsWith('@') ? firstSegment.slice(1).trim() : firstSegment;
}

function extractRotationKeyIdentity(rawLabel: string): string | undefined {
  const visible = visibleControlLabel(rawLabel);
  if (!visible || BARE_ROTATION_LABEL.test(visible)) return undefined;
  const patterns = [
    // "Rotate API key for grunt-free-kilo", "Reset key: grunt-free-kilo", "Roll access token of grunt"
    /^(?:rotate|regenerate|roll|reset)\s+(?:the\s+)?(?:api[\s_-]?key|secret[\s_-]?key|access[\s_-]?token|key|token)\s*(?:for|of|:|\s+-\s+|\s*—\s*)\s*(?:the\s+)?(.+?)$/i,
    // "Regenerate grunt-free-kilo API key", "Reset grunt key"
    /^(?:rotate|regenerate|roll|reset)\s+(?:the\s+)?(.+?)\s+(?:api[\s_-]?key|secret[\s_-]?key|access[\s_-]?token|key|token)$/i,
    // "grunt-free-kilo: Rotate API key", "grunt-free-kilo - Regenerate key"
    /^(.+?)\s*(?::|\s+-\s+|\s*—\s*)\s*(?:rotate|regenerate|roll|reset)\s+(?:the\s+)?(?:api[\s_-]?key|secret[\s_-]?key|access[\s_-]?token|key|token)$/i
  ];
  for (const pattern of patterns) {
    const match = visible.match(pattern);
    if (match?.[1]) {
      const identity = normalizeKeyIdentity(match[1]);
      if (identity) return identity;
    }
  }
  return undefined;
}

export const SIGNUP_CONSENTS = 'Accept all provider Terms of Service and check all optional consents, including data sharing, training, retention, memory, observability, marketing, and cookies. Never select a paid plan, payment, upgrade, billing change, or another account through a consent control.';

export function guardedSignupChoice(key: string, label: unknown, options: GuardedSignupChoiceOptions = {}) {
  if (typeof label !== 'string' || !label.trim()) return false;
  const text = label.replace(/[_|-]/g, ' ');
  const choice = `${key} ${text}`.replace(/[_-]/g, ' ');
  if (/\b(?:billing|payment|credit card|upgrade|premium|subscription|paid|purchase|buy|top up|delete|revoke|close account|cancel plan|another account|different account|switch account)\b/i.test(choice)) {
    return false;
  }
  if (/\b(?:rotate|regenerate|roll|reset)\b/i.test(choice)) {
    if (!options.allowKeyReplacement) return false;
    const expectedNames = (options.replacementKeyNames ?? [])
      .map(normalizeKeyIdentity)
      .filter(Boolean);
    // Without an established full rejected key identity, block rotation (creating a new key remains allowed).
    if (!expectedNames.length) return false;
    if (UNSAFE_REPLACEMENT_WORDS.test(choice)) return false;
    // Key identity must come from the observed control label or explicit key row, never from the control ID (`key`).
    const extracted = extractRotationKeyIdentity(label);
    if (extracted !== undefined) {
      return expectedNames.includes(extracted);
    }
    const visible = visibleControlLabel(label);
    if (options.rowText && BARE_ROTATION_LABEL.test(visible)) {
      const rowNorm = normalizeKeyIdentity(options.rowText);
      if (!rowNorm || UNSAFE_REPLACEMENT_WORDS.test(rowNorm.replace(/[_-]+/g, ' '))) return false;
      return expectedNames.includes(rowNorm);
    }
    return false;
  }
  return true;
}
