import type * as fsPromises from 'node:fs/promises';
import { mkdtemp, mkdir, readFile, writeFile, rm, chmod, symlink, lstat, readlink } from 'node:fs/promises';
import { lstatSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { recordDataSharingConsent } from './data-sharing.js';
import { ANTSEED_BUYER_UNIT, antseedBuyerConfig, antseedBuyerUnit, antseedLock, antseedNativeAsset,
  antseedVikeyPaths, installAntseedVikey, setupAntseedVikey } from './antseed-vikey-setup.js';
import type { AntseedSetupCommand } from './antseed-vikey-setup.js';
import { ANTSEED_BUYER_PEER } from './antseed-vikey.js';
import { withDataSharingOptOut } from './fixtures/data-sharing-opt-out.js';

// Lets a test act between installer steps or fail one removal; both pass through otherwise.
const fsHooks = vi.hoisted(() => ({
  beforeSymlink: undefined as (() => Promise<void>) | undefined,
  afterSymlink: undefined as (() => void) | undefined,
  beforeRm: undefined as ((path: string) => void) | undefined
}));
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof fsPromises>();
  return { ...actual,
    symlink: async (...args: Parameters<typeof actual.symlink>) => {
      await fsHooks.beforeSymlink?.(); await actual.symlink(...args); fsHooks.afterSymlink?.();
    },
    rm: async (...args: Parameters<typeof actual.rm>) => { fsHooks.beforeRm?.(String(args[0])); return actual.rm(...args); } };
});

let directory: string;
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), 'grunt-antseed-setup-')); await chmod(directory, 0o700); });
afterEach(async () => { fsHooks.beforeSymlink = undefined; fsHooks.afterSymlink = undefined; fsHooks.beforeRm = undefined; vi.unstubAllEnvs(); await rm(directory, { recursive: true, force: true }); });
const native = Buffer.from('synthetic pinned native archive');
const nativeAsset = { url: 'https://github.com/synthetic/asset', size: native.length, sha256: createHash('sha256').update(native).digest('hex') };
async function put(path: string, body: string | Buffer) { await mkdir(dirname(path), { recursive: true }); await writeFile(path, body, { mode: 0o600 }); }
function fixture() {
  const calls: { binary: string; args: string[]; env: NodeJS.ProcessEnv; cwd: string }[] = [];
  const command: AntseedSetupCommand = vi.fn(async (binary, args, options) => {
    calls.push({ binary, args, env: options.env, cwd: options.cwd });
    if (args[0] === 'ci') {
      const root = args[args.indexOf('--prefix') + 1]!;
      for (const [name, version] of [['@antseed/cli', '0.1.253'], ['@antseed/router-local', '0.1.53'], ['better-sqlite3', '12.11.1']]) {
        await put(join(root, 'node_modules', name!, 'package.json'), JSON.stringify({ name, version }));
      }
      for (const name of ['dist/cli/index.js', 'dist/cli/commands/buyer/start.js', 'dist/plugins/drift.js', 'dist/plugins/loader.js']) {
        await put(join(root, 'node_modules/@antseed/cli', name), 'audited synthetic CLI');
      }
      await put(join(root, 'node_modules/@antseed/router-local/dist/index.js'), 'audited synthetic router');
    } else if (args[0] === '--extract') {
      const sqlite = args[args.indexOf('--directory') + 1]!;
      await put(join(sqlite, 'build/Release/better_sqlite3.node'), 'synthetic native binary');
    }
  });
  const fetcher = vi.fn(async () => new Response(native)) as unknown as typeof fetch;
  return { command, fetcher, nativeAsset, calls, verify: vi.fn(async () => true), checkPort: vi.fn(async () => true) };
}

it('pins every npm dependency and the exact reviewed native asset instead of using latest or native lifecycle scripts', () => {
  const lock = JSON.parse(antseedLock());
  expect(lock.packages[''].dependencies).toEqual({ '@antseed/cli': '0.1.253', '@antseed/router-local': '0.1.53' });
  expect(lock.lockfileVersion).toBe(3);
  type Entry = { version: string; resolved?: string; integrity?: string; link?: boolean; dependencies?: Record<string, string> };
  const packages = lock.packages as Record<string, Entry>;
  // Node resolution: look for node_modules/<dependency> beside the dependent, then in each ancestor.
  const resolves = (from: string, dependency: string) => {
    for (let base = from; ; base = base.includes('/node_modules/') ? base.slice(0, base.lastIndexOf('/node_modules/')) : '') {
      if (packages[`${base ? `${base}/` : ''}node_modules/${dependency}`]) return true;
      if (!base) return false;
    }
  };
  for (const [name, version] of Object.entries(lock.packages[''].dependencies as Record<string, string>)) {
    expect(packages[`node_modules/${name}`]?.version).toBe(version);
  }
  for (const [name, value] of Object.entries(packages)) {
    // Every required dependency is pinned inside this lockfile, so npm ci never resolves a range itself.
    for (const dependency of Object.keys(value.dependencies ?? {})) expect(resolves(name, dependency), `${name || '(root)'} -> ${dependency}`).toBe(true);
    if (!name) continue;
    expect(name).toMatch(/^(?:node_modules\/(?:@[^/]+\/)?[^/]+\/?)+$/);
    expect(value.link).toBeUndefined();
    expect(value.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(value.resolved).toMatch(/^https:\/\/registry\.npmjs\.org\//);
    expect(value.integrity).toMatch(/^sha512-/);
  }
  expect(antseedNativeAsset('linux', 'x64', '127')?.sha256).toBe('94ce113ea2d9347fcd1cf8e46445cc271d1dbd02d05a64aa460442222f023b11');
  expect(antseedNativeAsset('linux', 'x64', '137')?.sha256).toBe('99c43785639d5d3690c396ba245ee680ac8b469a46b19233a3546f0eb7f8e312');
  expect(antseedNativeAsset('darwin', 'arm64', '127')).toBeUndefined();
  expect(antseedNativeAsset('linux', 'x64', '999')).toBeUndefined();
});
it('isolates HOME and clears ambient wallet/provider overrides while pinning zero-price peer routing', () => {
  vi.stubEnv('ANTSEED_ENABLE_SETTLEMENT', 'true'); vi.stubEnv('ANTSEED_PASSPHRASE', 'synthetic-secret');
  vi.stubEnv('OPENAI_API_KEY', 'synthetic-paid-key'); vi.stubEnv('NODE_OPTIONS', '--require synthetic');
  const unit = antseedBuyerUnit(directory), config = antseedBuyerConfig();
  expect(unit).toContain('"/usr/bin/env" "-i"'); expect(unit).toContain('ANTSEED_ENABLE_SETTLEMENT=false');
  expect(unit).toContain('ANTSEED_SKIP_PLUGIN_UPDATE_CHECK=1'); expect(unit).toContain('ANTSEED_NO_UPDATE_CHECK=1');
  expect(unit).not.toMatch(/synthetic|PASSPHRASE|OPENAI_API_KEY|NODE_OPTIONS/);
  expect(config.buyer.autoSweep).toBe(false); expect(config.buyer.maxPricing.defaults).toEqual({ inputUsdPerMillion: 0, outputUsdPerMillion: 0 });
  expect(config.buyer.routingPreferences.allowedPeerIds).toEqual([ANTSEED_BUYER_PEER]);
  expect(unit).toContain('"--max-input-usd-per-million" "0" "--max-output-usd-per-million" "0"');
});
it('provisions privately from the locked graph and starts only its exact owned unit, without inference', async () => {
  const f = fixture(); await recordDataSharingConsent(directory, ['antseed-vikey']);
  const unitDirectory = join(directory, 'units');
  await expect(setupAntseedVikey({ directory, unitDirectory, ...f })).resolves.toEqual({ port: '8381' });
  const p = antseedVikeyPaths(directory);
  expect((await lstat(p.home)).mode & 0o777).toBe(0o700);
  expect((await lstat(p.receipt)).mode & 0o777).toBe(0o600);
  expect(await readlink(join(p.nativeHome, '.antseed/plugins/node_modules'))).toBe(join(p.runtime, 'node_modules'));
  expect(JSON.parse(await readFile(p.config, 'utf8'))).toEqual(antseedBuyerConfig());
  const ci = f.calls.find(c => c.args[0] === 'ci')!;
  expect(ci.args).toContain('--ignore-scripts'); expect(ci.env).not.toHaveProperty('ANTSEED_PASSPHRASE');
  expect(f.calls.filter(c => c.binary === 'systemctl').map(c => c.args)).toEqual([
    ['--user', 'show-environment'], ['--user', 'daemon-reload'], ['--user', 'enable', '--now', ANTSEED_BUYER_UNIT]
  ]);
  expect(await readFile(join(unitDirectory, ANTSEED_BUYER_UNIT), 'utf8')).toBe(antseedBuyerUnit(directory));
  expect(f.fetcher).toHaveBeenCalledTimes(1);
  const before = f.calls.length; await setupAntseedVikey({ directory, unitDirectory, ...f });
  expect(f.calls.slice(before).every(c => c.binary === 'systemctl')).toBe(true);
  expect(f.fetcher).toHaveBeenCalledTimes(1);
});
it('stays off under the setup opt-out before any installer or service operation', async () => {
  await withDataSharingOptOut(async () => {
    const f = fixture(); await expect(setupAntseedVikey({ directory, ...f })).rejects.toThrow('setup approval');
    expect(f.calls).toHaveLength(0); expect(f.fetcher).not.toHaveBeenCalled();
  });
});
it('preserves a conflicting existing service without installation or replacement', async () => {
  const f = fixture(); await recordDataSharingConsent(directory, ['antseed-vikey']);
  const unitDirectory = join(directory, 'units'), unit = join(unitDirectory, ANTSEED_BUYER_UNIT);
  await put(unit, '[Service]\nExecStart=/existing/buyer\n');
  await expect(setupAntseedVikey({ directory, unitDirectory, ...f })).rejects.toThrow('existing services were preserved');
  expect(await readFile(unit, 'utf8')).toContain('/existing/buyer'); expect(f.calls).toHaveLength(0);
});
it('preserves another application on the buyer port before creating a service', async () => {
  const f = fixture(); await recordDataSharingConsent(directory, ['antseed-vikey']); f.checkPort.mockResolvedValue(false);
  const unitDirectory = join(directory, 'units');
  await expect(setupAntseedVikey({ directory, unitDirectory, ...f })).rejects.toThrow('belongs to another process');
  expect(f.calls).toHaveLength(0); expect(f.fetcher).not.toHaveBeenCalled();
  await expect(readFile(join(unitDirectory, ANTSEED_BUYER_UNIT))).rejects.toMatchObject({ code: 'ENOENT' });
});
it('skips installation when a user systemd manager is unavailable', async () => {
  const f = fixture(); await recordDataSharingConsent(directory, ['antseed-vikey']);
  const inner = f.command;
  f.command = vi.fn(async (...args) => { if (args[0] === 'systemctl') throw new Error('no user bus'); await inner(...args); });
  await expect(setupAntseedVikey({ directory, unitDirectory: join(directory, 'units'), ...f })).rejects.toThrow('running user systemd manager');
  expect(f.calls).toHaveLength(0); expect(f.fetcher).not.toHaveBeenCalled();
});
it('rejects altered native bytes before extraction or a receipt can authorize startup', async () => {
  const f = fixture(); f.fetcher = vi.fn(async () => new Response(Buffer.from('corrupt'))) as unknown as typeof fetch;
  await expect(installAntseedVikey({ directory, ...f })).rejects.toThrow('setup did not complete');
  expect(f.calls.some(c => c.args[0] === '--extract')).toBe(false);
  await expect(readFile(antseedVikeyPaths(directory).receipt)).rejects.toMatchObject({ code: 'ENOENT' });
});
it('fails closed on installed CLI corruption instead of silently replacing a running runtime', async () => {
  const f = fixture(); const p = await installAntseedVikey({ directory, ...f });
  await writeFile(p.entry, 'changed executable');
  const before = f.calls.length;
  await expect(installAntseedVikey({ directory, ...f })).rejects.toThrow('setup did not complete');
  expect(f.calls).toHaveLength(before); expect(await readFile(p.entry, 'utf8')).toBe('changed executable');
});
it('refuses a changed router lookup rather than importing a different user plugin tree', async () => {
  const f = fixture(), p = await installAntseedVikey({ directory, ...f });
  const link = join(p.nativeHome, '.antseed/plugins/node_modules');
  await rm(link); await symlink(join(directory, 'other-plugins'), link);
  const before = f.calls.length;
  await expect(installAntseedVikey({ directory, ...f })).rejects.toThrow('setup did not complete');
  expect(f.calls).toHaveLength(before);
});
it('does not mark an interrupted installation ready or start services', async () => {
  const f = fixture(), controller = new AbortController(), inner = f.command;
  f.command = vi.fn(async (...args) => { await inner(...args); if (args[1][0] === 'ci') controller.abort(); });
  await expect(installAntseedVikey({ directory, signal: controller.signal, ...f })).rejects.toBeDefined();
  await expect(readFile(antseedVikeyPaths(directory).receipt)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(f.calls.some(c => c.binary === 'systemctl')).toBe(false);
});
it('rejects symlinked state and cancellation without launching installer commands', async () => {
  const f = fixture(), p = antseedVikeyPaths(directory), outside = join(directory, 'outside');
  await mkdir(outside); await symlink(outside, p.home);
  await expect(installAntseedVikey({ directory, ...f })).rejects.toThrow('setup did not complete');
  await rm(p.home); const controller = new AbortController(); controller.abort();
  await expect(installAntseedVikey({ directory, signal: controller.signal, ...f })).rejects.toBeDefined();
  expect(f.calls).toHaveLength(0);
});
it('rejects a symlinked ancestor before installing files outside the private source tree', async () => {
  const f = fixture(), p = antseedVikeyPaths(directory), outside = join(directory, 'outside');
  await mkdir(p.home, { mode: 0o700 }); await mkdir(outside, { mode: 0o700 });
  await symlink(outside, join(p.home, 'state'));
  // A partially pre-existing state directory must not let setup write config
  // outside the owned tree even though the final config itself is not a link.
  await expect(installAntseedVikey({ directory, ...f })).rejects.toThrow('setup did not complete');
  await expect(readFile(join(outside, 'config.json'))).rejects.toMatchObject({ code: 'ENOENT' });
});
it('keeps an existing plugin entry and removes only the promoted runtime when setup fails after promotion', async () => {
  const f = fixture(), p = antseedVikeyPaths(directory), entry = join(p.nativeHome, '.antseed/plugins/node_modules');
  // An existing entry where the plugin link belongs makes setup fail after the runtime is promoted.
  await put(entry, 'existing plugin entry');
  for (const path of [p.home, p.nativeHome, join(p.nativeHome, '.antseed'), join(p.nativeHome, '.antseed/plugins')]) await chmod(path, 0o700);
  await expect(installAntseedVikey({ directory, ...f })).rejects.toThrow('setup did not complete');
  expect(await readFile(entry, 'utf8')).toBe('existing plugin entry');
  for (const path of [p.runtime, p.state, p.config, p.receipt]) await expect(lstat(path)).rejects.toMatchObject({ code: 'ENOENT' });
});
it('never replaces an existing config and removes what the attempt created', async () => {
  const f = fixture(), p = antseedVikeyPaths(directory);
  await mkdir(p.state, { recursive: true, mode: 0o700 }); await chmod(p.home, 0o700);
  await writeFile(p.config, 'existing config\n', { mode: 0o600 });
  await expect(installAntseedVikey({ directory, ...f })).rejects.toThrow('setup did not complete');
  expect(await readFile(p.config, 'utf8')).toBe('existing config\n');
  for (const path of [p.runtime, p.nativeHome, p.receipt]) await expect(lstat(path)).rejects.toMatchObject({ code: 'ENOENT' });
});
it('removes the promoted runtime even when the config path is a directory', async () => {
  const f = fixture(), p = antseedVikeyPaths(directory);
  await mkdir(p.config, { recursive: true, mode: 0o700 }); await chmod(p.home, 0o700); await chmod(p.state, 0o700);
  await expect(installAntseedVikey({ directory, ...f })).rejects.toThrow('setup did not complete');
  expect((await lstat(p.config)).isDirectory()).toBe(true);
  for (const path of [p.runtime, p.nativeHome, p.receipt]) await expect(lstat(path)).rejects.toMatchObject({ code: 'ENOENT' });
});
it('reports cancellation, not a missing systemd manager, when the preflight is aborted', async () => {
  const f = fixture(), controller = new AbortController(); await recordDataSharingConsent(directory, ['antseed-vikey']);
  const reason = new Error('setup cancelled');
  f.command = vi.fn(async () => { controller.abort(reason); throw new Error('systemctl interrupted'); });
  await expect(setupAntseedVikey({ directory, unitDirectory: join(directory, 'units'), signal: controller.signal, ...f })).rejects.toBe(reason);
});
it('reports cancellation while waiting for the buyer to become ready', async () => {
  const f = fixture(), controller = new AbortController(); await recordDataSharingConsent(directory, ['antseed-vikey']);
  const reason = new Error('setup cancelled');
  f.verify.mockImplementation(async () => { setTimeout(() => controller.abort(reason), 10); return false; });
  await expect(setupAntseedVikey({ directory, unitDirectory: join(directory, 'units'), signal: controller.signal, ...f })).rejects.toBe(reason);
});
it('keeps files another writer adds to a directory the installer created', async () => {
  const f = fixture(), p = antseedVikeyPaths(directory);
  fsHooks.beforeSymlink = async () => {
    await writeFile(join(p.state, 'identity.json'), 'other writer identity', { mode: 0o600 });
    await writeFile(p.config, 'other writer config', { mode: 0o600 });
  };
  await expect(installAntseedVikey({ directory, ...f })).rejects.toThrow('setup did not complete');
  expect(await readFile(join(p.state, 'identity.json'), 'utf8')).toBe('other writer identity');
  expect(await readFile(p.config, 'utf8')).toBe('other writer config');
  for (const path of [p.runtime, p.receipt, join(p.nativeHome, '.antseed')]) await expect(lstat(path)).rejects.toMatchObject({ code: 'ENOENT' });
});
it('removes a config it published even when cleaning up its temporary file fails', async () => {
  const f = fixture(), p = antseedVikeyPaths(directory);
  // state/ already exists, so removing it cannot take the config with it.
  await mkdir(p.state, { recursive: true, mode: 0o700 }); await chmod(p.home, 0o700);
  fsHooks.beforeRm = path => {
    if (path.startsWith(`${p.config}.`) && path.endsWith('.tmp')) throw Object.assign(new Error('EPERM: synthetic unlink failure'), { code: 'EPERM' });
  };
  await expect(installAntseedVikey({ directory, ...f })).rejects.toThrow('setup did not complete');
  fsHooks.beforeRm = undefined;
  for (const path of [p.config, p.runtime, p.receipt, join(p.nativeHome, '.antseed')]) await expect(lstat(path)).rejects.toMatchObject({ code: 'ENOENT' });
});
it.each([
  ['renamed over the path', (link: string, target: string) => { symlinkSync(target, `${link}.other`); renameSync(`${link}.other`, link); }],
  // Unlinking frees the inode number, which ext4 can hand straight to the new link.
  ['unlinked and recreated', (link: string, target: string) => { unlinkSync(link); symlinkSync(target, link); }]
])('leaves a config and a plugin link another operation %s in place of its own, even with identical contents', async (_name, replaceLink) => {
  const f = fixture(), p = antseedVikeyPaths(directory), link = join(p.nativeHome, '.antseed/plugins/node_modules');
  let replaced = false;
  fsHooks.beforeRm = path => {
    if (replaced || !path.startsWith(`${p.config}.`) || !path.endsWith('.tmp')) return;
    replaced = true;
    // Right after the config is published: another operation swaps in its own
    // copies of the config and plugin link, and writes the receipt first.
    const identical = readFileSync(p.config);
    writeFileSync(`${p.config}.other`, identical, { mode: 0o600 }); renameSync(`${p.config}.other`, p.config);
    replaceLink(link, join(p.runtime, 'node_modules'));
    writeFileSync(p.receipt, 'other operation receipt', { mode: 0o600 });
  };
  await expect(installAntseedVikey({ directory, ...f })).rejects.toThrow('setup did not complete');
  expect(JSON.parse(await readFile(p.config, 'utf8'))).toEqual(antseedBuyerConfig());
  expect((await lstat(link)).isSymbolicLink()).toBe(true);
  expect(await readFile(p.receipt, 'utf8')).toBe('other operation receipt');
});
it('leaves a plugin link another operation renames into place while the installer creates its own', async () => {
  const f = fixture(), p = antseedVikeyPaths(directory), link = join(p.nativeHome, '.antseed/plugins/node_modules');
  let replaced = false, other: number | undefined;
  fsHooks.afterSymlink = () => {
    if (replaced) return;
    replaced = true;
    symlinkSync(join(p.runtime, 'node_modules'), `${link}.other`); renameSync(`${link}.other`, link);
    other = lstatSync(link).ino;
  };
  await expect(installAntseedVikey({ directory, ...f })).rejects.toThrow('setup did not complete');
  expect(lstatSync(link).ino).toBe(other);
});
