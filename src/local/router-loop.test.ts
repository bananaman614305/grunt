import { legacyKiloRegistry } from './fixtures/kilo-registry.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { admitListed } from './fixtures/admitted-models.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { localOptInAdapters, publishedRegistry } from '../registry.js';
import type { Registry } from '../registry.js';
import { runtimeBeamRegistry } from './fixtures/declarative-transport.js';
import { RegistrySource } from './registry-source.js';
import { configure } from './source-factory.js';
import { recordDataSharingConsent, requiresDataSharing } from './data-sharing.js';
import { RESERVE_CODING_ROUTES, SourceRecovery } from './recovery.js';
import { RETIRE_AFTER_FAILURES } from './routing-history.js';
import { recommendedAdapters } from './routing.js';
import { beginSetupSession, readSetupSession } from './setup-session.js';
import { SourceError, Sources } from './source.js';
import type { ModelRequest, Source } from './source.js';

// Router loop behaviour from docs/router.md, tested on synthetic sources only.
const dirs: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });
const directory = async () => { const dir = await mkdtemp(join(tmpdir(), 'grunt-router-loop-')); dirs.push(dir); return dir; };
// Triggers a recovery pass and resolves once it has finished, not after a fixed sleep: close()
// aborts a pass in flight, so a short sleep under load cut passes short. Each pass opens one
// setup session and closes it as the pass ends, so the session count marks completion.
// The deadline only bounds a hung pass; it never stands in for the condition.
const PASS_DEADLINE_MS = 15_000;
async function triggerPass(recovery: SourceRecovery, run: { passes: { closed: number } }) {
  const before = run.passes.closed;
  recovery.trigger();
  await expect.poll(() => run.passes.closed, { timeout: PASS_DEADLINE_MS, interval: 10 }).toBeGreaterThan(before);
}
// Every candidate below has its data-sharing consent recorded, as setup would.
const consented = async (ids: string[]) => { const dir = await directory(); await recordDataSharingConsent(dir, ids.filter(id => requiresDataSharing(id))); return dir; };
const registry: Registry = admitListed({ ...legacyKiloRegistry, adapters: ['opencode', 'kilo'].map(id => ({ ...legacyKiloRegistry.adapters.find(adapter => adapter.id === id)!, weight: 0.5 })) });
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
  expect(handed.handoffPrompt).toBe('Set up the free zro provider');
});

it('does not route a scout-retired (expiring or inactive) adapter', async () => {
  const listed = { ...registry, adapters: registry.adapters.map(adapter => adapter.id === 'opencode' ? { ...adapter, status: 'expiring' as const } : adapter) };
  const a = source('opencode'), b = source('kilo');
  const sources = new Sources([a, b], { registry: () => listed, random: () => 0 });
  await expect(sources.complete(ask('hello'), AbortSignal.timeout(1000))).resolves.toEqual({ text: 'kilo done' });
  expect(a.complete).not.toHaveBeenCalled();
});

it('refuses an explicit model whose ended offer was removed from the feed', async () => {
  const listed = publishedRegistry(legacyKiloRegistry);
  const fallback = source('kilo');
  const sources = new Sources([fallback], { registry: () => listed });
  try {
    await expect(sources.complete({ ...ask('hello'), model: 'nous' }, AbortSignal.timeout(1000)))
      .rejects.toThrow('free offer is retired');
    expect(fallback.complete).not.toHaveBeenCalled();
  } finally { await sources.close(); }
});

function pass(ids: string[], opened: number, succeeds: (id: string) => boolean) {
  const order: { id: string }[] = [];
  let open = opened;
  const setup = vi.fn(async (options: { adapters?: string[] }) => {
    const id = options.adapters![0]!;
    order.push({ id });
    if (succeeds(id)) { open++; return { unavailable: [] }; }
    return { unavailable: [id] };
  });
  const passes = { closed: 0 };
  const beginSession: typeof beginSetupSession = async (...args) => {
    // A pass that cannot open a session (foreground setup owns signups) ends right away.
    const session = await beginSetupSession(...args).catch((error: unknown) => { passes.closed++; throw error; });
    const close = session.close.bind(session);
    return Object.assign(session, { close: async () => { try { await close(); } finally { passes.closed++; } } });
  };
  return { order, setup, passes, options: { candidates: async () => ids, open: async () => open, notify: () => {}, setup: setup as never, beginSession } };
}

it(`stops at N = ${RESERVE_CODING_ROUTES} open routes when the registry lists more`, async () => {
  const ids = ['tokenharbor', 'runcrate', 'beatapi', 'zro', 'kenari', 'numes', 'goedel', 'darus', 'openference', 'aperture-ai', 'millionseek', 'livekit'];
  const run = pass(ids, 2, () => true);
  const recovery = new SourceRecovery({ directory: await consented(ids), ...run.options });
  await triggerPass(recovery, run); await recovery.close();
  expect(run.order.map(entry => entry.id)).toEqual(ids.slice(0, RESERVE_CODING_ROUTES - 2));
});

it('makes at most N signup attempts even when the coding pool starts empty', async () => {
  const ids = ['tokenharbor', 'runcrate', 'beatapi', 'zro', 'kenari', 'numes', 'goedel', 'darus', 'openference', 'aperture-ai', 'millionseek', 'livekit'];
  const run = pass(ids, 0, id => id === 'runcrate');
  const recovery = new SourceRecovery({ directory: await consented(ids), ...run.options });
  await triggerPass(recovery, run); await recovery.close();
  expect(run.order).toEqual(ids.slice(0, RESERVE_CODING_ROUTES).map(id => ({ id })));
});

it('moves last pass\'s failed signups to the end so they cannot starve the rest', async () => {
  const ids = ['tokenharbor', 'runcrate', 'beatapi', 'zro', 'kenari', 'numes', 'goedel', 'darus', 'openference', 'aperture-ai', 'millionseek', 'livekit'];
  const run = pass(ids, 0, () => false);
  const recovery = new SourceRecovery({ directory: await consented(ids), ...run.options });
  await triggerPass(recovery, run);
  expect(run.order).toHaveLength(RESERVE_CODING_ROUTES);
  await triggerPass(recovery, run);
  expect(run.order).toHaveLength(2 * RESERVE_CODING_ROUTES);
  expect(run.order.slice(RESERVE_CODING_ROUTES, RESERVE_CODING_ROUTES + 2).map(entry => entry.id)).toEqual(ids.slice(RESERVE_CODING_ROUTES, RESERVE_CODING_ROUTES + 2));
  await recovery.close();
});

it('skips the pass while foreground setup owns signups', async () => {
  const run = pass(['zro'], 0, () => true);
  const dir = await directory();
  const session = await beginSetupSession(dir, ['zro']);
  const recovery = new SourceRecovery({ directory: dir, ...run.options });
  try {
    await triggerPass(recovery, run); await recovery.close();
    expect(run.setup).not.toHaveBeenCalled();
  } finally { await session.close(); }
});

it('hot-adds a newly listed shipped adapter in the automatic pool, not in a manual source list', async () => {
  const dir = await directory();
  const nvidia = { id: 'nvidia', kind: 'model' as const, tier: 'experimental' as const, weight: 0.01, modalities: ['text' as const], install: 'builtin:nvidia' };
  const automatic = configure({ GRUNT_CONFIG_DIR: dir }, () => legacyKiloRegistry);
  expect(automatic.sources.map(source => source.id)).not.toContain('nvidia');
  automatic.adopt({ ...legacyKiloRegistry, adapters: [...legacyKiloRegistry.adapters, nvidia] });
  expect(automatic.sources.map(source => source.id)).toContain('nvidia');
  expect(automatic.status().sources.map(row => row.id)).toContain('nvidia');
  const manual = configure({ GRUNT_CONFIG_DIR: dir, GRUNT_SOURCES: 'kilo' }, () => legacyKiloRegistry);
  manual.adopt({ ...legacyKiloRegistry, adapters: [...legacyKiloRegistry.adapters, nvidia] });
  expect(manual.sources.map(source => source.id)).toEqual(['kilo']);
  await Promise.all([automatic.close(), manual.close()]);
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
  const adapter = legacyKiloRegistry.adapters.find(adapter => adapter.id === 'zro')!;
  const listed: Registry = { ...legacyKiloRegistry, adapters: [{ ...adapter,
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

it('uses an unpublished opt-in until its published model fails the context gate', async () => {
  const id = 'antseed-vikey', model = 'test/short-context';
  const current: Registry = { ...legacyKiloRegistry, adapters: [] };
  const sources = configure({ GRUNT_CONFIG_DIR: await directory(), GRUNT_OPT_IN_SOURCES: id }, () => current);
  const wrapped = sources.sources.find(source => source.id === id) as RegistrySource;
  const complete = vi.spyOn(wrapped.source, 'complete').mockResolvedValue({ text: 'opted in' });
  const request = { ...ask('opt-in'), model: id };
  try {
    await expect(sources.complete(request, AbortSignal.timeout(1000))).resolves.toMatchObject({ text: 'opted in' });
    current.adapters.push({ ...localOptInAdapters.find(adapter => adapter.id === id)!, model });
    current.modelScores = [{ family: 'Short', score: 0, aliases: [model],
      context: { tokens: 1024, url: 'https://example.com/context', checkedAt: '2026-12-01' } }];
    sources.adopt(current);
    await expect(sources.complete(request, AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'refused' });
    expect(complete).toHaveBeenCalledOnce();
  } finally { await sources.close(); }
});

it('preserves published scout retirement for a local opt-in', async () => {
  const listed: Registry = { ...legacyKiloRegistry, adapters: [...legacyKiloRegistry.adapters, {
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
  const passes = Math.ceil((2 * ids.length) / RESERVE_CODING_ROUTES);
  try {
    for (let i = 1; i <= passes; i++) {
      recovery.trigger();
      await vi.waitFor(() => expect(run.order).toHaveLength(i * RESERVE_CODING_ROUTES), { timeout: PASS_DEADLINE_MS });
      await vi.waitFor(async () => expect(await readSetupSession(dir)).toBeUndefined(), { timeout: PASS_DEADLINE_MS });
    }
    expect(run.order.slice(0, ids.length).map(entry => entry.id)).toEqual(ids);
    expect(run.order.slice(ids.length, 2 * ids.length).map(entry => entry.id)).toEqual(ids);
  } finally { await recovery.close(); }
});

it.each(['earlier signup', 'expiry'] as const)('rechecks recommendation after %s before opening the next route', async change => {
  let now = Date.parse('2026-11-20T23:59:59Z');
  const listed: Registry = { ...legacyKiloRegistry, adapters: ['runcrate', 'zro'].map(id => ({
    ...legacyKiloRegistry.adapters.find(adapter => adapter.id === id)!, fit: 'great', status: 'active', expires: '2026-11-20'
  })) };
  const dir = await consented(['runcrate', 'zro']);
  const recommended = () => recommendedAdapters(listed, now).map(adapter => adapter.id);
  const setup = vi.fn(async (options: { adapters?: string[] }) => {
    if (options.adapters![0] === 'runcrate') {
      if (change === 'earlier signup') listed.adapters[1]!.status = 'inactive';
      if (change === 'expiry') now += 2000;
    }
    return { unavailable: [] };
  });
  const recovery = new SourceRecovery({ directory: dir, candidates: async () => recommended(),
    eligible: id => recommended().includes(id), open: async () => 0,
    setup: setup as never, notify: () => {} });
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
  const sources = new Sources([route], { registry: () => admitListed(id === 'goedel' ? legacyGoedelRegistry : legacyKiloRegistry) });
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
  const initial: Registry = { ...legacyKiloRegistry, adapters: legacyKiloRegistry.adapters.filter(adapter => ['opencode', 'kilo'].includes(adapter.id)) };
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
  let current: Registry = { ...runtimeBeamRegistry, adapters: runtimeBeamRegistry.adapters.filter(adapter => ['opencode', 'kilo'].includes(adapter.id)) };
  const configured = mode === 'managed custom' ? ['opencode', 'kilo', 'codex'] : ['opencode', 'kilo'];
  if (mode === 'managed custom') await writeAutomaticPool(dir, configured, ['opencode', 'kilo']);
  const env = { GRUNT_CONFIG_DIR: dir,
    ...(mode !== 'automatic' ? { GRUNT_SOURCES: configured.join(',') } : {}),
    ...(mode === 'managed custom' ? { GRUNT_DAEMON: '1' } : {}) };
  const sources = configure(env, () => current);
  const additions = [
    ...localOptInAdapters,
    legacyKiloRegistry.adapters.find(adapter => adapter.id === 'zro')!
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
  const listed: Registry = admitListed({ ...legacyKiloRegistry, adapters: [legacyKiloRegistry.adapters.find(adapter => adapter.id === 'kilo')!] });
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
  for (const mixed of [false, true]) for (const descriptor of localOptInAdapters) {
    const adapter = { ...descriptor, model: descriptor.model ?? 'deepseek/deepseek-v4.1-flash-free' };
    const dir = await directory();
    const base: Registry = { ...legacyKiloRegistry, modelScores: [...legacyKiloRegistry.modelScores!, { family: 'Test', score: 0, aliases: [adapter.model] }], adapters: [legacyKiloRegistry.adapters.find(adapter => adapter.id === 'opencode')!] };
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

it('blocks automatic multi-turn routing to non-replaying sources while allowing single-turn, explicit, and live paused-session requests', async () => {
  const nonReplaying: Source = {
    ...source('opencode'),
    supportsMultiTurnHistory: false,
    canResumeSession: request => request.messages.at(-1)?.tool_call_id === 'call_live_paused'
  };
  const replaying = source('kilo');
  const sources = new Sources([nonReplaying, replaying], { registry: () => registry, random: () => 0 });
  try {
    // 1. Single-turn automatic request may use the non-replaying source (and binds sticky to it).
    await expect(sources.complete({
      ...ask('first turn'),
      sessionId: 'sess-mt-1'
    }, AbortSignal.timeout(1000))).resolves.toEqual({ text: 'opencode done' });
    expect(nonReplaying.complete).toHaveBeenCalledTimes(1);

    // 2. Follow-up multi-turn automatic request in the same sticky session skips non-replaying source.
    await expect(sources.complete({
      ...ask('sure'),
      sessionId: 'sess-mt-1',
      messages: [
        { role: 'user', content: 'first turn' },
        { role: 'assistant', content: 'opencode done' },
        { role: 'user', content: 'sure' }
      ]
    }, AbortSignal.timeout(1000))).resolves.toEqual({ text: 'kilo done' });
    expect(nonReplaying.complete).toHaveBeenCalledTimes(1);
    expect(replaying.complete).toHaveBeenCalledTimes(1);

    // 3. Explicit named model request still reaches the non-replaying source even with multi-turn history.
    await expect(sources.complete({
      ...ask('explicit multi-turn'),
      model: 'opencode',
      messages: [
        { role: 'user', content: 'first turn' },
        { role: 'assistant', content: 'reply' },
        { role: 'user', content: 'explicit multi-turn' }
      ]
    }, AbortSignal.timeout(1000))).resolves.toEqual({ text: 'opencode done' });
    expect(nonReplaying.complete).toHaveBeenCalledTimes(2);

    // 4. Live paused MCP session can still resume its own pending tool result.
    await expect(sources.complete({
      ...ask('first turn', true),
      sessionId: 'sess-paused',
      messages: [
        { role: 'user', content: 'first turn' },
        { role: 'assistant', content: '', tool_calls: [{ id: 'call_live_paused', type: 'function', function: { name: 'operate_drive', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'call_live_paused', content: 'ok' }
      ]
    }, AbortSignal.timeout(1000))).resolves.toEqual({ text: 'opencode done' });
    expect(nonReplaying.complete).toHaveBeenCalledTimes(3);
  } finally {
    await sources.close();
  }
});

it('Reproduction arcadr-opencode-amnesia: tightens pre-acceptance cap during recovery so a hung fallback cannot burn the 45s recovery budget', async () => {
  const triRegistry: Registry = admitListed({
    ...legacyKiloRegistry,
    adapters: ['opencode', 'kilo', 'zro'].map(id => ({
      ...legacyKiloRegistry.adapters.find(adapter => adapter.id === id)!,
      weight: id === 'opencode' ? 0.8 : id === 'kilo' ? 0.15 : 0.05
    }))
  });
  const failingPrimary: Source = {
    id: 'opencode',
    supportsFunctionTools: true,
    available: vi.fn(async () => true),
    complete: vi.fn(async () => { throw new SourceError('quota', 'Primary 429', 60); })
  };
  const hungFallback: Source = {
    id: 'kilo',
    supportsFunctionTools: true,
    available: vi.fn(async () => true),
    complete: vi.fn((_req, signal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }))
  };
  const healthyFallback = source('zro');

  // Primary fails immediately (entering recovery). Without recoveryAttemptAcceptanceMs (60ms),
  // hungFallback would wait for attemptAcceptanceMs (500ms) and blow the 250ms recovery budget.
  const sources = new Sources([failingPrimary, hungFallback, healthyFallback], {
    registry: () => triRegistry,
    random: () => 0,
    attemptAcceptanceMs: 500,
    recoveryAttemptAcceptanceMs: 60,
    failedAttemptBudgetMs: 250
  });
  try {
    const started = Date.now();
    await expect(sources.complete(ask('recover past hung fallback'), AbortSignal.timeout(2000)))
      .resolves.toEqual({ text: 'zro done' });
    expect(Date.now() - started).toBeLessThan(240);
    expect(failingPrimary.complete).toHaveBeenCalledTimes(1);
    expect(hungFallback.complete).toHaveBeenCalledTimes(1);
    expect(healthyFallback.complete).toHaveBeenCalledTimes(1);
  } finally {
    await sources.close();
  }

  // Verify the first attempt (before recovery starts) keeps full attemptAcceptanceMs, not recoveryAttemptAcceptanceMs.
  const slowPrimary: Source = {
    id: 'opencode',
    supportsFunctionTools: true,
    available: vi.fn(async () => true),
    complete: vi.fn((_req, signal) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve({ text: 'slow primary answered' }), 110);
      signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
    }))
  };
  const backup = source('kilo');
  const primarySources = new Sources([slowPrimary, backup], {
    registry: () => registry,
    random: () => 0,
    attemptAcceptanceMs: 300,
    recoveryAttemptAcceptanceMs: 40,
    failedAttemptBudgetMs: 500
  });
  try {
    await expect(primarySources.complete(ask('slow primary first attempt'), AbortSignal.timeout(2000)))
      .resolves.toEqual({ text: 'slow primary answered' });
    expect(backup.complete).not.toHaveBeenCalled();
  } finally {
    await primarySources.close();
  }

  // Verify explicit smaller attemptAcceptanceMs is honored over larger recoveryAttemptAcceptanceMs.
  const smallerCapPrimary = source('opencode', () => new SourceError('quota', '429', 60));
  const smallerCapHung: Source = {
    id: 'kilo',
    supportsFunctionTools: true,
    available: vi.fn(async () => true),
    complete: vi.fn((_req, signal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }))
  };
  const smallerCapHealthy = source('zro');
  const smallerCapSources = new Sources([smallerCapPrimary, smallerCapHung, smallerCapHealthy], {
    registry: () => triRegistry,
    random: () => 0,
    attemptAcceptanceMs: 50,
    recoveryAttemptAcceptanceMs: 400,
    failedAttemptBudgetMs: 250
  });
  try {
    const started = Date.now();
    await expect(smallerCapSources.complete(ask('smaller configured cap wins'), AbortSignal.timeout(2000)))
      .resolves.toEqual({ text: 'zro done' });
    expect(Date.now() - started).toBeLessThan(220);
  } finally {
    await smallerCapSources.close();
  }
});
