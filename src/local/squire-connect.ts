import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type * as ClientSdk from '@trusty-squire/mcp/client';
import { SQUIRE_UPDATE_COMMAND, withRunHint } from './dependency-hints.js';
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

async function openSquireVault(candidate: ResolvedSquirePackage, options: SquireResolutionOptions) {
  const rawEnv = options.env ?? process.env;
  const profile = resolveGruntSquireProfile(rawEnv);
  const env = sanitizeSquireEnv(rawEnv);
  const transport = new StdioClientTransport({
    command: options.execPath ?? process.execPath,
    args: [candidate.binPath, 'server'],
    env: {
      ...Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
      TRUSTY_SQUIRE_AGENT_IDENTITY: 'grunt setup',
      TRUSTY_SQUIRE_PROFILE: profile,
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
export const SQUIRE_CLIENT_TOO_OLD = withRunHint('Trusty Squire must support the native browser client.', SQUIRE_UPDATE_COMMAND, 'npx usegrunt setup');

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
  const socketPath = rawEnv.TRUSTY_SQUIRE_BROKER_SOCKET ?? process.env.TRUSTY_SQUIRE_BROKER_SOCKET;
  const openSession: OpenSignupBrowser = session => client.openSession({
    ...(profile !== 'default' && session.ephemeral !== true ? { profile } : {}),
    ...session,
    ...(socketPath ? { socketPath } : {}),
  });
  if (socketPath) {
    return { state: 'existing', openSession };
  }

  input.onBrokerStart?.();
  let notified = false;
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(600000)]);
  while (true) {
    signal.throwIfAborted();
    const env = {
      ...sanitizeSquireEnv(options.env ?? process.env),
      TRUSTY_SQUIRE_PROFILE: profile,
      TRUSTY_SQUIRE_SKIP_VERSION_CHECK: '1',
    };
    const args = [
      candidate.binPath,
      'connect',
      ...(profile === 'default' ? ['--target=opencode'] : []),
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
