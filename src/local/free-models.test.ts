import { legacyKiloRegistry } from './fixtures/kilo-registry.js';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createLocalApp } from './api.js';
import { Sources } from './source.js';
import type { Completion, ModelRequest } from './source.js';
import { setupProviders } from './setup.js';
import { signupPlanner } from './fixtures/signup-planner.js';
import { defaultProviderOrigin, providerAllowedRequestOrigins } from './vault.js';
import type * as Prompts from '@clack/prompts';
import type { SetupSquire } from './setup.js';

vi.mock('@clack/prompts', async importOriginal => ({ ...await importOriginal<typeof Prompts>(), confirm: vi.fn(async () => true) }));

let stateDir: string;
beforeEach(async () => {
  stateDir = await mkdtemp(join(tmpdir(), 'grunt-approval-test-'));
  vi.stubEnv('XDG_CONFIG_HOME', stateDir);
  vi.stubEnv('GRUNT_CONFIG_DIR', '');
  vi.stubEnv('GRUNT_SQUIRE_XDG_CONFIG_HOME', '');
});
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); await rm(stateDir, { recursive: true, force: true }); });
it('passes the OpenCode fixture conversation and finish reason through Grunt HTTP', async () => {
  const fixture = JSON.parse(await readFile(new URL('./fixtures/opencode.json', import.meta.url), 'utf8'));
  const complete = vi.fn(async (_request: ModelRequest): Promise<Completion> => ({ text: 'bridge works 42', finishReason: 'length' }));
  const sources = new Sources([{ id: 'opencode', available: async () => true, complete }]);
  const app = createLocalApp(sources);
  fixture.cwd = '/tmp'; fixture.model = 'opencode'; fixture.stream = false; fixture.tools = [];
  expect((await (await app.request('http://127.0.0.1:8788/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(fixture) })).json()).choices[0]).toMatchObject({ finish_reason: 'length', message: { content: 'bridge works 42' } });
  fixture.messages.push({ role: 'assistant', content: 'bridge works 42' }, { role: 'user', content: '  Repeat it.\n' });
  await app.request('http://127.0.0.1:8788/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(fixture) });
  expect(complete).toHaveBeenCalledTimes(2);
  expect(complete.mock.calls[0]![0].messages.at(-1)?.content).toEqual(fixture.messages[1].content);
  expect(complete.mock.calls[1]![0].messages.at(-1)?.content).toBe('  Repeat it.\n');
  await sources.close();
});

function fakeSquire() {
  const credentials: { service: string; reference: string; field_names: string[] }[] = [];
  const squire: SetupSquire = {
    credentials: {
      list: vi.fn(async () => credentials),
      grant: vi.fn(async reference => ({ base_url: 'https://egress.squire.test/v1', token: `synthetic-${reference}` }))
    },
    runs: {
      start: vi.fn(async input => {
        credentials.push({ service: input.service, reference: input.service, field_names: ['api_key'] });
        return { run: { id: input.service, state: 'completed' }, decision: 'silent' as const };
      }),
      get: vi.fn(async () => ({ state: 'completed' }))
    }
  };
  return squire;
}

it('provisions a free provider through the user Squire grant', async () => {
  const squire = fakeSquire(), imported: unknown[] = [], output: string[] = [];
  await setupProviders(squire, { addGrant: async (platform, grant) => { imported.push({ platform, grant }); } }, { providers: ['groq'], notify: line => output.push(line) });
  expect(vi.mocked(squire.runs.start).mock.calls.map(([input]) => input.service)).toEqual(['groq']);
  expect(imported).toEqual(['groq'].map(platform => ({ platform, grant: { base_url: 'https://egress.squire.test/v1', token: `synthetic-${platform}` } })));
  expect(JSON.stringify(output)).not.toContain('synthetic-');
  expect(output.filter(o => o.includes('https://squire.test/approve'))).toHaveLength(0);
  expect(vi.mocked(squire.runs.start).mock.calls.every(([i]) => i.cost_cents === 0)).toBe(true);
});

it.each([
  { provider: 'groq' as const, service: ' Groq ', field: 'api_key', initiallyKnown: false },
  { provider: 'groq' as const, service: 'Groq', field: 'value', initiallyKnown: true },
  { provider: 'groq' as const, service: 'groq', field: 'apiKey', initiallyKnown: false },
  { provider: 'groq' as const, service: 'GROQ', field: 'GROQ_API_KEY', initiallyKnown: false }
])('reuses $service/$field without starting unnecessary provisioning', async ({ provider, service, field, initiallyKnown }) => {
  const squire = fakeSquire(), output: string[] = [], addGrant = vi.fn();
  vi.mocked(squire.runs.start).mockResolvedValue({ decision: 'needs_approval', approval_url: 'https://squire.test/sms', run: { id: 'sms', state: 'awaiting_approval' } });
  if (!initiallyKnown) {
    expect(await setupProviders(squire, { addGrant }, { providers: [provider], notify: line => output.push(line) })).toMatchObject({ dropped: [provider], reused: [] });
    expect(output.join('\n')).not.toContain('https://squire.test/sms');
    expect(addGrant).not.toHaveBeenCalled();
  }
  vi.mocked(squire.credentials.list).mockResolvedValue([{ service, reference: 'existing', field_names: [field] }]);
  await setupProviders(squire, { addGrant }, { providers: [provider], notify: () => {} });
  expect(squire.runs.start).toHaveBeenCalledTimes(initiallyKnown ? 0 : 1);
  expect(squire.credentials.grant).toHaveBeenCalledWith('existing');
  expect(addGrant).toHaveBeenCalledWith(provider, { base_url: 'https://egress.squire.test/v1', token: 'synthetic-existing' });
});

it('opens only configured signup URLs on the local native client', async () => {
  const fixture = await signupPlanner();
  try {
    const start = (service: string) => fixture.squire.runs.start({ service, plan: 'free', project_name: 'grunt', category: 'ai', cost_cents: 0, recurrence: 'none' });
    await expect(start('groq')).resolves.toMatchObject({ decision: 'drop', reason: 'No signup URL configured' });
    expect(fixture.openSession).not.toHaveBeenCalled();
    await start('nvidia');
    expect(fixture.openSession).toHaveBeenCalledWith(expect.objectContaining({
      url: 'https://build.nvidia.com/settings/api-keys', captureDestination: expect.objectContaining({ kind: 'caller_sink' }),
    }));
  } finally { await fixture.close(); }
});

it.each([
  { reason: 'Provider denied automated account creation.', remaining: '' },
  { reason: 'Provider denied automated account creation.', remaining: 'API key: synthetic-private-value; password=short-secret; token https://example.test/?token=private; gsk_syntheticprivatevalue1234567890' },
  { reason: 'Provider denied automated account creation. password is SyntheticPass!42.', remaining: '' },
  { reason: 'Provider denied automated account creation. your token was "SyntheticToken!42".', remaining: '' },
  { reason: "Provider denied automated account creation. secret = 'Synthetic Secret!42'", remaining: '' },
  { reason: 'Provider denied automated account creation. api key: "SyntheticKey!42"', remaining: '' },
  { reason: 'Provider denied automated account creation. passcode is SyntheticCode!42', remaining: '' },
  { reason: 'Provider denied automated account creation. credential SyntheticCredential!42', remaining: '' },
  { reason: 'Provider denied automated account creation. key might be SyntheticKey!42', remaining: '' }
])('reports only safe refusal details and drops only the refusing provider ($reason)', async ({ reason, remaining }) => {
  const squire = fakeSquire();
  vi.mocked(squire.runs.start).mockImplementation(async input => ({
    run: { id: input.service, state: 'dropped' }, decision: 'drop', reason: [reason, remaining].filter(Boolean).join(' '),
  }));
  const addGrant = vi.fn(), notify = vi.fn();
  const result = await setupProviders(squire, { addGrant }, { providers: ['groq', 'nvidia'], notify });
  expect(result.dropped).toEqual(['groq', 'nvidia']);
  const message = notify.mock.calls.flat().join('\n');
  expect(message).toContain('Provider denied automated account creation.');
  for (const secret of ['synthetic-private-value', 'short-secret', 'https://example.test', 'gsk_syntheticprivatevalue', 'SyntheticPass!42', 'SyntheticToken!42', 'Synthetic Secret!42', 'SyntheticKey!42', 'SyntheticCode!42', 'SyntheticCredential!42']) expect(message).not.toContain(secret);
  expect(squire.runs.start).toHaveBeenCalledTimes(2);
  expect(addGrant).not.toHaveBeenCalled();
});

it('preserves refusal details from rejected setup runs', async () => {
  const squire = fakeSquire();
  vi.mocked(squire.runs.start).mockResolvedValue({ decision: 'reject', reason: 'Free API access is unavailable in this region.', run: { id: 'groq', state: 'rejected' } });
  await expect(setupProviders(squire, { addGrant: vi.fn() }, { providers: ['groq'], notify: vi.fn() })).rejects.toThrow('Free API access is unavailable in this region.');
});

it.each([true, false])('explicit Kilo setup connects once, provisioning only when missing (%s)', async saved => {
  const squire = fakeSquire(), addGrant = vi.fn();
  if (saved) vi.mocked(squire.credentials.list).mockResolvedValue([{ service: 'kilo', reference: 'saved-kilo', field_names: ['value'] }]);
  await setupProviders(squire, { addGrant }, { providers: ['kilo'], notify: vi.fn() });
  expect(addGrant).toHaveBeenCalledTimes(1);
  expect(addGrant).toHaveBeenCalledWith('kilo', expect.any(Object));
  expect(squire.runs.start).toHaveBeenCalledTimes(saved ? 0 : 1);
});

it('uses the Kilo profile and gateway grant metadata for explicit signup', async () => {
  const fixture = await signupPlanner({ registry: () => legacyKiloRegistry });
  try {
    await fixture.squire.runs.start({ service: 'kilo', plan: 'free', project_name: 'grunt', category: 'ai', cost_cents: 0, recurrence: 'none' });
    expect(fixture.openSession).toHaveBeenCalledWith(expect.objectContaining({ url: 'https://app.kilo.ai/profile' }));
    expect([defaultProviderOrigin('kilo'), ...providerAllowedRequestOrigins('kilo')]).toEqual(expect.arrayContaining(['https://api.kilo.ai', 'https://ai-gateway.kilo.ai']));
  } finally { await fixture.close(); }
});
