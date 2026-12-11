import { historicalRegistry } from './fixtures/declarative-transport.js';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SignupSession } from '@trusty-squire/mcp/signup';
import { signupDriver } from './harnesses.js';
import { SourceError } from './source-contract.js';
import { BrowserSquire, FREE_PLAN_ONLY } from './setup.js';

let directory: string;
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), 'signup-recovery-')); vi.stubEnv('GRUNT_SQUIRE_AUTO_UPDATE', '0'); });
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); await rm(directory, { recursive: true, force: true }); });

type Args = Record<string, unknown>;
const unsure = (options: Record<string, string>) => ({ status: 'low_confidence', session_id: 'tab', question: 'Choose one current target key, or DONE, BLOCKED, NONE_OF_THESE, or WAIT.', options });

it('fills a supplied email once when an unsure drive offers its field', async () => {
  const squire = new BrowserSquire({ registry: historicalRegistry, directory });
  const drives: Args[] = [];
  vi.spyOn(squire, 'call').mockImplementation(async (name, args) => {
    if (name !== 'operate_drive') return {};
    drives.push(args);
    return drives.length === 1
      ? unsure({ kemail_use_an_address: 'Email Use an address that can receive mail.', klost_your_key: 'Lost your key? Get a new one by email.', WAIT: 'Wait' })
      : { status: 'complete', session_id: 'tab' };
  });
  await squire.signup('100milionseek', 'https://100milionseek.top/signup', 'Create a free key', { email: 'person@example.com' });
  expect(drives[0]!.facts).toMatchObject({ email: 'person@example.com' });
  expect(drives[1]!.answer).toBe('kemail_use_an_address');
  await squire.close();
});

it('leaves a provider control on an unsure drive to the drive model', async () => {
  const squire = new BrowserSquire({ registry: historicalRegistry, directory, background: true });
  const answers: unknown[] = [];
  let turn = 0;
  vi.spyOn(squire, 'call').mockImplementation(async (name, args) => {
    if (name !== 'operate_drive') return {};
    answers.push(args.answer);
    turn++;
    if (turn === 1) return unsure({ kcreate_my_key_v_offscreen: 'Create my key', WAIT: 'Wait' });
    if (turn === 2) return unsure({ kcreate_my_key_v_offscreen: 'Create my key', kcopy_key_b: 'Copy key' });
    return { status: 'complete', session_id: 'tab' };
  });
  await squire.signup('100milionseek', 'https://100milionseek.top/signup', 'Create a free key');
  // Grunt carries no per-provider control list: it never answers for the model.
  expect(answers).toEqual([undefined, undefined, undefined]);
  await squire.close();
});

it.each([
  ['lists no admitted models', ''],
  ['lists a model whose request fails', 'opencode big-pickle 32K']
])('uses the same background signup session for OAuth when an installed harness %s', async (_scenario, listing) => {
  await writeFile(join(directory, 'pi'), '#!/bin/sh\n', { mode: 0o755 });
  vi.stubEnv('PATH', directory);
  vi.stubEnv('GRUNT_CONFIG_DIR', directory);
  vi.stubEnv('PI_CODING_AGENT_DIR', join(directory, 'pi-agent'));
  const run = vi.fn(async (_binary: string, args: string[]) => {
    if (args.includes('--list-models')) return `provider model context\n${listing}`;
    throw new SourceError('upstream', 'synthetic model request failed');
  });
  const agent = await signupDriver(19878, { routed: false, openCode: false, run });
  expect(agent).toBeDefined();
  const squire = new BrowserSquire({ registry: historicalRegistry, directory, background: true, agent: agent! });
  let drives = 0;
  const call = vi.spyOn(squire, 'call').mockImplementation(async (name, args) => {
    if (name !== 'operate_drive') return {};
    if (++drives === 2) return { status: 'budget', session_id: 'tab' };
    if (args.answer === 'google') return { status: 'complete', session_id: 'tab' };
    return unsure(drives === 1 ? {} : { google: 'Sign in with Google' });
  });
  try {
    await squire.signup('100milionseek', 'https://100milionseek.top/signup', 'Check the free plan');
    expect(run).toHaveBeenNthCalledWith(1, 'pi', ['--offline', '--list-models'], expect.any(Object), 45000, expect.any(Object));
    expect(run).toHaveBeenCalledTimes(listing ? 2 : 1);
    expect(call).toHaveBeenCalledWith('operate_drive', expect.objectContaining({ session_id: 'tab', answer: 'google' }));
    expect(squire.signupFailure('100milionseek')).toBeUndefined();
  } finally {
    await squire.close();
  }
});

it('never presses an undocumented or paid control on an unsure drive', async () => {
  const squire = new BrowserSquire({ registry: historicalRegistry, directory, background: true });
  const answers: unknown[] = [];
  vi.spyOn(squire, 'call').mockImplementation(async (name, args) => {
    if (name !== 'operate_drive') return {};
    answers.push(args.answer);
    return unsure({ kbuy_a_pass: 'Create my key with a paid pass', kget_30_days: 'Get 30 days for $69.99' });
  });
  await expect(squire.signup('perch', 'https://chat.perchai.app/', 'Check the free plan')).rejects.toThrow('recovery limit');
  expect(answers.filter(Boolean)).toEqual([]);
  await squire.close();
});

it('observes after an unfinished turn so Squire can solve a gated CAPTCHA, unless an operator drives', async () => {
  const squire = new BrowserSquire({ registry: historicalRegistry, directory, background: true });
  const calls: string[] = [];
  vi.spyOn(squire, 'call').mockImplementation(async name => {
    calls.push(name);
    if (name !== 'operate_drive') return {};
    return calls.filter(item => item === 'operate_drive').length === 1 ? unsure({ WAIT: 'Wait' }) : { status: 'complete', session_id: 'tab' };
  });
  await squire.signup('100milionseek', 'https://100milionseek.top/signup', 'Create a free key');
  expect(calls).toEqual(['operate_drive', 'operate_observe', 'operate_drive', 'operate_finish']);
  await squire.close();
  // An operator observes the page itself; Grunt adds no observation of its own.
  const driven = new BrowserSquire({ registry: historicalRegistry, directory, background: true });
  const operatorCalls: string[] = [];
  vi.spyOn(driven, 'call').mockImplementation(async name => {
    operatorCalls.push(name);
    if (name !== 'operate_drive') return {};
    return operatorCalls.filter(item => item === 'operate_drive').length === 1 ? unsure({ WAIT: 'Wait' }) : { status: 'complete', session_id: 'tab' };
  });
  driven.useSignupAgent(async agent => { await agent.call('operate_drive', {}); });
  await driven.signup('100milionseek', 'https://100milionseek.top/signup', 'Create a free key');
  expect(operatorCalls).not.toContain('operate_observe');
  await driven.close();
});

it('hands no provider capture pointers to the embedded drive', async () => {
  const session: SignupSession = { apiBaseUrl: 'https://api.example.test', registryBaseUrl: 'https://registry.example.test', accountId: 'a', agentSessionToken: 't', machineToken: 'm', savedAt: new Date().toISOString() };
  const drive = vi.fn(async (_options: Record<string, unknown>) => ({ status: 'completed' as const, service: '100milionseek', url: 'https://100milionseek.top/signup', captured: false, credentials: [] }));
  const createSignupSession = vi.fn(async () => ({ service: '100milionseek', sessionId: 's', currentUrl: null, closed: false, credentials: [], drive, click: vi.fn(), observe: vi.fn(), close: vi.fn(async () => {}) }));
  const squire = new BrowserSquire({ registry: historicalRegistry, directory, embeddedRuntime: { createSignupSession: createSignupSession as never } });
  (squire as unknown as { signupSession: SignupSession }).signupSession = session;
  for (const [service, url] of [['100milionseek', 'https://100milionseek.top/signup'], ['pollinations', 'https://enter.pollinations.ai/keys'], ['zro', 'https://zro.moonmath.ai/overview']] as const) {
    const result = await squire.call('operate_drive', { service, url, goal: 'Create a free key' });
    // One embedded session holds Grunt's signup turn; finish it before the next provider.
    await squire.call('operate_finish', { session_id: result.session_id });
  }
  expect(drive).toHaveBeenCalledTimes(3);
  // The drive model points at the shown key itself.
  for (const [options] of drive.mock.calls) expect(options).not.toHaveProperty('captureSource');
  await squire.close();
});

it('stops at once when Squire waits on verification mail this session may not read', async () => {
  const waiting = { status: 'budget', session_id: 'tab', reason: 'drive budget ended while waiting for verification mail' };
  for (const consent of [false, true]) {
    const squire = new BrowserSquire({ registry: historicalRegistry, directory, background: true });
    (squire as unknown as { signupSession: Partial<SignupSession> }).signupSession = { consentOperatorInboxOtp: consent };
    let drives = 0;
    vi.spyOn(squire, 'call').mockImplementation(async name => {
      if (name !== 'operate_drive') return {};
      return ++drives < 3 ? waiting : { status: 'complete', session_id: 'tab' };
    });
    const run = squire.signup('openference', 'https://openference.com/register', 'Create a free key');
    if (consent) await run;
    else await expect(run).rejects.toThrow('verification email needs inbox consent');
    // With consent the drive resumes polling; without it there is nothing to wait for.
    expect(drives).toBe(consent ? 3 : 1);
    await squire.close();
  }
});

it('offers a supplied device code under the page code field label once', async () => {
  const squire = new BrowserSquire({ registry: historicalRegistry, directory, background: true });
  const drives: Args[] = [];
  vi.spyOn(squire, 'call').mockImplementation(async (name, args) => {
    if (name !== 'operate_drive') return {};
    drives.push(structuredClone(args));
    return drives.length < 3
      ? { ...unsure({ WAIT: 'Wait' }), observation: { url: 'https://cli.example.test/device', safe_table: [['e1', 't', '@code-shown-in-your-terminal|w=9|ph=ABCD-EFGH'], ['e2', 'b', '@approve']] } }
      : { status: 'complete', session_id: 'tab' };
  });
  await squire.signup('omi', 'https://cli.example.test/device', 'Approve the CLI sign-in', { user_code: 'ABCD-EFGH' });
  expect(drives[0]!.facts).not.toHaveProperty('code-shown-in-your-terminal');
  expect(drives[1]!.facts).toMatchObject({ 'code-shown-in-your-terminal': 'ABCD-EFGH', user_code: 'ABCD-EFGH' });
  await squire.close();
});

it('ends every signup and account-check goal, custom or default, with the free-plan-only rule', async () => {
  const squire = new BrowserSquire({ registry: historicalRegistry, directory, background: true });
  const goals: unknown[] = [];
  vi.spyOn(squire, 'call').mockImplementation(async (name, args) => {
    if (name !== 'operate_drive') return {};
    goals.push(args.goal);
    return { status: 'complete', session_id: 'tab' };
  });
  await squire.signup('perch', 'https://chat.perchai.app/', 'Check that the signed-in account is on the free Starter plan');
  await squire.runs.start({ service: 'kilo' } as Parameters<typeof squire.runs.start>[0]);
  expect(goals).toHaveLength(2);
  for (const goal of goals) expect(String(goal).endsWith(FREE_PLAN_ONLY)).toBe(true);
  expect(FREE_PLAN_ONLY).toBe(' Never start a purchase, upgrade or paid trial: only the free plan is wanted.');
  await squire.close();
});
