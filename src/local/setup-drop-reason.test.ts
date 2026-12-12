import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { OpenClientSessionOptions, SquireClientSession } from '@trusty-squire/mcp/client';
import { BrowserSquire, setupProviders } from './setup.js';
import { readProviderRefusal } from './provider-refusal.js';

it.each([
  { provider: 'beatapi', url: 'https://beatapi.io/dashboard/apikeys', notice: 'Free credit abuse across multiple accounts' },
  { provider: 'openference', url: 'https://openference.com/login?error=account_suspended', notice: '' },
])('records the native $provider account refusal and skips an ordinary retry', async ({ provider, url, notice }) => {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-native-drop-test-'));
  const close = vi.fn(async () => {});
  const chooserUrl = 'https://accounts.google.com/AccountChooser';
  const openSession = vi.fn(async (input: OpenClientSessionOptions) => ({
    currentPage: async () => ({
      ok: true, result: { contextId: 'c', pageId: 'p', docGen: 1,
        url: input.url === chooserUrl ? 'https://accounts.google.com/signin' : input.url, origin: new URL(input.url).origin },
    }),
    pages: async () => ({ ok: true, result: [] }),
    observe: async () => ({ ok: true, result: { elements: [], notices: [{ text: notice }] } }),
    close,
  }) as unknown as SquireClientSession);
  const squire = new BrowserSquire({ directory, signupRuntime: { connect: async () => ({ state: 'existing', openSession }) } });
  try {
    const signup = () => squire.signup(provider, url, 'Capture one API key.');
    await expect(signup()).rejects.toThrow(`${provider} refused this account`);
    await expect(readProviderRefusal(directory, provider)).resolves.toMatchObject({ reason: 'account banned' });
    await expect(signup()).rejects.toThrow(`usegrunt add ${provider} --force`);
    expect(openSession.mock.calls.map(([input]) => input.url)).toEqual([chooserUrl, url]);
    expect(close).toHaveBeenCalledTimes(2);
  } finally { await squire.close(); await rm(directory, { recursive: true, force: true }); }
});

it.each(['swordfish', 'Swordfish', 'correct horse battery staple'])(
  'omits secret key prose containing %s from the provisioning notification', async secret => {
    const directory = await mkdtemp(join(tmpdir(), 'grunt-native-notification-test-'));
    const squire = new BrowserSquire({ directory });
    const addGrant = vi.fn();
    const notify = vi.fn();
    vi.spyOn(squire.runs, 'start').mockResolvedValue({ run: { id: 'zro', state: 'dropped' }, decision: 'drop',
      reason: `Provider denied automated signup. API key ${secret} was rejected` });
    try {
      await expect(setupProviders(squire, { addGrant }, { providers: ['zro'], notify, directory }))
        .resolves.toMatchObject({ dropped: ['zro'] });
      const output = notify.mock.calls.flat().join('\n');
      expect(output).toContain('Provider denied automated signup');
      expect(output).not.toContain(secret);
      expect(addGrant).not.toHaveBeenCalled();
    } finally { await squire.close(); await rm(directory, { recursive: true, force: true }); }
  },
);
