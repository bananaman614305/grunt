import { afterEach, expect, it, vi } from 'vitest';
import { BrowserSquire, PROVIDER_HINTS, setupProviders, squireStore } from './setup.js';
import { bundledRegistry, publishedRegistry, validateRegistry } from '../registry.js';
import { historicalRegistry } from './fixtures/declarative-transport.js';
import type { Registry } from '../registry.js';
import { legacyPollinationsRegistry } from './fixtures/declarative-transport.js';

afterEach(() => { vi.restoreAllMocks(); });

async function driveCalls(provider: string, url: string, options: { facts?: Record<string, string>; registry?: Registry; goal?: string } = {}) {
  const squire = new BrowserSquire({ registry: () => options.registry ?? historicalRegistry() });
  const call = vi.spyOn(squire, 'call').mockImplementation(async name => name === 'operate_drive' ? { status: 'complete', captured: true, session_id: `${provider}-session` } : {});
  await squire.signup(provider, url, options.goal ?? 'Sign in and capture one API key.', options.facts);
  return call.mock.calls.filter(([name]) => name === 'operate_drive').map(([, args]) => args as Record<string, unknown>);
}
const synced = (id: string, fields: Record<string, unknown>): Registry => {
  const registry = bundledRegistry.adapters.some(entry => entry.id === id) ? structuredClone(bundledRegistry) : historicalRegistry();
  Object.assign(registry.adapters.find(a => a.id === id)!, fields);
  return registry;
};

it('appends registry hints to the drive goal and derives the Squire store from the vault service', async () => {
  const entry = historicalRegistry().adapters.find(a => a.id === 'aperture-ai')!;
  const [first] = await driveCalls('aperture-ai', 'https://www.aperture-ai.run/login.html');
  expect(String(first!.goal)).toContain(`${PROVIDER_HINTS}${entry.hints}`);
  // Hints script a new signup; an existing account skips the steps it has done.
  expect(PROVIDER_HINTS).toContain('for an existing account, skip the steps already done');
  expect(first!.store).toEqual({ service: 'aperture-ai', label: 'Grunt Free', api_hosts: ['www.aperture-ai.run'], auth_shape: 'bearer' });
});

it('puts hints before the shared safety rules, which stay last', async () => {
  const [custom] = await driveCalls('aperture-ai', 'https://www.aperture-ai.run/login.html');
  const goal = String(custom!.goal);
  expect(goal.indexOf('Provider hints')).toBeLessThan(goal.indexOf('Accept required provider Terms of Service'));
  expect(goal.indexOf('Provider hints')).toBeLessThan(goal.search(/Grunt setup enables this free source|Do not opt in to optional/));
  expect(goal.endsWith('Leave optional consent unchecked. Never start a purchase, upgrade or paid trial: only the free plan is wanted.')).toBe(true);
});

it('uses hints from the synced registry, as for provider routes', async () => {
  const registry = synced('darus', { hints: 'Synced hint: press Create key.' });
  const [first] = await driveCalls('darus', 'https://gtw.ai.id/masuk', { registry });
  expect(String(first!.goal)).toContain('Synced hint: press Create key.');
  expect(String(first!.goal)).not.toContain(bundledRegistry.adapters.find(a => a.id === 'darus')!.hints!);
});

it('never takes the Squire store from registry data', async () => {
  expect(bundledRegistry.adapters.some(a => 'capture' in a)).toBe(false);
  const registry = synced('darus', { capture: { service: 'darus', label: 'other', api_hosts: ['elsewhere.test'] } });
  const [first] = await driveCalls('darus', 'https://gtw.ai.id/masuk', { registry });
  expect(first!.store).toEqual(squireStore('darus'));
  expect(first!.store).toEqual({ service: 'darus', label: 'Grunt Free', api_hosts: ['gtw.ai.id'], auth_shape: 'bearer' });
  const added = synced('kilo', { capture: { service: 'kilo', label: 'grunt' } });
  const [kilo] = await driveCalls('kilo', 'https://app.kilo.ai/profile', { registry: added });
  expect(kilo).not.toHaveProperty('store');
});

it('passes store only for the vault service this signup checks', async () => {
  const entry = bundledRegistry.adapters.find(a => a.id === 'millionseek')!;
  // Found by signup host; the store names the service the setup drives under.
  const [matched] = await driveCalls('100milionseek', 'https://100milionseek.top/signup');
  expect(String(matched!.goal)).toContain(entry.hints!);
  expect(matched!.store).toEqual({ service: '100milionseek', label: 'Grunt Free', api_hosts: ['100milionseek.top'], auth_shape: 'bearer' });
  // Same host, different vault service: hints still apply, store does not.
  const [other] = await driveCalls('millionseek-other', 'https://100milionseek.top/signup');
  expect(String(other!.goal)).toContain(entry.hints!);
  expect(other).not.toHaveProperty('store');
});

it('leaves the goal and call unchanged for an entry without hints or a Squire store', async () => {
  const [first] = await driveCalls('kilo', 'https://app.kilo.ai/profile');
  expect(String(first!.goal)).not.toContain('Provider hints');
  expect(first).not.toHaveProperty('store');
});

it('drops the hints at runtime rather than exceed the 4000-character drive goal', async () => {
  const long = 'x'.repeat(1990);
  const registry = synced('darus', { hints: long });
  const [first] = await driveCalls('darus', 'https://gtw.ai.id/masuk', { registry, goal: 'g'.repeat(2500) });
  expect(String(first!.goal)).not.toContain('Provider hints');
  expect(String(first!.goal).length).toBeLessThanOrEqual(4000);
  const [fits] = await driveCalls('darus', 'https://gtw.ai.id/masuk', { registry });
  expect(String(fits!.goal)).toContain(long);
});

it('keeps every shipped hinted drive goal within the limit', async () => {
  for (const entry of publishedRegistry(bundledRegistry).adapters.filter(a => a.hints)) {
    const [first] = await driveCalls(entry.id, entry.signup ?? `https://${entry.id}.test/`);
    expect(String(first!.goal).length).toBeLessThanOrEqual(4000);
    expect(String(first!.goal)).toContain('Provider hints');
  }
});

it('passes per-signup facts such as a device code to the drive, alongside the Grunt values', async () => {
  const [first] = await driveCalls('freepi', 'https://github.com/login/device', { facts: { user_code: 'ABCD-EFGH' } });
  expect(first!.facts).toEqual({ key_name: 'grunt', user_code: 'ABCD-EFGH', plan: 'free', project_name: 'grunt' });
  const [later] = await driveCalls('freepi', 'https://github.com/login/device');
  expect(later!.facts).toEqual({ key_name: 'grunt', plan: 'free', project_name: 'grunt' });
});

it('names key-name values key_name, which a provider fact can override', async () => {
  const [first] = await driveCalls('pollinations', 'https://enter.pollinations.ai/keys', { facts: { key_name: 'grunt-free-pollinations' }, registry: legacyPollinationsRegistry });
  expect(first!.facts).toEqual({ key_name: 'grunt-free-pollinations', plan: 'free', project_name: 'grunt-free-pollinations' });
});

it('gives each Zro creation a readable UTC minute key name with no random suffix', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const squire = new BrowserSquire();
    const call = vi.spyOn(squire, 'call').mockImplementation(async name => name === 'operate_drive' ? { status: 'complete', captured: true, session_id: 'zro-session' } : {});
    const facts = () => call.mock.calls.filter(([name]) => name === 'operate_drive').map(([, args]) => (args as Record<string, unknown>).facts);
    vi.setSystemTime(new Date('2026-11-23T14:13:02Z'));
    await squire.runs.start({ service: 'zro', plan: 'free', project_name: 'grunt', category: 'ai', cost_cents: 0, recurrence: 'none', idempotency_key: 'grunt-free-zro' });
    vi.setSystemTime(new Date('2026-11-23T14:14:40Z'));
    await squire.runs.start({ service: 'zro', plan: 'free', project_name: 'grunt', category: 'ai', cost_cents: 0, recurrence: 'none', idempotency_key: 'grunt-free-zro' });
    expect(facts()).toEqual([
      { key_name: 'grunt-20261123-1413', plan: 'free', project_name: 'grunt-20261123-1413' },
      { key_name: 'grunt-20261123-1414', plan: 'free', project_name: 'grunt-20261123-1414' }
    ]);
  } finally { vi.useRealTimers(); }
});

it.each([
  { hints: '' }, { hints: 7 }, { hints: 'x'.repeat(2001) },
])('rejects an invalid hints field: %j', fields => {
  expect(() => validateRegistry(synced('zro', fields))).toThrow('Invalid adapter registry');
});


it.each(['complete', 'dropped', 'error'])('reports one actual signup outcome for a %s browser attempt', async status => {
  const signedUp = vi.fn();
  const squire = new BrowserSquire({ signedUp });
  vi.spyOn(squire, 'call').mockImplementation(async name => {
    if (name !== 'operate_drive') return {};
    if (status === 'error') throw new Error('browser unavailable');
    return { status, session_id: 'synthetic-session' };
  });
  const signup = squire.signup('100milionseek', 'https://100milionseek.top/signup', 'Sign up.');
  if (status === 'complete') await signup;
  else await expect(signup).rejects.toThrow();
  expect(signedUp.mock.calls).toEqual([['millionseek', status === 'complete']]);
});

it('reports legacy provisioning outcomes through the same browser lifecycle', async () => {
  const signedUp = vi.fn(), squire = new BrowserSquire({ signedUp });
  vi.spyOn(squire, 'call').mockImplementation(async name => name === 'operate_drive' ? { status: 'complete', captured: true, session_id: 'synthetic-session' } : {});
  await squire.runs.start({ service: 'zro', plan: 'free', project_name: 'grunt', category: 'ai', cost_cents: 0, recurrence: 'none', idempotency_key: 'synthetic' });
  expect(signedUp.mock.calls).toEqual([['zro', true]]);
});

it('does not report a signup when cancellation prevents a browser attempt', async () => {
  const signedUp = vi.fn(), controller = new AbortController();
  controller.abort();
  const squire = new BrowserSquire({ signedUp, signal: controller.signal });
  const call = vi.spyOn(squire, 'call');
  await expect(squire.signup('kenari', 'https://kenari.id/login', 'Sign up.')).rejects.toThrow();
  expect(call).not.toHaveBeenCalled();
  expect(signedUp).not.toHaveBeenCalled();
});


it.each([
  ['zro', 'grunt', 'zro.moonmath.ai'],
  ['tokenharbor', 'grunt', 'tokenharbor.ai'],
  ['pollinations', 'grunt-free-pollinations', 'gen.pollinations.ai'],
  ['beatapi', 'grunt', 'api.beatapi.io'],
  ['kenari', 'Grunt Free', 'kenari.id'],
  ['openference', 'Grunt Free', 'api.openference.com'],
  ['darus', 'Grunt Free', 'gtw.ai.id'],
  ['aperture-ai', 'Grunt Free', 'www.aperture-ai.run'],
  ['100milionseek', 'Grunt Free', '100milionseek.top']
])('preserves the existing vault contract for %s', async (service, label, host) => {
  const [drive] = await driveCalls(service, `https://${host}/`, service === 'pollinations' ? { registry: legacyPollinationsRegistry } : {});
  expect(drive!.store).toEqual({ service, label, api_hosts: [host], auth_shape: 'bearer' });
});


it.each(['zro', 'tokenharbor', 'runcrate', 'nvidia'])('counts one failed signup when %s legacy polling times out', async provider => {
  let clock = 0, drives = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => clock);
  const signedUp = vi.fn(), squire = new BrowserSquire({ background: true, signedUp });
  const call = vi.spyOn(squire, 'call').mockImplementation(async name => {
    if (name === 'list_credentials') return { credentials: [] };
    if (name !== 'operate_drive') return {};
    if (++drives === 2) clock = 120001;
    return { status: 'needs_human', session_id: 'synthetic-session' };
  });
  const addGrant = vi.fn();
  const result = await setupProviders(squire, { addGrant }, { providers: [provider], notify: () => {} });
  expect(result.dropped).toEqual([provider]);
  expect(signedUp.mock.calls).toEqual([[provider, false]]);
  expect(call).toHaveBeenCalledWith('operate_finish', expect.objectContaining({ session_id: 'synthetic-session' }));
  expect(addGrant).not.toHaveBeenCalled();
});

it.each([
  ['zro', "On /overview press 'API Keys'. On /api-keys press 'Create key', type the supplied key_name in 'Alias', leave 'Spend limit' and 'Expiration date' empty, press 'Create'. The new key is shown once in the dialog; press its 'Copy' button so it is stored, then finish. Never press a 'Revoke' button."],
  ['kenari', "On /overview open 'API Keys' (/keys). Press 'Buat API Key', type the supplied key_name in 'Label (opsional)', then open 'Pengaturan lanjutan', choose 'Model tertentu' and tick the checkbox 'ernie-5-5-flash-preview:free' (scroll to it; do not type into 'Cari model...'). Press 'Buat Key'. The new key is shown once: press its copy button so it is stored, then finish. Never press 'Ganti key' (rotate) or 'Cabut key' (revoke)."]
])('delivers the owner-specified signup hint to Squire for %s', async (provider, hint) => {
  const [drive] = await driveCalls(provider, `https://${provider}.test/overview`);
  expect(String(drive!.goal)).toContain(`${PROVIDER_HINTS}${hint}`);
});

it('does not duplicate registry hints when the custom goal already embeds them', async () => {
  const omi = historicalRegistry().adapters.find(adapter => adapter.id === 'omi')!;
  const customGoal = `Complete Omi CLI sign-in. ${omi.hints} Finish.`;
  const [drive] = await driveCalls('omi', omi.signup!, { goal: customGoal });
  const goal = String(drive!.goal);
  expect(goal).not.toContain(PROVIDER_HINTS.trim());
  expect(goal.split(omi.hints!).length - 1).toBe(1);
});
