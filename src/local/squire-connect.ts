import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type * as ClientSdk from '@trusty-squire/mcp/client';
import { SQUIRE_CONNECT_COMMAND, SQUIRE_UPDATE_COMMAND, withRunHint } from './dependency-hints.js';
import { classifyNativeCrashExit, isNodeAbiMismatchText, probeSquireClientEntry, resolveSquireCandidates, sanitizeSquireEnv, SquireNativeCrashError } from './squire-client-path.js';
import type { ResolvedSquirePackage, SquireResolutionOptions } from './squire-client-path.js';
import type { OpenSignupBrowser } from './signup-browser.js';

export type SignupCeremonyOpenInfo = { browserLocation: { kind: 'virtual'; url: string } | { kind: 'host_screen' | 'none' } };
export interface SignupRuntime {
  connect?: typeof connectSignupBrowser;
  openSession?: OpenSignupBrowser;
}

interface SquireVaultTools {
  call(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}

export const DEFAULT_SQUIRE_PROFILE = 'grunt';

export function resolveGruntSquireProfile(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.TRUSTY_SQUIRE_PROFILE?.trim();
  return configured || DEFAULT_SQUIRE_PROFILE;
}

export function buildGruntSquireEnv(
  rawEnv: NodeJS.ProcessEnv = process.env,
  profile = resolveGruntSquireProfile(rawEnv)
): Record<string, string> {
  const sanitized = Object.fromEntries(
    Object.entries(sanitizeSquireEnv(rawEnv)).filter((entry): entry is [string, string] => entry[1] !== undefined)
  );
  if (profile !== 'default') {
    delete sanitized.TRUSTY_SQUIRE_ACCOUNT_ID;
    delete sanitized.TRUSTY_SQUIRE_PROFILE_DIR;
  }
  sanitized.TRUSTY_SQUIRE_PROFILE = profile;
  return sanitized;
}

export function isSquireUpgradeOrProfileError(error: unknown): boolean {
  const code = error !== null && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : '';
  if (['broker_upgrade_required', 'profile_unbound', 'invalid_profile', 'account_session_missing', 'account_mismatch', 'profile_mismatch'].includes(code)) {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /\b(?:does not support TRUSTY_SQUIRE_PROFILE|did not acknowledge TRUSTY_SQUIRE_PROFILE|does not support named profiles|upgrade and restart the broker|Refusing to fall back to the default|Refusing conflicting account pin|has no connected Trusty Squire account)\b/i.test(message);
}

async function openSquireVault(candidate: ResolvedSquirePackage, options: SquireResolutionOptions) {
  const rawEnv = options.env ?? process.env;
  const profile = resolveGruntSquireProfile(rawEnv);
  const transport = new StdioClientTransport({
    command: options.execPath ?? process.execPath,
    args: [candidate.binPath, 'server'],
    env: {
      ...buildGruntSquireEnv(rawEnv, profile),
      TRUSTY_SQUIRE_AGENT_IDENTITY: 'grunt setup',
    },
    stderr: 'ignore',
  });
  const client = new Client({ name: 'grunt', version: '1' });
  const requestOptions = options.signal ? { signal: options.signal } : undefined;
  try {
    await client.connect(transport, requestOptions);
  } catch (error) {
    await transport.close().catch(() => {});
    throw error;
  }
  return {
    async call(name, args) {
      const result = await client.callTool({ name, arguments: args }, undefined, requestOptions);
      const data = result.structuredContent;
      if (result.isError || !data || typeof data !== 'object' || Array.isArray(data)) throw new Error(`Squire ${name} did not complete`);
      return { ...data };
    },
    close: () => client.close(),
  } satisfies SquireVaultTools;
}

export const SQUIRE_CLIENT_TOO_OLD = withRunHint(
  'Trusty Squire must support the native browser client and named profiles.',
  SQUIRE_UPDATE_COMMAND,
  'npx usegrunt setup'
);

interface SquireProfileEnvModule {
  resolveProfileFromEnv(env?: NodeJS.ProcessEnv): string | undefined;
  resolveProfileAccountId(profile: string, opts?: { profilesRootDir?: string }): Promise<string>;
}

interface SquireRelayIdentityModule {
  RELAY_PROFILE_ACK_METHOD?: unknown;
  encodeRelayIdentity(identity: { agentId: string; profile?: string; accountId?: string }): string;
  isRelayProfileAck(frame: unknown, profile: string): boolean;
}

async function assertProfileCapableSquireCandidate(entry: ResolvedSquirePackage): Promise<void> {
  const distDir = dirname(entry.clientEntry);
  const profileEnvPath = join(distDir, 'profile-env.js');
  if (!existsSync(profileEnvPath)) throw new Error(SQUIRE_CLIENT_TOO_OLD);
  let profileEnv: Partial<SquireProfileEnvModule>;
  try {
    profileEnv = await import(pathToFileURL(profileEnvPath).href) as Partial<SquireProfileEnvModule>;
  } catch {
    throw new Error(SQUIRE_CLIENT_TOO_OLD);
  }
  if (typeof profileEnv.resolveProfileFromEnv !== 'function' || typeof profileEnv.resolveProfileAccountId !== 'function') {
    throw new Error(SQUIRE_CLIENT_TOO_OLD);
  }
  // Full @trusty-squire/mcp packages include relay.js; require the relay profile handshake module alongside it.
  if (existsSync(join(distDir, 'relay.js'))) {
    const relayIdentityPath = join(distDir, 'bot', 'broker', 'mcp-relay-identity.js');
    if (!existsSync(relayIdentityPath)) throw new Error(SQUIRE_CLIENT_TOO_OLD);
    const relayIdentity = await import(pathToFileURL(relayIdentityPath).href).catch(() => undefined) as Partial<SquireRelayIdentityModule> | undefined;
    if (typeof relayIdentity?.encodeRelayIdentity !== 'function' || typeof relayIdentity?.isRelayProfileAck !== 'function') {
      throw new Error(SQUIRE_CLIENT_TOO_OLD);
    }
  }
}

export async function loadSquireClient(directory: string, options: SquireResolutionOptions = {}) {
  const candidates = await resolveSquireCandidates(directory, options);
  let firstError: unknown;
  let outdatedError: Error | undefined;
  for (const entry of candidates) {
    options.signal?.throwIfAborted();
    try {
      await probeSquireClientEntry(entry.clientEntry, { ...options, rejectAbiMismatch: entry.source === 'managed' });
      options.signal?.throwIfAborted();
      const client = await import(pathToFileURL(entry.clientEntry).href) as typeof ClientSdk;
      options.signal?.throwIfAborted();
      if (typeof client.openSession !== 'function') throw new Error(SQUIRE_CLIENT_TOO_OLD);
      await assertProfileCapableSquireCandidate(entry);
      options.signal?.throwIfAborted();
      return { entry, client };
    } catch (error) {
      options.signal?.throwIfAborted();
      firstError ??= error;
      if (error instanceof Error && error.message === SQUIRE_CLIENT_TOO_OLD) outdatedError = error;
    }
  }
  if (firstError instanceof SquireNativeCrashError) throw firstError;
  if (outdatedError) throw outdatedError;
  if (firstError) throw firstError;
  throw new Error(SQUIRE_CLIENT_TOO_OLD);
}

interface ConnectReport {
  state: 'connected' | 'needs-sign-in' | 'busy' | 'no-browser' | 'connecting';
  terminal: boolean;
  account?: { providers?: string[] | null } | null;
  browser_location?: { kind: string; url?: string };
}

function skipHarnessPreloadUrl(agentsModulePath: string): string {
  const source = [
    `import { AGENTS } from ${JSON.stringify(pathToFileURL(agentsModulePath).href)};`,
    'for (const agent of Object.values(AGENTS)) {',
    '  agent.detect = async () => false;',
    '  agent.writeConfig = async () => {};',
    '}',
  ].join('\n');
  return `data:text/javascript;base64,${Buffer.from(source, 'utf8').toString('base64')}`;
}

async function connectOutput(binary: string, args: string[], env: NodeJS.ProcessEnv, signal: AbortSignal) {
  signal.throwIfAborted();
  const child = spawn(binary, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  let stderrTail = '';
  let force: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    if (force || child.exitCode !== null || child.signalCode !== null) return;
    child.kill('SIGTERM');
    force = setTimeout(() => child.kill('SIGKILL'), 1500);
  };
  const timer = setTimeout(stop, 30000);
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) stop();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    if (Buffer.byteLength(output) + Buffer.byteLength(chunk) > 65536) stop();
    else output += chunk;
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => { stderrTail = (stderrTail + chunk).slice(-16384); });
  try {
    await new Promise<void>((resolve, reject) => {
      child.once('close', () => resolve());
      child.once('error', reject);
    });
    signal.throwIfAborted();
    const crash = classifyNativeCrashExit(child.exitCode, child.signalCode);
    const abiMismatch = isNodeAbiMismatchText(stderrTail);
    if (!force && (crash.crashed || abiMismatch)) throw new SquireNativeCrashError(crash.signal, crash.exitCode, { abiMismatch });
    return output;
  } finally {
    clearTimeout(timer);
    clearTimeout(force);
    signal.removeEventListener('abort', stop);
  }
}

async function probeMcpSocketHandshake(
  mcpSocketPath: string,
  profile: string,
  relayIdentity: SquireRelayIdentityModule,
  signal: AbortSignal
): Promise<void> {
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const socket = createConnection(mcpSocketPath);
    let connected = false;
    let settled = false;
    let buffer = Buffer.alloc(0);
    let ackTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      if (ackTimer) clearTimeout(ackTimer);
      signal.removeEventListener('abort', onAbort);
      socket.destroy();
      if (error) reject(error);
      else resolve();
    };
    const upgradeError = (verb: string) => new Error(
      `Running Trusty Squire broker ${verb} TRUSTY_SQUIRE_PROFILE=${profile}; upgrade and restart the broker service. Run: ${SQUIRE_UPDATE_COMMAND}`
    );
    const onAbort = () => finish(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
    signal.addEventListener('abort', onAbort, { once: true });

    socket.once('connect', () => {
      connected = true;
      ackTimer = setTimeout(() => finish(upgradeError('did not acknowledge')), 5000);
      const handshake = relayIdentity.encodeRelayIdentity({ agentId: 'grunt setup', profile });
      const initialize = JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'grunt', version: '1' },
        },
      });
      socket.write(`${handshake}\n${initialize}\n`);
    });

    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      const newline = buffer.indexOf(10);
      if (newline < 0) {
        if (buffer.length > 65536) finish(upgradeError('does not support'));
        return;
      }
      const line = buffer.subarray(0, newline).toString('utf8');
      let frame: unknown;
      try {
        frame = JSON.parse(line);
      } catch {
        finish(upgradeError('does not support'));
        return;
      }
      if (relayIdentity.isRelayProfileAck(frame, profile)) {
        finish();
      } else {
        finish(upgradeError('does not support'));
      }
    });

    socket.once('error', (err: NodeJS.ErrnoException) => {
      if (!connected && (err.code === 'ENOENT' || err.code === 'ECONNREFUSED' || err.code === 'ENOTSOCK')) {
        finish();
        return;
      }
      finish(connected ? upgradeError('does not support') : err);
    });

    socket.once('close', () => {
      if (!settled) {
        finish(connected ? upgradeError('does not support') : undefined);
      }
    });
  });
}

async function verifyLiveBrokerCompatibility(
  candidate: ResolvedSquirePackage,
  client: typeof ClientSdk,
  rawEnv: NodeJS.ProcessEnv,
  profile: string,
  signal: AbortSignal
): Promise<void> {
  if (profile === 'default') return;
  const distDir = dirname(candidate.clientEntry);
  const mcpSocketModPath = join(distDir, 'bot', 'broker', 'mcp-socket-path.js');
  const relayIdentityPath = join(distDir, 'bot', 'broker', 'mcp-relay-identity.js');
  const discoveryModPath = join(distDir, 'bot', 'broker', 'discovery.js');
  const transportModPath = join(distDir, 'bot', 'broker', 'transport.js');
  if (!existsSync(mcpSocketModPath) || !existsSync(relayIdentityPath)) return;

  const homeDir = rawEnv.HOME?.trim() || homedir();
  const squireHomeDir = join(homeDir, '.trusty-squire');
  const rootChromeProfileDir = join(squireHomeDir, 'chrome-profile');
  const explicitMcpSocket = rawEnv.TRUSTY_SQUIRE_MCP_SOCKET?.trim() || undefined;
  if (explicitMcpSocket || existsSync(squireHomeDir)) {
    const mcpSocketMod = await import(pathToFileURL(mcpSocketModPath).href) as {
      sharedMcpSocketPath(home?: string, profileDir?: string): string;
    };
    const relayIdentity = await import(pathToFileURL(relayIdentityPath).href) as SquireRelayIdentityModule;
    const mcpSocket = explicitMcpSocket ?? mcpSocketMod.sharedMcpSocketPath(homeDir, rootChromeProfileDir);
    await probeMcpSocketHandshake(mcpSocket, profile, relayIdentity, signal);
  }

  if (!existsSync(discoveryModPath) || !existsSync(transportModPath)) return;
  const explicitRpcSocket = rawEnv.TRUSTY_SQUIRE_BROKER_SOCKET?.trim() || undefined;
  if (!explicitRpcSocket && !existsSync(squireHomeDir)) return;
  const discoveryMod = await import(pathToFileURL(discoveryModPath).href) as {
    brokerSocketPath(profileDir?: string): string;
    isUnavailable(error: unknown): boolean;
  };
  const transportMod = await import(pathToFileURL(transportModPath).href) as {
    BrokerClient: {
      connect(socketPath: string, options?: { handshakeTimeoutMs?: number; signal?: AbortSignal }): Promise<{
        welcome?: Parameters<typeof client.supportsBrokerRpcV1>[0];
        close(): Promise<void>;
      }>;
    };
  };
  const rpcSocket = explicitRpcSocket ?? discoveryMod.brokerSocketPath(rootChromeProfileDir);
  if (!rpcSocket || !existsSync(rpcSocket)) return;
  let brokerClient: Awaited<ReturnType<typeof transportMod.BrokerClient.connect>> | undefined;
  try {
    brokerClient = await transportMod.BrokerClient.connect(rpcSocket, { handshakeTimeoutMs: 3000, signal });
  } catch (error) {
    signal.throwIfAborted();
    if (discoveryMod.isUnavailable(error)) return;
    throw error;
  }
  try {
    if (
      !client.supportsBrokerRpcV1(brokerClient.welcome) ||
      !client.supportsBrokerMultiSessionV1(brokerClient.welcome) ||
      !client.supportsBrokerClientSdkV1(brokerClient.welcome)
    ) {
      throw new Error(
        `Running Trusty Squire broker does not support named profiles; upgrade and restart the broker service. Run: ${SQUIRE_UPDATE_COMMAND}`
      );
    }
  } finally {
    await brokerClient.close().catch(() => {});
  }
}

let squireOpenQueue: Promise<void> = Promise.resolve();

async function withScopedSquireProcessEnv<T>(
  overrides: Record<string, string | undefined>,
  work: () => Promise<T>
): Promise<T> {
  const previousTurn = squireOpenQueue;
  let releaseTurn!: () => void;
  squireOpenQueue = new Promise<void>(resolve => { releaseTurn = resolve; });
  await previousTurn;
  const saved = new Map<string, string | undefined>();
  for (const [key, next] of Object.entries(overrides)) {
    saved.set(key, process.env[key]);
    if (next === undefined) delete process.env[key];
    else process.env[key] = next;
  }
  try {
    return await work();
  } finally {
    for (const [key, prev] of saved) {
      if (prev === undefined) delete process.env[key];
      else process.env[key] = prev;
    }
    releaseTurn();
  }
}

async function readNamedProfileBoundAccount(profilesRootDir: string, slug: string): Promise<string | undefined> {
  try {
    const raw = JSON.parse(await readFile(join(profilesRootDir, slug, 'trusty-squire-broker-account.json'), 'utf8')) as {
      version?: unknown;
      accountId?: unknown;
    };
    if (raw && typeof raw === 'object' && raw.version === 1 && typeof raw.accountId === 'string' && raw.accountId.length > 0) {
      return raw.accountId;
    }
  } catch {
    // Missing or unreadable binding file is handled by caller.
  }
  return undefined;
}

function createProfileAwareOpenSession(
  candidate: ResolvedSquirePackage,
  client: typeof ClientSdk,
  rawEnv: NodeJS.ProcessEnv,
  resolvedProfile: string
): OpenSignupBrowser {
  const distDir = dirname(candidate.clientEntry);
  const hasRealRuntime = existsSync(join(distDir, 'session-guard.js'))
    && existsSync(join(distDir, 'session.js'))
    && existsSync(join(distDir, 'bot', 'broker', 'discovery.js'));
  const configuredSocket = rawEnv.TRUSTY_SQUIRE_BROKER_SOCKET?.trim() || undefined;
  const homeDir = rawEnv.HOME?.trim() || homedir();
  const xdgConfigHome = rawEnv.XDG_CONFIG_HOME?.trim() || join(homeDir, '.config');
  const profilesRootDir = rawEnv.TRUSTY_SQUIRE_PROFILES_DIR?.trim() || join(homeDir, '.trusty-squire', 'profiles');

  return async session => {
    if (session.ephemeral === true && session.profile !== undefined) {
      const Refusal = client.BrokerRefusal;
      if (typeof Refusal === 'function') {
        throw new Refusal('invalid_arguments', 'Cannot combine named durable profile with ephemeral: true');
      }
      throw new Error('Cannot combine named durable profile with ephemeral: true');
    }

    const effectiveProfile = session.ephemeral === true
      ? undefined
      : (session.profile !== undefined ? session.profile.trim() || DEFAULT_SQUIRE_PROFILE : resolvedProfile);

    if (!hasRealRuntime) {
      if (effectiveProfile && effectiveProfile !== 'default' && session.account !== undefined) {
        const bound = await readNamedProfileBoundAccount(profilesRootDir, effectiveProfile);
        if (bound !== undefined && session.account.accountId.trim() !== bound) {
          throw new Error(`Profile "${effectiveProfile}" is bound to account ${bound}, not ${session.account.accountId}. Refusing conflicting account pin.`);
        }
      }
      const next = { ...session };
      if (effectiveProfile === 'default' || session.ephemeral === true) {
        delete next.profile;
      } else if (effectiveProfile !== undefined) {
        next.profile = effectiveProfile;
      }
      if (configuredSocket && next.socketPath === undefined) {
        next.socketPath = configuredSocket;
      }
      return client.openSession(next);
    }

    const [profileEnv, sessionMod, sessionGuardMod] = await Promise.all([
      import(pathToFileURL(join(distDir, 'profile-env.js')).href) as Promise<SquireProfileEnvModule>,
      import(pathToFileURL(join(distDir, 'session.js')).href) as Promise<{
        SessionStore: new (filePath?: string) => { read(accountId?: string): Promise<Record<string, unknown> | null>; listAccounts(): Promise<string[]> };
      }>,
      import(pathToFileURL(join(distDir, 'session-guard.js')).href) as Promise<{
        createSessionGuard(options?: {
          openStorage?: () => Promise<unknown>;
          accountId?: string | undefined;
          profile?: string | null;
          profilesRootDir?: string;
        }): { bind(): Promise<{ account_id?: string; agent_session_token?: string } | null>; boundAccountId(): string | null };
      }>,
    ]);

    const sessionFilePath = join(xdgConfigHome, 'trusty-squire', 'session.json');
    const rootChromeProfileDir = (effectiveProfile === 'default' && rawEnv.TRUSTY_SQUIRE_PROFILE_DIR?.trim())
      || join(homeDir, '.trusty-squire', 'chrome-profile');

    let guard = session.guard;
    let validatedNamedProfile: string | undefined;

    if (effectiveProfile !== undefined && effectiveProfile !== 'default') {
      validatedNamedProfile = profileEnv.resolveProfileFromEnv({ TRUSTY_SQUIRE_PROFILE: effectiveProfile });
      if (!validatedNamedProfile) {
        throw new client.BrokerRefusal('invalid_profile', `Invalid profile "${effectiveProfile}"`);
      }
      const boundAccountId = await profileEnv.resolveProfileAccountId(validatedNamedProfile, { profilesRootDir });

      if (session.account !== undefined && session.account.accountId.trim() !== boundAccountId) {
        throw new client.BrokerRefusal(
          'account_mismatch',
          `Profile "${validatedNamedProfile}" is bound to account ${boundAccountId}, not ${session.account.accountId}. Refusing conflicting account pin.`
        );
      }
      if (
        session.captureDestination?.kind === 'vault'
        && session.captureDestination.provider === 'squire'
        && session.captureDestination.account !== undefined
        && session.captureDestination.account.trim() !== boundAccountId
      ) {
        throw new client.BrokerRefusal(
          'account_mismatch',
          `Profile "${validatedNamedProfile}" is bound to account ${boundAccountId}, not ${session.captureDestination.account}. Refusing conflicting account pin.`
        );
      }
      if (guard !== undefined) {
        const guarded = await guard.bind();
        if (!guarded?.account_id || guarded.account_id !== boundAccountId) {
          throw new client.BrokerRefusal(
            'account_mismatch',
            `Profile "${validatedNamedProfile}" is bound to account ${boundAccountId}, not ${guarded?.account_id ?? 'unbound'}. Refusing conflicting account pin.`
          );
        }
      } else if (session.account === undefined) {
        const innerGuard = sessionGuardMod.createSessionGuard({
          openStorage: async () => new sessionMod.SessionStore(sessionFilePath),
          accountId: undefined,
          profile: validatedNamedProfile,
          profilesRootDir,
        });
        const pinnedGuard = {
          bind: async () => {
            const bound = await innerGuard.bind();
            if (bound?.agent_session_token === undefined || bound.account_id === undefined) {
              throw new client.BrokerRefusal(
                'account_session_missing',
                `Profile "${validatedNamedProfile}" is bound to account ${innerGuard.boundAccountId() ?? boundAccountId}, `
                + `but that account has no session on this machine. Run \`${SQUIRE_CONNECT_COMMAND}\`. Refusing to fall back to the default account.`
              );
            }
            return bound;
          },
        };
        await pinnedGuard.bind();
        guard = pinnedGuard as NonNullable<ClientSdk.OpenClientSessionOptions['guard']>;
      }
    } else if (effectiveProfile === 'default') {
      const explicitDefaultAccount = rawEnv.TRUSTY_SQUIRE_ACCOUNT_ID?.trim() || undefined;
      if (explicitDefaultAccount) {
        if (session.account !== undefined && session.account.accountId.trim() !== explicitDefaultAccount) {
          throw new client.BrokerRefusal(
            'account_mismatch',
            `Default profile is pinned to account ${explicitDefaultAccount}, not ${session.account.accountId}. Refusing conflicting account pin.`
          );
        }
        if (guard === undefined && session.account === undefined) {
          const defaultPinnedGuard = sessionGuardMod.createSessionGuard({
            openStorage: async () => new sessionMod.SessionStore(sessionFilePath),
            accountId: explicitDefaultAccount,
            profile: null,
          });
          guard = defaultPinnedGuard as NonNullable<ClientSdk.OpenClientSessionOptions['guard']>;
        }
      }
    }

    const nextOptions: Record<string, unknown> = { ...session };
    if (validatedNamedProfile !== undefined) {
      nextOptions.profile = validatedNamedProfile;
    } else {
      delete nextOptions.profile;
    }
    if (guard !== undefined) {
      nextOptions.guard = guard;
    }
    const effectiveSocket = session.socketPath ?? configuredSocket;
    if (effectiveSocket !== undefined) {
      nextOptions.socketPath = effectiveSocket;
    }

    return withScopedSquireProcessEnv(
      {
        HOME: homeDir,
        XDG_CONFIG_HOME: xdgConfigHome,
        TRUSTY_SQUIRE_PROFILE: validatedNamedProfile ?? 'default',
        TRUSTY_SQUIRE_ACCOUNT_ID: effectiveProfile === 'default' ? (rawEnv.TRUSTY_SQUIRE_ACCOUNT_ID?.trim() || undefined) : undefined,
        TRUSTY_SQUIRE_PROFILE_DIR: rootChromeProfileDir,
        TRUSTY_SQUIRE_PROFILES_DIR: profilesRootDir,
        TRUSTY_SQUIRE_BROKER_SOCKET: configuredSocket,
      },
      () => client.openSession(nextOptions as unknown as ClientSdk.OpenClientSessionOptions)
    );
  };
}

export async function connectSignupBrowser(input: {
  directory: string;
  signal: AbortSignal;
  noHuman: boolean;
  onBrokerStart?: () => void;
  onSignInOpen?: (info: SignupCeremonyOpenInfo) => Promise<void> | void;
  options?: SquireResolutionOptions;
}): Promise<{ openSession: OpenSignupBrowser; state: 'existing' | 'installed'; openVault?: () => Promise<SquireVaultTools> }> {
  const options = { ...input.options, signal: input.signal };
  const { entry: candidate, client } = await loadSquireClient(input.directory, options);
  input.signal.throwIfAborted();
  const rawEnv = options.env ?? process.env;
  const profile = resolveGruntSquireProfile(rawEnv);
  const openVault = () => openSquireVault(candidate, options);
  const openSession = createProfileAwareOpenSession(candidate, client, rawEnv, profile);
  const socketPath = rawEnv.TRUSTY_SQUIRE_BROKER_SOCKET?.trim() || undefined;
  if (socketPath) {
    await verifyLiveBrokerCompatibility(candidate, client, rawEnv, profile, input.signal);
    return { state: 'existing', openSession, openVault };
  }

  await verifyLiveBrokerCompatibility(candidate, client, rawEnv, profile, input.signal);
  input.onBrokerStart?.();
  let notified = false;
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(600000)]);
  const agentsModulePath = join(dirname(candidate.binPath), 'install', 'agents.js');
  const preloadArgs = existsSync(agentsModulePath) ? ['--import', skipHarnessPreloadUrl(agentsModulePath)] : [];
  while (true) {
    signal.throwIfAborted();
    const env = {
      ...buildGruntSquireEnv(rawEnv, profile),
      TRUSTY_SQUIRE_SKIP_VERSION_CHECK: '1',
    };
    const args = [
      ...preloadArgs,
      candidate.binPath,
      'connect',
      '--json',
    ];
    if (input.noHuman) args.push('--skip-browser');
    const output = await connectOutput(options.execPath ?? process.execPath, args, env, signal).catch(error => {
      signal.throwIfAborted();
      if (error instanceof SquireNativeCrashError) throw error;
      return '';
    });
    const reports = output.split('\n').flatMap(line => {
      try { return [JSON.parse(line) as ConnectReport]; } catch { return []; }
    });
    if (reports.some(report => report?.state === 'connected' && report.account?.providers?.includes('google'))) {
      await verifyLiveBrokerCompatibility(candidate, client, rawEnv, profile, signal);
      return { state: notified ? 'installed' : 'existing', openSession, openVault };
    }
    const last = reports.findLast(report => report?.terminal);
    if (!last || (last.state !== 'needs-sign-in' && last.state !== 'busy')) {
      throw new Error('Squire Google sign-in could not be verified');
    }
    if (input.noHuman) throw new Error('Google sign-in needs human verification');
    if (!notified && last.state === 'needs-sign-in') {
      const location = last.browser_location;
      if (location?.kind === 'virtual' && typeof location.url === 'string' && location.url.startsWith('https://')) {
        await input.onSignInOpen?.({ browserLocation: { kind: 'virtual', url: location.url } });
      } else if (location?.kind === 'host_screen') {
        await input.onSignInOpen?.({ browserLocation: { kind: 'host_screen' } });
      } else {
        throw new Error('Squire opened no sign-in browser');
      }
      notified = true;
    }
    await delay(4000, undefined, { signal });
  }
}
