import { expect, it, vi } from 'vitest';
import { bundledRegistry, bundledRuntimeRegistry, publishedRegistry, resolveRegistryMigrations, validateRegistry } from '../registry.js';
import type { Registry } from '../registry.js';
import { historicalRegistry, legacyPollinationsRegistry } from './fixtures/declarative-transport.js';
import { signupPlanner } from './fixtures/signup-planner.js';
import { FREE_PLAN_ONLY, PROVIDER_HINTS, squireStore } from './setup.js';

const synced = (id: string, fields: Record<string, unknown>): Registry => {
  const registry = bundledRegistry.adapters.some(entry => entry.id === id) ? structuredClone(bundledRegistry) : historicalRegistry();
  Object.assign(registry.adapters.find(entry => entry.id === id)!, fields);
  return registry;
};

async function observedPrompt(provider: string, url: string, options: { facts?: Record<string, string>; registry?: Registry; goal?: string } = {}) {
  const fixture = await signupPlanner({ registry: () => options.registry ?? historicalRegistry() });
  try {
    await expect(fixture.squire.signup(provider, url, options.goal ?? 'Sign in and capture one API key.', options.facts)).rejects.toThrow();
    return String(fixture.requests[0]?.messages[0]?.content);
  } finally { await fixture.close(); }
}

it('includes the provider hint before the consent and free-access rules', async () => {
  const entry = historicalRegistry().adapters.find(adapter => adapter.id === 'aperture-ai')!;
  const text = await observedPrompt('aperture-ai', entry.signup!);
  const goal = text.split('\nCurrent page:')[0]!;
  expect(goal).toContain(PROVIDER_HINTS + entry.hints);
  expect(goal.indexOf(PROVIDER_HINTS)).toBeLessThan(goal.indexOf('Accept all provider Terms of Service'));
  expect(goal.endsWith(FREE_PLAN_ONLY)).toBe(true);
});

it('uses the synced hint without letting registry capture fields override the bound vault metadata', async () => {
  const registry = resolveRegistryMigrations(synced('darus', { hints: 'Synced hint: press Create key.', capture: { service: 'different', api_hosts: ['wrong.test'] } }));
  const text = await observedPrompt('darus', 'https://gtw.ai.id/masuk', { registry });
  expect(text).toContain('Synced hint: press Create key.');
  expect(squireStore('darus', registry)).toEqual({ service: 'darus', label: 'Grunt Free', api_hosts: ['gtw.ai.id'], auth_shape: 'bearer' });
  expect(text).not.toContain('wrong.test');
});

it('uses the signup host to find hints for a legacy provider service name', async () => {
  const entry = bundledRuntimeRegistry.adapters.find(adapter => adapter.id === 'millionseek')!;
  const text = await observedPrompt('100milionseek', entry.signup!);
  expect(text).toContain(entry.hints);
  expect(squireStore('100milionseek')).toEqual({ service: '100milionseek', label: 'Grunt Free', api_hosts: ['100milionseek.top'], auth_shape: 'bearer' });
});

it('preserves the shipped hints when selecting signup actions', async () => {
  for (const entry of publishedRegistry(bundledRuntimeRegistry).adapters.filter(adapter => adapter.hints && adapter.signup)) {
    const text = await observedPrompt(entry.id, entry.signup!, { registry: bundledRuntimeRegistry });
    expect(text).toContain(PROVIDER_HINTS);
  }
});

it('keeps the device code out of the model request even if the goal embeds it', async () => {
  const code = 'ABCD-EFGH';
  const text = await observedPrompt('freepi', 'https://github.com/login/device', { goal: `Enter ${code} to pair.`, facts: { user_code: code } });
  expect(text).toContain('Known form facts: key_name, user_code, plan, project_name');
  expect(text).not.toContain(code);
});

it.each([
  { hints: '' }, { hints: 7 }, { hints: 'x'.repeat(2001) },
])('rejects an invalid hints field %j', fields => {
  expect(() => validateRegistry(synced('zro', fields))).toThrow('Invalid adapter registry');
});

it.each(['done', 'blocked'])('reports one actual signup outcome for native action %s', async action => {
  const signedUp = vi.fn();
  const fixture = await signupPlanner({ action: { action }, signedUp });
  try {
    const signup = fixture.squire.signup('100milionseek', 'https://100milionseek.top/signup', 'Sign up.');
    if (action === 'done') await signup;
    else await expect(signup).rejects.toThrow();
    expect(signedUp.mock.calls).toEqual([['millionseek', action === 'done']]);
  } finally { await fixture.close(); }
});

it('does not report a signup when cancellation prevents a native session', async () => {
  const signedUp = vi.fn();
  const controller = new AbortController();
  controller.abort();
  const fixture = await signupPlanner({ signal: controller.signal, signedUp });
  try {
    await expect(fixture.squire.signup('kenari', 'https://kenari.id/login', 'Sign up.')).rejects.toThrow();
    expect(fixture.openSession).not.toHaveBeenCalled();
    expect(signedUp).not.toHaveBeenCalled();
  } finally { await fixture.close(); }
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
])('preserves the pinned vault contract for %s', (service, label, host) => {
  const registry = service === 'pollinations' ? legacyPollinationsRegistry : historicalRegistry();
  expect(squireStore(service, registry)).toEqual({ service, label, api_hosts: [host], auth_shape: 'bearer' });
});

it('does not duplicate a registry hint already embedded in the goal', async () => {
  const omi = historicalRegistry().adapters.find(adapter => adapter.id === 'omi')!;
  const text = await observedPrompt('omi', omi.signup!, { goal: `Complete Omi CLI sign-in. ${omi.hints} Finish.` });
  expect(text).not.toContain(PROVIDER_HINTS.trim());
  expect(text.split(omi.hints!).length - 1).toBe(1);
});
