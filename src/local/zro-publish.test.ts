import { DeclarativeApi } from './declarative-api.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type * as Vault from './vault.js';

// Stops setup at the moment it writes the replacement into the vault, as a crash would:
// the write either lands or not, and nothing after it runs.
const crash = vi.hoisted(() => ({
  mode: undefined as undefined | 'before' | 'after',
  // Per-key behaviour for overlapping runs: waits before the vault write, and where to stop.
  keys: {} as Record<string, { wait?: () => Promise<void>; stop?: 'before' | 'after' }>,
  // Each crash point a run reached, as `<key>:<before|after>`.
  reached: [] as string[],
  // Publication lock requests, and how many of them got the lock.
  locks: { requested: 0, entered: 0 }
}));
vi.mock('./vault.js', async importOriginal => {
  const actual = await importOriginal<typeof Vault>();
  return {
    ...actual,
    writeVaultEntry: async (...args: Parameters<typeof actual.writeVaultEntry>) => {
      const key = args[1].api_key;
      const plan = crash.keys[key] ?? (key === 'working' && crash.mode ? { stop: crash.mode } : {});
      await plan.wait?.();
      if (plan.stop === 'before') { crash.reached.push(`${key}:before`); throw new Error('setup stopped before the vault write'); }
      const written = await actual.writeVaultEntry(...args);
      if (plan.stop === 'after') crash.reached.push(`${key}:after`);
      if (plan.stop === 'after') throw new Error('setup stopped after the vault write');
      return written;
    },
    withNamedLock: <T>(...args: Parameters<typeof actual.withNamedLock<T>>) => {
      const [lockDirectory, name, work, options] = args;
      if (name !== 'zro-publish') return actual.withNamedLock(lockDirectory, name, work, options);
      crash.locks.requested++;
      return actual.withNamedLock(lockDirectory, name, async () => { crash.locks.entered++; return work(); }, options);
    }
  };
});
const { setup } = await import('./setup.js');
const { readZroGrant, writeZroGrant } = await import('./fixtures/compatible-api.js');
const { readVaultEntry, writeVaultEntry } = await import('./vault.js');

const ZRO_ORIGIN = 'https://zro.moonmath.ai';
let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'grunt-zro-publish-'));
  vi.stubEnv('GRUNT_CONFIG_DIR', directory);
  crash.mode = undefined; crash.keys = {}; crash.reached = []; crash.locks = { requested: 0, entered: 0 };
  await writeVaultEntry('zro', { api_key: 'vault-limited', origin: ZRO_ORIGIN, source: 'local' }, directory);
  await writeZroGrant({ base_url: ZRO_ORIGIN, token: 'vault-limited' }, directory);
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    const authorization = new Headers(init!.headers).get('authorization') ?? '';
    if (authorization.startsWith('Bearer working')) return Response.json({ model: 'deepseek-v4.1-flash', choices: [{ message: { content: 'ready' } }] });
    return new Response(null, { status: authorization === 'Bearer stale-vault' ? 401 : 402 });
  });
});
afterEach(async () => {
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});
const squire = (token = 'working') => ({
  credentials: {
    list: async () => [{ service: 'zro', reference: `vault://${token}`, field_names: ['api_key'] }],
    grant: async () => ({ base_url: ZRO_ORIGIN, token })
  },
  runs: { start: vi.fn(), get: vi.fn() },
  materializeDirectVaultGrant: vi.fn(async () => ({ base_url: ZRO_ORIGIN, token }))
});
// What the daemon would load now; undefined when it rejects the vault and receipt pair.
const daemonKey = async () => (await readZroGrant(directory).catch(() => undefined))?.token;

it.each([
  { mode: 'before' as const, loads: 'vault-limited' },
  { mode: 'after' as const, loads: 'working' }
])('leaves the daemon a usable Zro key when setup stops $mode writing the verified replacement into the vault', async ({ mode, loads }) => {
  crash.mode = mode;
  const run = squire();
  await expect(setup(() => {}, ['zro'], { directory, squire: run, exportToVault: true })).rejects.toThrow();
  await expect(readVaultEntry('zro', directory)).resolves.toMatchObject({ api_key: loads });
  await expect(readZroGrant(directory)).resolves.toMatchObject({ token: loads });
  await expect(new DeclarativeApi('zro', { directory }).available()).resolves.toBe(true);
  expect(run.runs.start).not.toHaveBeenCalled();
  // The next run finishes publishing without a signup.
  crash.mode = undefined;
  await expect(setup(() => {}, ['zro'], { directory, squire: run, exportToVault: true })).resolves.toEqual({});
  await expect(readZroGrant(directory)).resolves.toMatchObject({ token: 'working' });
  expect(run.runs.start).not.toHaveBeenCalled();
});

it('keeps a loadable Zro key when two overlapping setup runs publish different replacements and both stop partway', async () => {
  // Run A reaches its vault write while holding the publication lock and pauses there. Only then does run B start,
  // so B always verifies its own replacement and waits for that lock while A holds it. A then writes the vault and stops.
  const aPaused = Promise.withResolvers<void>();
  let overlapped = false;
  crash.keys['working-a'] = { stop: 'after', wait: async () => {
    expect(crash.locks).toEqual({ requested: 1, entered: 1 });
    aPaused.resolve();
    await expect.poll(() => crash.locks.requested - crash.locks.entered, { timeout: 10_000, interval: 10 }).toBe(1);
    overlapped = true;
  } };
  crash.keys['working-b'] = { stop: 'before' };
  const runs = [squire('working-a'), squire('working-b')];
  const runA = setup(() => {}, ['zro'], { directory, squire: runs[0], exportToVault: true });
  // If A fails before pausing, stop waiting and report its result below.
  await Promise.race([aPaused.promise, runA.then(() => undefined, () => undefined)]);
  const runB = setup(() => {}, ['zro'], { directory, squire: runs[1], exportToVault: true });
  const results = await Promise.allSettled([runA, runB]);
  expect(results.map(result => result.status)).toEqual(['rejected', 'rejected']);
  expect(overlapped).toBe(true);
  // B only reaches its publication lock after verifying its replacement.
  expect(vi.mocked(globalThis.fetch).mock.calls.some(([, init]) => new Headers(init?.headers).get('authorization') === 'Bearer working-b')).toBe(true);
  expect(crash.reached).toEqual(['working-a:after', 'working-b:before']);
  expect(await daemonKey()).toBe('working-a');
  const vault = (await readVaultEntry('zro', directory))?.api_key;
  expect(await daemonKey()).toBe(vault);
  await expect(new DeclarativeApi('zro', { directory }).available()).resolves.toBe(true);
  for (const run of runs) expect(run.runs.start).not.toHaveBeenCalled();
}, 20_000);

it('never lets an interrupted replacement authorize a vault key that the old receipt did not verify', async () => {
  // The vault key and the receipt disagree, so the daemon already rejects the vault key.
  await writeVaultEntry('zro', { api_key: 'stale-vault', origin: ZRO_ORIGIN, source: 'local' }, directory);
  expect(await daemonKey()).toBeUndefined();
  crash.mode = 'before';
  await expect(setup(() => {}, ['zro'], { directory, squire: squire(), exportToVault: true })).rejects.toThrow();
  await expect(readVaultEntry('zro', directory)).resolves.toMatchObject({ api_key: 'stale-vault' });
  expect(await daemonKey()).toBeUndefined();
  // Finishing the replacement makes the verified key loadable.
  crash.mode = undefined;
  await expect(setup(() => {}, ['zro'], { directory, squire: squire(), exportToVault: true })).resolves.toEqual({});
  expect(await daemonKey()).toBe('working');
});
