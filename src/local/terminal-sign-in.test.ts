import { expect, it, vi } from 'vitest';
import type { DeclarativeAppAuth } from '../registry.js';
import { runTerminalSignIn } from './terminal-sign-in.js';

const auth: Extract<DeclarativeAppAuth, { type: 'terminal' }> = {
  type: 'terminal', command: [], authFile: 'login-state',
  steps: [
    { waitFor: '^Provider menu$', type: { text: 'connect' } },
    { waitFor: '^Key:', type: { vault: 'sample' }, submit: false },
    { waitFor: '^Key:', submit: true },
    { waitFor: '^Connected$' }
  ],
  errorPattern: '^Invalid key:'
};

function fakePane(...screens: string[]) {
  return {
    screen: async () => screens.length > 1 ? screens.shift()! : screens[0]!,
    state: async () => ({ exited: false, succeeded: false, pasteReady: false, activity: 0, output: '' }),
    submit: vi.fn(async (_value: string, _enter?: boolean) => {})
  };
}

it('types each terminal input after its screen appears, with a separate Enter when requested', async () => {
  const pane = fakePane('Booting', 'Provider menu', 'Key:', 'Key:', 'Connected');
  const readKey = vi.fn(async () => 'test\r\nkey\t\x1b\x7f\x9f');
  const openBrowser = vi.fn();
  await runTerminalSignIn('sample', auth, pane, AbortSignal.timeout(2000), readKey, openBrowser);
  expect(readKey.mock.calls).toEqual([['sample']]);
  expect(pane.submit.mock.calls).toEqual([['connect', true], ['testkey', false], ['', true]]);
  expect(openBrowser).not.toHaveBeenCalled();
});

it('reports a terminal rejection without including the echoed vault key', async () => {
  const secret = 'fixture-private-API-key';
  const pane = fakePane('Provider menu', 'Key:', 'Key:', `Invalid key: ${secret}\nConnected`);
  await expect(runTerminalSignIn('sample', auth, pane, AbortSignal.timeout(2000), async () => secret, vi.fn()))
    .rejects.toThrow(/^sample terminal rejected sign-in$/);
});

it('times out at terminal confirmation even after the browser was opened', async () => {
  const pane = fakePane('https://login.example.com/pair');
  const openBrowser = vi.fn(() => true);
  await expect(runTerminalSignIn('sample', {
    ...auth, stepTimeoutMs: 100,
    steps: [{ waitFor: 'login[.]example[.]com', openBrowser: true }, { waitFor: 'Connected' }]
  }, pane, AbortSignal.timeout(2000), vi.fn(), openBrowser)).rejects.toThrow('timed out waiting for step 2');
  expect(openBrowser).toHaveBeenCalledTimes(1);
  expect(pane.submit).not.toHaveBeenCalled();
});
