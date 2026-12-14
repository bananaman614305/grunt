import { mkdtemp, readFile, readdir, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { OpenClientSessionOptions, SquireClientSession } from '@trusty-squire/mcp/client';
import { driveSignupBrowser, readSignupEmail } from './signup-browser.js';
import { SIGNUP_KEY_LIST_PAGES } from './setup.js';
import type { SignupBrowserInput } from './signup-browser.js';
import { readOpenCodeCatalog } from './opencode-catalog.js';
import { setupFailureReason } from './setup-failure.js';
import { BrowserSquire } from './setup.js';
import { SignupModels } from './signup-models.js';
import { readVaultGrant } from './vault.js';

const origin = 'https://provider.example';
const page = { contextId: 'context', pageId: 'account', docGen: 4, origin };
const reply = <T>(result: T) => ({ ok: true, result });
const control = (ref: string, label: string, fields: Record<string, unknown> = {}) => ({
  ref, tag: 'button', ariaLabel: label, visible: true, ...fields,
});
function fixture() {
  const browser = {
    currentPage: vi.fn(async () => reply(page)),
    pages: vi.fn(async () => reply([page])),
    observe: vi.fn(),
    click: vi.fn(async () => reply({})),
    type: vi.fn(async () => reply({ typed: true })),
    select: vi.fn(),
    scroll: vi.fn(),
    vaultCaptureFromPage: vi.fn(async () => reply({ captured: true, stored: true })),
    vaultOtp: vi.fn(),
    rpc: vi.fn().mockResolvedValue(reply({})),
  };
  const choose = vi.fn();
  const input: SignupBrowserInput = {
    browser: browser as unknown as SignupBrowserInput['browser'],
    provider: 'provider', goal: 'Create a free account and capture an API key.', directory: '/tmp',
    providerOrigins: new Set([origin]), facts: { key_name: 'grunt' }, expectsKey: true, choose,
    signal: new AbortController().signal,
  };
  const select = (args: Record<string, unknown>, source = 'antseed', model = 'glm-5.3-flash') => ({
    source, model, call: { id: 'step', type: 'function' as const, function: { name: 'browser_step', arguments: JSON.stringify(args) } },
  });
  return { browser, choose, input, select };
}

it('accepts consent and captures a key through native scoped calls without sending its value to inference', async () => {
  const { browser, choose, input, select } = fixture();
  browser.observe
    .mockResolvedValueOnce(reply({ elements: [control('accept-ref', 'Accept all cookies')] }))
    .mockResolvedValueOnce(reply({ elements: [
      control('name-ref', 'Key name', { inputType: 'text' }),
      control('key-ref', 'API key', { inputType: 'text', value: 'private-example-value', visibleText: 'private-example-value' }),
    ] }))
    .mockResolvedValueOnce(reply({ elements: [control('copy-ref', 'Copy API key')] }));
  choose.mockResolvedValueOnce(select({ action: 'type', control: 1, fact: 'key_name' }))
    .mockResolvedValueOnce(select({ action: 'capture', control: 1 }));

  expect(await driveSignupBrowser(input)).toEqual({ captured: true });
  expect(browser.click).toHaveBeenCalledWith({ kind: 'ref', ref: 'accept-ref' }, expect.objectContaining({ docGen: 4 }), expect.anything());
  expect(browser.type).toHaveBeenCalledWith({ kind: 'ref', ref: 'name-ref' }, 'grunt', expect.objectContaining({ pageId: 'account' }), expect.anything());
  expect(browser.vaultCaptureFromPage).toHaveBeenCalledWith(expect.objectContaining({
    expectedOrigin: origin, target: { kind: 'ref', ref: 'copy-ref' }, strategy: 'copy_click',
  }), expect.anything());
  expect(JSON.stringify(choose.mock.calls)).not.toContain('private-example-value');
  expect(choose.mock.calls[0]?.[0].tools[0].function.name).toBe('browser_step');
});

it('answers a native key name prompt before observing the page again', async () => {
  const { browser, choose, input, select } = fixture();
  browser.observe.mockResolvedValueOnce(reply({ elements: [control('new-key', 'New API key')] }))
    .mockImplementationOnce(async () => {
      expect(browser.rpc.mock.calls.at(-1)?.[0]).toBe('page.answerDialog');
      return reply({ elements: [control('copy-key', 'Copy key')] });
    });
  browser.rpc.mockResolvedValueOnce(reply({ dialogs: [{ id: 'prompt-id', type: 'prompt', message: 'Name for the new key:' }] }));
  choose.mockResolvedValueOnce(select({ action: 'click', control: 1 }))
    .mockResolvedValueOnce(select({ action: 'capture', control: 1 }));

  await expect(driveSignupBrowser(input)).resolves.toEqual({ captured: true });
  expect(browser.rpc).toHaveBeenNthCalledWith(1, 'page.dialogs',
    { contextId: 'context', pageId: 'account', docGen: 4 }, expect.anything());
  expect(browser.rpc).toHaveBeenNthCalledWith(2, 'page.answerDialog',
    { contextId: 'context', pageId: 'account', docGen: 4, dialogId: 'prompt-id', action: 'accept', promptText: 'grunt' },
    expect.anything());
  expect(browser.click).toHaveBeenCalledOnce();
});

it('follows the provider-owned OAuth popup and ignores a model choice to upgrade', async () => {
  const { browser, choose, input, select } = fixture();
  const popup = { contextId: page.contextId, pageId: 'identity', docGen: 5, openerPageId: page.pageId, origin: 'https://accounts.google.com' };
  browser.pages.mockResolvedValueOnce(reply([page, popup])).mockResolvedValue(reply([page]));
  browser.observe.mockResolvedValueOnce(reply({ elements: [control('google-ref', 'Continue')] }))
    .mockResolvedValue(reply({ elements: [control('upgrade-ref', 'Upgrade to paid')] }));
  choose.mockResolvedValueOnce(select({ action: 'click', control: 1 }))
    .mockResolvedValueOnce(select({ action: 'blocked', wall: 'payment' }));

  expect(await driveSignupBrowser(input)).toEqual({ stopped: 'Provider requires payment' });
  expect(browser.click).toHaveBeenCalledExactlyOnceWith({ kind: 'ref', ref: 'google-ref' },
    expect.objectContaining({ pageId: 'identity', docGen: 5 }), expect.anything());
});

it('stops on the provider account suspension before requesting a model action', async () => {
  const { browser, choose, input } = fixture();
  browser.observe.mockResolvedValue(reply({ elements: [], notices: [{ text: 'Your account has been suspended' }] }));
  expect(await driveSignupBrowser(input)).toEqual({ refused: true, stopped: 'Provider refused the account' });
  expect(choose).not.toHaveBeenCalled();
  expect(browser.click).not.toHaveBeenCalled();
});

it('opens the configured OAuth provider using the visible sign-in button', async () => {
  const { browser, choose, input, select } = fixture();
  browser.observe.mockResolvedValueOnce(reply({ elements: [
    control('github-ref', 'Continue with GitHub'), control('google-ref', 'Sign in with Google Google'),
    control('upgrade-ref', 'Upgrade account'),
  ] })).mockResolvedValue(reply({ elements: [control('copy-ref', 'Copy API key')] }));
  choose.mockResolvedValue(select({ action: 'capture', control: 1 }));

  await expect(driveSignupBrowser({ ...input, oauth: 'google' })).resolves.toEqual({ captured: true });
  expect(browser.click).toHaveBeenCalledExactlyOnceWith({ kind: 'ref', ref: 'google-ref' }, expect.anything(), expect.anything());
  expect(choose).toHaveBeenCalledOnce();
});

it('keeps driving when a human-verification notice is shown, leaving the check to Squire', async () => {
  const { browser, choose, input, select } = fixture();
  browser.observe.mockResolvedValueOnce(reply({
    elements: [control('google', 'Continue with Google')],
    notices: [{ role: 'status', text: 'Verify you are human', framePath: '1' }],
  })).mockResolvedValue(reply({ elements: [control('copy-ref', 'Copy API key')] }));
  choose.mockResolvedValue(select({ action: 'capture', control: 1 }));
  await expect(driveSignupBrowser(input)).resolves.toEqual({ captured: true });
});

const verificationNotice = (text: string) => ({ role: 'status', text, framePath: '1' });

it.each(['Verify you are human', 'Success!'])('re-observes after a model blocker with widget status %s', async status => {
  const { browser, choose, input, select } = fixture();
  const form = [control('name', 'Name', { inputType: 'text' })];
  const widget = (text: string) => reply({ elements: form, notices: [verificationNotice(text), verificationNotice('Cloudflare')] });
  browser.observe.mockResolvedValueOnce(widget(status));
  if (status === 'Verify you are human') browser.observe.mockResolvedValueOnce(widget(status));
  browser.observe.mockResolvedValueOnce(widget('Success!'))
    .mockResolvedValueOnce(reply({ elements: [control('copy', 'Copy API key')] }));
  choose.mockResolvedValueOnce(select({ action: 'blocked', wall: 'other', reason: status }))
    .mockImplementationOnce(async request => {
      expect(request.messages[0].content).toContain('Browser verification reports success.');
      return select({ action: 'type', control: 1, fact: 'key_name' });
    }).mockResolvedValueOnce(select({ action: 'capture', control: 1 }));

  await expect(driveSignupBrowser(input)).resolves.toEqual({ captured: true });
  expect(choose).toHaveBeenCalledTimes(3);
  expect(choose.mock.calls[0]?.[0].tools[0].function.description).toContain('choose wait or continue with the signup form');
  expect(browser.type).toHaveBeenCalledOnce();
  expect(browser.click).not.toHaveBeenCalled();
});

it.each(['captcha', 'verification'])('treats a model %s blocker as a request to wait for a fresh observation', async wall => {
  const { browser, choose, input, select } = fixture();
  browser.observe.mockResolvedValueOnce(reply({ elements: [] }))
    .mockResolvedValueOnce(reply({ elements: [control('copy', 'Copy API key')] }));
  choose.mockResolvedValueOnce(select({ action: 'blocked', wall }))
    .mockResolvedValueOnce(select({ action: 'capture', control: 1 }));

  await expect(driveSignupBrowser(input)).resolves.toEqual({ captured: true });
  expect(browser.observe).toHaveBeenCalledTimes(2);
});

it('re-observes after a blocker immediately following a successful widget that disappeared', async () => {
  const { browser, choose, input, select } = fixture();
  browser.observe.mockResolvedValueOnce(reply({
    elements: [control('name', 'Name', { inputType: 'text' })],
    notices: [verificationNotice('Success!'), verificationNotice('Cloudflare')],
  })).mockResolvedValueOnce(reply({ elements: [] }))
    .mockResolvedValueOnce(reply({ elements: [control('copy', 'Copy API key')] }));
  choose.mockResolvedValueOnce(select({ action: 'type', control: 1, fact: 'key_name' }))
    .mockResolvedValueOnce(select({ action: 'blocked', wall: 'other' }))
    .mockResolvedValueOnce(select({ action: 'capture', control: 1 }));

  await expect(driveSignupBrowser(input)).resolves.toEqual({ captured: true });
  expect(browser.observe).toHaveBeenCalledTimes(3);
});

it('waits for a submitted form while its successful verification widget remains visible', async () => {
  const { browser, choose, input, select } = fixture();
  const submit = control('submit', 'Create my key', { type: 'submit' });
  const notices = [verificationNotice('Cloudflare'), verificationNotice('Success!')];
  browser.observe.mockResolvedValueOnce(reply({ elements: [submit], notices }))
    .mockResolvedValueOnce(reply({ elements: [submit], notices }))
    .mockResolvedValueOnce(reply({ elements: [{ ...submit, disabled: true }], notices }))
    .mockResolvedValueOnce(reply({ elements: [control('copy', 'Copy API key')], notices }));
  let now = 0;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
  choose.mockResolvedValueOnce(select({ action: 'wait' }))
    .mockImplementationOnce(async () => {
      now = 15_000;
      return select({ action: 'click', control: 1 });
    })
    .mockResolvedValueOnce(select({ action: 'wait' }))
    .mockResolvedValueOnce(select({ action: 'capture', control: 1 }));

  try {
    await expect(driveSignupBrowser(input)).resolves.toEqual({ captured: true });
    expect(browser.click).toHaveBeenCalledOnce();
    expect(browser.vaultCaptureFromPage).toHaveBeenCalledOnce();
  } finally { clock.mockRestore(); }
}, 10_000);

it('reports a human-verification timeout while the widget stays pending across document changes', async () => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'grunt-signup-widget-'));
  const { browser, choose, input, select } = fixture();
  browser.currentPage.mockResolvedValueOnce(reply(page)).mockResolvedValue(reply({ ...page, docGen: 5 }));
  browser.observe.mockResolvedValue(reply({ elements: [], notices: [verificationNotice('Verify you are human')] }));
  choose.mockResolvedValueOnce(select({ action: 'blocked', wall: 'other', reason: 'The widget is still pending.' }));
  vi.useFakeTimers();
  try {
    const result = driveSignupBrowser({ ...input, directory });
    await vi.advanceTimersByTimeAsync(14_999);
    expect(choose).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toMatchObject({ stopped: expect.stringContaining('Provider human-verification did not pass in Squire') });
    const folder = join(directory, 'diagnostics');
    const [file] = await readdir(folder);
    expect(JSON.parse(await readFile(join(folder, file!), 'utf8'))).toMatchObject({
      lastAction: null,
      blockerReason: 'The widget is still pending.',
      modelChoices: [{ source: 'antseed', model: 'glm-5.3-flash', action: 'blocked' }],
    });
    expect(choose).toHaveBeenCalledOnce();
    expect(browser.click).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
    await rm(directory, { recursive: true, force: true });
  }
});

it('requires broker capture before completing an API-key signup', async () => {
  const { browser, choose, input, select } = fixture();
  browser.observe.mockResolvedValue(reply({ elements: [control('copy-ref', 'Copy API key')] }));
  browser.vaultCaptureFromPage.mockResolvedValueOnce(reply({ captured: true, stored: false }));
  choose.mockResolvedValueOnce(select({ action: 'done' }))
    .mockResolvedValueOnce(select({ action: 'capture', control: 1 }))
    .mockResolvedValueOnce(select({ action: 'capture', control: 1 }));

  await expect(driveSignupBrowser(input)).resolves.toEqual({ captured: true });
  expect(choose).toHaveBeenCalledTimes(3);
  expect(browser.vaultCaptureFromPage).toHaveBeenCalledTimes(2);
});

it('opens and submits Token Harbor’s key form when its visible key list is empty', async () => {
  const { browser, choose, input, select } = fixture();
  const tokenHarbor = 'https://tokenharbor.ai';
  const root = { children: [{ nodeType: 3, visible: true, value: 'No keys yet.', children: [] }] };
  const name = control('name', 'Key name', { tag: 'input', inputType: 'text' });
  browser.currentPage.mockResolvedValue(reply({ ...page, origin: tokenHarbor, url: `${tokenHarbor}/dashboard/api-keys` }));
  browser.observe
    .mockResolvedValueOnce(reply({ root, elements: [control('new', 'New Key\u00a0')] }))
    .mockResolvedValueOnce(reply({ root, elements: [name, control('create', 'Create key', { disabled: true })] }))
    .mockResolvedValueOnce(reply({ root, elements: [{ ...name, value: 'grunt' }, control('create', 'Create key')] }))
    .mockResolvedValueOnce(reply({ elements: [control('copy', 'Copy API key')] }));
  choose.mockResolvedValueOnce(select({ action: 'type', control: 1, fact: 'key_name' }))
    .mockResolvedValueOnce(select({ action: 'capture', control: 1 }));

  await expect(driveSignupBrowser({ ...input, provider: 'tokenharbor', providerOrigins: new Set([tokenHarbor]), keyListPage: SIGNUP_KEY_LIST_PAGES.tokenharbor }))
    .resolves.toEqual({ captured: true });
  expect(browser.observe).toHaveBeenCalledWith(expect.objectContaining({ mode: 'full' }), expect.anything());
  expect(browser.click.mock.calls.map(([target]) => target)).toEqual([{ kind: 'ref', ref: 'new' }, { kind: 'ref', ref: 'create' }]);
  expect(browser.type).toHaveBeenCalledWith({ kind: 'ref', ref: 'name' }, 'grunt', expect.anything(), expect.anything());
});

it('does not open a Token Harbor key form when the empty-state text is hidden', async () => {
  const { browser, choose, input, select } = fixture();
  const tokenHarbor = 'https://tokenharbor.ai';
  browser.currentPage.mockResolvedValue(reply({ ...page, origin: tokenHarbor, url: `${tokenHarbor}/dashboard/api-keys` }));
  browser.observe.mockResolvedValue(reply({
    root: { children: [{ nodeType: 3, visible: false, value: 'No keys yet', children: [] }] },
    elements: [control('new', 'New Key'), control('copy', 'Copy API key')],
  }));
  choose.mockResolvedValue(select({ action: 'capture', control: 2 }));

  await expect(driveSignupBrowser({ ...input, provider: 'tokenharbor', providerOrigins: new Set([tokenHarbor]), keyListPage: SIGNUP_KEY_LIST_PAGES.tokenharbor }))
    .resolves.toEqual({ captured: true });
  expect(browser.click).not.toHaveBeenCalled();
});

it('continues with the same browser after a consent button remains visible', async () => {
  const { browser, choose, input, select } = fixture();
  browser.observe.mockResolvedValue(reply({ elements: [control('consent', 'Accept all cookies'), control('copy-ref', 'Copy API key')] }));
  choose.mockResolvedValue(select({ action: 'capture', control: 2 }));

  await expect(driveSignupBrowser(input)).resolves.toEqual({ captured: true });
  expect(browser.click).toHaveBeenCalledTimes(1);
  expect(choose).toHaveBeenCalledTimes(1);
});

it('drives a verified provider sign-in origin without allowing key capture there', async () => {
  const { browser, choose, input, select } = fixture();
  const signIn = 'https://login.provider.example';
  browser.currentPage.mockResolvedValueOnce(reply({ ...page, origin: signIn }));
  browser.observe.mockResolvedValue(reply({ elements: [control('copy-ref', 'Copy API key')] }));
  choose.mockResolvedValue(select({ action: 'capture', control: 1 }));

  await expect(driveSignupBrowser({ ...input, signinOrigins: new Set([signIn]) })).resolves.toEqual({ captured: true });
  expect(choose).toHaveBeenCalledTimes(2);
  expect(browser.vaultCaptureFromPage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ expectedOrigin: origin }), expect.anything());
});

it('re-observes when the native broker rejects a stale document generation', async () => {
  const { browser, choose, input, select } = fixture();
  browser.currentPage.mockResolvedValueOnce(reply(page)).mockResolvedValue(reply({ ...page, docGen: 5 }));
  browser.observe.mockResolvedValueOnce({ ok: false, error: { code: 'stale_doc_gen' } })
    .mockResolvedValue(reply({ elements: [control('copy-ref', 'Copy API key')] }));
  choose.mockResolvedValue(select({ action: 'capture', control: 1 }));
  await expect(driveSignupBrowser(input)).resolves.toEqual({ captured: true });
  expect(browser.vaultCaptureFromPage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ docGen: 5 }), expect.anything());
});

it.each([
  { action: 'scroll', method: 'scroll', code: 'stale_doc_gen' },
  { action: 'select', method: 'select', code: 'target_stale' },
  { action: 'email_otp', method: 'vaultOtp', code: 'target_stale' },
  { action: 'verify_email', method: 'rpc', code: 'stale_doc_gen' },
] as const)('re-observes and retries $action after $code', async ({ action, method, code }) => {
  const { browser, choose, input, select } = fixture();
  browser.currentPage.mockResolvedValueOnce(reply(page)).mockResolvedValue(reply({ ...page, docGen: 5 }));
  const form = (ref: string) => reply({ elements: [control(ref, 'Verification code', { selectOptions: [{ text: 'Email' }] })] });
  browser.observe.mockResolvedValueOnce(form('old')).mockResolvedValueOnce(form('fresh'))
    .mockResolvedValue(reply({ elements: [control('copy', 'Copy API key')] }));
  browser[method].mockResolvedValueOnce({ ok: false, error: { code }, receipt: { status: 'refused', code } })
    .mockResolvedValueOnce({ ...reply({}), receipt: { status: 'ok' } });
  choose.mockResolvedValueOnce(select({ action, control: 1, option: 1 }))
    .mockResolvedValueOnce(select({ action, control: 1, option: 1 }))
    .mockResolvedValueOnce(select({ action: 'capture', control: 1 }));

  await expect(driveSignupBrowser({ ...input, signupEmail: 'paired@example.org' })).resolves.toEqual({ captured: true });
  expect(browser[method]).toHaveBeenCalledTimes(2);
  expect(browser[method].mock.calls[1]).toContainEqual(expect.objectContaining({ docGen: 5 }));
  if (action === 'select') expect(browser.select.mock.calls[1]?.[0]).toEqual({ kind: 'ref', ref: 'fresh' });
  if (action === 'email_otp') expect(browser.vaultOtp.mock.calls[1]?.[0]?.target).toEqual({ kind: 'ref', ref: 'fresh' });
});

it('recognizes one Google identity when several controls expose the same address', async () => {
  const { browser, choose, input, select } = fixture();
  const account = { ...page, pageId: 'identity', docGen: 5, origin: 'https://accounts.google.com' };
  browser.currentPage.mockResolvedValueOnce(reply(account)).mockResolvedValue(reply(page));
  browser.observe.mockResolvedValueOnce(reply({ elements: [
    control('account-ref', 'fixture@example.org', { tag: 'div' }),
    control('secondary-ref', 'Account fixture@example.org', { tag: 'span' }),
  ] })).mockResolvedValue(reply({ elements: [control('copy-ref', 'Copy API key')] }));
  choose.mockResolvedValue(select({ action: 'capture', control: 1 }));
  await expect(driveSignupBrowser(input)).resolves.toEqual({ captured: true });
  expect(browser.click).toHaveBeenCalledExactlyOnceWith({ kind: 'ref', ref: 'account-ref' }, expect.objectContaining({ pageId: 'identity' }), expect.anything());
  expect(JSON.stringify(choose.mock.calls)).not.toContain('fixture@example.org');
});

it('selects the configured Google identity before continuing on its consent page', async () => {
  const { browser, choose, input, select } = fixture();
  const address = 'paired@example.org';
  const google = { ...page, pageId: 'google', origin: 'https://accounts.google.com', url: 'https://accounts.google.com/v3/signin/accountchooser' };
  const consent = { ...google, docGen: 5, url: 'https://accounts.google.com/signin/oauth/legacy/consent' };
  browser.currentPage.mockResolvedValueOnce(reply(google)).mockResolvedValueOnce(reply(consent)).mockResolvedValue(reply(page));
  browser.observe.mockResolvedValueOnce(reply({ elements: [
    control('other', 'Other account: another@example.org'), control('continue', 'Continue'), control('paired', address),
  ] })).mockResolvedValueOnce(reply({ elements: [control('allow', 'Allow')] }))
    .mockResolvedValue(reply({ elements: [control('copy', 'Copy API key')] }));
  choose.mockResolvedValue(select({ action: 'capture', control: 1 }));

  await expect(driveSignupBrowser({ ...input, signupEmail: address })).resolves.toEqual({ captured: true });
  expect(browser.click.mock.calls.map(([target]) => target)).toEqual([{ kind: 'ref', ref: 'paired' }, { kind: 'ref', ref: 'allow' }]);
  expect(JSON.stringify(choose.mock.calls)).not.toContain(address);
});

it.each([undefined, 'missing@example.org'])('stops at a multi-account Google chooser without a matching identity (%s)', async signupEmail => {
  const { browser, choose, input } = fixture();
  browser.currentPage.mockResolvedValue(reply({ ...page, origin: 'https://accounts.google.com' }));
  browser.observe.mockResolvedValue(reply({ elements: [
    control('first', 'first@example.org'), control('second', 'second@example.org'), control('continue', 'Continue'),
  ] }));

  await expect(driveSignupBrowser({ ...input, ...(signupEmail ? { signupEmail } : {}) }))
    .resolves.toEqual({ stopped: 'Google or GitHub sign-in needs verification' });
  expect(browser.click).not.toHaveBeenCalled();
  expect(choose).not.toHaveBeenCalled();
});

it('stops if Google consent shows a different account after choosing the signup identity', async () => {
  const { browser, choose, input } = fixture();
  const address = 'paired@example.org';
  const google = { ...page, pageId: 'google', origin: 'https://accounts.google.com', url: 'https://accounts.google.com/v3/signin/accountchooser' };
  browser.currentPage.mockResolvedValueOnce(reply(google))
    .mockResolvedValue(reply({ ...google, docGen: 5, url: 'https://accounts.google.com/signin/oauth/legacy/consent' }));
  browser.observe.mockResolvedValueOnce(reply({ elements: [control('paired', address)] }))
    .mockResolvedValue(reply({ elements: [control('changed-account', 'another@example.org'), control('allow', 'Allow')] }));

  await expect(driveSignupBrowser({ ...input, signupEmail: address }))
    .resolves.toEqual({ stopped: 'Google sign-in account does not match the signup email' });
  expect(browser.click).toHaveBeenCalledExactlyOnceWith({ kind: 'ref', ref: 'paired' }, expect.anything(), expect.anything());
  expect(choose).not.toHaveBeenCalled();
});

it('uses GRUNT_SIGNUP_EMAIL from the normal BrowserSquire signup entry point', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-signup-email-test-'));
  const { browser, select, choose } = fixture();
  const google = { ...page, pageId: 'google', origin: 'https://accounts.google.com', url: 'https://accounts.google.com/v3/signin/accountchooser' };
  browser.currentPage.mockResolvedValueOnce(reply(google)).mockResolvedValue(reply(page));
  browser.observe.mockResolvedValueOnce(reply({ elements: [control('default', 'other@example.org'), control('configured', 'paired@example.org')] }))
    .mockResolvedValue(reply({ elements: [] }));
  choose.mockResolvedValue(select({ action: 'done' }));
  const model = vi.spyOn(SignupModels.prototype, 'choose').mockImplementation(choose);
  const openSession = vi.fn(async () => ({ ...browser, close: async () => {} }) as unknown as SquireClientSession);
  const squire = new BrowserSquire({ directory, signupRuntime: { connect: async () => ({ state: 'existing', openSession }) } });
  vi.stubEnv('GRUNT_SIGNUP_EMAIL', ' Paired@Example.ORG ');
  try {
    await squire.signup('fixture', origin, 'Sign in to the provider.');
    expect(openSession).toHaveBeenCalledOnce();
    expect(browser.click).toHaveBeenCalledExactlyOnceWith({ kind: 'ref', ref: 'configured' }, expect.anything(), expect.anything());
    expect(JSON.stringify(choose.mock.calls)).not.toContain('paired@example.org');
  } finally {
    vi.unstubAllEnvs();
    model.mockRestore();
    await squire.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it.each([false, true])('reads the first signed-in Google chooser email (second account: %s)', async multipleAccounts => {
  const { browser } = fixture();
  const address = 'paired@example.org';
  const close = vi.fn(async () => {});
  browser.currentPage.mockResolvedValue(reply({ ...page, origin: 'https://accounts.google.com',
    url: 'https://accounts.google.com/v3/signin/accountchooser' }));
  browser.observe.mockResolvedValue(reply({ elements: [
    control('signed-out', 'inactive@example.org Signed out'),
    control('editable', 'email@example.net', { role: 'textbox', inputType: 'email' }),
    control('account', address),
    control('description', `Account ${address}`, { tag: 'span' }),
    ...(multipleAccounts ? [control('other-account', 'other@example.org')] : []),
  ] }));
  const open = vi.fn(async () => ({ ...browser, close }) as unknown as SquireClientSession);

  await expect(readSignupEmail(open, new AbortController().signal)).resolves.toBe(address);
  expect(open).toHaveBeenCalledWith(expect.objectContaining({ url: 'https://accounts.google.com/AccountChooser', background: true }));
  expect(browser.click).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
});

it('uses the same discovered email for an unhinted signup form and Google OAuth', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-signup-email-test-'));
  const address = 'paired@example.org';
  const other = control('other', 'other@example.org');
  const paired = control('paired', address);
  const google = { ...page, pageId: 'google', origin: 'https://accounts.google.com', url: 'https://accounts.google.com/v3/signin/accountchooser' };
  const chooser = fixture();
  chooser.browser.currentPage.mockResolvedValue(reply(google));
  chooser.browser.observe.mockResolvedValue(reply({ elements: [paired, other] }));
  const form = fixture();
  form.browser.observe.mockResolvedValue(reply({ elements: [control('email', 'Email', { inputType: 'email' })] }));
  const oauth = fixture();
  oauth.browser.currentPage.mockResolvedValueOnce(reply(google)).mockResolvedValue(reply(page));
  oauth.browser.observe.mockResolvedValueOnce(reply({ elements: [other, paired] })).mockResolvedValue(reply({ elements: [] }));
  const model = vi.spyOn(SignupModels.prototype, 'choose')
    .mockResolvedValueOnce(form.select({ action: 'type', control: 1, fact: 'account_email' }))
    .mockResolvedValue(form.select({ action: 'done' }));
  const chooserUrl = `${google.origin}/AccountChooser`;
  const oauthUrl = `${origin}/oauth`;
  const sessions = new Map([[chooserUrl, chooser], [oauthUrl, oauth], [origin, form]]);
  const openSession = vi.fn(async ({ url }: OpenClientSessionOptions) => {
    const { browser } = sessions.get(url)!;
    return { ...browser, close: async () => {} } as unknown as SquireClientSession;
  });
  const squire = new BrowserSquire({ directory, signupRuntime: { connect: async () => ({ state: 'existing', openSession }) } });
  vi.stubEnv('GRUNT_SIGNUP_EMAIL', undefined);
  try {
    await squire.signup('form', origin, 'Create a free account.');
    expect(model.mock.calls[0]?.[0].tools[0]).toMatchObject({
      function: { parameters: { properties: { fact: { enum: expect.arrayContaining(['account_email']) } } } },
    });
    expect(form.browser.type).toHaveBeenCalledExactlyOnceWith({ kind: 'ref', ref: 'email' }, address, expect.anything(), expect.anything());
    await squire.signup('oauth', oauthUrl, 'Sign in with Google.');
    expect(oauth.browser.click).toHaveBeenCalledExactlyOnceWith({ kind: 'ref', ref: 'paired' }, expect.anything(), expect.anything());
    expect(openSession.mock.calls.map(([{ url }]) => url)).toEqual([chooserUrl, origin, oauthUrl]);
    expect(JSON.stringify(model.mock.calls)).not.toContain(address);
  } finally {
    vi.unstubAllEnvs();
    model.mockRestore();
    await squire.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('types the account email only into the email field without including it in inference', async () => {
  const { browser, choose, input, select } = fixture();
  const address = 'paired@example.org';
  browser.observe.mockResolvedValue(reply({ elements: [
    control('nickname', 'Nickname', { inputType: 'text' }),
    control('email', '회사 이메일', { inputType: 'text' }),
  ] }));
  choose.mockResolvedValueOnce(select({ action: 'type', control: 1, fact: 'account_email' }))
    .mockResolvedValueOnce(select({ action: 'type', control: 2, fact: 'account_email' }))
    .mockResolvedValueOnce(select({ action: 'done' }));

  await expect(driveSignupBrowser({ ...input, expectsKey: false, facts: { account_email: address },
    goal: `Enter ${address} to register the free account.` })).resolves.toEqual({});
  expect(browser.type).toHaveBeenCalledExactlyOnceWith({ kind: 'ref', ref: 'email' }, address, expect.anything(), expect.anything());
  expect(JSON.stringify(choose.mock.calls)).not.toContain(address);
});

it('tells the model to submit after rejecting a repeated type into an already filled email field', async () => {
  const { browser, choose, input, select } = fixture();
  const address = 'paired@example.org';
  const form = (ref: string, value: string) => reply({
    elements: [control(ref, 'Email', { tag: 'input', inputType: 'email', value }),
      control('submit', 'Create my key', { type: 'submit', disabled: !value })],
    notices: [verificationNotice('Success!'), verificationNotice('Cloudflare')],
  });
  browser.observe.mockResolvedValueOnce(form('empty', '')).mockResolvedValueOnce(form('filled', address))
    .mockResolvedValueOnce(form('filled-again', address)).mockResolvedValueOnce(reply({ elements: [control('copy', 'Copy API key')] }));
  choose.mockResolvedValueOnce(select({ action: 'type', control: 1, fact: 'account_email' }))
    .mockImplementationOnce(async request => {
      expect(request.messages[0].content).toContain('Already filled controls: 1. Submit or continue');
      expect(request.messages[0].content).toContain('[2,"submit","Create my key"');
      return select({ action: 'type', control: 1, fact: 'account_email' });
    })
    .mockImplementationOnce(async request => {
      expect(request.messages[0].content).toContain('is already filled. Submit or continue');
      expect(request.messages[0].content).toContain('Create my key');
      expect(browser.click).not.toHaveBeenCalled();
      return select({ action: 'click', control: 2 });
    }).mockResolvedValueOnce(select({ action: 'capture', control: 1 }));

  await expect(driveSignupBrowser({ ...input, facts: { account_email: address } })).resolves.toEqual({ captured: true });
  expect(browser.type).toHaveBeenCalledExactlyOnceWith({ kind: 'ref', ref: 'empty' }, address, expect.anything(), expect.anything());
  expect(browser.click).toHaveBeenCalledExactlyOnceWith({ kind: 'ref', ref: 'submit' }, expect.anything(), expect.anything());
  expect(JSON.stringify(choose.mock.calls)).not.toContain(address);
});

it('can refill a signup field if the provider replaces the intended value', async () => {
  const { browser, choose, input, select } = fixture();
  const field = (ref: string, value: string) => reply({ elements: [control(ref, 'Key name', { inputType: 'text', value })] });
  browser.observe.mockResolvedValueOnce(field('name', '')).mockResolvedValueOnce(field('replacement', 'default'))
    .mockResolvedValueOnce(reply({ elements: [control('copy', 'Copy API key')] }));
  choose.mockResolvedValueOnce(select({ action: 'type', control: 1, fact: 'key_name' }))
    .mockResolvedValueOnce(select({ action: 'type', control: 1, fact: 'key_name' }))
    .mockResolvedValueOnce(select({ action: 'capture', control: 1 }));

  await expect(driveSignupBrowser(input)).resolves.toEqual({ captured: true });
  expect(browser.type.mock.calls.map(([target]) => target)).toEqual([{ kind: 'ref', ref: 'name' }, { kind: 'ref', ref: 'replacement' }]);
});

it('follows email recovery when MillionSeek reports an existing account after signup', async () => {
  const { browser, choose, input, select } = fixture();
  const address = 'paired@example.org';
  const providerOrigin = 'https://100milionseek.top';
  const signup = { ...page, origin: providerOrigin, url: `${providerOrigin}/signup` };
  const recovery = { ...signup, docGen: 5, url: `${providerOrigin}/recover` };
  const recovered = { ...recovery, docGen: 6 };
  const accountNotice = 'This inbox already has an account. Sign in with its key.';
  const recoveryLink = 'Lost your key? Get a new one by email.';
  const signupForm = {
    elements: [
      control('sign-in', 'Sign in', { role: 'link' }),
      control('email', 'Email', { tag: 'input', inputType: 'email', value: address }),
      control('submit', 'Create my key', { type: 'submit' }),
      control('recover', recoveryLink, { role: 'link' }),
    ],
    notices: [verificationNotice('Cloudflare'), verificationNotice('Success!')],
  };
  browser.currentPage.mockResolvedValueOnce(reply(signup)).mockResolvedValueOnce(reply(signup))
    .mockResolvedValueOnce(reply(recovery)).mockResolvedValueOnce(reply(recovery)).mockResolvedValue(reply(recovered));
  browser.pages.mockResolvedValue(reply([]));
  browser.observe.mockResolvedValueOnce(reply(signupForm))
    .mockResolvedValueOnce(reply({ ...signupForm, notices: [...signupForm.notices, { role: 'alert', text: accountNotice }] }))
    .mockResolvedValueOnce(reply({ elements: [control('send', 'Email me a new key', { type: 'submit' })] }))
    .mockResolvedValueOnce(reply({ elements: [], notices: [{ text: `We sent a key recovery link to ${address}.` }] }))
    .mockResolvedValueOnce(reply({ elements: [control('copy', 'Copy key')] }));
  browser.rpc.mockResolvedValue({ ...reply({ opened: true }), receipt: { status: 'ok' } });
  choose.mockResolvedValueOnce(select({ action: 'click', control: 3 }))
    .mockImplementationOnce(async request => {
      expect(request.messages[0].content).toContain(accountNotice);
      expect(request.messages[0].content).toContain(recoveryLink);
      expect(request.tools[0].function.description).toContain('follow the site’s key recovery or sign-in path');
      return select({ action: 'click', control: 4 });
    })
    .mockResolvedValueOnce(select({ action: 'click', control: 1 }))
    .mockImplementationOnce(async request => {
      expect(request.messages[0].content).toContain('We sent a key recovery link');
      expect(request.tools[0].function.description).toContain('verify_email to open an emailed recovery');
      return select({ action: 'verify_email' });
    })
    .mockResolvedValueOnce(select({ action: 'capture', control: 1 }));

  await expect(driveSignupBrowser({ ...input, provider: 'millionseek', providerOrigins: new Set([providerOrigin]),
    signupEmail: address })).resolves.toEqual({ captured: true });
  expect(browser.click.mock.calls.map(([target]) => target.ref)).toEqual(['submit', 'recover', 'send']);
  expect(browser.rpc).toHaveBeenCalledExactlyOnceWith('vault.verifyEmail', {
    contextId: page.contextId, pageId: page.pageId, docGen: recovery.docGen, topOrigin: providerOrigin,
    gmail: { recipient: address, since: expect.any(Number) },
  }, expect.anything());
  expect(browser.vaultCaptureFromPage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    expectedOrigin: providerOrigin, docGen: recovered.docGen, target: { kind: 'ref', ref: 'copy' }, strategy: 'copy_click',
  }), expect.anything());
  expect(JSON.stringify(choose.mock.calls)).not.toContain(address);
});

it.each(['otp', 'email_otp'])('scopes %s to the live provider and uses Gmail only for email codes', async action => {
  const { browser, choose, input, select } = fixture();
  const address = 'paired@example.org';
  browser.observe.mockResolvedValueOnce(reply({ elements: [control('code', 'Verification code', { inputType: 'text' })] }))
    .mockResolvedValue(reply({ elements: [control('copy', 'Copy API key')] }));
  browser.vaultOtp.mockResolvedValue({ ...reply({ injected: true }), receipt: { status: 'succeeded' } });
  choose.mockResolvedValueOnce(select({ action, control: 1 })).mockResolvedValueOnce(select({ action: 'capture', control: 1 }));

  await expect(driveSignupBrowser({ ...input, signupEmail: address })).resolves.toEqual({ captured: true });
  expect(browser.vaultOtp).toHaveBeenCalledExactlyOnceWith({
    contextId: page.contextId, pageId: page.pageId, docGen: page.docGen, topOrigin: origin,
    target: { kind: 'ref', ref: 'code' }, ...(action === 'email_otp' ? { gmail: { recipient: address, since: expect.any(Number) } } : {}),
  }, expect.anything());
  expect(JSON.stringify(choose.mock.calls)).not.toContain(address);
});

it('opens a provider verification link through the broker without disclosing its URL', async () => {
  const { browser, choose, input, select } = fixture();
  const address = 'paired@example.org';
  browser.observe.mockResolvedValueOnce(reply({ elements: [], notices: [{ text: 'Check your email to verify your account' }] }))
    .mockResolvedValue(reply({ elements: [control('copy', 'Copy API key')] }));
  browser.rpc.mockResolvedValue({ ...reply({ opened: true }), receipt: { status: 'succeeded' } });
  choose.mockResolvedValueOnce(select({ action: 'verify_email' })).mockResolvedValueOnce(select({ action: 'capture', control: 1 }));

  await expect(driveSignupBrowser({ ...input, signupEmail: address })).resolves.toEqual({ captured: true });
  expect(browser.rpc).toHaveBeenCalledExactlyOnceWith('vault.verifyEmail', {
    contextId: page.contextId, pageId: page.pageId, docGen: page.docGen, topOrigin: origin,
    gmail: { recipient: address, since: expect.any(Number) },
  }, expect.anything());
  expect(browser.click).not.toHaveBeenCalled();
  expect(JSON.stringify(choose.mock.calls)).not.toContain(address);
});

it('requires a signup address before opening a verification email', async () => {
  const { browser, choose, input, select } = fixture();
  browser.observe.mockResolvedValue(reply({ elements: [] }));
  choose.mockResolvedValue(select({ action: 'verify_email' }));

  await expect(driveSignupBrowser(input)).resolves.toEqual({ stopped: 'Signup email required for Gmail verification' });
  expect(browser.rpc).not.toHaveBeenCalled();
});

it('re-observes the signup page when a dialog intercepts typing', async () => {
  const { browser, choose, input, select } = fixture();
  const type = vi.fn().mockResolvedValue({ ok: false, error: { code: 'broker_execution_failed', message: 'target_occluded: intercepted' } });
  browser.observe.mockResolvedValueOnce(reply({ elements: [control('name', 'Key name', { inputType: 'text' })] }))
    .mockResolvedValueOnce(reply({ elements: [control('copy', 'Copy API key')] }));
  choose.mockResolvedValueOnce(select({ action: 'type', control: 1, fact: 'key_name' }))
    .mockResolvedValueOnce(select({ action: 'capture', control: 1 }));

  await expect(driveSignupBrowser({ ...input, browser: { ...input.browser, type } })).resolves.toEqual({ captured: true });
  expect(type).toHaveBeenCalledOnce();
  expect(browser.observe).toHaveBeenCalledTimes(2);
});

it('waits for the enabled Google Allow control and resumes on the provider', async () => {
  const { browser, choose, input, select } = fixture();
  const consent = { ...page, pageId: 'consent', docGen: 5, origin: 'https://accounts.google.com',
    url: 'https://accounts.google.com/signin/oauth/legacy/consent' };
  browser.currentPage.mockResolvedValueOnce(reply(consent)).mockResolvedValueOnce(reply(consent)).mockResolvedValue(reply(page));
  browser.observe.mockResolvedValueOnce(reply({ elements: [control('unlabeled', '', { tag: 'a' })] }))
    .mockResolvedValueOnce(reply({ elements: [
      control('deny', 'Deny'), control('allow', '', { compactNames: { accessibleName: 'Allow' } }),
    ] })).mockResolvedValue(reply({ elements: [control('copy', 'Copy API key')] }));
  choose.mockResolvedValue(select({ action: 'capture', control: 1 }));

  await expect(driveSignupBrowser(input)).resolves.toEqual({ captured: true });
  expect(browser.observe).toHaveBeenNthCalledWith(1, expect.objectContaining({ pageId: 'consent', mode: 'full' }), expect.anything());
  expect(browser.click).toHaveBeenCalledExactlyOnceWith({ kind: 'ref', ref: 'allow' }, expect.objectContaining({ pageId: 'consent' }), expect.anything());
  expect(choose).toHaveBeenCalledOnce();
});

it.each([
  { code: 'target_occluded', message: 'Control was covered' },
  { code: 'broker_execution_failed', message: 'target_occluded: hit-test intercepted by another node' },
])('re-observes an occluded control returned as $code and keeps device codes inside the native type call', async error => {
  const { browser, choose, input, select } = fixture();
  browser.observe.mockResolvedValueOnce(reply({ elements: [control('old-ref', 'Continue')] }))
    .mockResolvedValueOnce(reply({ elements: [control('new-ref', 'Device code', { inputType: 'text' })] }))
    .mockResolvedValue(reply({ elements: [control('continue-ref', 'Continue')] }));
  browser.click.mockResolvedValueOnce({ ok: false, error } as never);
  choose.mockResolvedValueOnce(select({ action: 'click', control: 1 }))
    .mockResolvedValueOnce(select({ action: 'type', control: 1, fact: 'device_code' }))
    .mockResolvedValueOnce(select({ action: 'done' }));
  const code = 'FAKE-AB12';
  await expect(driveSignupBrowser({ ...input, goal: `Enter ${code} to pair the free account.`,
    expectsKey: false, facts: { device_code: code } })).resolves.toEqual({});
  expect(browser.type).toHaveBeenCalledWith({ kind: 'ref', ref: 'new-ref' }, code, expect.anything(), expect.anything());
  expect(JSON.stringify(choose.mock.calls)).not.toContain(code);
});

it.each(['Alias', 'Label (optional)', 'Name'])('fills the supplied key-name fact into %s on the current page', async label => {
  const { browser, choose, input, select } = fixture();
  browser.observe.mockResolvedValueOnce(reply({ elements: [control('field-ref', label, { inputType: 'text' })] }))
    .mockResolvedValue(reply({ elements: [control('copy-ref', 'Copy API key')] }));
  choose.mockResolvedValueOnce(select({ action: 'type', control: 1, fact: 'key_name' }))
    .mockResolvedValueOnce(select({ action: 'capture', control: 1 }));
  await expect(driveSignupBrowser({ ...input, facts: { key_name: 'grunt-20261211-1550' } })).resolves.toEqual({ captured: true });
  expect(browser.type).toHaveBeenCalledWith({ kind: 'ref', ref: 'field-ref' }, 'grunt-20261211-1550', expect.anything(), expect.anything());
});

it('avoids submitting the same unchanged signup form twice', async () => {
  const { browser, choose, input, select } = fixture();
  const form = reply({ elements: [control('send', 'Send verification code', { inputType: 'submit' })] });
  browser.observe.mockResolvedValueOnce(form).mockResolvedValueOnce(form)
    .mockResolvedValue(reply({ elements: [control('copy', 'Copy API key')] }));
  choose.mockResolvedValueOnce(select({ action: 'click', control: 1 }))
    .mockResolvedValueOnce(select({ action: 'click', control: 1 }))
    .mockImplementationOnce(async request => {
      expect(request.messages[0].content).toContain('The form was already submitted with these controls.');
      return select({ action: 'capture', control: 1 });
    });
  await expect(driveSignupBrowser(input)).resolves.toEqual({ captured: true });
  expect(browser.click).toHaveBeenCalledExactlyOnceWith({ kind: 'ref', ref: 'send' }, expect.anything(), expect.anything());
});

it('describes an unchanged signup page to the model after a scroll', async () => {
  const { browser, choose, input, select } = fixture();
  const signin = reply({ elements: [control('google', 'Continue with Google')] });
  browser.observe.mockResolvedValueOnce(signin).mockResolvedValueOnce(signin)
    .mockResolvedValue(reply({ elements: [control('key', 'Copy API key')] }));
  browser.scroll.mockResolvedValue(reply({ scrolled: 'down' }));
  choose.mockResolvedValueOnce(select({ action: 'scroll' })).mockImplementationOnce(async request => {
    expect(request.messages[0].content).toContain('The same controls are visible after the previous scroll.');
    return select({ action: 'click', control: 1 });
  }).mockResolvedValueOnce(select({ action: 'capture', control: 1 }));

  await expect(driveSignupBrowser(input)).resolves.toEqual({ captured: true });
  expect(browser.scroll).toHaveBeenCalledOnce();
  expect(browser.click).toHaveBeenCalledExactlyOnceWith({ kind: 'ref', ref: 'google' }, expect.anything(), expect.anything());
});

it.each([false, true])('repeats a previously successful link click only after the document changes (%s)', async navigated => {
  const { browser, choose, input, select } = fixture();
  const login = { ...page, url: `${origin}/login` };
  browser.currentPage.mockResolvedValueOnce(reply(login)).mockResolvedValue(reply({ ...login, docGen: navigated ? 5 : page.docGen }));
  browser.observe.mockResolvedValueOnce(reply({ elements: [control('first-ref', 'SIGN IN', { role: 'link' })] }))
    .mockResolvedValue(reply({ elements: [control('new-ref', 'SIGN IN', { role: 'link' })] }));
  choose.mockResolvedValueOnce(select({ action: 'click', control: 1 })).mockImplementationOnce(async request => {
    expect(request.messages[0].content.includes('Do not repeat that click.')).toBe(!navigated);
    return select({ action: 'click', control: 1 });
  }).mockResolvedValueOnce(select({ action: 'blocked', wall: 'phone' }));

  await expect(driveSignupBrowser(input)).resolves.toEqual({ stopped: 'Provider requires phone' });
  expect(browser.click.mock.calls.map(([target]) => target)).toEqual(navigated
    ? [{ kind: 'ref', ref: 'first-ref' }, { kind: 'ref', ref: 'new-ref' }]
    : [{ kind: 'ref', ref: 'first-ref' }]);
});

it('writes diagnostics for an unclassified blocker with safe counts of tabs opened by the action', async () => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'grunt-signup-blocked-'));
  const { browser, choose, input, select } = fixture();
  browser.currentPage.mockResolvedValue(reply({ ...page, url: `${origin}/signup` }));
  browser.observe.mockResolvedValue(reply({ elements: [control('start', 'SIGN IN', { role: 'link' })] }));
  const click = vi.fn(async () => ({ ...reply({}), receipt: { status: 'ok',
    openedPages: [{ url: `${origin}/login?secret=private-popup-query`, pageId: 'private-popup-id' }], closedPages: [],
  } }));
  choose.mockResolvedValueOnce(select({ action: 'click', control: 1 }))
    .mockResolvedValueOnce(select({ action: 'blocked', wall: 'other', reason: 'The form is unavailable for private@example.org and has private-form-value.' }, 'aihorde', 'koboldcpp/Qwen4-35B-A3B'));
  try {
    const result = await driveSignupBrowser({ ...input, directory, facts: { private_value: 'private-form-value' }, browser: { ...input.browser, click } });
    const folder = join(directory, 'diagnostics');
    const files = await readdir(folder);
    expect(files).toHaveLength(1);
    const file = join(folder, files[0]!);
    expect(result.stopped).toBe(`Signup driver reported a blocker without a supported reason (${origin}/signup). Diagnostic file ${JSON.stringify(file)}`);
    const contents = await readFile(file, 'utf8');
    const diagnostic = JSON.parse(contents);
    expect(diagnostic.blocker).toBe('other');
    expect(diagnostic.blockerReason).toBe('The form is unavailable for [email omitted] and has [redacted].');
    expect(diagnostic.modelChoices).toMatchObject([
      { source: 'antseed', model: 'glm-5.3-flash', action: 'click' },
      { source: 'aihorde', model: 'koboldcpp/Qwen4-35B-A3B', action: 'blocked' },
    ]);
    expect(diagnostic.observations).toHaveLength(2);
    expect(diagnostic.lastAction).toEqual({ action: 'click', control: 1, receipt: { ok: true, status: 'ok', openedTabs: 1, closedTabs: 0 } });
    expect(contents).not.toMatch(/private-popup-query|private-popup-id|private@example\.org|private-form-value/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('writes one slow signup snapshot before an outstanding model response finishes', async () => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'grunt-signup-progress-'));
  const { browser, choose, input, select } = fixture();
  browser.observe.mockResolvedValue(reply({ elements: [control('field', 'Email', { inputType: 'email', value: 'secret@example.com' })] }));
  const waiting = Promise.withResolvers<void>();
  const choice = Promise.withResolvers<ReturnType<typeof select>>();
  const reported = Promise.withResolvers<{ phase: string; file: string | undefined }>();
  const onSlow = vi.fn((phase: string, file: string | undefined) => reported.resolve({ phase, file }));
  choose.mockImplementation(() => { waiting.resolve(); return choice.promise; });
  vi.useFakeTimers();
  const result = driveSignupBrowser({ ...input, directory, onSlow });
  try {
    await waiting.promise;
    await vi.advanceTimersByTimeAsync(120000);
    const { phase, file } = await reported.promise;
    expect(phase).toBe('waiting for a signup model');
    expect(file).toBeDefined();
    const contents = await readFile(file!, 'utf8');
    expect(JSON.parse(contents)).toMatchObject({ waitingFor: phase, lastAction: null, observations: [{ url: `${origin}/` }] });
    expect(contents).not.toContain('secret@example.com');
    await vi.advanceTimersByTimeAsync(120000);
    expect(onSlow).toHaveBeenCalledOnce();
    choice.resolve(select({ action: 'blocked', wall: 'phone' }));
    await expect(result).resolves.toEqual({ stopped: 'Provider requires phone' });
  } finally {
    choice.resolve(select({ action: 'blocked', wall: 'phone' }));
    await result.catch(() => undefined);
    vi.useRealTimers();
    await rm(directory, { recursive: true, force: true });
  }
});

it.each([false, true])('handles five type choices on the verified MillionSeek form (corrected: %s)', async corrected => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'grunt-signup-type-'));
  const { browser, choose, input, select } = fixture();
  const signupEmail = 'paired@example.org';
  const providerOrigin = 'https://100milionseek.top';
  browser.currentPage.mockResolvedValue(reply({ ...page, origin: providerOrigin, url: `${providerOrigin}/signup` }));
  const form = (value = '') => reply({
    elements: [
      ...Array.from({ length: 18 }, (_, index) => control(`nav-${index}`, `Navigation ${index}`, { role: 'link' })),
      control('email', 'Email', { tag: 'input', inputType: 'email', value }),
      control('terms', 'Terms', { role: 'link' }),
      control('privacy', 'Privacy', { role: 'link' }),
      control('create', 'Create my key', { type: 'submit' }),
    ],
    notices: [verificationNotice('Cloudflare'), verificationNotice('Success!')],
  });
  browser.observe.mockImplementation(async () => browser.click.mock.calls.length
    ? reply({ elements: [control('copy', 'Copy key')] })
    : form(browser.type.mock.calls.length ? signupEmail : ''));
  const pollinations = (args: Record<string, unknown>) => select({ action: 'type', ...args }, 'pollinations', 'gpt-6-luna-classic');
  choose.mockResolvedValueOnce(pollinations({ control: 19 }))
    .mockResolvedValueOnce(pollinations({ control: 19, fact: signupEmail }))
    .mockResolvedValueOnce(pollinations({ control: 23, fact: 'account_email' }))
    .mockResolvedValueOnce(pollinations({ control: 19, fact: 'key_name' }))
    .mockResolvedValueOnce(select({ action: 'type', control: 19, fact: corrected ? 'signupEmail' : 'unknown_fact' }, 'aihorde', 'koboldcpp/Qwen4-35B-A3B'))
    .mockResolvedValueOnce(select({ action: 'click', control: 22 }))
    .mockResolvedValueOnce(select({ action: 'capture', control: 1 }));

  try {
    const result = await driveSignupBrowser({ ...input, directory, signupEmail, provider: 'millionseek', providerOrigins: new Set([providerOrigin]) });
    if (corrected) {
      expect(result).toEqual({ captured: true });
      expect(browser.type).toHaveBeenCalledExactlyOnceWith({ kind: 'ref', ref: 'email' }, signupEmail, expect.anything(), expect.anything());
      expect(browser.click).toHaveBeenCalledExactlyOnceWith({ kind: 'ref', ref: 'create' }, expect.anything(), expect.anything());
      expect(choose.mock.calls[5]?.[0].messages[0].content).toContain('The last action filled "Email".');
    } else {
      expect(result.stopped).toContain(`Signup page stopped progressing (${providerOrigin}/signup)`);
      expect(choose).toHaveBeenCalledTimes(5);
      expect(browser.type).not.toHaveBeenCalled();
      const [file] = await readdir(join(directory, 'diagnostics'));
      const contents = await readFile(join(directory, 'diagnostics', file!), 'utf8');
      expect(JSON.parse(contents)).toMatchObject({
        lastAction: null,
        modelChoices: [
          { source: 'pollinations', model: 'gpt-6-luna-classic', action: 'type', control: 19, rejection: 'missing_fact' },
          { source: 'pollinations', action: 'type', control: 19, rejection: 'unknown_fact' },
          { source: 'pollinations', action: 'type', rejection: 'invalid_control' },
          { source: 'pollinations', action: 'type', control: 19, rejection: 'incompatible_fact' },
          { source: 'aihorde', model: 'koboldcpp/Qwen4-35B-A3B', action: 'type', control: 19, rejection: 'unknown_fact' },
        ],
      });
      expect(contents).not.toContain(signupEmail);
    }
    const messages = choose.mock.calls.map(([request]) => request.messages[0].content);
    expect(messages[0]).toContain('Browser verification reports success.');
    expect(messages[1]).toContain('Type rejected for control 19 because the fact name was missing. Valid fact names for this control: account_email.');
    expect(messages[2]).toContain('Type rejected for control 19 because the fact name is unknown. Valid fact names for this control: account_email.');
    expect(messages[3]).toContain('Type rejected because the control number is missing or unavailable. Choose a current control number. Available fact names: key_name, account_email.');
    expect(messages[4]).toContain('Type rejected for control 19 because the fact does not match the field. Valid fact names for this control: account_email.');
    expect(choose.mock.calls[0]?.[0].tools[0].function.parameters.properties.fact.enum).toEqual(['key_name', 'account_email']);
    expect(JSON.stringify(choose.mock.calls)).not.toContain(signupEmail);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('reports a private diagnostic with the last two observations and the last broker receipt when setup stalls', async () => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'grunt-signup-stall-'));
  const { browser, choose, select } = fixture();
  const typedValue = 'PRIVATE-label';
  const current = { ...page, url: `${origin}/login/path-secret#fragment-secret?token=query-secret` };
  browser.currentPage.mockResolvedValue(reply(current));
  const elements = [control('field-ref-secret', `Name ${typedValue}`, { inputType: 'text', value: 'existing-value-secret' }),
    control('disabled-ref-secret', 'Continue with Google', { disabled: true })];
  browser.observe.mockResolvedValueOnce(reply({ elements, notices: [{ text: 'First observation' }] }))
    .mockResolvedValue(reply({ elements, notices: [
      { text: `Please verify your email at person@example.com. ${typedValue}` }, { text: 'Verification code is O4YQ' },
    ] }));
  choose.mockResolvedValueOnce(select({ action: 'type', control: 1, fact: 'key_name' }))
    .mockResolvedValue(select({ action: 'type', control: 1, fact: 'unknown' }));
  const type = vi.fn(async () => ({ ...reply({ typed: true }), receipt: {
    status: 'ok', message: 'private-broker-message', shareUrl: 'https://squire.example/private-link',
  } }));
  const model = vi.spyOn(SignupModels.prototype, 'choose').mockImplementation(choose);
  const openSession = async () => ({ ...browser, type, close: async () => {} }) as unknown as SquireClientSession;
  const squire = new BrowserSquire({ directory, signupRuntime: { connect: async () => ({ state: 'existing', openSession }) } });
  try {
    const failure = await squire.signup('fixture', origin, 'Sign in and capture an API key.', { key_name: typedValue }).catch(error => error as unknown);
    const folder = join(directory, 'diagnostics');
    const files = await readdir(folder);
    expect(files).toHaveLength(1);
    const file = join(folder, files[0]!);
    expect(setupFailureReason(failure)).toBe(`Signup page stopped progressing (${origin}/login/[page]). Diagnostic file ${JSON.stringify(file)}`);
    if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600);
    const contents = await readFile(file, 'utf8');
    const controls = [{ number: 1, type: 'text', label: 'Name [redacted]', disabled: false },
      { type: 'button', label: 'Continue with Google', disabled: true }];
    const lastObservation = { url: `${origin}/login/[page]`, controls,
      notices: ['Please verify your email at [email omitted]. [redacted]', '[redacted]'] };
    expect(JSON.parse(contents)).toEqual({
      observations: [lastObservation, lastObservation],
      lastAction: { action: 'type', control: 1, receipt: { ok: true, status: 'ok' } },
      modelChoices: [
        { source: 'antseed', model: 'glm-5.3-flash', action: 'type', control: 1 },
        ...Array.from({ length: 5 }, () => ({ source: 'antseed', model: 'glm-5.3-flash', action: 'type', control: 1, rejection: 'unknown_fact' })),
      ],
    });
    expect(contents).not.toMatch(/First observation|PRIVATE-label|existing-value-secret|path-secret|fragment-secret|query-secret|person@example\.com|O4YQ|ref-secret|private-broker-message|private-link/);
    expect(type).toHaveBeenCalledOnce();
  } finally {
    model.mockRestore();
    await squire.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('does not type an invented, unknown fact or a key name into a password field', async () => {
  const { browser, choose, input, select } = fixture();
  browser.observe.mockResolvedValue(reply({ elements: [control('field-ref', 'Password', { inputType: 'password' })] }));
  choose.mockResolvedValueOnce(select({ action: 'type', control: 1, fact: 'invented' }))
    .mockResolvedValueOnce(select({ action: 'type', control: 1, fact: 'key_name' }))
    .mockResolvedValueOnce(select({ action: 'blocked', wall: 'phone' }));
  await expect(driveSignupBrowser(input)).resolves.toEqual({ stopped: 'Provider requires phone' });
  expect(browser.type).not.toHaveBeenCalled();
});

it('includes a free short-context OpenCode model only for signup', async () => {
  const models = {
    'free-short': { id: 'free-short', limit: { context: 8000 }, cost: { input: 0, output: 0 } },
    'free-large': { id: 'free-large', limit: { context: 200000 }, cost: { input: 0, output: 0 } },
    'paid-short': { id: 'paid-short', limit: { context: 8000 }, cost: { input: 1, output: 0 } },
  };
  const fetcher = vi.fn(async () => Response.json({ opencode: { models } }));
  const signal = new AbortController().signal;
  expect(Object.keys((await readOpenCodeCatalog(signal, fetcher, 'signup')).models)).toEqual(['free-short', 'free-large']);
  expect(Object.keys((await readOpenCodeCatalog(signal, fetcher)).models)).toEqual(['free-large']);
});

it('writes a Zro key only through the broker-bound capture sink and releases the session', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-native-signup-test-'));
  const zroOrigin = 'https://zro.moonmath.ai';
  const token = 'zro-example-native-key-validated';
  const { browser, select } = fixture();
  const close = vi.fn(async () => {});
  const model = vi.spyOn(SignupModels.prototype, 'choose').mockResolvedValue(select({ action: 'capture', control: 1 }) as never);
  const openSession = vi.fn(async (options: OpenClientSessionOptions) => {
    if (options.url === 'https://accounts.google.com/AccountChooser') {
      return { currentPage: async () => reply({ ...page, origin: 'https://accounts.google.com', url: 'https://accounts.google.com/signin' }),
        close } as unknown as SquireClientSession;
    }
    const capture = options.captureDestination;
    if (capture?.kind !== 'caller_sink' || !capture.sink) throw new Error('Missing caller sink');
    const sink = capture.sink;
    browser.currentPage.mockResolvedValue(reply({ ...page, origin: zroOrigin }));
    browser.pages.mockResolvedValue(reply([{ ...page, origin: zroOrigin }]));
    browser.observe.mockResolvedValue(reply({ elements: [control('copy-ref', 'Copy API key')] }));
    return { ...browser, close, vaultCaptureFromPage: async (params: { operationId: string }) => {
      await sink.store({ operationId: params.operationId, kind: 'api_key', name: 'zro', origin: zroOrigin,
        fields: { api_key: token }, createOnly: true });
      return reply({ captured: true, stored: true });
    } } as unknown as SquireClientSession;
  });
  const squire = new BrowserSquire({ directory, signupRuntime: { connect: async () => ({ state: 'existing', openSession }) } });
  try {
    await squire.signup('zro', zroOrigin + '/overview', 'Sign in and capture one API key.');
    expect(await readVaultGrant('zro', directory)).toMatchObject({ token });
    expect(openSession.mock.calls.map(([{ url }]) => url)).toEqual(['https://accounts.google.com/AccountChooser', zroOrigin + '/overview']);
    expect(close).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(model.mock.calls)).not.toContain(token);
  } finally {
    model.mockRestore();
    await squire.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('shares one broker connection and never opens a cancelled signup that was waiting for a browser slot', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-native-queue-test-'));
  const releases: (() => void)[] = [];
  const active: string[] = [];
  const close = vi.fn(async () => {});
  const { select } = fixture();
  const model = vi.spyOn(SignupModels.prototype, 'choose').mockResolvedValue(select({ action: 'done' }) as never);
  const openSession = vi.fn(async (options: OpenClientSessionOptions) => {
    active.push(options.url);
    return {
      currentPage: async () => reply({ ...page, origin: new URL(options.url).origin }),
      pages: async () => reply([]),
      observe: async () => {
        await new Promise<void>(resolve => { releases.push(resolve); });
        return reply({ elements: [] });
      },
      close,
    } as unknown as SquireClientSession;
  });
  const connect = vi.fn(async () => ({ state: 'existing' as const, openSession }));
  const squire = new BrowserSquire({ directory, signupRuntime: { connect } });
  const signup = (name: string) => squire.signup(name, `https://${name}.example`, 'Check the free account.');
  const running = ['one', 'two', 'three'].map(signup);
  try {
    await vi.waitFor(() => expect(releases).toHaveLength(3));
    const cancelled = expect(signup('queued')).rejects.toThrow('cancelled');
    await squire.cancelSignup('queued');
    await cancelled;
    expect(active).toEqual(expect.arrayContaining(['https://one.example', 'https://two.example', 'https://three.example']));
    expect(openSession).toHaveBeenCalledTimes(4);
    const next = signup('next');
    releases[0]?.();
    await vi.waitFor(() => expect(active).toContain('https://next.example'));
    releases.slice(1).forEach(release => release());
    await Promise.all([...running, next]);
    expect(connect).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledTimes(5);
  } finally {
    releases.forEach(release => release());
    model.mockRestore();
    await squire.close();
    await rm(directory, { recursive: true, force: true });
  }
});
