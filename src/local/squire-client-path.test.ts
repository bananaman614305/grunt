import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SQUIRE_ABI_FILENAME,
  SQUIRE_CRASH_RESET_COMMAND,
  SQUIRE_LATEST_URL,
  SQUIRE_PACKAGE_NAME,
  SQUIRE_RUNTIME_DIR,
  SquireNativeCrashError,
  compareSemver,
  parseSemver,
  parseStableSemver,
  probeSquireClientEntry,
  resolveSquireCandidates,
  resolveSquirePackage,
  squireBrokerRuntimeMarker,
  squireClientPath
} from './squire-client-path.js';
import type { SquireInstallRun } from './squire-client-path.js';
import { resolveNpmCommand } from './isolated-npm.js';
import { loadSquireClient } from './squire-connect.js';

const loadClient = (...args: Parameters<typeof loadSquireClient>) => loadSquireClient(...args).then(result => result.client);

let root: string;
let configDir: string;
const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;

async function writeFakeSquirePackage(
  packageDir: string,
  version: string,
  options: { name?: string; clientBody?: string; marker?: string } = {}
) {
  const distDir = join(packageDir, 'dist');
  await mkdir(distDir, { recursive: true });
  await writeFile(
    join(packageDir, 'package.json'),
    JSON.stringify({
      name: options.name ?? SQUIRE_PACKAGE_NAME,
      version,
      type: 'module'
    }),
    { mode: 0o600 }
  );
  const marker = options.marker ?? `sdk-${version}`;
  await writeFile(
    join(distDir, 'client.js'),
    options.clientBody ?? `export function openSession() {}\nexport const SDK_MARKER = ${JSON.stringify(marker)};\nexport const SDK_VERSION = ${JSON.stringify(version)};\n`,
    { mode: 0o600 }
  );
  await writeFile(
    join(distDir, 'profile-env.js'),
    'export function resolveProfileFromEnv(env = process.env) { const v = (env.TRUSTY_SQUIRE_PROFILE ?? "").trim(); return !v || v === "default" ? undefined : v; }\nexport async function resolveProfileAccountId(p) { return p; }\n',
    { mode: 0o600 }
  );
  await writeFile(join(distDir, 'bin.js'), 'export default {};\n', { mode: 0o600 });
}

function registryResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

function createFakeInstaller(
  installFn?: (prefix: string, requestedVersion: string, args: string[], env: NodeJS.ProcessEnv | undefined) => Promise<void>
): { run: ReturnType<typeof vi.fn<SquireInstallRun>>; calls: { binary: string; args: string[]; env: NodeJS.ProcessEnv | undefined }[] } {
  const calls: { binary: string; args: string[]; env: NodeJS.ProcessEnv | undefined }[] = [];
  const run = vi.fn<SquireInstallRun>(async (binary, args, options) => {
    calls.push({ binary, args, env: options?.env });
    const prefixIndex = args.indexOf('--prefix');
    const prefix = prefixIndex >= 0 ? args[prefixIndex + 1]! : '';
    const pkgJson = JSON.parse(await readFile(join(prefix, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>;
    };
    const requestedVersion = pkgJson.dependencies[SQUIRE_PACKAGE_NAME]!;
    if (installFn) {
      await installFn(prefix, requestedVersion, args, options?.env);
    } else {
      await writeFakeSquirePackage(
        join(prefix, 'node_modules', '@trusty-squire', 'mcp'),
        requestedVersion,
        { marker: `managed-${requestedVersion}` }
      );
    }
    return '';
  });
  return { run, calls };
}

beforeEach(async () => {
  vi.stubEnv('GRUNT_SQUIRE_AUTO_UPDATE', '1');
  root = await mkdtemp(join(tmpdir(), 'grunt-squire-update-'));
  configDir = join(root, 'config');
  await mkdir(configDir, { mode: 0o700 });
});

afterEach(async () => {
  Object.defineProperty(process, 'platform', originalPlatform);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

describe('semver helpers', () => {
  it('orders stable releases above prereleases and compares numeric components properly', () => {
    expect(compareSemver(parseSemver('1.2.0')!, parseSemver('1.2.0-rc1')!)).toBeGreaterThan(0);
    expect(compareSemver(parseSemver('1.10.0')!, parseSemver('1.2.9')!)).toBeGreaterThan(0);
    expect(compareSemver(parseSemver('2.0.0')!, parseSemver('1.99.99')!)).toBeGreaterThan(0);
    expect(parseStableSemver('1.2.3')?.raw).toBe('1.2.3');
    expect(parseStableSemver('1.2.3-rc1')).toBeUndefined();
    expect(parseStableSemver('../1.2.3')).toBeUndefined();
  });
});

describe('on-need @trusty-squire/mcp updates', () => {
  it.each([
    { setting: undefined, autoUpdate: undefined, checks: 1 },
    { setting: '1', autoUpdate: undefined, checks: 1 },
    { setting: '0', autoUpdate: undefined, checks: 0 },
    { setting: '0', autoUpdate: true, checks: 1 },
    { setting: '1', autoUpdate: false, checks: 0 }
  ])('uses the update setting $setting unless autoUpdate is $autoUpdate', async ({ setting, autoUpdate, checks }) => {
    vi.stubEnv('GRUNT_SQUIRE_AUTO_UPDATE', setting);
    const packagedDir = join(root, 'packaged');
    await writeFakeSquirePackage(packagedDir, '1.2.0');
    const lookup = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));
    await resolveSquireCandidates(configDir, { packagedDir, bundled: false, ...(autoUpdate !== undefined ? { autoUpdate } : {}) });
    expect(lookup).toHaveBeenCalledTimes(checks);
  });

  it('refuses a package without the native browser client', async () => {
    const packagedDir = join(root, 'packaged-profile-kit');
    await writeFakeSquirePackage(packagedDir, '1.2.0', { clientBody: 'export const assertIsolatedProfileDir = dir => dir;\n' });
    await expect(loadClient(configDir, { packagedDir, bundled: false, autoUpdate: false })).rejects.toThrow('must support the native browser client');
  });

  it('installs a newer compatible 1.x release into a private managed directory and loads its client.js', async () => {
    const packagedDir = join(root, 'packaged-1.2.0');
    await writeFakeSquirePackage(packagedDir, '1.2.0', { marker: 'packaged-1.2.0' });

    const fetcher = vi.fn<typeof fetch>(async url => {
      expect(url).toBe(SQUIRE_LATEST_URL);
      return registryResponse({ name: SQUIRE_PACKAGE_NAME, version: '1.2.5' });
    });
    const installer = createFakeInstaller();

    const resolved = await resolveSquirePackage(configDir, {
      packagedDir,
      bundled: false,
      fetcher,
      run: installer.run,
      now: () => 1_700_000_000_000,
      env: {
        PATH: process.env.PATH,
        NODE_OPTIONS: '--require /tmp/evil.js',
        npm_config_registry: 'https://evil.example'
      }
    });

    expect(resolved.source).toBe('managed');
    expect(resolved.version).toBe('1.2.5');
    expect(resolved.updated).toBe(true);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(installer.run).toHaveBeenCalledOnce();

    const call = installer.calls[0]!;
    expect(call.binary).toBe(process.execPath);
    expect(basename(call.args[0]!)).toBe('npm-cli.js');
    expect(call.args[1]).toBe('install');
    expect(call.args).toContain('--ignore-scripts');
    expect(call.args).toContain('--omit=dev');
    expect(call.args).toContain('--registry=https://registry.npmjs.org');
    expect(call.args).toContain('--userconfig');
    expect(call.args).toContain('--globalconfig');
    expect(call.env?.NODE_OPTIONS).toBeUndefined();
    expect(call.env?.npm_config_registry).toBeUndefined();

    if (process.platform !== 'win32') {
      const runtimeInfo = await stat(join(configDir, SQUIRE_RUNTIME_DIR));
      expect(runtimeInfo.mode & 0o777).toBe(0o700);
      const versionInfo = await stat(join(configDir, SQUIRE_RUNTIME_DIR, 'versions', '1.2.5'));
      expect(versionInfo.mode & 0o777).toBe(0o700);
    }

    const sdk = await loadClient(configDir, {
      packagedDir,
      bundled: false,
      fetcher,
      run: installer.run,
      now: () => 1_700_000_005_000
    }) as unknown as { SDK_MARKER: string; SDK_VERSION: string };
    expect(sdk.SDK_MARKER).toBe('managed-1.2.5');
    expect(sdk.SDK_VERSION).toBe('1.2.5');
    // Within cooldown: no second registry fetch or reinstall.
    expect(fetcher).toHaveBeenCalledOnce();
    expect(installer.run).toHaveBeenCalledOnce();
  });

  it('reuses the installed copy without reinstalling when already up-to-date and respects cooldown', async () => {
    const packagedDir = join(root, 'packaged-1.2.5');
    await writeFakeSquirePackage(packagedDir, '1.2.5', { marker: 'packaged-1.2.5' });

    let clock = 1_700_000_000_000;
    const fetcher = vi.fn<typeof fetch>(async () =>
      registryResponse({ name: SQUIRE_PACKAGE_NAME, version: '1.2.5' })
    );
    const installer = createFakeInstaller();

    const first = await resolveSquirePackage(configDir, {
      packagedDir,
      bundled: false,
      fetcher,
      run: installer.run,
      now: () => clock
    });
    expect(first.source).toBe('packaged');
    expect(first.version).toBe('1.2.5');
    expect(first.updated).toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(installer.run).not.toHaveBeenCalled();

    // Still inside cooldown: skips registry check completely.
    clock += 60_000;
    const second = await resolveSquirePackage(configDir, {
      packagedDir,
      bundled: false,
      fetcher,
      run: installer.run,
      now: () => clock
    });
    expect(second.source).toBe('packaged');
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(installer.run).not.toHaveBeenCalled();

    // After cooldown expires: checks metadata again, still no reinstall.
    clock += 20 * 60 * 1000;
    const third = await resolveSquirePackage(configDir, {
      packagedDir,
      bundled: false,
      fetcher,
      run: installer.run,
      now: () => clock
    });
    expect(third.source).toBe('packaged');
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(installer.run).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'major version bump 2.0.0', payload: { name: SQUIRE_PACKAGE_NAME, version: '2.0.0' } },
    { label: 'prerelease version 1.3.0-rc1', payload: { name: SQUIRE_PACKAGE_NAME, version: '1.3.0-rc1' } },
    { label: 'path traversal version', payload: { name: SQUIRE_PACKAGE_NAME, version: '../1.3.0' } },
    { label: 'mismatched package name', payload: { name: '@evil/mcp', version: '1.3.0' } },
    { label: 'non-semver string', payload: { name: SQUIRE_PACKAGE_NAME, version: 'latest' } }
  ])('safely refuses $label and uses the installed copy', async ({ payload }) => {
    const packagedDir = join(root, 'packaged-1.2.0');
    await writeFakeSquirePackage(packagedDir, '1.2.0', { marker: 'packaged-safe-1.2.0' });

    const fetcher = vi.fn<typeof fetch>(async () => registryResponse(payload));
    const installer = createFakeInstaller();

    const sdk = await loadClient(configDir, {
      packagedDir,
      bundled: false,
      fetcher,
      run: installer.run,
      now: () => 1_700_000_000_000
    }) as unknown as { SDK_MARKER: string; SDK_VERSION: string };

    expect(sdk.SDK_MARKER).toBe('packaged-safe-1.2.0');
    expect(sdk.SDK_VERSION).toBe('1.2.0');
    expect(installer.run).not.toHaveBeenCalled();
  });

  it('falls back cleanly to the installed copy on registry failure, HTTP error, or npm install failure', async () => {
    const packagedDir = join(root, 'packaged-1.2.0');
    await writeFakeSquirePackage(packagedDir, '1.2.0', { marker: 'fallback-1.2.0' });

    // 1. Network error
    const netFail = vi.fn<typeof fetch>(async () => { throw new Error('ENOTFOUND registry.npmjs.org'); });
    const installer = createFakeInstaller();
    const first = await loadClient(configDir, {
      packagedDir,
      bundled: false,
      fetcher: netFail,
      run: installer.run,
      now: () => 1_700_000_000_000
    }) as unknown as { SDK_MARKER: string };
    expect(first.SDK_MARKER).toBe('fallback-1.2.0');
    expect(installer.run).not.toHaveBeenCalled();

    // 2. HTTP 429 rate-limit after failure cooldown
    const rateLimited = vi.fn<typeof fetch>(async () => new Response('too many requests', { status: 429 }));
    const second = await resolveSquirePackage(configDir, {
      packagedDir,
      bundled: false,
      fetcher: rateLimited,
      run: installer.run,
      now: () => 1_700_000_300_000
    });
    expect(second.source).toBe('packaged');
    expect(second.updated).toBe(false);
    expect(installer.run).not.toHaveBeenCalled();

    // 3. npm install failure after failure cooldown
    const newerAvailable = vi.fn<typeof fetch>(async () =>
      registryResponse({ name: SQUIRE_PACKAGE_NAME, version: '1.2.9' })
    );
    const brokenInstall = vi.fn<SquireInstallRun>(async () => {
      throw new Error('npm exited with status 1');
    });
    const third = await loadClient(configDir, {
      packagedDir,
      bundled: false,
      fetcher: newerAvailable,
      run: brokenInstall,
      now: () => 1_700_000_600_000
    }) as unknown as { SDK_MARKER: string };
    expect(third.SDK_MARKER).toBe('fallback-1.2.0');
    expect(brokenInstall).toHaveBeenCalledOnce();
  });

  it('keeps ordered local candidates when update lookup is cancelled before installation', async () => {
    const packagedDir = join(root, 'packaged-1.2.0');
    const hintedDir = join(root, 'hinted-1.2.1');
    await writeFakeSquirePackage(packagedDir, '1.2.0', { marker: 'packaged-local' });
    await writeFakeSquirePackage(hintedDir, '1.2.1', { marker: 'hinted-local' });
    await writeFile(join(configDir, 'squire-client-path'), join(hintedDir, 'dist', 'bin.js'), { mode: 0o600 });

    const local = await resolveSquireCandidates(configDir, { bundled: true, packagedDir, autoUpdate: false });
    expect(local.map(candidate => candidate.source)).toEqual(['hinted', 'packaged']);

    const controller = new AbortController();
    const installer = createFakeInstaller();
    const fetcher = vi.fn<typeof fetch>(async () => {
      const reason = new Error('update cancelled');
      controller.abort(reason);
      throw reason;
    });
    await expect(resolveSquireCandidates(configDir, {
      bundled: true,
      packagedDir,
      fetcher,
      run: installer.run,
      signal: controller.signal,
      now: () => 1_700_000_000_000
    })).rejects.toThrow('update cancelled');
    expect(installer.run).not.toHaveBeenCalled();
  });

  it('does not publish a managed runtime when cancellation arrives during install', async () => {
    const controller = new AbortController();
    const installer = createFakeInstaller(async (prefix, version) => {
      await writeFakeSquirePackage(join(prefix, 'node_modules', '@trusty-squire', 'mcp'), version);
      controller.abort(new Error('install cancelled'));
    });
    await expect(resolveSquireCandidates(configDir, {
      bundled: true,
      packagedDir: null,
      fetcher: vi.fn<typeof fetch>(async () => registryResponse({ name: SQUIRE_PACKAGE_NAME, version: '1.2.8' })),
      run: installer.run,
      signal: controller.signal,
      now: () => 1_700_000_000_000
    })).rejects.toThrow('install cancelled');
    await expect(stat(join(configDir, SQUIRE_RUNTIME_DIR, 'versions', '1.2.8'))).rejects.toThrow();
  });

  it('keeps every retained managed version and falls back past a broken newest copy', async () => {
    let clock = 1_700_000_000_000;
    const installer = createFakeInstaller();
    for (const version of ['1.2.0', '1.2.1', '1.2.2']) {
      await resolveSquireCandidates(configDir, {
        bundled: true,
        packagedDir: null,
        fetcher: vi.fn<typeof fetch>(async () => registryResponse({ name: SQUIRE_PACKAGE_NAME, version })),
        run: installer.run,
        now: () => clock
      });
      clock += 20 * 60 * 1000;
    }

    const versionsDir = join(configDir, SQUIRE_RUNTIME_DIR, 'versions');
    expect((await resolveSquireCandidates(configDir, { bundled: true, packagedDir: null, autoUpdate: false }))
      .map(candidate => candidate.version)).toEqual(['1.2.2', '1.2.1']);
    await writeFile(join(versionsDir, '1.2.2', 'node_modules', '@trusty-squire', 'mcp', 'dist', 'client.js'),
      'throw new Error("newest managed client is broken");\n', { mode: 0o600 });

    const sdk = await loadClient(configDir, { bundled: true, packagedDir: null, autoUpdate: false }) as unknown as { SDK_MARKER: string };
    expect(sdk.SDK_MARKER).toBe('managed-1.2.1');
  });

  it('preserves the verified managed candidate when a hint is a symlink alias to its client', async () => {
    const installer = createFakeInstaller();
    await resolveSquireCandidates(configDir, {
      bundled: true,
      packagedDir: null,
      fetcher: vi.fn<typeof fetch>(async () => registryResponse({ name: SQUIRE_PACKAGE_NAME, version: '1.2.4' })),
      run: installer.run,
      now: () => 1_700_000_000_000
    });

    const managedDir = join(configDir, SQUIRE_RUNTIME_DIR, 'versions', '1.2.4', 'node_modules', '@trusty-squire', 'mcp');
    const aliasDir = join(root, 'hint-alias', 'dist');
    await mkdir(aliasDir, { recursive: true });
    await writeFile(join(root, 'hint-alias', 'package.json'), JSON.stringify({ name: SQUIRE_PACKAGE_NAME, version: '1.2.4' }));
    await symlink(join(managedDir, 'dist', 'client.js'), join(aliasDir, 'client.js'));
    await symlink(join(managedDir, 'dist', 'profile-env.js'), join(aliasDir, 'profile-env.js'));
    await writeFile(join(aliasDir, 'bin.js'), 'throw new Error("hint executable must not win");\n');
    await writeFile(join(configDir, 'squire-client-path'), join(aliasDir, 'bin.js'), { mode: 0o600 });

    const candidates = await resolveSquireCandidates(configDir, { bundled: true, packagedDir: null, autoUpdate: false });
    expect(candidates).toHaveLength(1);
    expect(candidates[0]?.source).toBe('managed');
    expect(candidates[0]?.binPath).toBe(join(managedDir, 'dist', 'bin.js'));
  });

  it('prefers a healthy managed client over a newer implicit packaged SDK in bundled mode', async () => {
    const installer = createFakeInstaller();
    await resolveSquireCandidates(configDir, {
      bundled: true,
      packagedDir: null,
      fetcher: vi.fn<typeof fetch>(async () => registryResponse({ name: SQUIRE_PACKAGE_NAME, version: '1.2.5' })),
      run: installer.run,
      now: () => 1_700_000_000_000
    });

    const candidates = await resolveSquireCandidates(configDir, {
      bundled: true,
      fetcher: vi.fn<typeof fetch>(async () => registryResponse({ name: SQUIRE_PACKAGE_NAME, version: '1.2.5' })),
      run: installer.run,
      now: () => 1_700_000_000_000
    });
    expect(candidates[0]?.source).toBe('managed');
    const packaged = candidates.find(candidate => candidate.source === 'packaged');
    expect(packaged).toBeDefined();
    expect(compareSemver(parseSemver(packaged!.version!)!, parseSemver('1.2.5')!)).toBeGreaterThan(0);
    const loaded = await loadSquireClient(configDir, { bundled: true, autoUpdate: false });
    expect(loaded.entry.source).toBe('managed');
  });

  it.each(['older hint', 'hint alias to packaged client'])('keeps packaged SDK ahead of fallback candidates after the bundled primary (%s)', async hintKind => {
    const baseline = await resolveSquireCandidates(configDir, { bundled: true, autoUpdate: false });
    const packaged = baseline.find(candidate => candidate.source === 'packaged');
    expect(packaged).toBeDefined();

    let hintedBin: string;
    if (hintKind === 'older hint') {
      const hintedDir = join(root, 'hinted-1.2.0');
      await writeFakeSquirePackage(hintedDir, '1.2.0', { marker: 'old-hint' });
      hintedBin = join(hintedDir, 'dist', 'bin.js');
    } else {
      const hintedDist = join(root, 'hinted-alias', 'dist');
      await mkdir(hintedDist, { recursive: true });
      await writeFile(join(root, 'hinted-alias', 'package.json'), JSON.stringify({
        name: SQUIRE_PACKAGE_NAME,
        version: packaged!.version
      }));
      await symlink(packaged!.clientEntry, join(hintedDist, 'client.js'));
      await symlink(join(packaged!.packageDir, 'dist', 'profile-env.js'), join(hintedDist, 'profile-env.js'));
      hintedBin = join(hintedDist, 'bin.js');
      await writeFile(hintedBin, 'throw new Error("aliased hint executable must not replace packaged SDK");\n');
    }
    await writeFile(join(configDir, 'squire-client-path'), hintedBin, { mode: 0o600 });

    const installer = createFakeInstaller(async (prefix, version) => {
      await writeFakeSquirePackage(join(prefix, 'node_modules', '@trusty-squire', 'mcp'), version, {
        clientBody: 'throw new Error("broken managed client");\n'
      });
    });
    await resolveSquireCandidates(configDir, {
      bundled: true,
      fetcher: vi.fn<typeof fetch>(async () => registryResponse({ name: SQUIRE_PACKAGE_NAME, version: '1.9.0' })),
      run: installer.run,
      now: () => 1_700_000_000_000
    });

    const candidates = await resolveSquireCandidates(configDir, { bundled: true, autoUpdate: false });
    expect(candidates[0]?.source).toBe('managed');
    expect(candidates[1]?.source).toBe('packaged');
    expect(candidates[1]?.binPath).toBe(packaged!.binPath);
    const loaded = await loadSquireClient(configDir, { bundled: true, autoUpdate: false });
    expect(loaded.entry.source).toBe('packaged');
    expect(loaded.entry.binPath).toBe(packaged!.binPath);
  });

  it('discovers the default packaged SDK alongside a broken managed candidate in bundled mode', async () => {
    const installer = createFakeInstaller(async (prefix, version) => {
      await writeFakeSquirePackage(join(prefix, 'node_modules', '@trusty-squire', 'mcp'), version, {
        clientBody: 'throw new Error("broken managed client");\n'
      });
    });
    const result = await loadSquireClient(configDir, {
      bundled: true,
      fetcher: vi.fn<typeof fetch>(async () => registryResponse({ name: SQUIRE_PACKAGE_NAME, version: '1.9.0' })),
      run: installer.run,
      now: () => 1_700_000_000_000
    });
    expect(result.entry.source).toBe('packaged');
    expect(typeof result.client.openSession).toBe('function');
  });

  it('surfaces outdated SDK instructions when managed import fails and packaged lacks openSession', async () => {
    const packagedDir = join(root, 'packaged-old');
    await writeFakeSquirePackage(packagedDir, '1.2.0', { clientBody: 'export const SDK_VERSION = "old";\n' });
    const installer = createFakeInstaller(async (prefix, version) => {
      await writeFakeSquirePackage(join(prefix, 'node_modules', '@trusty-squire', 'mcp'), version, {
        clientBody: 'throw new Error("managed import failed");\n'
      });
    });
    await expect(loadClient(configDir, {
      bundled: false,
      packagedDir,
      fetcher: vi.fn<typeof fetch>(async () => registryResponse({ name: SQUIRE_PACKAGE_NAME, version: '1.2.9' })),
      run: installer.run,
      now: () => 1_700_000_000_000
    })).rejects.toThrow('must support the native browser client');
  });

  it('skips an older pre-profile daemon SDK hint in favor of the bundled profile-capable SDK and refuses standalone pre-profile SDKs', async () => {
    const preProfileHintDir = join(root, 'hinted-pre-profile-1.4.0');
    await mkdir(join(preProfileHintDir, 'dist'), { recursive: true });
    await writeFile(join(preProfileHintDir, 'package.json'), JSON.stringify({
      name: SQUIRE_PACKAGE_NAME,
      version: '1.4.0',
      type: 'module'
    }));
    await writeFile(join(preProfileHintDir, 'dist', 'client.js'), 'export function openSession() {}\nexport const SDK_MARKER = "pre-profile-1.4.0";\n');
    await writeFile(join(preProfileHintDir, 'dist', 'bin.js'), 'export default {};\n');
    await writeFile(join(configDir, 'squire-client-path'), join(preProfileHintDir, 'dist', 'bin.js'), { mode: 0o600 });

    // With implicit packaged 1.4.1-rc.9 available, bundled mode skips the pre-profile 1.4.0 hint and selects packaged.
    const candidates = await resolveSquireCandidates(configDir, { bundled: true, autoUpdate: false });
    expect(candidates[0]?.source).toBe('packaged');
    const loaded = await loadSquireClient(configDir, { bundled: true, autoUpdate: false });
    expect(loaded.entry.source).toBe('packaged');

    // Without a profile-capable fallback, loadSquireClient fails closed before connecting.
    await expect(loadSquireClient(configDir, {
      bundled: true,
      packagedDir: null,
      autoUpdate: false
    })).rejects.toThrow(/package=@trusty-squire\/mcp@1\.4\.1-rc\.9.*installBrokerService.*--profile-name=grunt/);

    // An older profile-capable hint (1.4.1-rc.8) also yields to the newer bundled packaged SDK (1.4.1-rc.9).
    const olderProfileHintDir = join(root, 'hinted-profile-1.4.1-rc.8');
    await writeFakeSquirePackage(olderProfileHintDir, '1.4.1-rc.8', { marker: 'older-rc8-hint' });
    await writeFile(join(configDir, 'squire-client-path'), join(olderProfileHintDir, 'dist', 'bin.js'), { mode: 0o600 });
    const withOlderRcHint = await resolveSquireCandidates(configDir, { bundled: true, autoUpdate: false });
    expect(withOlderRcHint[0]?.source).toBe('packaged');
    expect(withOlderRcHint[0]?.version).toBe('1.4.1-rc.9');
  });

  it('stops after an SDK import aborts the caller signal', async () => {
    const controller = new AbortController();
    const packagedDir = join(root, 'packaged-aborting-import');
    await writeFakeSquirePackage(packagedDir, '1.2.0', {
      clientBody: 'globalThis.__abortSquireImport?.(); export function openSession() {}\n'
    });
    Object.assign(globalThis, { __abortSquireImport: () => controller.abort(new Error('import cancelled')) });
    try {
      await expect(loadSquireClient(configDir, {
        bundled: false,
        packagedDir,
        autoUpdate: false,
        signal: controller.signal
      })).rejects.toThrow('import cancelled');
    } finally {
      delete (globalThis as typeof globalThis & { __abortSquireImport?: () => void }).__abortSquireImport;
    }
  });

  it('falls back to the installed copy if a managed package fails verification or throws on import', async () => {
    const packagedDir = join(root, 'packaged-1.2.0');
    await writeFakeSquirePackage(packagedDir, '1.2.0', { marker: 'packaged-healthy' });

    // Tampered manifest version during install is rejected before activation.
    const fetcher = vi.fn<typeof fetch>(async () =>
      registryResponse({ name: SQUIRE_PACKAGE_NAME, version: '1.2.4' })
    );
    const tamperedInstaller = createFakeInstaller(async prefix => {
      await writeFakeSquirePackage(
        join(prefix, 'node_modules', '@trusty-squire', 'mcp'),
        '1.2.3', // mismatch!
        { marker: 'tampered' }
      );
    });
    const first = await resolveSquirePackage(configDir, {
      packagedDir,
      bundled: false,
      fetcher,
      run: tamperedInstaller.run,
      now: () => 1_700_000_000_000
    });
    expect(first.source).toBe('packaged');
    expect(first.updated).toBe(false);

    // Managed module that throws during ESM evaluation falls back to packaged copy.
    const throwingInstaller = createFakeInstaller(async (prefix, version) => {
      await writeFakeSquirePackage(
        join(prefix, 'node_modules', '@trusty-squire', 'mcp'),
        version,
        { clientBody: 'throw new Error("broken managed signup module");\n' }
      );
    });
    const sdk = await loadClient(configDir, {
      packagedDir,
      bundled: false,
      fetcher,
      run: throwingInstaller.run,
      now: () => 1_700_000_300_000
    }) as unknown as { SDK_MARKER: string };
    expect(sdk.SDK_MARKER).toBe('packaged-healthy');
  });

  it.skipIf(process.platform === 'win32')('ignores an unsafe managed runtime directory (symlink or group-writable)', async () => {
    const packagedDir = join(root, 'packaged-1.2.0');
    await writeFakeSquirePackage(packagedDir, '1.2.0', { marker: 'packaged-safe' });

    const externalTarget = join(root, 'external-runtime');
    await mkdir(externalTarget, { mode: 0o700 });
    await symlink(externalTarget, join(configDir, SQUIRE_RUNTIME_DIR));

    const fetcher = vi.fn<typeof fetch>(async () =>
      registryResponse({ name: SQUIRE_PACKAGE_NAME, version: '1.2.7' })
    );
    const installer = createFakeInstaller();

    const resolved = await resolveSquirePackage(configDir, {
      packagedDir,
      bundled: false,
      fetcher,
      run: installer.run,
      now: () => 1_700_000_000_000
    });
    expect(resolved.source).toBe('packaged');
    expect(resolved.updated).toBe(false);
    expect(installer.run).not.toHaveBeenCalled();

    // Replace symlink with group-writable directory (0o755)
    await rm(join(configDir, SQUIRE_RUNTIME_DIR));
    await mkdir(join(configDir, SQUIRE_RUNTIME_DIR), { mode: 0o755 });
    await chmod(join(configDir, SQUIRE_RUNTIME_DIR), 0o755);

    const second = await resolveSquirePackage(configDir, {
      packagedDir,
      bundled: false,
      fetcher,
      run: installer.run,
      now: () => 1_700_000_300_000
    });
    expect(second.source).toBe('packaged');
    expect(second.updated).toBe(false);
    expect(installer.run).not.toHaveBeenCalled();
  });

  it('resolves hinted and managed paths cleanly in bundled daemon mode (GRUNT_DAEMON_BUNDLE)', async () => {
    const hintedDir = join(root, 'cli-cache-1.2.0');
    await writeFakeSquirePackage(hintedDir, '1.2.0', { marker: 'hinted-1.2.0' });
    const hintedBin = join(hintedDir, 'dist', 'bin.js');
    await writeFile(join(configDir, 'squire-client-path'), hintedBin, { mode: 0o600 });

    // Offline bundled daemon resolves hinted path cleanly.
    expect(await squireClientPath(configDir, { bundled: true, packagedDir: null })).toBe(hintedBin);
    const offlineSdk = await loadClient(configDir, {
      bundled: true,
      packagedDir: null,
      fetcher: vi.fn<typeof fetch>(async () => { throw new Error('offline'); }),
      now: () => 1_700_000_000_000
    }) as unknown as { SDK_MARKER: string };
    expect(offlineSdk.SDK_MARKER).toBe('hinted-1.2.0');

    // Online bundled daemon refreshes to 1.2.6 into managed runtime and prefers it over older hint.
    const fetcher = vi.fn<typeof fetch>(async () =>
      registryResponse({ name: SQUIRE_PACKAGE_NAME, version: '1.2.6' })
    );
    const installer = createFakeInstaller();
    const updatedSdk = await loadClient(configDir, {
      bundled: true,
      packagedDir: null,
      fetcher,
      run: installer.run,
      now: () => 1_700_000_300_000
    }) as unknown as { SDK_MARKER: string; SDK_VERSION: string };
    expect(updatedSdk.SDK_MARKER).toBe('managed-1.2.6');
    expect(updatedSdk.SDK_VERSION).toBe('1.2.6');

    const resolvedBin = await squireClientPath(configDir, { bundled: true, packagedDir: null });
    expect(resolvedBin).toBe(
      join(configDir, SQUIRE_RUNTIME_DIR, 'versions', '1.2.6', 'node_modules', '@trusty-squire', 'mcp', 'dist', 'bin.js')
    );

    // Even if the CLI npx cache disappears, bundled daemon still loads from managed runtime.
    await rm(hintedDir, { recursive: true, force: true });
    const afterCacheCleanup = await loadClient(configDir, {
      bundled: true,
      packagedDir: null,
      autoUpdate: false
    }) as unknown as { SDK_MARKER: string };
    expect(afterCacheCleanup.SDK_MARKER).toBe('managed-1.2.6');
  });

  it.each([false, true])('prefers a newer packaged copy and preserves a broker runtime (%s)', async pinBrokerRuntime => {
    const oldPackaged = join(root, 'packaged-1.2.0');
    await writeFakeSquirePackage(oldPackaged, '1.2.0', { marker: 'packaged-1.2.0' });
    const installer = createFakeInstaller();
    let clock = 1_700_000_000_000;

    for (const version of ['1.2.1', '1.2.2', '1.2.3']) {
      const runtime = await resolveSquirePackage(configDir, {
        packagedDir: oldPackaged,
        bundled: false,
        fetcher: vi.fn<typeof fetch>(async () => registryResponse({ name: SQUIRE_PACKAGE_NAME, version })),
        run: installer.run,
        now: () => clock
      });
      if (pinBrokerRuntime && version === '1.2.1') await writeFile(squireBrokerRuntimeMarker(configDir, runtime)!, '');
      clock += 20 * 60 * 1000;
    }

    const retained = (await readdir(join(configDir, SQUIRE_RUNTIME_DIR, 'versions'))).sort();
    expect(retained).toEqual(pinBrokerRuntime ? ['1.2.1', '1.2.2', '1.2.3'] : ['1.2.2', '1.2.3']);

    // After usegrunt upgrades to ship 1.4.0, packaged 1.4.0 wins over older managed 1.2.3.
    const newerPackaged = join(root, 'packaged-1.4.0');
    await writeFakeSquirePackage(newerPackaged, '1.4.0', { marker: 'packaged-1.4.0' });
    const resolved = await resolveSquirePackage(configDir, {
      packagedDir: newerPackaged,
      bundled: false,
      autoUpdate: false
    });
    expect(resolved.source).toBe('packaged');
    expect(resolved.version).toBe('1.4.0');
  });

  it('launches npm-cli.js through process.execPath on Windows via real execFile and loads the upgraded SDK', async () => {
    const packagedDir = join(root, 'packaged-1.2.0');
    await writeFakeSquirePackage(packagedDir, '1.2.0', { marker: 'win-packaged-1.2.0' });

    // Simulate a standard Windows Node directory layout:
    //   <winNodeDir>/node
    //   <winNodeDir>/npm.cmd (must never be executed)
    //   <winNodeDir>/node_modules/npm/bin/npm-cli.js
    const winNodeDir = join(root, 'win-node');
    const npmBinDir = join(winNodeDir, 'node_modules', 'npm', 'bin');
    await mkdir(npmBinDir, { recursive: true });
    const fakeNode = join(winNodeDir, 'node');
    await symlink(process.execPath, fakeNode);
    await writeFile(join(winNodeDir, 'npm.cmd'), '@echo off\r\nexit /b 99\r\n', { mode: 0o600 });
    const fakeNpmCli = join(npmBinDir, 'npm-cli.js');
    await writeFile(
      fakeNpmCli,
      `const { mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const args = process.argv.slice(2);
if (args[0] !== 'install') throw new Error('expected install subcommand');
if (!args.includes('--ignore-scripts') || !args.includes('--omit=dev')) throw new Error('missing safety flags');
if (process.env.NODE_OPTIONS || process.env.npm_config_registry) throw new Error('env was not sanitized');
const prefix = args[args.indexOf('--prefix') + 1];
const manifest = JSON.parse(readFileSync(join(prefix, 'package.json'), 'utf8'));
const version = manifest.dependencies['@trusty-squire/mcp'];
const pkgDir = join(prefix, 'node_modules', '@trusty-squire', 'mcp');
const distDir = join(pkgDir, 'dist');
mkdirSync(distDir, { recursive: true });
writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: '@trusty-squire/mcp', version, type: 'module' }));
writeFileSync(join(distDir, 'bin.js'), 'export default {};\\n');
writeFileSync(join(distDir, 'profile-env.js'), 'export function resolveProfileFromEnv() {}\\nexport async function resolveProfileAccountId(p) { return p; }\\n');
writeFileSync(join(distDir, 'client.js'), 'export function openSession() {}\\nexport const SDK_MARKER = ' + JSON.stringify('win-managed-' + version) + ';\\nexport const SDK_VERSION = ' + JSON.stringify(version) + ';\\n');
`,
      { mode: 0o600 }
    );

    Object.defineProperty(process, 'platform', { ...originalPlatform, value: 'win32' });

    const command = await resolveNpmCommand(['install', '--prefix', '/tmp/example'], {
      execPath: fakeNode,
      env: { Path: '' },
      platform: 'win32'
    });
    expect(command.binary).toBe(fakeNode);
    expect(command.args).toEqual([fakeNpmCli, 'install', '--prefix', '/tmp/example']);

    // Run without stubbing `run`: exercises the real execFile path end to end.
    const fetcher = vi.fn<typeof fetch>(async () =>
      registryResponse({ name: SQUIRE_PACKAGE_NAME, version: '1.2.8' })
    );
    const sdk = await loadClient(configDir, {
      packagedDir,
      bundled: false,
      fetcher,
      execPath: fakeNode,
      now: () => 1_700_000_000_000,
      env: {
        Path: '',
        NODE_OPTIONS: '--require /tmp/should-be-stripped.js',
        npm_config_registry: 'https://evil.example'
      }
    }) as unknown as { SDK_MARKER: string; SDK_VERSION: string };

    expect(sdk.SDK_MARKER).toBe('win-managed-1.2.8');
    expect(sdk.SDK_VERSION).toBe('1.2.8');

    // Also verify Windows Path lookup (mixed-case `Path`) when npm-cli.js is not adjacent to execPath.
    const bareNodeDir = join(root, 'bare-node');
    await mkdir(bareNodeDir, { recursive: true });
    const bareNode = join(bareNodeDir, 'node.exe');
    await writeFile(bareNode, '', { mode: 0o600 });
    await writeFile(join(bareNodeDir, 'npm.cmd'), '@echo off\r\nexit /b 99\r\n', { mode: 0o600 });

    const pathLookupCommand = await resolveNpmCommand(['install'], {
      execPath: bareNode,
      env: { Path: `"${winNodeDir}"` },
      platform: 'win32'
    });
    expect(pathLookupCommand.binary).toBe(bareNode);
    expect(pathLookupCommand.args).toEqual([fakeNpmCli, 'install']);

    // Never fall back to npm.cmd on Windows if npm-cli.js is unavailable.
    await expect(
      resolveNpmCommand(['install'], {
        execPath: bareNode,
        env: { Path: bareNodeDir },
        platform: 'win32'
      })
    ).rejects.toThrow('npm-cli.js');
  });

  it('tracks Node ABI for managed Squire runtimes and reinstalls or falls back on ABI mismatch', async () => {
    const packagedDir = join(root, 'packaged-1.2.0');
    await writeFakeSquirePackage(packagedDir, '1.2.0', { marker: 'packaged-1.2.0' });

    const fetcher = vi.fn<typeof fetch>(async () =>
      registryResponse({ name: SQUIRE_PACKAGE_NAME, version: '1.2.5' })
    );
    const installer = createFakeInstaller();

    // Install under Node ABI 127 (Node 22)
    const first = await resolveSquirePackage(configDir, {
      packagedDir,
      bundled: false,
      fetcher,
      run: installer.run,
      now: () => 1_700_000_000_000,
      nodeModulesVersion: '127'
    });
    expect(first.source).toBe('managed');
    expect(first.version).toBe('1.2.5');
    expect(first.updated).toBe(true);
    expect(installer.run).toHaveBeenCalledTimes(1);

    const abiPath = join(configDir, SQUIRE_RUNTIME_DIR, 'versions', '1.2.5', SQUIRE_ABI_FILENAME);
    const recordedAbi = JSON.parse(await readFile(abiPath, 'utf8')) as {
      nodeModulesVersion: string;
      platform: string;
      arch: string;
    };
    expect(recordedAbi.nodeModulesVersion).toBe('127');

    // Offline after switching to Node ABI 137 (Node 24): stale managed copy is rejected; packaged fallback is used.
    const offlineAfterSwitch = await resolveSquirePackage(configDir, {
      packagedDir,
      bundled: false,
      autoUpdate: false,
      nodeModulesVersion: '137'
    });
    expect(offlineAfterSwitch.source).toBe('packaged');
    expect(offlineAfterSwitch.version).toBe('1.2.0');

    // Online immediately after switching to Node ABI 137: cooldown is bypassed and the stale 1.2.5 dir is replaced cleanly.
    const reinstalled = await resolveSquirePackage(configDir, {
      packagedDir,
      bundled: false,
      fetcher,
      run: installer.run,
      now: () => 1_700_000_005_000,
      nodeModulesVersion: '137'
    });
    expect(reinstalled.source).toBe('managed');
    expect(reinstalled.version).toBe('1.2.5');
    expect(reinstalled.updated).toBe(true);
    expect(installer.run).toHaveBeenCalledTimes(2);
    const updatedAbi = JSON.parse(await readFile(abiPath, 'utf8')) as { nodeModulesVersion: string };
    expect(updatedAbi.nodeModulesVersion).toBe('137');
  });

  it('isolates child-process SIGSEGV during Squire SDK load probe and falls back cleanly', async () => {
    const packagedDir = join(root, 'packaged-healthy-1.2.0');
    await writeFakeSquirePackage(packagedDir, '1.2.0', { marker: 'packaged-healthy' });

    const crashingDir = join(root, 'packaged-segfault-1.2.0');
    await writeFakeSquirePackage(crashingDir, '1.2.0', {
      clientBody: 'process.kill(process.pid, "SIGSEGV");\n'
    });

    // Direct probe catches real child SIGSEGV without crashing the parent process.
    const directError = await probeSquireClientEntry(join(crashingDir, 'dist', 'client.js'))
      .then(() => undefined, error => error);
    expect(directError).toBeInstanceOf(SquireNativeCrashError);
    expect((directError as SquireNativeCrashError).signal).toBe('SIGSEGV');
    expect((directError as SquireNativeCrashError).reason).toContain('SIGSEGV / Node ABI mismatch');
    expect((directError as SquireNativeCrashError).reason).toContain(SQUIRE_CRASH_RESET_COMMAND);

    // When a managed copy segfaults in its probe, loadClient falls back to the healthy packaged copy.
    const fetcher = vi.fn<typeof fetch>(async () =>
      registryResponse({ name: SQUIRE_PACKAGE_NAME, version: '1.2.9' })
    );
    const crashingManagedInstaller = createFakeInstaller(async (prefix, version) => {
      await writeFakeSquirePackage(
        join(prefix, 'node_modules', '@trusty-squire', 'mcp'),
        version,
        { clientBody: 'process.kill(process.pid, "SIGSEGV");\n' }
      );
    });
    const fallbackSdk = await loadClient(configDir, {
      packagedDir,
      bundled: false,
      fetcher,
      run: crashingManagedInstaller.run,
      now: () => 1_700_000_000_000
    }) as unknown as { SDK_MARKER: string };
    expect(fallbackSdk.SDK_MARKER).toBe('packaged-healthy');

    // When the packaged copy itself segfaults, loadClient rejects with SquireNativeCrashError instead of crashing.
    await expect(
      loadClient(configDir, {
        packagedDir: crashingDir,
        bundled: false,
        autoUpdate: false
      })
    ).rejects.toThrow(SquireNativeCrashError);
  });

  it('preserves a typed SquireNativeCrashError on NODE_MODULE_VERSION mismatch under a matching managed marker when no fallback exists', async () => {
    const packagedDir = join(root, 'packaged-healthy-abi-1.2.0');
    await writeFakeSquirePackage(packagedDir, '1.2.0', { marker: 'packaged-abi-healthy' });

    const fetcher = vi.fn<typeof fetch>(async () =>
      registryResponse({ name: SQUIRE_PACKAGE_NAME, version: '1.2.8' })
    );
    const mismatchedBinaryInstaller = createFakeInstaller(async (prefix, version) => {
      const pkgDir = join(prefix, 'node_modules', '@trusty-squire', 'mcp');
      await writeFakeSquirePackage(pkgDir, version, { marker: 'managed-abi-broken' });
      // Add sqlite-native helper + fake better-sqlite3 that throws a real NODE_MODULE_VERSION error on load (exit code 1).
      await mkdir(join(pkgDir, 'dist', 'bot'), { recursive: true });
      await writeFile(join(pkgDir, 'dist', 'bot', 'sqlite-native.js'), 'export {};\n', { mode: 0o600 });
      const sqlitePkgDir = join(prefix, 'node_modules', 'better-sqlite3');
      await mkdir(sqlitePkgDir, { recursive: true });
      await writeFile(
        join(sqlitePkgDir, 'package.json'),
        JSON.stringify({ name: 'better-sqlite3', version: '12.11.1', main: 'index.js' }),
        { mode: 0o600 }
      );
      await writeFile(
        join(sqlitePkgDir, 'index.js'),
        'throw new Error("The module better_sqlite3.node was compiled against a different Node.js version using NODE_MODULE_VERSION 127. This version of Node.js requires NODE_MODULE_VERSION 137.");\n',
        { mode: 0o600 }
      );
    });

    // Install managed 1.2.8 (gets a matching node-abi.json marker); with a healthy packaged copy, fallback succeeds.
    const fallbackSdk = await loadClient(configDir, {
      packagedDir,
      bundled: false,
      fetcher,
      run: mismatchedBinaryInstaller.run,
      now: () => 1_700_000_000_000
    }) as unknown as { SDK_MARKER: string };
    expect(fallbackSdk.SDK_MARKER).toBe('packaged-abi-healthy');

    // With no healthy fallback (bundled daemon, no packaged/hinted copy), the typed ABI failure is preserved.
    const err = await loadClient(configDir, {
      packagedDir: null,
      bundled: true,
      autoUpdate: false
    }).then(() => undefined, error => error);
    expect(err).toBeInstanceOf(SquireNativeCrashError);
    expect((err as SquireNativeCrashError).abiMismatch).toBe(true);
    expect((err as SquireNativeCrashError).reason).toContain('Node ABI mismatch');
    expect((err as SquireNativeCrashError).reason).toContain(SQUIRE_CRASH_RESET_COMMAND);
  });
});
