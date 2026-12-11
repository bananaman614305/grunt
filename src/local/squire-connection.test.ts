import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { writeSignupSession } from '@trusty-squire/mcp/signup';
import type { SignupSession } from '@trusty-squire/mcp/signup';
import { BrowserSquire } from './setup.js';
import { setupFailureReason } from './setup-failure.js';
import { GRUNT_SIGNUP_SESSION_FILE } from './signup-mcp.js';

let dir: string;
const sampleSession: SignupSession = {
  apiBaseUrl: 'https://trusty-squire-api.fly.dev',
  accountId: 'acct_embedded_test',
  agentSessionToken: 'tok_embedded_session_secret_value',
  machineToken: 'mach_embedded_token_secret_value',
  savedAt: '2026-11-26T00:00:00.000Z',
  consentOperatorInboxOtp: true
};

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'grunt-squire-connection-'));
  vi.stubEnv('GRUNT_CONFIG_DIR', dir);
  vi.stubEnv('GRUNT_SETUP_NO_HUMAN', '');
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

it('connects through the machine broker with no Grunt browser profile', async () => {
  const ensureSession = vi.fn(async (options: Record<string, unknown>) => {
    expect(options).not.toHaveProperty('profileDir');
    expect(options.sessionPath).toBe(join(dir, GRUNT_SIGNUP_SESSION_FILE));
    expect(options.agentIdentity).toBe('grunt');
    expect(options.consentOperatorInboxOtp).toBe(true);
    return {
      status: 'already_connected' as const,
      session: sampleSession,
      providers: ['google' as const],
      browserLocation: { kind: 'none' as const }
    };
  });

  const squire = new BrowserSquire({ directory: dir, embeddedRuntime: { ensureSession } });
  await squire.connect();
  expect(squire.connectState).toBe('existing');
  expect(ensureSession).toHaveBeenCalledOnce();
  await squire.close();
});

it('stops before a new interactive sign-in when GRUNT_SETUP_NO_HUMAN=1 and no session is live', async () => {
  vi.stubEnv('GRUNT_SETUP_NO_HUMAN', '1');
  // The kit finds no live session (Grunt's or the profile's account), so it
  // starts a sign-in, which begins by issuing a machine token.
  const ensureSession = vi.fn(async (_options: unknown, runtime?: { issueMachineToken?: (...args: never[]) => Promise<unknown> }) => {
    await runtime!.issueMachineToken!();
    throw new Error('unreachable');
  });
  const squire = new BrowserSquire({ directory: dir, embeddedRuntime: { ensureSession } });
  await expect(squire.connect()).rejects.toThrow('Squire login needs human verification; stopped before onboarding');
  expect(ensureSession).toHaveBeenCalledOnce();
  await squire.close();
});

it('establishes a fresh browser signup connection before opening a provider', async () => {
  const ensureSession = vi.fn(async () => ({
    status: 'already_connected' as const, session: sampleSession, providers: ['google' as const],
    browserLocation: { kind: 'none' as const }
  }));
  const createSignupSession = vi.fn(async (options: { session?: SignupSession }) => {
    expect(options.session).toEqual(sampleSession);
    throw new Error('stop after opening the provider');
  });
  const squire = new BrowserSquire({ directory: dir, embeddedRuntime: { ensureSession, createSignupSession } });
  try {
    await expect(squire.call('operate_drive', { service: 'zro', url: 'https://example.com' })).rejects.toThrow('Squire operate_drive is unavailable');
    expect(ensureSession).toHaveBeenCalledOnce();
    expect(createSignupSession).toHaveBeenCalledOnce();
  } finally {
    await squire.close();
  }
});

it('reports the shared sign-in blocker separately from provider setup', async () => {
  const ensureSession = vi.fn(async (_options: unknown, runtime?: { issueMachineToken?: (...args: never[]) => Promise<unknown> }) => {
    await runtime!.issueMachineToken!();
    throw new Error('unreachable');
  });
  const createSignupSession = vi.fn();
  const squire = new BrowserSquire({ directory: dir, background: true, embeddedRuntime: { ensureSession, createSignupSession } });
  try {
    const reason = await squire.call('operate_drive', { service: 'zro', url: 'https://example.com' })
      .then(() => undefined, setupFailureReason);
    expect(reason).toBe('Squire sign-in required');
    expect(createSignupSession).not.toHaveBeenCalled();
    expect(setupFailureReason(new Error('noVNC attach: x11vnc exited before becoming ready'))).toBe('Squire sign-in browser unavailable');
  } finally {
    await squire.close();
  }
});

it('reuses a live session when GRUNT_SETUP_NO_HUMAN=1 without starting a browser ceremony', async () => {
  vi.stubEnv('GRUNT_SETUP_NO_HUMAN', '1');
  await writeSignupSession(join(dir, GRUNT_SIGNUP_SESSION_FILE), sampleSession);

  const ensureSession = vi.fn(async (_options: unknown, runtime?: { issueMachineToken?: unknown }) => {
    expect(runtime?.issueMachineToken).toBeTypeOf('function');
    return {
      status: 'already_connected' as const,
      session: sampleSession,
      providers: ['google' as const],
      browserLocation: { kind: 'none' as const }
    };
  });
  const squire = new BrowserSquire({ directory: dir, embeddedRuntime: { ensureSession } });
  await squire.connect();
  expect(squire.connectState).toBe('existing');
  expect(ensureSession).toHaveBeenCalledOnce();
  await squire.close();
});

const secrets = [
  'sk-fake-short-secret',
  'gsk_fake_short_secret',
  'ghp_fake_short_secret',
  'eyJfake.short.signature.payload',
  'fake-bearer-token',
  'a'.repeat(40)
];

it('redacts secrets and bounds embedded sign-in errors to a single clean line', async () => {
  const dirtyReason = `Embedded sign-in failed:\n${secrets.slice(0, 4).join(' ')} Bearer ${secrets[4]} ${secrets[5]} ${'more detail '.repeat(40)}`;
  const ensureSession = vi.fn(async () => ({
    status: 'timed_out' as const,
    confirmUrl: 'https://trusty-squire.example/confirm',
    browserLocation: { kind: 'host_screen' as const },
    reason: dirtyReason
  }));
  const squire = new BrowserSquire({ directory: dir, embeddedRuntime: { ensureSession } });
  const error = await squire.connect().then(() => undefined, err => err as Error);
  expect(error).toBeInstanceOf(Error);
  expect(error!.message).toContain('Could not connect Grunt embedded signup session');
  expect(error!.message).toContain('[redacted]');
  expect(error!.message).not.toMatch(/[\r\n]/);
  expect(error!.message.length).toBeLessThanOrEqual(300);
  for (const secret of secrets) {
    expect(error!.message).not.toContain(secret);
  }
  await squire.close();
});
