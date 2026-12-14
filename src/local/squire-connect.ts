import { execFileSync, spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type * as ClientSdk from '@trusty-squire/mcp/client';
import { SQUIRE_CONNECT_COMMAND, SQUIRE_UPDATE_COMMAND, withRunHint } from './dependency-hints.js';
import { ensurePrivateDirectory, readPrivateJson } from './private-file.js';
import { isSquireUpgradeOrProfileError } from './setup-failure.js';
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

export { isSquireUpgradeOrProfileError };

function extractSquireMcpToolError(name: string, result: { content?: unknown } & Record<string, unknown>): Error {
  const blocks = Array.isArray(result.content) ? result.content : [];
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;
    const text = (block as { type?: unknown; text?: unknown }).type === 'text'
      && typeof (block as { text?: unknown }).text === 'string'
      ? (block as { text: string }).text.trim()
      : '';
    if (!text) continue;
    try {
      const parsed = JSON.parse(text) as {
        error?: { code?: unknown; message?: unknown } | string;
        code?: unknown;
        message?: unknown;
      };
      const nested = parsed && typeof parsed === 'object' && parsed.error && typeof parsed.error === 'object'
        ? parsed.error
        : parsed;
      const code = typeof nested?.code === 'string' && nested.code.trim() ? nested.code.trim() : undefined;
      const message = typeof nested?.message === 'string' && nested.message.trim()
        ? nested.message.trim()
        : (typeof parsed?.error === 'string' && parsed.error.trim() ? parsed.error.trim() : undefined);
      if (code || message) {
        const err = new Error(message ?? `Squire ${name} failed (${code})`);
        if (code) (err as Error & { code?: string }).code = code;
        return err;
      }
    } catch {
      return new Error(text);
    }
    return new Error(text);
  }
  return new Error(`Squire ${name} did not complete`);
}

async function openSquireVault(
  candidate: ResolvedSquirePackage,
  options: SquireResolutionOptions,
  fixedProfile?: string
) {
  const rawEnv: NodeJS.ProcessEnv = { ...(options.env ?? process.env) };
  const profile = fixedProfile ?? resolveGruntSquireProfile(rawEnv);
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
      if (result.isError || !data || typeof data !== 'object' || Array.isArray(data)) {
        throw extractSquireMcpToolError(name, result);
      }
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
  const markerModPath = join(distDir, 'bot', 'broker', 'managed-marker.js');
  const profileModPath = join(distDir, 'bot', 'profile.js');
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
  const discoveryMod = await import(pathToFileURL(discoveryModPath).href) as SquireDiscoveryModule;
  const transportMod = await import(pathToFileURL(transportModPath).href) as {
    BrokerClient: {
      connect(socketPath: string, options?: { handshakeTimeoutMs?: number; signal?: AbortSignal }): Promise<{
        welcome?: Parameters<typeof client.supportsBrokerRpcV1>[0];
        close(): Promise<void>;
      }>;
    };
  };
  let markerSocket: string | undefined;
  if (existsSync(markerModPath) && existsSync(profileModPath)) {
    const [markerMod, profileMod] = await Promise.all([
      import(pathToFileURL(markerModPath).href) as Promise<SquireManagedMarkerModule>,
      import(pathToFileURL(profileModPath).href) as Promise<SquireProfileModule>,
    ]);
    const markerRead = await markerMod.readBrokerUnitMarkerAsync(rootChromeProfileDir);
    if (markerRead.kind === 'valid') {
      assertIsolatedJoinProfile(
        rootChromeProfileDir,
        markerRead.marker.profile,
        'managed broker socket',
        profileMod,
        client.BrokerRefusal
      );
      markerSocket = markerRead.marker.socket;
    }
  }
  const rpcSocket = explicitRpcSocket
    ?? markerSocket
    ?? isolatedFallbackBrokerSocket(rootChromeProfileDir, discoveryMod, rawEnv);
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

interface SquireProfileAnchor {
  dev: number;
  ino: number;
  name: string;
}

interface SquireManagedUnit {
  id: string;
  activeState: string;
  execStart: string;
  environment: Record<string, string>;
}

interface SquireDiscoveryModule {
  defaultBrokerSocket(profileDir: string): string;
  isUnavailable(error: unknown): boolean;
  liveUnixSocket(path: string, signal?: AbortSignal): Promise<boolean>;
  parseManagedBrokerShow(stdout: string): SquireManagedUnit[];
  findLiveManagedBrokerUnit(units: SquireManagedUnit[], profileDir: string): SquireManagedUnit | undefined;
  unitProfileDir(unit: SquireManagedUnit): string;
}

interface SquireManagedMarker {
  socket: string;
  profile: SquireProfileAnchor;
  accountBinding: string | null;
}

interface SquireManagedMarkerModule {
  readBrokerUnitMarkerSync(profileDir: string):
    | { kind: 'absent' }
    | { kind: 'invalid' }
    | { kind: 'valid'; marker: SquireManagedMarker };
  readBrokerUnitMarkerAsync(profileDir: string): Promise<
    | { kind: 'absent' }
    | { kind: 'invalid' }
    | { kind: 'valid'; marker: SquireManagedMarker }
  >;
}

interface SquireAccountBindingModule {
  readBrokerAccountBinding(profileDir: string): Promise<string | null>;
}

interface SquireProfileModule {
  ensureProfileDeviceAnchor(profileDir: string): void;
  profileDeviceAnchor(profileDir: string): SquireProfileAnchor | null;
  profilePathIdentity(profileDir: string): string;
  resolveNamedProfileDir(profile: string, opts?: { profilesRootDir?: string }): string;
}

interface SquireMcpSocketPathModule {
  sharedMcpSocketPath(home?: string, profileDir?: string): string;
}

interface SquireOnDemandModule {
  ensureOnDemandBroker(
    profileDir: string,
    sockets: { wire: string; mcp: string },
    options?: {
      signal?: AbortSignal;
      deps?: {
        managerAvailable?: () => boolean;
        spawnBroker?: (opts: { entry: string; env: NodeJS.ProcessEnv; logPath: string }) => ReturnType<typeof spawn>;
      };
    }
  ): Promise<void>;
}

interface SquireBrokerConnection {
  welcome?: Record<string, unknown>;
  isConnected(): boolean;
  call(method: string, params: Record<string, unknown>, id?: string, notify?: unknown): Promise<unknown>;
  abort(requestId: string): Promise<void>;
  close(): Promise<void>;
}

interface SquireTransportModule {
  BrokerClient: {
    connect(
      socketPath: string,
      options?: { handshakeTimeoutMs?: number; signal?: AbortSignal }
    ): Promise<SquireBrokerConnection>;
  };
}

interface SquireForwarderInstance {
  guard: { bind(): Promise<Record<string, unknown> | null> };
  connection?: Promise<SquireBrokerConnection>;
  client?: SquireBrokerConnection;
  connecting: boolean;
  connect(profile?: string): Promise<SquireBrokerConnection>;
  openReplSession(
    url: string,
    requestId?: string,
    signal?: AbortSignal,
    notifyUser?: unknown,
    options?: Record<string, unknown>
  ): Promise<unknown>;
  close(): Promise<void>;
}

interface SquireForwarderModule {
  OperatorForwarder: new (
    path: string,
    guard: { bind(): Promise<Record<string, unknown> | null> },
    options?: Record<string, unknown>
  ) => SquireForwarderInstance;
}

function isLiveSystemdUserStateText(text: string): boolean {
  const line = text.split('\n')[0]?.trim() ?? '';
  return /^(running|degraded|maintenance|initializing|starting|stopping)$/.test(line);
}

function isolatedUserServiceManagerAvailable(rawEnv: NodeJS.ProcessEnv): boolean {
  if (process.platform === 'linux') {
    try {
      const stdout = execFileSync('systemctl', ['--user', 'is-system-running'], {
        encoding: 'utf8',
        timeout: 2_000,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: rawEnv,
      });
      return isLiveSystemdUserStateText(stdout);
    } catch (error) {
      const result = error as { code?: string; stdout?: string | Buffer; stderr?: string | Buffer };
      if (result.code === 'ENOENT') return false;
      return isLiveSystemdUserStateText(`${String(result.stdout ?? '')}\n${String(result.stderr ?? '')}`);
    }
  }
  if (process.platform === 'darwin') {
    const uid = process.getuid?.();
    if (uid === undefined) return false;
    try {
      execFileSync('launchctl', ['print', `gui/${uid}`], {
        timeout: 5_000,
        stdio: 'ignore',
        env: rawEnv,
      });
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

function isolatedReadSystemctlUnits(
  profileDir: string,
  discoveryMod: SquireDiscoveryModule,
  rawEnv: NodeJS.ProcessEnv
): { state: 'absent' | 'unknown' } | { state: 'live'; socket: string | undefined; unit: SquireManagedUnit } {
  if (process.platform !== 'linux') return { state: 'absent' };
  try {
    const stdout = execFileSync('systemctl', [
      '--user',
      'show',
      '--type=service',
      '--all',
      '--no-pager',
      '-p', 'Id',
      '-p', 'ActiveState',
      '-p', 'Environment',
      '-p', 'ExecStart',
    ], {
      encoding: 'utf8',
      timeout: 2_000,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: rawEnv,
    });
    const unit = discoveryMod.findLiveManagedBrokerUnit(discoveryMod.parseManagedBrokerShow(stdout), profileDir);
    if (!unit) return { state: 'absent' };
    const socket = unit.environment.TRUSTY_SQUIRE_BROKER_SOCKET?.trim();
    return {
      state: 'live',
      socket: socket && socket.length > 0 ? socket : undefined,
      unit,
    };
  } catch {
    return { state: 'unknown' };
  }
}

function isolatedFallbackBrokerSocket(
  profileDir: string,
  discoveryMod: SquireDiscoveryModule,
  rawEnv: NodeJS.ProcessEnv
): string {
  const fallback = discoveryMod.defaultBrokerSocket(profileDir);
  if (existsSync(fallback)) return fallback;
  const unit = isolatedReadSystemctlUnits(profileDir, discoveryMod, rawEnv);
  return (unit.state === 'live' ? unit.socket : undefined) ?? fallback;
}

function isolatedBrokerSocketPath(
  profileDir: string,
  explicitEnvSocket: string | undefined,
  discoveryMod: SquireDiscoveryModule,
  markerMod: SquireManagedMarkerModule,
  rawEnv: NodeJS.ProcessEnv
): string {
  if (explicitEnvSocket) return explicitEnvSocket;
  const marker = markerMod.readBrokerUnitMarkerSync(profileDir);
  if (marker.kind === 'valid' && marker.marker.socket) {
    return marker.marker.socket;
  }
  return isolatedFallbackBrokerSocket(profileDir, discoveryMod, rawEnv);
}

async function isolatedResolveBrokerSocket(
  profileDir: string,
  explicitEnvSocket: string | undefined,
  discoveryMod: SquireDiscoveryModule,
  markerMod: SquireManagedMarkerModule,
  rawEnv: NodeJS.ProcessEnv
): Promise<string> {
  const path = isolatedBrokerSocketPath(profileDir, explicitEnvSocket, discoveryMod, markerMod, rawEnv);
  const defaultSock = discoveryMod.defaultBrokerSocket(profileDir);
  if (path !== defaultSock) return path;
  await ensurePrivateDirectory(dirname(path), {
    create: true,
    mode: 0,
    mask: 0o077,
    message: 'Broker socket directory must be owned by this user with mode 0700',
  });
  return path;
}

function assertIsolatedJoinProfile(
  profileDir: string,
  declared: SquireProfileAnchor,
  what: string,
  profileMod: SquireProfileModule,
  Refusal: typeof ClientSdk.BrokerRefusal
): void {
  const anchor = profileMod.profileDeviceAnchor(profileDir);
  if (
    anchor === null
    || anchor.dev !== declared.dev
    || anchor.ino !== declared.ino
    || anchor.name !== declared.name
  ) {
    throw new Refusal(
      'profile_mismatch',
      `Refusing to join the ${what}: it serves profile ${declared.name} `
      + `(${declared.dev}:${declared.ino}), not this profile `
      + `(${anchor === null ? 'unknown' : `${anchor.dev}:${anchor.ino}:${anchor.name}`})`
    );
  }
}

async function hasIsolatedNamedProfileBinding(
  accountId: string,
  profilesRootDir: string,
  profileMod: SquireProfileModule,
  accountBindingMod: SquireAccountBindingModule
): Promise<boolean> {
  const entries = await readdir(profilesRootDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try {
      const dir = profileMod.resolveNamedProfileDir(entry.name, { profilesRootDir });
      if ((await accountBindingMod.readBrokerAccountBinding(dir)) === accountId) {
        return true;
      }
    } catch { /* invalid or aliased profile entry */ }
  }
  return false;
}

async function assertIsolatedJoinAccount(
  profileDir: string,
  initialDeclared: string | null,
  options: { profile?: string; accountId?: string },
  what: string,
  profilesRootDir: string,
  profileMod: SquireProfileModule,
  accountBindingMod: SquireAccountBindingModule,
  Refusal: typeof ClientSdk.BrokerRefusal
): Promise<void> {
  let declared = initialDeclared;
  if (options.profile !== undefined) {
    const namedDir = profileMod.resolveNamedProfileDir(options.profile, { profilesRootDir });
    const target = await accountBindingMod.readBrokerAccountBinding(namedDir);
    if (target !== null) declared = target;
  }
  if (declared === null) return;
  const clientBinding = options.accountId
    ?? (await accountBindingMod.readBrokerAccountBinding(profileMod.profilePathIdentity(profileDir)));
  if (clientBinding !== declared && clientBinding && options.profile === undefined) {
    if (await hasIsolatedNamedProfileBinding(clientBinding, profilesRootDir, profileMod, accountBindingMod)) {
      return;
    }
  }
  if (clientBinding !== declared) {
    throw new Refusal(
      'account_mismatch',
      `Refusing to join the ${what}: it is bound to account ${declared ?? 'none'}, `
      + `but this client acts for ${clientBinding ?? 'none'}`
    );
  }
}

async function resolveValidatedBrokerTarget(
  profileDir: string,
  candidatePath: string,
  options: { profile?: string; accountId?: string },
  profilesRootDir: string,
  rawEnv: NodeJS.ProcessEnv,
  discoveryMod: SquireDiscoveryModule,
  markerMod: SquireManagedMarkerModule,
  profileMod: SquireProfileModule,
  accountBindingMod: SquireAccountBindingModule,
  Refusal: typeof ClientSdk.BrokerRefusal
): Promise<{ socket: string }> {
  const markerRead = await markerMod.readBrokerUnitMarkerAsync(profileDir);
  if (markerRead.kind === 'valid') {
    assertIsolatedJoinProfile(profileDir, markerRead.marker.profile, 'managed broker socket', profileMod, Refusal);
    await assertIsolatedJoinAccount(
      profileDir,
      markerRead.marker.accountBinding,
      options,
      'managed broker socket',
      profilesRootDir,
      profileMod,
      accountBindingMod,
      Refusal
    );
    return { socket: markerRead.marker.socket };
  }
  if (markerRead.kind === 'invalid') {
    return { socket: candidatePath };
  }
  const unit = isolatedReadSystemctlUnits(profileDir, discoveryMod, rawEnv);
  if (unit.state === 'live') {
    const unitProfile = discoveryMod.unitProfileDir(unit.unit);
    assertIsolatedJoinProfile(
      profileDir,
      profileMod.profileDeviceAnchor(unitProfile) ?? { dev: -1, ino: -1, name: '' },
      'managed broker unit',
      profileMod,
      Refusal
    );
    await assertIsolatedJoinAccount(
      profileDir,
      await accountBindingMod.readBrokerAccountBinding(profileMod.profilePathIdentity(unitProfile)),
      options,
      'managed broker unit',
      profilesRootDir,
      profileMod,
      accountBindingMod,
      Refusal
    );
    return { socket: unit.socket ?? candidatePath };
  }
  return { socket: candidatePath };
}

function spawnIsolatedOnDemandBroker(
  execPath: string,
  entryPath: string,
  profileDir: string,
  homeDir: string,
  rawEnv: NodeJS.ProcessEnv,
  launchProfile: string,
  profileMod: SquireProfileModule,
  logPath: string
) {
  mkdirSync(dirname(logPath), { recursive: true, mode: 0o700 });
  const logFd = openSync(logPath, 'w', 0o600);
  try {
    const env: NodeJS.ProcessEnv = { ...buildGruntSquireEnv(rawEnv, launchProfile), HOME: homeDir };
    delete env.TRUSTY_SQUIRE_BROKER_UNIT;
    delete env.INVOCATION_ID;
    env.TRUSTY_SQUIRE_PROFILE_DIR = profileMod.profilePathIdentity(profileDir);
    const child = spawn(execPath, [entryPath, 'broker'], {
      detached: true,
      stdio: ['ignore', logFd, logFd],
      env,
    });
    child.unref();
    return child;
  } finally {
    closeSync(logFd);
  }
}

function withoutDefaultProfile<T extends { profile?: unknown }>(replOpts: T | undefined): T | undefined {
  if (replOpts?.profile !== 'default') return replOpts;
  const { profile: _profile, ...rest } = replOpts;
  return rest as T;
}

function adaptDefaultProfileTransport(
  callerTransport: NonNullable<ClientSdk.OpenClientSessionOptions['transport']>
): NonNullable<ClientSdk.OpenClientSessionOptions['transport']> {
  return new Proxy({} as NonNullable<ClientSdk.OpenClientSessionOptions['transport']>, {
    get(_target, prop) {
      if (prop === 'openReplSession') {
        return (
          url: string,
          requestId?: Parameters<typeof callerTransport.openReplSession>[1],
          signal?: Parameters<typeof callerTransport.openReplSession>[2],
          notifyUser?: Parameters<typeof callerTransport.openReplSession>[3],
          replOpts?: Parameters<typeof callerTransport.openReplSession>[4]
        ) => {
          return callerTransport.openReplSession(url, requestId, signal, notifyUser, withoutDefaultProfile(replOpts));
        };
      }
      const value = Reflect.get(callerTransport, prop, callerTransport);
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(callerTransport) : value;
    },
    has(_target, prop) {
      return prop in callerTransport;
    },
  });
}

async function connectIsolatedBrokerSocket(
  socketPath: string,
  transportMod: SquireTransportModule,
  discoveryMod: SquireDiscoveryModule,
  Refusal: typeof ClientSdk.BrokerRefusal,
  signal?: AbortSignal
): Promise<SquireBrokerConnection> {
  const deadline = Date.now() + 10_000;
  let waitMs = 100;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    const remainingMs = Math.max(1, deadline - Date.now());
    try {
      return await transportMod.BrokerClient.connect(socketPath, {
        handshakeTimeoutMs: Math.min(remainingMs, 5_000),
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      signal?.throwIfAborted();
      if (discoveryMod.isUnavailable(error)) {
        await delay(Math.min(waitMs, Math.max(0, deadline - Date.now())), undefined, signal ? { signal } : undefined);
        waitMs = Math.min(waitMs * 2, 1_000);
        continue;
      }
      if (error instanceof Refusal && error.code === 'unauthorized') {
        throw new Refusal(error.code, `${error.message}. Upgrade and restart the broker user service; clients cannot replace a resident broker`);
      }
      throw error;
    }
  }
  throw new Refusal(
    'broker_unavailable',
    'Trusty Squire broker not running: socket unavailable after 10 seconds. Start or repair the broker user service, or re-run connect to install it; no operator command was dispatched'
  );
}

function createAccountFallbackGuard(account: ClientSdk.OpenClientSessionOptions['account']) {
  return {
    bind: async () => account !== undefined
      ? {
          account_id: account.accountId,
          agent_session_token: account.agentSessionToken,
          api_base_url: account.apiBaseUrl,
          registry_base_url: '',
          agent_identity: 'grunt setup',
          paired_at: new Date().toISOString(),
          saved_at: new Date().toISOString(),
        }
      : null,
  };
}

/** The account a named profile is bound to; undefined only when the profile has no binding file. */
async function readNamedProfileBoundAccount(profilesRootDir: string, slug: string): Promise<string | undefined> {
  const invalid = () => new Error(`Profile "${slug}" has an invalid Trusty Squire account binding`);
  const unsafe = `Profile "${slug}" has an unsafe Trusty Squire account binding`;
  const missing = Symbol('missing');
  const raw = await readPrivateJson(join(profilesRootDir, slug, 'trusty-squire-broker-account.json'), {
    mode: 0,
    mask: 0o077,
    maxBytes: 4096,
    message: unsafe,
    rawOpenErrors: true,
  }).catch(error => {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return missing;
    if (error instanceof SyntaxError) throw invalid();
    throw code === undefined ? error : new Error(unsafe, { cause: error });
  });
  if (raw === missing) return undefined;
  const binding = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as { version?: unknown; accountId?: unknown } : {};
  if (binding.version !== 1 || typeof binding.accountId !== 'string' || !binding.accountId) throw invalid();
  return binding.accountId;
}

function createProfileAwareOpenSession(
  candidate: ResolvedSquirePackage,
  client: typeof ClientSdk,
  rawEnv: NodeJS.ProcessEnv,
  resolvedProfile: string,
  execPath: string
): OpenSignupBrowser {
  const distDir = dirname(candidate.clientEntry);
  const hasRealRuntime = existsSync(join(distDir, 'session-guard.js'))
    && existsSync(join(distDir, 'session.js'))
    && existsSync(join(distDir, 'bot', 'broker', 'forwarder.js'))
    && existsSync(join(distDir, 'bot', 'broker', 'discovery.js'))
    && existsSync(join(distDir, 'bot', 'broker', 'managed-marker.js'))
    && existsSync(join(distDir, 'bot', 'broker', 'account-binding.js'))
    && existsSync(join(distDir, 'bot', 'broker', 'mcp-socket-path.js'))
    && existsSync(join(distDir, 'bot', 'broker', 'on-demand.js'))
    && existsSync(join(distDir, 'bot', 'broker', 'transport.js'))
    && existsSync(join(distDir, 'bot', 'profile.js'));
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

    const [
      profileEnv,
      sessionMod,
      sessionGuardMod,
      forwarderMod,
      discoveryMod,
      markerMod,
      accountBindingMod,
      mcpSocketPathMod,
      onDemandMod,
      transportMod,
      profileMod,
    ] = await Promise.all([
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
      import(pathToFileURL(join(distDir, 'bot', 'broker', 'forwarder.js')).href) as Promise<SquireForwarderModule>,
      import(pathToFileURL(join(distDir, 'bot', 'broker', 'discovery.js')).href) as Promise<SquireDiscoveryModule>,
      import(pathToFileURL(join(distDir, 'bot', 'broker', 'managed-marker.js')).href) as Promise<SquireManagedMarkerModule>,
      import(pathToFileURL(join(distDir, 'bot', 'broker', 'account-binding.js')).href) as Promise<SquireAccountBindingModule>,
      import(pathToFileURL(join(distDir, 'bot', 'broker', 'mcp-socket-path.js')).href) as Promise<SquireMcpSocketPathModule>,
      import(pathToFileURL(join(distDir, 'bot', 'broker', 'on-demand.js')).href) as Promise<SquireOnDemandModule>,
      import(pathToFileURL(join(distDir, 'bot', 'broker', 'transport.js')).href) as Promise<SquireTransportModule>,
      import(pathToFileURL(join(distDir, 'bot', 'profile.js')).href) as Promise<SquireProfileModule>,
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

    const effectiveSocket = session.socketPath ?? configuredSocket;
    const effectiveGuard = (guard ?? createAccountFallbackGuard(session.account)) as {
      bind(): Promise<Record<string, unknown> | null>;
    };

    let ownedForwarder: SquireForwarderInstance | undefined;
    let effectiveTransport = session.transport;
    if (effectiveTransport === undefined) {
      const initialSocket = session.socketPath
        ?? await isolatedResolveBrokerSocket(rootChromeProfileDir, configuredSocket, discoveryMod, markerMod, rawEnv);
      class IsolatedOperatorForwarder extends forwarderMod.OperatorForwarder {
        override connect(wireProfile?: string) {
          if (this.connection === undefined) {
            this.connecting = true;
            this.connection = (async () => {
              const boundSession = await this.guard.bind();
              const joinAccountId = typeof boundSession?.account_id === 'string' && boundSession.account_id.length > 0
                ? boundSession.account_id
                : undefined;
              profileMod.ensureProfileDeviceAnchor(rootChromeProfileDir);
              const candidateSocket = session.socketPath
                ?? await isolatedResolveBrokerSocket(rootChromeProfileDir, configuredSocket, discoveryMod, markerMod, rawEnv);
              const { socket } = await resolveValidatedBrokerTarget(
                rootChromeProfileDir,
                candidateSocket,
                {
                  ...(wireProfile !== undefined ? { profile: wireProfile } : {}),
                  ...(joinAccountId !== undefined ? { accountId: joinAccountId } : {}),
                },
                profilesRootDir,
                rawEnv,
                discoveryMod,
                markerMod,
                profileMod,
                accountBindingMod,
                client.BrokerRefusal
              );
              const expectedBrokerSock = isolatedBrokerSocketPath(
                rootChromeProfileDir,
                configuredSocket,
                discoveryMod,
                markerMod,
                rawEnv
              );
              if (socket === expectedBrokerSock) {
                if (
                  isolatedReadSystemctlUnits(rootChromeProfileDir, discoveryMod, rawEnv).state !== 'live'
                  && !(await discoveryMod.liveUnixSocket(socket, session.signal))
                ) {
                  const mcpSock = rawEnv.TRUSTY_SQUIRE_MCP_SOCKET?.trim()
                    || mcpSocketPathMod.sharedMcpSocketPath(homeDir, rootChromeProfileDir);
                  await onDemandMod.ensureOnDemandBroker(
                    rootChromeProfileDir,
                    { wire: expectedBrokerSock, mcp: mcpSock },
                    {
                      ...(session.signal ? { signal: session.signal } : {}),
                      deps: {
                        managerAvailable: () => isolatedUserServiceManagerAvailable(rawEnv),
                        spawnBroker: spawnOpts => spawnIsolatedOnDemandBroker(
                          execPath,
                          existsSync(candidate.binPath) ? candidate.binPath : spawnOpts.entry,
                          rootChromeProfileDir,
                          homeDir,
                          rawEnv,
                          effectiveProfile ?? resolvedProfile,
                          profileMod,
                          spawnOpts.logPath
                        ),
                      },
                    }
                  );
                }
              }
              const connected = await connectIsolatedBrokerSocket(
                socket,
                transportMod,
                discoveryMod,
                client.BrokerRefusal,
                session.signal
              );
              this.client = connected;
              return connected;
            })().finally(() => {
              this.connecting = false;
            });
          }
          return this.connection;
        }
        override async openReplSession(
          url: string,
          requestId?: string,
          signal?: AbortSignal,
          notifyUser?: unknown,
          replOpts?: Record<string, unknown>
        ) {
          return super.openReplSession(url, requestId, signal, notifyUser, withoutDefaultProfile(replOpts));
        }
      }
      ownedForwarder = new IsolatedOperatorForwarder(initialSocket, effectiveGuard);
      effectiveTransport = ownedForwarder as unknown as NonNullable<ClientSdk.OpenClientSessionOptions['transport']>;
    } else if (effectiveProfile === 'default') {
      effectiveTransport = adaptDefaultProfileTransport(effectiveTransport);
    }

    const nextOptions: Record<string, unknown> = {
      ...session,
      guard: effectiveGuard,
      transport: effectiveTransport,
    };
    if (session.ephemeral === true) {
      delete nextOptions.profile;
    } else {
      // Passing 'default' explicitly keeps client.openSession from consulting process.env.TRUSTY_SQUIRE_PROFILE.
      nextOptions.profile = validatedNamedProfile ?? 'default';
    }
    if (effectiveSocket !== undefined) {
      nextOptions.socketPath = effectiveSocket;
    }

    let opened: ClientSdk.SquireClientSession;
    try {
      opened = await client.openSession(nextOptions as unknown as ClientSdk.OpenClientSessionOptions);
    } catch (error) {
      await ownedForwarder?.close().catch(() => {});
      throw error;
    }
    if (!ownedForwarder) return opened;
    const forwarder = ownedForwarder;
    const origClose = opened.close.bind(opened);
    const origHandoff = opened.handoff.bind(opened);
    return {
      ...opened,
      handoff: async opts => {
        try {
          return await origHandoff(opts);
        } finally {
          await forwarder.close().catch(() => {});
        }
      },
      close: async opts => {
        try {
          await origClose(opts);
        } finally {
          await forwarder.close().catch(() => {});
        }
      },
    };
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
  const snapshotEnv: NodeJS.ProcessEnv = { ...(options.env ?? process.env) };
  const resolvedOptions: SquireResolutionOptions = { ...options, env: snapshotEnv };
  const { entry: candidate, client } = await loadSquireClient(input.directory, resolvedOptions);
  input.signal.throwIfAborted();
  const profile = resolveGruntSquireProfile(snapshotEnv);
  const childEnv = buildGruntSquireEnv(snapshotEnv, profile);
  const vaultOptions: SquireResolutionOptions = { ...resolvedOptions, env: childEnv };
  const openVault = () => openSquireVault(candidate, vaultOptions, profile);
  const openSession = createProfileAwareOpenSession(
    candidate,
    client,
    snapshotEnv,
    profile,
    resolvedOptions.execPath ?? process.execPath
  );
  const socketPath = snapshotEnv.TRUSTY_SQUIRE_BROKER_SOCKET?.trim() || undefined;
  if (socketPath) {
    await verifyLiveBrokerCompatibility(candidate, client, snapshotEnv, profile, input.signal);
    return { state: 'existing', openSession, openVault };
  }

  await verifyLiveBrokerCompatibility(candidate, client, snapshotEnv, profile, input.signal);
  input.onBrokerStart?.();
  let notified = false;
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(600000)]);
  const agentsModulePath = join(dirname(candidate.binPath), 'install', 'agents.js');
  const preloadArgs = existsSync(agentsModulePath) ? ['--import', skipHarnessPreloadUrl(agentsModulePath)] : [];
  while (true) {
    signal.throwIfAborted();
    const env = {
      ...childEnv,
      TRUSTY_SQUIRE_SKIP_VERSION_CHECK: '1',
    };
    const args = [
      ...preloadArgs,
      candidate.binPath,
      'connect',
      '--json',
    ];
    if (input.noHuman) args.push('--skip-browser');
    const output = await connectOutput(resolvedOptions.execPath ?? process.execPath, args, env, signal).catch((error: unknown) => {
      signal.throwIfAborted();
      if (error instanceof SquireNativeCrashError) throw error;
      throw new Error(`Could not run Squire connect: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    });
    const reports = output.split('\n').flatMap(line => {
      try { return [JSON.parse(line) as ConnectReport]; } catch { return []; }
    });
    if (reports.some(report => report?.state === 'connected' && report.account?.providers?.includes('google'))) {
      await verifyLiveBrokerCompatibility(candidate, client, snapshotEnv, profile, signal);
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
