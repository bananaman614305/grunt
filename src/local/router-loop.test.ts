import { mkdtemp, rm } from 'node:fs/promises';
import { admitListed } from './fixtures/admitted-models.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { bundledRegistry, localOptInAdapters, publishedRegistry } from '../registry.js';
import type { Registry } from '../registry.js';
import { legacyReflectionBeamRegistry } from './fixtures/declarative-transport.js';
import { configure } from './main.js';
import { recordDataSharingConsent, requiresDataSharing } from './data-sharing.js';
import { MAX_OPEN_ROUTES, SourceRecovery } from './recovery.js';
import { recommendedAdapters, RETIRE_AFTER_FAILURES } from './routing.js';
import { beginSetupSession, readSetupSession } from './setup-session.js';
import { SourceError, Sources } from './source.js';
import type { ModelRequest, Source } from './source.js';
import type { SignupAgent } from './signup-mcp.js';

// Router loop behaviour from docs/router.md, tested on synthetic sources only.
const dirs: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });
const directory = async () => { const dir = await mkdtemp(join(tmpdir(), 'grunt-router-loop-')); dirs.push(dir); return dir; };
// Resolves when the recovery pass that trigger() started has finished, not after a fixed
// sleep: close() aborts a pass in flight, so a short sleep under load cut passes short.
// The deadline only bounds a hung pass; it never stands in for the condition.
const PASS_DEADLINE_MS = 15_000;
async function finished(recovery: SourceRecovery) {
  const running = (recovery as unknown as { running?: Promise<void> }).running;
  expect(running, 'trigger() should have started a pass').toBeDefined();
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([running, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('recovery pass did not finish')), PASS_DEADLINE_MS); })]);
  } finally { clearTimeout(timer); }
}
// Every candidate below has its data-sharing consent recorded, as setup would.
const consented = async (ids: string[]) => { const dir = await directory(); await recordDataSharingConsent(dir, ids.filter(id => requiresDataSharing(id))); return dir; };
const registry: Registry = { ...bundledRegistry, adapters: ['opencode', 'kilo'].map(id => ({ ...bundledRegistry.adapters.find(adapter => adapter.id === id)!, weight: 0.5 })) };
const tools = [{ type: 'function' as const, function: { name: 'operate_drive', parameters: {} } }];
const ask = (content: string, withTools = false): ModelRequest => ({ model: 'grunt', messages: [{ role: 'user', content }], cwd: '/tmp', tools: withTools ? tools : [], stream: false });
const source = (id: string, fail?: () => SourceError): Source => ({ id, supportsFunctionTools: true, available: vi.fn(async () => true),
  complete: vi.fn(async () => { if (fail) throw fail(); return { text: `${id} done` }; }) });
function pool(fail: () => SourceError, options: { sessionIdleTtlMs?: number } = {}) {
  let now = Date.parse('2026-11-20T00:00:00Z');
  const a = source('opencode', fail), b = source('kilo');
  const sources = new Sources([a, b], { registry: () => registry, random: () => 0, now: () => now, ...options });
  return { a, b, sources, advance: (ms: number) => { now += ms; } };
}
// Each failure lands after the previous bench (<= 2 h) and within the 6 h window.
let tasks = 0;
async function failRepeatedly(routes: ReturnType<typeof pool>, times: number) {
  for (let i = 0; i < times; i++) {
    // A new task each time, so stickiness to the fallback route does not hide the failing one.
    await routes.sources.complete(ask(`task ${++tasks}`), AbortSignal.timeout(1000));
    // A retired route reopens for one trial after 15 minutes, so stop advancing once it is retired.
    if (!routes.sources.retired('opencode')) routes.advance(2 * 60 * 60 * 1000 + 1);
  }
}

it('never retires a route for repeated identical failures; a named request reaches it even while benched', async () => {
  const routes = pool(() => new SourceError('upstream', 'Synthetic outage'));
  await failRepeatedly(routes, RETIRE_AFTER_FAILURES + 1);
  expect(routes.sources.retired('opencode')).toBe(false);
  const calls = vi.mocked(routes.a.complete).mock.calls.length;
  expect(calls).toBe(RETIRE_AFTER_FAILURES + 1);
  // Fail once more, then stay inside the short bench.
  await routes.sources.complete(ask('bench again'), AbortSignal.timeout(1000));
  routes.advance(10 * 60 * 1000);
  await expect(routes.sources.complete(ask('inside the bench'), AbortSignal.timeout(1000))).resolves.toEqual({ text: 'kilo done' });
  expect(routes.a.complete).toHaveBeenCalledTimes(calls + 1);
  vi.mocked(routes.a.complete).mockResolvedValueOnce({ text: 'opencode named' });
  await expect(routes.sources.complete({ ...ask('named while benched'), model: 'opencode' }, AbortSignal.timeout(1000))).resolves.toEqual({ text: 'opencode named' });
  // That success cleared the bench for automatic routing too.
  vi.mocked(routes.a.complete).mockResolvedValueOnce({ text: 'opencode back' });
  await expect(routes.sources.complete(ask('fresh try'), AbortSignal.timeout(1000))).resolves.toEqual({ text: 'opencode back' });
});

it('brings a benched route back after a successful daily maintenance probe', async () => {
  const routes = pool(() => new SourceError('upstream', 'Synthetic outage'));
  await failRepeatedly(routes, RETIRE_AFTER_FAILURES);
  expect(routes.sources.retired('opencode')).toBe(false);
  routes.advance(16 * 60 * 1000);
  vi.mocked(routes.a.complete).mockResolvedValueOnce({ text: 'Hello from opencode.' });
  await expect(routes.sources.check('opencode', AbortSignal.timeout(5000))).resolves.toMatchObject({ outcome: 'passed', evidence: 'reply' });
  vi.mocked(routes.a.complete).mockResolvedValueOnce({ text: 'opencode back' });
  await expect(routes.sources.complete(ask('after the daily check'), AbortSignal.timeout(1000))).resolves.toEqual({ text: 'opencode back' });
});

it('never retires a route for quota, which is availability rather than failure', async () => {
  const routes = pool(() => new SourceError('quota', 'Synthetic daily limit', 60));
  await failRepeatedly(routes, RETIRE_AFTER_FAILURES + 2);
  expect(routes.sources.retired('opencode')).toBe(false);
});

it('hands the driver\'s task to the next tool-capable route when its bound route fails', async () => {
  const routes = pool(() => new SourceError('upstream', 'Synthetic outage'), { sessionIdleTtlMs: 24 * 60 * 60 * 1000 });
  vi.mocked(routes.a.complete).mockResolvedValueOnce({ text: 'opencode drives' });
  const turn = ask('Set up the free zro provider', true);
  await expect(routes.sources.complete(turn, AbortSignal.timeout(1000))).resolves.toEqual({ text: 'opencode drives' });
  await expect(routes.sources.complete(turn, AbortSignal.timeout(1000))).resolves.toEqual({ text: 'kilo done' });
  const handed = vi.mocked(routes.b.complete).mock.calls.at(-1)![0];
  expect(handed.handoffPrompt).toMatch(/Original task:\nSet up the free zro provider[\s\S]*Do not restart/);
});

it('does not route a scout-retired (expiring or inactive) adapter', async () => {
  const listed = { ...registry, adapters: registry.adapters.map(adapter => adapter.id === 'opencode' ? { ...adapter, status: 'expiring' as const } : adapter) };
  const a = source('opencode'), b = source('kilo');
  const sources = new Sources([a, b], { registry: () => listed, random: () => 0 });
  await expect(sources.complete(ask('hello'), AbortSignal.timeout(1000))).resolves.toEqual({ text: 'kilo done' });
  expect(a.complete).not.toHaveBeenCalled();
});

it('refuses an explicit model whose ended offer was removed from the feed', async () => {
  const listed = publishedRegistry(bundledRegistry);
  const fallback = source('kilo');
  const sources = new Sources([fallback], { registry: () => listed });
  try {
    await expect(sources.complete({ ...ask('hello'), model: 'nous' }, AbortSignal.timeout(1000)))
      .rejects.toThrow('free offer is retired');
    expect(fallback.complete).not.toHaveBeenCalled();
  } finally { await sources.close(); }
});

function pass(ids: string[], opened: number, succeeds: (id: string) => boolean) {
  const order: { id: string; agent: boolean }[] = [];
  let open = opened;
  const agent: SignupAgent = async () => {};
  const setup = vi.fn(async (options: { adapters?: string[]; agent?: SignupAgent }) => {
    const id = options.adapters![0]!;
    order.push({ id, agent: options.agent === agent });
    if (succeeds(id)) { open++; return { unavailable: [] }; }
    return { unavailable: [id] };
  });
  return { order, setup, options: { candidates: async () => ids, open: async () => open, driver: async () => open > 0 ? agent : undefined, notify: () => {}, setup: setup as never } };
}

it(`stops at N = ${MAX_OPEN_ROUTES} open routes when the registry lists more`, async () => {
  const ids = ['tokenharbor', 'runcrate', 'beatapi', 'zro', 'kenari', 'numes', 'goedel', 'darus', 'openference', 'aperture-ai', 'millionseek', 'livekit'];
  const run = pass(ids, 2, () => true);
  const recovery = new SourceRecovery({ directory: await consented(ids), ...run.options });
  recovery.trigger(); await finished(recovery); await recovery.close();
  expect(run.order.map(entry => entry.id)).toEqual(ids.slice(0, MAX_OPEN_ROUTES - 2));
});

it('lets the first route that signs up drive the rest, and makes at most N attempts per pass', async () => {
  const ids = ['tokenharbor', 'runcrate', 'beatapi', 'zro', 'kenari', 'numes', 'goedel', 'darus', 'openference', 'aperture-ai', 'millionseek', 'livekit'];
  const run = pass(ids, 0, id => id === 'runcrate');
  const recovery = new SourceRecovery({ directory: await consented(ids), ...run.options });
  recovery.trigger(); await finished(recovery); await recovery.close();
  expect(run.order).toEqual(ids.slice(0, MAX_OPEN_ROUTES).map((id, index) => ({ id, agent: index > 1 })));
});

it('moves last pass\'s failed signups to the end so they cannot starve the rest', async () => {
  const ids = ['tokenharbor', 'runcrate', 'beatapi', 'zro', 'kenari', 'numes', 'goedel', 'darus', 'openference', 'aperture-ai', 'millionseek', 'livekit'];
  const run = pass(ids, 0, () => false);
  const recovery = new SourceRecovery({ directory: await consented(ids), ...run.options });
  recovery.trigger(); await finished(recovery);
  expect(run.order).toHaveLength(MAX_OPEN_ROUTES);
  recovery.trigger(); await finished(recovery);
  expect(run.order).toHaveLength(2 * MAX_OPEN_ROUTES);
  expect(run.order.slice(MAX_OPEN_ROUTES, MAX_OPEN_ROUTES + 2).map(entry => entry.id)).toEqual(ids.slice(MAX_OPEN_ROUTES, MAX_OPEN_ROUTES + 2));
  await recovery.close();
});

it('skips the pass while foreground setup owns signups', async () => {
  const run = pass(['zro'], 0, () => true);
  const dir = await directory();
  const session = await beginSetupSession(dir, ['zro']);
  const recovery = new SourceRecovery({ directory: dir, ...run.options });
  try {
    recovery.trigger(); await finished(recovery); await recovery.close();
    expect(run.setup).not.toHaveBeenCalled();
  } finally { await session.close(); }
});

it('hot-adds a newly listed shipped adapter in the automatic pool, not in a manual source list', async () => {
  const dir = await directory();
  const nvidia = { id: 'nvidia', kind: 'model' as const, tier: 'experimental' as const, weight: 0.01, modalities: ['text' as const], install: 'builtin:nvidia' };
  const automatic = configure({ GRUNT_CONFIG_DIR: dir }, () => bundledRegistry);
  expect(automatic.sources.map(source => source.id)).not.toContain('nvidia');
  automatic.adopt({ ...bundledRegistry, adapters: [...bundledRegistry.adapters, nvidia] });
  expect(automatic.sources.map(source => source.id)).toContain('nvidia');
  expect(automatic.status().sources.map(row => row.id)).toContain('nvidia');
  const manual = configure({ GRUNT_CONFIG_DIR: dir, GRUNT_SOURCES: 'kilo' }, () => bundledRegistry);
  manual.adopt({ ...bundledRegistry, adapters: [...bundledRegistry.adapters, nvidia] });
  expect(manual.sources.map(source => source.id)).toEqual(['kilo']);
  await Promise.all([automatic.close(), manual.close()]);
});

it('lets a background signup use the driver instead of dropping for a foreground signup', async () => {
  const { BrowserSquire, setupProviders } = await import('./setup.js');
  const agent = vi.fn<SignupAgent>(async run => { await run.call('operate_drive', {}); await run.call('operate_drive', {}); });
  const squire = new BrowserSquire({ background: true, agent });
  const client = (squire as unknown as { client: { listTools(): Promise<unknown> } }).client;
  vi.spyOn(client, 'listTools').mockResolvedValue({ tools: [{ name: 'operate_drive', inputSchema: { type: 'object' } }] });
  let drives = 0;
  vi.spyOn(squire, 'call').mockImplementation(async name => name !== 'operate_drive' ? {}
    : ++drives === 1 ? { status: 'low_confidence', session_id: 'zro-tab', options: {} } : { status: 'complete', session_id: 'zro-tab' });
  vi.spyOn(squire.credentials, 'list').mockImplementation(async () => drives > 1 ? [{ service: 'zro', reference: 'synthetic', field_names: ['api_key'] }] : []);
  vi.spyOn(squire.credentials, 'grant').mockResolvedValue({ base_url: 'https://squire.test', token: 'synthetic' });
  const result = await setupProviders(squire, { addGrant: async () => {} }, { providers: ['zro'], notify: () => {} });
  expect(agent).toHaveBeenCalledOnce();
  expect(result.dropped).toEqual([]);
  await squire.close();
});

it('excludes a benched route from usable capacity even when its catalog stays available', async () => {
  const routes = pool(() => new SourceError('upstream', 'Synthetic outage'));
  try {
    expect(routes.sources.dispatchEligible('opencode')).toBe(true);
    await routes.sources.complete(ask('bench driver'), AbortSignal.timeout(1000));
    expect(await routes.a.available()).toBe(true);
    expect(routes.sources.dispatchEligible('opencode')).toBe(false);
    expect(routes.sources.dispatchEligible('kilo')).toBe(true);
    routes.advance(15 * 60 * 1000 + 1);
    expect(routes.sources.dispatchEligible('opencode')).toBe(true);
    routes.sources.pending.add('opencode');
    expect(routes.sources.dispatchEligible('opencode')).toBe(false);
  } finally { await routes.sources.close(); }
});

it.each(['inactive', 'expiring', 'expired'] as const)('blocks %s scout routes in fixed chains and setup probes', async state => {
  const { RegistrySource } = await import('./registry-source.js');
  const adapter = bundledRegistry.adapters.find(adapter => adapter.id === 'zro')!;
  const listed: Registry = { ...bundledRegistry, adapters: [{ ...adapter,
    ...(state === 'expired' ? { expires: '2000-01-01' } : { status: state }) }] };
  for (const fixed of [false, true]) {
    const a = source('zro');
    const sources = new Sources([fixed ? new RegistrySource(a, () => listed) : a], fixed ? undefined : { registry: () => listed });
    try {
      await expect(sources.complete({ ...ask('retired'), model: 'zro' }, AbortSignal.timeout(1000))).rejects.toThrow();
      sources.pending.add('zro'); sources.verifying.add('zro');
      await expect(sources.complete({ ...ask('probe retired'), model: 'zro' }, AbortSignal.timeout(1000))).rejects.toThrow();
      expect(a.complete).not.toHaveBeenCalled();
    } finally { await sources.close(); }
  }
});

it('preserves published scout retirement for a local opt-in', async () => {
  const listed: Registry = { ...bundledRegistry, adapters: [...bundledRegistry.adapters, {
    id: 'antseed-vikey', kind: 'model', tier: 'experimental', weight: 0.01, modalities: ['text'],
    install: 'builtin:antseed-vikey', status: 'inactive'
  }] };
  const sources = configure({ GRUNT_CONFIG_DIR: await directory(), GRUNT_OPT_IN_SOURCES: 'antseed-vikey' }, () => listed);
  const opted = sources.sources.find(source => source.id === 'antseed-vikey')!;
  const complete = vi.spyOn(opted, 'complete').mockResolvedValue({ text: 'must not answer' });
  try {
    await expect(sources.complete({ ...ask('opt-in'), model: 'antseed-vikey' }, AbortSignal.timeout(1000))).rejects.toThrow();
    expect(complete).not.toHaveBeenCalled();
  } finally { await sources.close(); }
});

it('reaches every candidate across capped passes with persistent failures', async () => {
  const ids = ['tokenharbor', 'runcrate', 'beatapi', 'zro', 'kenari', 'numes', 'goedel', 'darus', 'fikra', 'openference', 'pollinations', 'livekit', 'millionseek'];
  const run = pass(ids, 0, () => false);
  const dir = await consented(ids);
  const recovery = new SourceRecovery({ directory: dir, ...run.options });
  const passes = Math.ceil((2 * ids.length) / MAX_OPEN_ROUTES);
  try {
    for (let i = 1; i <= passes; i++) {
      recovery.trigger();
      await vi.waitFor(() => expect(run.order).toHaveLength(i * MAX_OPEN_ROUTES), { timeout: PASS_DEADLINE_MS });
      await vi.waitFor(async () => expect(await readSetupSession(dir)).toBeUndefined(), { timeout: PASS_DEADLINE_MS });
    }
    expect(run.order.slice(0, ids.length).map(entry => entry.id)).toEqual(ids);
    expect(run.order.slice(ids.length, 2 * ids.length).map(entry => entry.id)).toEqual(ids);
  } finally { await recovery.close(); }
});

it.each(['earlier signup', 'driver discovery', 'expiry'] as const)('rechecks recommendation after %s before opening the next route', async change => {
  let now = Date.parse('2026-11-20T23:59:59Z');
  const listed: Registry = { ...bundledRegistry, adapters: ['runcrate', 'zro'].map(id => ({
    ...bundledRegistry.adapters.find(adapter => adapter.id === id)!, fit: 'great', status: 'active', expires: '2026-11-20'
  })) };
  const dir = await consented(['runcrate', 'zro']);
  const recommended = () => recommendedAdapters(listed, now).map(adapter => adapter.id);
  let drivers = 0;
  const setup = vi.fn(async (options: { adapters?: string[] }) => {
    if (options.adapters![0] === 'runcrate') {
      if (change === 'earlier signup') listed.adapters[1]!.status = 'inactive';
      if (change === 'expiry') now += 2000;
    }
    return { unavailable: [] };
  });
  const recovery = new SourceRecovery({ directory: dir, candidates: async () => recommended(),
    eligible: id => recommended().includes(id), open: async () => 0,
    driver: async () => {
      await Promise.resolve();
      if (++drivers === 2 && change === 'driver discovery') listed.adapters[1]!.status = 'inactive';
      return undefined;
    }, setup: setup as never, notify: () => {} });
  try {
    recovery.trigger();
    await vi.waitFor(() => expect(setup).toHaveBeenCalledOnce(), { timeout: PASS_DEADLINE_MS });
    await vi.waitFor(async () => expect(await readSetupSession(dir)).toBeUndefined(), { timeout: PASS_DEADLINE_MS });
    expect(setup.mock.calls.map(([options]) => options.adapters)).toEqual([['runcrate']]);
  } finally { await recovery.close(); }
});

it.each(['freepi', 'goedel'] as const)('excludes %s from private signup traffic while allowing reviewed public requests', async id => {
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-11-29T12:00:00Z'));
  const { FreePi } = await import('./freepi.js');
  const { DeclarativeApi } = await import('./declarative-api.js');
  const { legacyGoedelRegistry, migratedAdapter } = await import('./fixtures/declarative-transport.js');
  const dir = await directory();
  const route = id === 'freepi' ? new FreePi({ directory: dir })
    : new DeclarativeApi('goedel', { directory: dir, adapter: () => migratedAdapter('goedel'), registry: () => legacyGoedelRegistry });
  const sources = new Sources([route], { registry: () => id === 'goedel' ? legacyGoedelRegistry : bundledRegistry });
  const request = ask('Complete a provider signup', true);
  try {
    expect(sources.dispatchEligible(id)).toBe(true);
    expect(sources.dispatchEligible(id, request)).toBe(false);
    expect(sources.dispatchEligible(id, { ...request, publicContext: true })).toBe(true);
    await expect(sources.complete(request, AbortSignal.timeout(1000))).rejects.toThrow();
  } finally { await sources.close(); }
});

it.each(['unmanaged', 'no receipt', 'authorized'] as const)('uses automatic-pool authorization for hot-adds: %s', async mode => {
  const { writeAutomaticPool } = await import('./automatic-pool.js');
  const dir = await directory();
  const initial: Registry = { ...bundledRegistry, adapters: bundledRegistry.adapters.filter(adapter => ['opencode', 'kilo'].includes(adapter.id)) };
  if (mode === 'authorized') await writeAutomaticPool(dir, ['opencode', 'kilo']);
  const sources = configure({ GRUNT_CONFIG_DIR: dir, GRUNT_SOURCES: 'opencode,kilo',
    ...(mode !== 'unmanaged' ? { GRUNT_DAEMON: '1' } : {}) }, () => initial);
  const added = { id: 'nvidia', kind: 'model' as const, tier: 'experimental' as const, weight: 0.01, modalities: ['text' as const], install: 'builtin:nvidia' };
  try {
    sources.adopt({ ...initial, adapters: [...initial.adapters, added] });
    expect(sources.sources.map(source => source.id)).toEqual(mode === 'authorized' ? ['opencode', 'kilo', 'nvidia'] : ['opencode', 'kilo']);
  } finally { await sources.close(); }
});

it.each(['automatic', 'managed custom', 'manual'] as const)('matches restart enrollment after hot-add for a %s pool', async mode => {
  const { writeAutomaticPool } = await import('./automatic-pool.js');
  const dir = await directory();
  let current: Registry = { ...legacyReflectionBeamRegistry, adapters: legacyReflectionBeamRegistry.adapters.filter(adapter => ['opencode', 'kilo'].includes(adapter.id)) };
  const configured = mode === 'managed custom' ? ['opencode', 'kilo', 'codex'] : ['opencode', 'kilo'];
  if (mode === 'managed custom') await writeAutomaticPool(dir, configured, ['opencode', 'kilo']);
  const env = { GRUNT_CONFIG_DIR: dir,
    ...(mode !== 'automatic' ? { GRUNT_SOURCES: configured.join(',') } : {}),
    ...(mode === 'managed custom' ? { GRUNT_DAEMON: '1' } : {}) };
  const sources = configure(env, () => current);
  const additions = [
    ...localOptInAdapters,
    bundledRegistry.adapters.find(adapter => adapter.id === 'zro')!
  ];
  current = { ...current, adapters: [...current.adapters, ...additions] };
  const restarted = configure(env, () => current);
  try {
    sources.adopt(current);
    sources.adopt(current);
    const ids = sources.sources.map(source => source.id);
    expect(ids).toEqual(restarted.sources.map(source => source.id));
    for (const id of ['crowllm', 'antseed-vikey', 'zro']) {
      expect(ids.includes(id)).toBe(mode !== 'manual');
    }
  } finally { await Promise.all([sources.close(), restarted.close()]); }
});

it('keeps a benched route listed and lets a named request reach it', async () => {
  const routes = pool(() => new SourceError('upstream', 'Synthetic outage'));
  try {
    await expect(routes.sources.complete(ask('bench it'), AbortSignal.timeout(1000))).resolves.toEqual({ text: 'kilo done' });
    expect(routes.a.complete).toHaveBeenCalledTimes(1);
    const projected = () => routes.sources.status().sources.find(row => row.id === 'opencode')!;
    expect(projected().state).toBe('error');
    expect(routes.sources.retired('opencode')).toBe(false);
    expect(await routes.sources.models()).toEqual(['grunt', 'opencode', 'kilo']);
    await expect(routes.sources.complete({ ...ask('explicit benched request'), model: 'opencode' }, AbortSignal.timeout(1000))).rejects.toThrow('Synthetic outage');
    expect(routes.a.complete).toHaveBeenCalledTimes(2);
    routes.advance(1000);
    vi.mocked(routes.a.complete).mockResolvedValueOnce({ text: 'recovered' });
    await expect(routes.sources.complete({ ...ask('revived request'), model: 'opencode' }, AbortSignal.timeout(1000))).resolves.toEqual({ text: 'recovered' });
    expect(projected().state).toBe('ready');
  } finally { await routes.sources.close(); }
});

it('shares a bench from main failures across mixed-pool request paths; a named request bypasses it', async () => {
  const now = Date.parse('2026-11-20T00:00:00Z');
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const failing = source('kilo', () => new SourceError('upstream', 'Synthetic outage'));
  const custom = source('codex');
  const listed: Registry = { ...bundledRegistry, adapters: [bundledRegistry.adapters.find(adapter => adapter.id === 'kilo')!] };
  const sources = new Sources([failing, custom]);
  sources.setChainRegistry(() => listed);
  try {
    await expect(sources.complete(ask('failure', true), AbortSignal.timeout(1000))).resolves.toEqual({ text: 'codex done' });
    expect(failing.complete).toHaveBeenCalledTimes(1);
    expect(sources.retired('kilo')).toBe(false);
    await expect(sources.complete(ask('automatic while benched'), AbortSignal.timeout(1000))).resolves.toEqual({ text: 'codex done' });
    expect(failing.complete).toHaveBeenCalledTimes(1);
    vi.mocked(failing.complete).mockResolvedValueOnce({ text: 'recovered' });
    await expect(sources.complete({ ...ask('named while benched'), model: 'kilo' }, AbortSignal.timeout(1000))).resolves.toEqual({ text: 'recovered' });
    expect(failing.complete).toHaveBeenCalledTimes(2);
  } finally { await sources.close(); }
});

it.each(['boot', 'hot-add', 'explicit', 'receipt'] as const)('refuses a removed route after %s enrollment', async enrollment => {
  const { RegistrySource } = await import('./registry-source.js');
  for (const mixed of [false, true]) for (const descriptor of localOptInAdapters) {
    const adapter = { ...descriptor, model: descriptor.model ?? 'deepseek/deepseek-v4.1-flash-free' };
    const dir = await directory();
    const base: Registry = { ...bundledRegistry, modelFamilies: [...bundledRegistry.modelFamilies!, { family: 'Test', aliases: [adapter.model] }], adapters: [bundledRegistry.adapters.find(adapter => adapter.id === 'opencode')!] };
    let current = enrollment === 'hot-add' ? base : { ...base, adapters: [...base.adapters, adapter] };
    const managed = mixed || enrollment === 'receipt';
    const configured = ['opencode', ...(mixed ? ['codex'] : [])];
    const env = { GRUNT_CONFIG_DIR: dir,
      ...(managed ? { GRUNT_SOURCES: configured.join(','), GRUNT_DAEMON: '1' } : {}),
      ...(enrollment === 'explicit' ? { GRUNT_OPT_IN_SOURCES: adapter.id } : {}) };
    if (managed) {
      const { writeAutomaticPool } = await import('./automatic-pool.js');
      await writeAutomaticPool(dir, configured, ['opencode', ...(enrollment === 'receipt' ? [adapter.id] : [])]);
    }
    const sources = configure(env, () => current);
    try {
      current = { ...base, adapters: [...base.adapters, adapter] };
      sources.adopt(current);
      const wrapped = sources.sources.find(source => source.id === adapter.id)!;
      const delegate = wrapped instanceof RegistrySource ? wrapped.source : wrapped;
      vi.spyOn(delegate, 'available').mockResolvedValue(true);
      const completed = vi.spyOn(delegate, 'complete').mockResolvedValue({ text: 'synthetic response' });
      const request = { ...ask('registry removal'), model: adapter.id };
      await expect(sources.complete(request, AbortSignal.timeout(1000))).resolves.toEqual({ text: 'synthetic response' });
      current = base;
      sources.adopt(current);
      await expect(sources.complete(request, AbortSignal.timeout(1000))).rejects.toThrow();
      expect(completed).toHaveBeenCalledOnce();
    } finally { await sources.close(); }
  }
});

it.each([
  [0.79, 'kilo'],
  [0.81, 'livekit']
] as const)('preserves the stable share for tool requests when a stable text route is unavailable to them (draw %s)', async (draw, expected) => {
  const adapters = [['opencode', 0.6], ['kilo', 0.2], ['livekit', 0.2]] as const;
  const registry = admitListed({ ...bundledRegistry, adapters: adapters.map(([id, weight]) => ({
    ...bundledRegistry.adapters.find(adapter => adapter.id === id)!, weight, fit: 'possible' as const
  })) });
  const pool = adapters.map(([id]) => ({ ...source(id), supportsFunctionTools: id !== 'opencode' }));
  const sources = new Sources(pool, { registry: () => registry, random: () => draw });
  try {
    // Start with known availability and no reply samples that would adjust the configured weights.
    await Promise.all(pool.map(source => sources.available(source)));
    await expect(sources.complete(ask('tool request', true), AbortSignal.timeout(2000))).resolves.toMatchObject({ text: `${expected} done` });
  } finally { await sources.close(); }
});

it('tries a route with a tool anomaly after the others on the fixed chain instead of skipping it', async () => {
  const badCall = { text: '', calls: [{ id: 'bad', type: 'function' as const, function: { name: 'operate_drive', arguments: '{' } }] };
  const anomalous = source('kilo');
  vi.mocked(anomalous.complete).mockResolvedValueOnce(badCall).mockResolvedValueOnce(badCall).mockResolvedValue({ text: 'kilo answered' });
  const custom = source('codex', () => new SourceError('upstream', 'Synthetic outage'));
  const listed: Registry = { ...bundledRegistry, adapters: [bundledRegistry.adapters.find(adapter => adapter.id === 'kilo')!] };
  let now = Date.parse('2026-11-20T00:00:00Z');
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const sources = new Sources([anomalous, custom]);
  sources.setChainRegistry(() => listed);
  try {
    for (const turn of ['bad 1', 'bad 2']) {
      await sources.complete(ask(turn, true), AbortSignal.timeout(1000)).catch(() => {});
      now += 16 * 60 * 1000;
    }
    expect(sources.status().sources.find(row => row.id === 'kilo')?.toolQuarantined).toBe(true);
    const calls = vi.mocked(custom.complete).mock.calls.length;
    await expect(sources.complete(ask('after the anomaly', true), AbortSignal.timeout(1000))).resolves.toEqual({ text: 'kilo answered' });
    expect(vi.mocked(custom.complete).mock.calls.length).toBe(calls + 1);
  } finally { await sources.close(); }
});
