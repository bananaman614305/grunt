import { expect, it } from 'vitest';
import { PROVIDER_HINTS, PROVIDERS, squireStore } from './setup.js';
import { signupPlanner } from './fixtures/signup-planner.js';
import { bundledRegistry, isRegistryRetired } from '../registry.js';
import { planSteps } from './fixtures/key-only-goal.js';

const providers = [...new Set([...Object.keys(PROVIDERS), ...bundledRegistry.adapters.map(a => a.id)])]
  .filter(id => !isRegistryRetired(bundledRegistry, id));

async function goals(provider: string) {
  const fixture = await signupPlanner();
  try {
    const { squire, requests } = fixture;
    await squire.runs.start({ service: provider, plan: 'free', project_name: 'grunt', category: 'ai', cost_cents: 0, recurrence: 'none' });
    await expect(squire.signup(provider, `https://${provider}.test/login`, 'Sign in and capture one API key.')).rejects.toThrow();
    return requests.map(request => String(request.messages[0]?.content).split('\nCurrent page:')[0]!);
  } finally { await fixture.close(); }

}

const stripRegistryHints = (provider: string, goal: string) => {
  const hints = bundledRegistry.adapters.find(a => a.id === provider)?.hints;
  return hints ? goal.replace(`${PROVIDER_HINTS}${hints}`, '') : goal;
};

it.each(providers)('asks Squire only for the %s API key, with no plan, tier or model-enable step', async provider => {
  const built = await goals(provider);
  expect(built).toHaveLength(PROVIDERS[provider] || bundledRegistry.adapters.find(entry => entry.id === provider)?.signup ? 2 : 1);
  for (const goal of built) {
    expect(planSteps(stripRegistryHints(provider, goal).split('Provider hints')[0]!)).toEqual([]);
    expect(goal).toContain('check all optional consents');
    expect(goal).toMatch(/No paid plan|paid plan, payment, upgrade/);
  }
});

it('keeps the Zro and Token Harbor capture rules', async () => {
  expect(squireStore('zro')).toMatchObject({ service: 'zro', label: 'grunt', api_hosts: ['zro.moonmath.ai'], auth_shape: 'bearer' });
  expect(squireStore('tokenharbor')).toMatchObject({ service: 'tokenharbor', label: 'grunt', api_hosts: ['tokenharbor.ai'], auth_shape: 'bearer' });
  expect((await goals('tokenharbor'))[0]).toContain('Do not create a second key if an existing key can be captured');
});

it('flags the old Zro and Token Harbor model-enable wording', () => {
  expect(planSteps('Enable only its daily free DeepSeek V4.1 Flash access.')).toHaveLength(1);
  expect(planSteps('Enable the free model deepseek-v4.1-flash:free; never select its paid sibling.')).toHaveLength(1);
  expect(planSteps("Use the user's existing zro account or sign up for the free plan.")).toHaveLength(1);
  expect(planSteps('Use the normal Get your free tokens link to activate its recurring weekly allowance.')).toHaveLength(1);
  expect(planSteps("Complete today's ordinary DAILY CHECK-IN to activate recurring free quota.")).toHaveLength(1);
  expect(planSteps('Use only deepseek-ai/DeepSeek-V4.1-Flash at api.runcrate.ai.')).toHaveLength(1);
  expect(planSteps('No paid plan, payment method, extra account or account switching.')).toEqual([]);
});
