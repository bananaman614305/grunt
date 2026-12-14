import { spawn, execFile } from 'node:child_process';
import type { ChildProcess, StdioOptions } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, createReadStream, existsSync, openSync, watch } from 'node:fs';
import { access, chmod, lstat, mkdir, mkdtemp, open, readFile, readdir, readlink, realpath, rename, rm, writeFile } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { Socket } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { StringDecoder } from 'node:string_decoder';
import { promisify } from 'node:util';
import { createGunzip } from 'node:zlib';
import { configRoot } from '../brand.js';
import { ID_PATTERN, isDeclarativeAppAdapter, safePublicHttpsUrl, safeRelFilePath } from '../registry.js';
import type { DeclarativeAppAdapter, DeclarativeAppInstaller, DeclarativeAppPlatform } from '../registry.js';
import { ensurePrivateDirectory, hasOwnerMode, readPrivateJson, removePrivateFile, writePrivateFileAtomic } from './private-file.js';
import { readBoundedBytes, ResponseTooLarge } from './http-transport.js';
import { killProcessGroup, shellQuote, writeBrowserOpenerShims } from './process-utils.js';
import { readEffectiveRegistry } from './registry.js';
import {
  FREEBUFF_ARCHIVE_ENTRIES,
  FREEBUFF_BINARY,
  FREEBUFF_NPM_REGISTRY_ORIGIN,
  FREEBUFF_RELEASE_DOWNLOAD_ORIGIN,
  extractFreebuffChecksum,
  isStrictFreebuffReleaseVersion,
  resolveFreebuffTargetKey
} from './freebuff-client.js';
import { SourceError } from './source-contract.js';
import {
  bwrapInstallCommand,
  missingBinaryMessage,
  npmInstallCommand,
  privateDirFixCommand,
  tarInstallCommand,
  uvInstallCommand,
  withRunHint
} from './dependency-hints.js';

const execFileAsync = promisify(execFile);

const MAX_ARCHIVE_BYTES = 128 * 1024 * 1024;
const MAX_ARCHIVE_UNCOMPRESSED_BYTES = 256 * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES = 2000;
const MAX_REDIRECTS = 5;
const MAX_OPENER_BYTES = 16 * 1024;

export const SANDBOX_HOME = '/sandbox/home';
export const SANDBOX_PKG = '/sandbox/pkg';
export const SANDBOX_WORK = '/sandbox/work';
export const SANDBOX_OPENERS = '/sandbox/openers';
export const SANDBOX_OPENER_PIPE = '/sandbox/opener.pipe';
const systemMounts = ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/lib32'];
const reservedWorkRoots = [...systemMounts, '/etc', '/proc', '/dev', '/sandbox', '/opt'];

export interface AppSandboxPaths {
  appsRoot: string;
  root: string;
  pkg: string;
  home: string;
  tmp: string;
  // Kept outside the per-app directory so the sandboxed CLI can never read or tamper with it.
  stateFile: string;
}

export interface DeclarativeAppState {
  version: 1;
  installerFingerprint: string;
  installedAt: string;
  binaryRelPath: string;
  lastSignupAttemptAt?: number;
  signupBackoffUntil?: number;
  lastSignupFailure?: string;
}

const appLocks = new Map<string, Promise<void>>();
const activeAppTransports = new Map<string, () => Promise<void>>();

// A separate usegrunt apps clean process removes the host-owned state file.
// Watch that file as well as handling cleanup directly within the daemon.
export function registerAppTransport(paths: AppSandboxPaths, stop: () => Promise<void>): () => void {
  const onRemove = () => { void stop().catch(() => {}); };
  const watcher = watch(paths.stateFile, { persistent: false }, onRemove);
  watcher.on('error', onRemove);
  activeAppTransports.set(paths.stateFile, stop);
  return () => {
    watcher.close();
    if (activeAppTransports.get(paths.stateFile) === stop) activeAppTransports.delete(paths.stateFile);
  };
}

/** Serialize install, active use, and cleanup per app id. */
export async function withAppLock<T>(key: string, work: () => Promise<T>): Promise<T> {
  const previous = appLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(resolveLock => { release = resolveLock; });
  const tail = previous.then(() => current);
  appLocks.set(key, tail);
  await previous;
  try {
    return await work();
  } finally {
    release();
    if (appLocks.get(key) === tail) appLocks.delete(key);
  }
}

export function appSandboxPaths(id: string, directory = configRoot()): AppSandboxPaths {
  if (!ID_PATTERN.test(id)) throw new Error(`Invalid declarative app id: ${id}`);
  const appsRoot = resolve(directory, 'apps');
  const root = join(appsRoot, id);
  return {
    appsRoot,
    root,
    pkg: join(root, 'pkg'),
    home: join(root, 'home'),
    tmp: join(root, 'tmp'),
    stateFile: join(appsRoot, `${id}.state.json`)
  };
}

async function ensurePrivateDir(path: string): Promise<void> {
  try { await ensurePrivateDirectory(path, { create: true, mode: 0, mask: 0o077 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code) throw error;
    throw new SourceError('not_installed', `Unsafe private app directory: ${path}. Run: ${privateDirFixCommand(path)}`);
  }
}

export async function prepareAppDirectories(id: string, directory = configRoot()): Promise<AppSandboxPaths> {
  const paths = appSandboxPaths(id, directory);
  await ensurePrivateDir(resolve(directory));
  await ensurePrivateDir(paths.appsRoot);
  await ensurePrivateDir(paths.root);
  await ensurePrivateDir(paths.home);
  await ensurePrivateDir(paths.tmp);
  return paths;
}

// Returns the host path of a home-relative file after checking that every parent is a
// private directory inside the home. Missing parents are created, or with
// `create: false` the result is undefined.
async function appHomeFileTarget(homeDir: string, relPath: string, create = true): Promise<string | undefined> {
  if (!safeRelFilePath(relPath)) {
    throw new SourceError('refused', `Unsafe declarative app home file path: ${relPath}`);
  }
  const realHome = await realpath(homeDir);
  const segments = relPath.split('/');
  let current = realHome;
  for (const dirSeg of segments.slice(0, -1)) {
    current = join(current, dirSeg);
    if (create) {
      try {
        await mkdir(current, { mode: 0o700 });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      }
    }
    let st;
    try { st = await lstat(current); }
    catch (err) {
      if (!create && (err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw err;
    }
    if (!st.isDirectory() || st.isSymbolicLink() || !hasOwnerMode(st, 0, 0o077)) {
      throw new SourceError('not_installed', `Unsafe private app directory: ${current}. Run: ${privateDirFixCommand(current)}`);
    }
  }
  const target = join(current, segments.at(-1)!);
  if (!resolve(target).startsWith(`${realHome}${sep}`)) {
    throw new SourceError('refused', `Home file escapes sandbox home: ${relPath}`);
  }
  return target;
}

/** Write non-secret initial configuration files into the sandbox home if absent. */
export async function seedAppHomeFiles(homeDir: string, seedFiles?: Record<string, string>): Promise<void> {
  if (!seedFiles) return;
  const entries = Object.entries(seedFiles);
  if (!entries.length) return;
  for (const [relPath, content] of entries) {
    const target = (await appHomeFileTarget(homeDir, relPath))!;
    try {
      await writeFile(target, content, { mode: 0o600, flag: 'wx' });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }
}

export async function createAppHomeTempDir(homeDir: string, prefix: string): Promise<string> {
  return mkdtemp((await appHomeFileTarget(homeDir, prefix))!);
}

export async function readAppState(id: string, directory = configRoot()): Promise<DeclarativeAppState | undefined> {
  const paths = appSandboxPaths(id, directory);
  try {
    const parsed = await readPrivateJson(paths.stateFile, { maxBytes: 16384 }) as Partial<DeclarativeAppState> | undefined;
    if (parsed?.version !== 1 || typeof parsed.installerFingerprint !== 'string' || typeof parsed.binaryRelPath !== 'string' || typeof parsed.installedAt !== 'string') {
      return undefined;
    }
    return parsed as DeclarativeAppState;
  } catch { return undefined; }
}

export async function writeAppState(id: string, state: DeclarativeAppState, directory = configRoot()): Promise<void> {
  const paths = appSandboxPaths(id, directory);
  await ensurePrivateDir(paths.appsRoot);
  await writePrivateFileAtomic(paths.stateFile, JSON.stringify(state));
}

export async function listInstalledApps(directory = configRoot()): Promise<{ id: string; state?: DeclarativeAppState }[]> {
  const appsRoot = resolve(directory, 'apps');
  let entries;
  try { entries = await readdir(appsRoot, { withFileTypes: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
  const ids = new Set<string>();
  for (const entry of entries) {
    if (entry.isDirectory() && ID_PATTERN.test(entry.name)) ids.add(entry.name);
    else if (entry.isFile() && entry.name.endsWith('.state.json')) {
      const id = entry.name.slice(0, -'.state.json'.length);
      if (ID_PATTERN.test(id)) ids.add(id);
    }
  }
  const results: { id: string; state?: DeclarativeAppState }[] = [];
  for (const id of [...ids].sort()) {
    const state = await readAppState(id, directory);
    results.push({ id, ...(state ? { state } : {}) });
  }
  return results;
}

async function makeTreeWritable(target: string): Promise<void> {
  const st = await lstat(target).catch(() => undefined);
  if (!st || st.isSymbolicLink()) return;
  if (st.isDirectory()) {
    await chmod(target, (st.mode & 0o777) | 0o700).catch(() => {});
    const entries = await readdir(target).catch(() => [] as string[]);
    for (const entry of entries) {
      await makeTreeWritable(join(target, entry));
    }
  } else {
    await chmod(target, (st.mode & 0o777) | 0o600).catch(() => {});
  }
}

async function removeTree(target: string): Promise<void> {
  try {
    await rm(target, { recursive: true, force: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'EACCES' && code !== 'EPERM') throw err;
    await makeTreeWritable(target);
    await rm(target, { recursive: true, force: true });
  }
}

export async function cleanAppSandbox(
  id: string,
  directory = configRoot(),
  options?: { adapter?: DeclarativeAppAdapter; backend?: SandboxBackend }
): Promise<boolean> {
  return withAppLock(`${resolve(directory)}:${id}`, async () => {
    const paths = appSandboxPaths(id, directory);
    const existed = existsSync(paths.root) || existsSync(paths.stateFile);
    await activeAppTransports.get(paths.stateFile)?.();
    const adapter = options?.adapter;
    const auth = adapter?.declarativeApp.auth;
    if (adapter && auth && auth.type !== 'none' && auth.logoutArgs?.length && existsSync(paths.pkg) && existsSync(paths.home)) {
      const state = await readAppState(id, directory);
      if (state && (await resolveInstalledBinary(paths.pkg, state.binaryRelPath))) {
        let logoutWork: string | undefined;
        try {
          const backend = options?.backend ?? await detectSandboxBackend();
          if (backend) {
            await mkdir(paths.tmp, { recursive: true, mode: 0o700 });
            logoutWork = await mkdtemp(join(paths.tmp, 'logout-'));
            const visible = sandboxPathsFor(backend, paths.pkg, logoutWork);
            const { mounts } = await collectHostRuntimeMounts({ needsUv: adapter.declarativeApp.installer.type === 'uv' });
            const binInSandbox = join(visible.pkg, state.binaryRelPath);
            await runSandboxedCommand(binInSandbox, auth.logoutArgs, {
              mode: 'run',
              pkgDir: paths.pkg,
              homeDir: paths.home,
              workDir: logoutWork,
              extraRuntimeMounts: mounts,
              ...(adapter.declarativeApp.env ? { env: adapter.declarativeApp.env } : {})
            }, {
              signal: AbortSignal.timeout(10000),
              timeoutMs: 10000,
              maxOutputBytes: 64 * 1024,
              backend
            });
          }
        } catch {
          // Best-effort logout before removing the sandbox; never block teardown.
        } finally {
          if (logoutWork) await rm(logoutWork, { recursive: true, force: true }).catch(() => {});
        }
      }
    }
    await removePrivateFile(paths.stateFile);
    await removeTree(paths.root);
    return existed;
  });
}

export async function pruneRetiredAppSandboxes(activeIds: ReadonlySet<string>, directory = configRoot()): Promise<string[]> {
  const installed = await listInstalledApps(directory);
  const removed: string[] = [];
  for (const app of installed) {
    if (!activeIds.has(app.id)) {
      if (await cleanAppSandbox(app.id, directory)) removed.push(app.id);
    }
  }
  return removed;
}

export function currentPlatform(): DeclarativeAppPlatform | undefined {
  if (process.platform === 'linux' && process.arch === 'x64') return 'linux-x64';
  if (process.platform === 'linux' && process.arch === 'arm64') return 'linux-arm64';
  if (process.platform === 'darwin' && process.arch === 'x64') return 'darwin-x64';
  if (process.platform === 'darwin' && process.arch === 'arm64') return 'darwin-arm64';
  return undefined;
}

export function stripSandboxEnv(
  extra: Record<string, string> = {},
  sandboxHome: string,
  pathEntries: string[],
  sandboxTmp = SANDBOX_WORK
): NodeJS.ProcessEnv {
  return {
    HOME: sandboxHome,
    USER: 'grunt-app',
    LOGNAME: 'grunt-app',
    LANG: process.env.LANG || 'C.UTF-8',
    LC_ALL: process.env.LC_ALL || 'C.UTF-8',
    TERM: 'dumb',
    NO_COLOR: '1',
    XDG_CONFIG_HOME: join(sandboxHome, '.config'),
    XDG_DATA_HOME: join(sandboxHome, '.local', 'share'),
    XDG_CACHE_HOME: join(sandboxHome, '.cache'),
    XDG_STATE_HOME: join(sandboxHome, '.local', 'state'),
    TMPDIR: sandboxTmp,
    PATH: pathEntries.join(':'),
    ...extra
  };
}

async function resolveExecutableOnPath(name: string): Promise<string | undefined> {
  for (const dir of (process.env.PATH ?? '/usr/bin:/bin').split(':')) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      await access(candidate, constants.X_OK);
      return await realpath(candidate);
    } catch { /* next */ }
  }
  return undefined;
}

export type SandboxBackend = { kind: 'bwrap'; binary: string } | { kind: 'sandbox-exec'; binary: string };

let cachedBackend: Promise<SandboxBackend | undefined> | undefined;
export async function detectSandboxBackend(): Promise<SandboxBackend | undefined> {
  if (process.platform === 'linux') {
    const bin = await resolveExecutableOnPath('bwrap');
    return bin ? { kind: 'bwrap', binary: bin } : undefined;
  }
  if (process.platform === 'darwin') {
    const bin = existsSync('/usr/bin/sandbox-exec') ? '/usr/bin/sandbox-exec' : await resolveExecutableOnPath('sandbox-exec');
    return bin ? { kind: 'sandbox-exec', binary: bin } : undefined;
  }
  return undefined;
}

export async function requireSandboxBackend(): Promise<SandboxBackend> {
  cachedBackend ??= detectSandboxBackend();
  const backend = await cachedBackend;
  if (!backend) {
    cachedBackend = undefined;
    throw new SourceError(
      'not_installed',
      process.platform === 'linux'
        ? withRunHint('Sandboxed app providers require bubblewrap (bwrap). Install bwrap and retry.', bwrapInstallCommand(), 'npx usegrunt setup')
        : process.platform === 'darwin'
          ? 'Sandboxed app providers require macOS sandbox-exec. Run: xcode-select --install'
          : 'Sandboxed app providers are not supported on this platform yet. Use other free routes with: usegrunt status'
    );
  }
  return backend;
}

export interface RuntimeMount {
  hostPath: string;
  mountPath: string;
  kind: 'file' | 'dir';
  pathDir?: string;
}

export interface SandboxMountSpec {
  mode: 'install' | 'auth' | 'run';
  pkgDir: string;
  workDir: string;
  requestCwd?: string;
  homeDir?: string;
  openerDir?: string;
  openerPipePath?: string;
  extraRuntimeMounts?: RuntimeMount[];
  env?: Record<string, string>;
  privateTerminal?: boolean;
  localHttp?: { bridgeDir?: string };
}

function escapeSeatbelt(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
}

/** Generate a macOS Seatbelt profile that hides host $HOME and limits reads/writes to exact sandbox paths. */
export function buildMacOsSandboxProfile(spec: SandboxMountSpec, hostHome = homedir()): string {
  const realHostHome = escapeSeatbelt(resolve(hostHome));
  const pkg = escapeSeatbelt(resolve(spec.pkgDir));
  const work = escapeSeatbelt(resolve(spec.workDir));
  const lines = [
    '(version 1)',
    '(allow default)',
    `(deny file-read* file-write* (subpath "${realHostHome}"))`,
    '(deny file-write* (subpath "/"))',
    '(allow file-write* (literal "/dev/null") (literal "/dev/tty") (subpath "/private/tmp") (subpath "/tmp"))',
    `(allow file-read*${spec.mode === 'install' ? ' file-write*' : ''} (subpath "${pkg}"))`,
    `(allow file-read* file-write* (subpath "${work}"))`
  ];
  if (spec.homeDir && spec.mode !== 'install') {
    lines.push(`(allow file-read* file-write* (subpath "${escapeSeatbelt(resolve(spec.homeDir))}"))`);
  }
  if (spec.localHttp) {
    lines.push('(deny network-bind (local ip))', '(allow network-bind (local ip "localhost:*"))',
      '(deny network-inbound (local ip))', '(allow network-inbound (local ip "localhost:*"))');
  }
  if (spec.openerDir) {
    lines.push(`(allow file-read* (subpath "${escapeSeatbelt(resolve(spec.openerDir))}"))`);
  }
  if (spec.openerPipePath) {
    lines.push(`(allow file-read* file-write* (literal "${escapeSeatbelt(resolve(spec.openerPipePath))}"))`);
  }
  for (const rt of spec.extraRuntimeMounts ?? []) {
    const matcher = rt.kind === 'file' ? 'literal' : 'subpath';
    lines.push(`(allow file-read* (${matcher} "${escapeSeatbelt(resolve(rt.hostPath))}"))`);
  }
  return lines.join('\n') + '\n';
}

function bwrapWorkPath(requestCwd?: string): string {
  if (!requestCwd) return SANDBOX_WORK;
  const work = resolve(requestCwd);
  // Keep the disposable workspace from shadowing the sandbox's runtime mounts.
  if (work === '/' || work === '/tmp' || reservedWorkRoots.some(root => work === root || work.startsWith(`${root}/`))) {
    return SANDBOX_WORK;
  }
  return work;
}

export function sandboxPathsFor(backend: SandboxBackend, pkgDir: string, workDir: string, requestCwd?: string): { pkg: string; work: string } {
  return backend.kind === 'sandbox-exec'
    ? { pkg: resolve(pkgDir), work: resolve(workDir) }
    : { pkg: SANDBOX_PKG, work: bwrapWorkPath(requestCwd) };
}

async function resolveNpmPackageDir(realNode: string): Promise<{ npmPkgDir: string; npmCliRel: string; hostNpmCli: string } | undefined> {
  const candidates = [
    join(dirname(realNode), 'npm'),
    join(dirname(dirname(realNode)), 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')
  ];
  for (const candidate of candidates) {
    try {
      const realNpm = await realpath(candidate);
      if (basename(realNpm) !== 'npm-cli.js' || basename(dirname(realNpm)) !== 'bin') continue;
      const npmPkgDir = dirname(dirname(realNpm));
      const pkgJson = JSON.parse(await readFile(join(npmPkgDir, 'package.json'), 'utf8')) as { name?: unknown };
      if (pkgJson.name !== 'npm') continue;
      return { npmPkgDir, npmCliRel: join('bin', 'npm-cli.js'), hostNpmCli: realNpm };
    } catch { /* try next */ }
  }
  return undefined;
}

/**
 * Collect minimal read-only runtime mounts.
 * Never mounts parent directories (like $HOME or ~/.local/bin) wholesale:
 * - node and uv are mounted as exact single files.
 * - npm is mounted only during npm installation and restricted to its verified npm package directory.
 */
export async function collectHostRuntimeMounts(options: {
  needsNpm?: boolean;
  needsUv?: boolean;
  nodePath?: string;
  uvPath?: string;
} = {}): Promise<{
  mounts: RuntimeMount[];
  nodeBin: string;
  hostNodeBin: string;
  npmCliPath?: string;
  hostNpmCliPath?: string;
  uvBin?: string;
  hostUvBin?: string;
}> {
  const mounts: RuntimeMount[] = [];
  const realNode = await realpath(options.nodePath ?? process.execPath);
  let nodeBin = realNode;
  if (!realNode.startsWith('/usr/')) {
    nodeBin = '/opt/grunt-rt/node/bin/node';
    mounts.push({
      hostPath: realNode,
      mountPath: nodeBin,
      kind: 'file',
      pathDir: '/opt/grunt-rt/node/bin'
    });
  }

  let npmCliPath: string | undefined;
  let hostNpmCliPath: string | undefined;
  if (options.needsNpm) {
    const resolvedNpm = await resolveNpmPackageDir(realNode);
    if (resolvedNpm) {
      hostNpmCliPath = resolvedNpm.hostNpmCli;
      if (resolvedNpm.npmPkgDir.startsWith('/usr/')) {
        npmCliPath = resolvedNpm.hostNpmCli;
      } else {
        mounts.push({
          hostPath: resolvedNpm.npmPkgDir,
          mountPath: '/opt/grunt-rt/npm',
          kind: 'dir'
        });
        npmCliPath = join('/opt/grunt-rt/npm', resolvedNpm.npmCliRel);
      }
    }
  }

  let uvBin: string | undefined;
  let hostUvBin: string | undefined;
  if (options.needsUv) {
    const realUv = options.uvPath ? await realpath(options.uvPath) : await resolveExecutableOnPath('uv');
    if (realUv) {
      hostUvBin = realUv;
      if (!realUv.startsWith('/usr/')) {
        uvBin = '/opt/grunt-rt/uv/uv';
        mounts.push({
          hostPath: realUv,
          mountPath: uvBin,
          kind: 'file',
          pathDir: '/opt/grunt-rt/uv'
        });
      } else {
        uvBin = realUv;
      }
    }
  }

  return {
    mounts,
    nodeBin,
    hostNodeBin: realNode,
    ...(npmCliPath ? { npmCliPath } : {}),
    ...(hostNpmCliPath ? { hostNpmCliPath } : {}),
    ...(uvBin ? { uvBin } : {}),
    ...(hostUvBin ? { hostUvBin } : {})
  };
}

/**
 * Build bwrap argv for Linux containment:
 * - Never mounts host $HOME or any host project directory.
 * - Mounts apps/<id>/pkg RO during auth/run, RW only during staging install.
 * - Mounts apps/<id>/home RW during auth/run, omitted during staging install.
 * - Mounts resolved /etc/resolv.conf RO so systemd-resolved DNS works.
 * - Mounts only exact runtime files (never parent directories wholesale).
 */
export async function buildBwrapInvocation(
  program: string,
  args: string[],
  spec: SandboxMountSpec
): Promise<{ args: string[]; env: NodeJS.ProcessEnv; cwd: string }> {
  const work = bwrapWorkPath(spec.requestCwd);
  const bwrapArgs: string[] = [
    '--die-with-parent',
    ...(spec.localHttp ? ['--unshare-user', '--unshare-net', '--disable-userns'] : []),
    // A private tmux pane already supplies an isolated controlling terminal.
    ...(spec.privateTerminal ? [] : ['--new-session']),
    '--unshare-pid',
    '--unshare-ipc',
    '--unshare-uts',
    '--proc', '/proc',
    '--dev', '/dev',
    '--tmpfs', '/tmp',
    '--tmpfs', '/sandbox'
  ];
  if (spec.localHttp?.bridgeDir) bwrapArgs.push('--ro-bind', spec.localHttp.bridgeDir, '/sandbox/http-bridge');

  for (const sysDir of systemMounts) {
    if (existsSync(sysDir)) bwrapArgs.push('--ro-bind', sysDir, sysDir);
  }
  for (const etcEntry of ['/etc/ssl', '/etc/ca-certificates', '/etc/hosts', '/etc/nsswitch.conf', '/etc/passwd', '/etc/group', '/etc/alternatives', '/etc/ld.so.cache', '/etc/ld.so.conf', '/etc/ld.so.conf.d']) {
    if (existsSync(etcEntry)) bwrapArgs.push('--ro-bind', etcEntry, etcEntry);
  }
  if (existsSync('/etc/resolv.conf')) {
    try {
      const resolvedResolv = await realpath('/etc/resolv.conf');
      bwrapArgs.push('--ro-bind', resolvedResolv, '/etc/resolv.conf');
    } catch { /* ignore */ }
  }

  const pathEntries: string[] = [];
  if (spec.openerDir) {
    bwrapArgs.push('--ro-bind', resolve(spec.openerDir), SANDBOX_OPENERS);
    pathEntries.push(SANDBOX_OPENERS);
  }
  if (spec.openerPipePath) {
    bwrapArgs.push('--bind', resolve(spec.openerPipePath), SANDBOX_OPENER_PIPE);
  }

  bwrapArgs.push(spec.mode === 'install' ? '--bind' : '--ro-bind', resolve(spec.pkgDir), SANDBOX_PKG);
  pathEntries.push(join(SANDBOX_PKG, 'node_modules', '.bin'), join(SANDBOX_PKG, 'bin'));

  if (spec.homeDir && spec.mode !== 'install') {
    bwrapArgs.push('--bind', resolve(spec.homeDir), SANDBOX_HOME);
  } else {
    bwrapArgs.push('--dir', SANDBOX_HOME);
  }

  // Only the staged files are mounted, even when the path names a host checkout.
  bwrapArgs.push('--bind', resolve(spec.workDir), work);

  if (spec.extraRuntimeMounts?.length) {
    bwrapArgs.push('--tmpfs', '/opt');
    for (const rt of spec.extraRuntimeMounts) {
      bwrapArgs.push('--ro-bind', resolve(rt.hostPath), rt.mountPath);
      if (rt.pathDir) pathEntries.push(rt.pathDir);
    }
  }
  pathEntries.push('/usr/local/bin', '/usr/bin', '/bin');

  bwrapArgs.push('--chdir', work, '--', program, ...args);
  const env = stripSandboxEnv(
    {
      ...(spec.openerDir ? { BROWSER: join(SANDBOX_OPENERS, 'xdg-open') } : {}),
      ...(spec.env ?? {}),
      ...(spec.requestCwd ? { PWD: work } : {})
    },
    SANDBOX_HOME,
    pathEntries,
    work
  );
  return { args: bwrapArgs, env, cwd: resolve(spec.workDir) };
}

export async function sandboxInvocation(
  program: string,
  args: string[],
  spec: SandboxMountSpec,
  backend: SandboxBackend
) {
  if (backend.kind === 'bwrap') {
    const built = await buildBwrapInvocation(program, args, spec);
    return { binary: backend.binary, ...built };
  }
  const profile = buildMacOsSandboxProfile(spec);
  const home = spec.homeDir && spec.mode !== 'install' ? resolve(spec.homeDir) : resolve(spec.workDir);
  const pathEntries = [
    ...(spec.openerDir ? [resolve(spec.openerDir)] : []),
    join(resolve(spec.pkgDir), 'node_modules', '.bin'),
    join(resolve(spec.pkgDir), 'bin'),
    ...(spec.extraRuntimeMounts ?? []).flatMap(rt =>
      rt.kind === 'file' ? [dirname(resolve(rt.hostPath))] : rt.pathDir ? [resolve(rt.hostPath)] : []
    ),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin'
  ];
  const env = stripSandboxEnv(
    {
      ...(spec.openerDir ? { BROWSER: join(resolve(spec.openerDir), 'xdg-open') } : {}),
      ...(spec.env ?? {}),
      ...(spec.openerPipePath ? { GRUNT_OPENER_PIPE: resolve(spec.openerPipePath) } : {})
    },
    home,
    pathEntries,
    resolve(spec.workDir)
  );
  return { binary: backend.binary, args: ['-p', profile, program, ...args], cwd: resolve(spec.workDir), env };
}

export async function spawnSandboxed(
  program: string,
  args: string[],
  spec: SandboxMountSpec,
  options: { stdio?: StdioOptions; backend?: SandboxBackend } = {}
): Promise<ChildProcess> {
  const built = await sandboxInvocation(program, args, spec, options.backend ?? await requireSandboxBackend());
  return spawn(built.binary, built.args, {
    cwd: built.cwd, env: built.env, stdio: options.stdio ?? ['pipe', 'pipe', 'pipe'], detached: true, shell: false
  });
}

const OUTPUT_SEGMENT = /^(?!\.\.?$)[A-Za-z0-9._-]{1,160}$/;

// Resolves `*` directory segments of an app-home output path to the matching
// regular file with the newest modification time. Symlinks are skipped.
// Returns undefined when nothing matches. readAppHomeOutput still checks the result.
export async function resolveAppHomeOutputPath(home: string, path: string, maxEntries = 20000): Promise<string | undefined> {
  const segments = path.split('/');
  if (!segments.slice(0, -1).includes('*')) return path;
  let visited = 0;
  let newest: { path: string; mtime: number } | undefined;
  const walk = async (index: number, resolved: string[]): Promise<void> => {
    const segment = segments[index]!;
    if (index === segments.length - 1) {
      const file = [...resolved, segment].join('/');
      const stat = await lstat(join(home, file)).catch(() => undefined);
      if (stat?.isFile() && (!newest || stat.mtimeMs > newest.mtime || stat.mtimeMs === newest.mtime && file > newest.path)) newest = { path: file, mtime: stat.mtimeMs };
      return;
    }
    if (segment !== '*') return walk(index + 1, [...resolved, segment]);
    let entries;
    try { entries = await readdir(join(home, ...resolved), { withFileTypes: true }); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return;
      throw error;
    }
    visited += entries.length;
    if (visited > maxEntries) throw new SourceError('upstream', 'Declarative app output directory has too many entries');
    for (const entry of entries) {
      if (entry.isDirectory() && OUTPUT_SEGMENT.test(entry.name)) await walk(index + 1, [...resolved, entry.name]);
    }
  };
  await walk(0, []);
  return newest?.path;
}

export async function readAppHomeOutput(home: string, path: string, maxBytes: number): Promise<string | undefined> {
  const unsafe = () => new SourceError('upstream', 'Unsafe declarative app output path');
  if (!safeRelFilePath(path)) throw unsafe();
  const parts = path.split('/');
  const parents: FileHandle[] = [];
  let file: FileHandle | undefined;
  try {
    const root = join(await realpath(dirname(home)), basename(home));
    if (await realpath(root) !== root) throw unsafe();
    let dir = root;
    if (process.platform === 'linux') {
      // Pin each directory and disallow symlinks during the actual open, even
      // if the CLI renames a directory while the daemon is reading its output.
      for (const part of [root, ...parts.slice(0, -1)]) {
        const parent: FileHandle = await open(parents.length ? join(dir, part) : part, constants.O_DIRECTORY | constants.O_NOFOLLOW);
        parents.push(parent);
        dir = `/proc/self/fd/${parent.fd}`;
      }
    } else {
      dir = join(root, ...parts.slice(0, -1));
      if (await realpath(dir) !== dir) throw unsafe();
    }
    file = await open(join(dir, parts.at(-1)!), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await file.stat();
    if (!stat.isFile()) throw unsafe();
    if (process.platform !== 'linux') {
      const target = join(dir, parts.at(-1)!);
      const checked = await lstat(target);
      if (await realpath(target) !== target || checked.ino !== stat.ino || checked.dev !== stat.dev) throw unsafe();
    }
    const overflow = () => new SourceError('upstream', 'Declarative app output exceeded limit');
    if (stat.size > maxBytes) throw overflow();
    const buffer = Buffer.alloc(stat.size);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    return buffer.toString('utf8', 0, bytesRead);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return undefined;
    if (code === 'ELOOP' || code === 'ENOTDIR') throw unsafe();
    throw error;
  } finally {
    await file?.close();
    await Promise.all(parents.map(parent => parent.close()));
  }
}

export interface OpenerPipe {
  openerDir: string;
  pipePath: string;
  onFd3Data(chunk: Buffer): void;
  close(): Promise<void>;
}

/**
 * Host-owned pipe capture for open/xdg-open shims:
 * - Captures URLs written directly to inherited host pipe FD 3 (when child preserves FD 3).
 * - Falls back to a host-owned kernel named pipe (FIFO) FD when a CLI spawns xdg-open with
 *   stdio: 'ignore' and close_fds=true (Node/Python/Go).
 * Never uses Unix domain sockets and never persists URLs to disk.
 */
export async function createOpenerPipe(
  scratchDir: string,
  onUrl: (url: string) => void
): Promise<OpenerPipe> {
  const dir = await mkdtemp(join(scratchDir, 'openers-'));
  const openerDir = join(dir, 'bin');
  await mkdir(openerDir, { mode: 0o700 });
  const pipePath = join(dir, 'opener.pipe');
  await execFileAsync('mkfifo', ['-m', '600', pipePath]);

  const shimScript = [
    '#!/bin/sh',
    '[ -n "$1" ] || exit 0',
    'if { printf \'%.4096s\\n\' "$1" >&3; } 2>/dev/null; then exit 0; fi',
    `PIPE="\${GRUNT_OPENER_PIPE:-${SANDBOX_OPENER_PIPE}}"`,
    '[ -p "$PIPE" ] && printf \'%.4096s\\n\' "$1" > "$PIPE" 2>/dev/null || true'
  ].join('\n') + '\n';
  await writeBrowserOpenerShims(openerDir, shimScript, 0o755);

  let totalBytes = 0;
  const makeLineConsumer = () => {
    let buf = '';
    return (chunk: Buffer) => {
      if (totalBytes >= MAX_OPENER_BYTES) return;
      const remaining = MAX_OPENER_BYTES - totalBytes;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      totalBytes += slice.length;
      buf += slice.toString('utf8');
      let idx: number;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).replace(/\r$/, '').trim();
        buf = buf.slice(idx + 1);
        if (line) onUrl(line);
      }
    };
  };

  const onFifoData = makeLineConsumer();
  const onFd3Data = makeLineConsumer();
  const fifoFd = openSync(pipePath, constants.O_RDWR | constants.O_NONBLOCK);
  const fifoStream = new Socket({ fd: fifoFd, readable: true, writable: false });
  fifoStream.on('data', chunk => onFifoData(chunk as Buffer));
  fifoStream.on('error', () => {});

  return {
    openerDir,
    pipePath,
    onFd3Data,
    close: async () => {
      fifoStream.destroy();
      await rm(dir, { recursive: true, force: true });
    }
  };
}

export async function runSandboxedCommand(
  program: string,
  args: string[],
  spec: SandboxMountSpec,
  options: {
    signal: AbortSignal;
    timeoutMs?: number;
    maxOutputBytes?: number;
    stdin?: string;
    onLine?: (line: string, stream: 'stdout' | 'stderr') => void;
    onOpenerData?: (chunk: Buffer) => void;
    backend?: SandboxBackend;
  }
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  options.signal.throwIfAborted();
  // Pass stdin via an unlinked private regular-file FD rather than a Node socketpair:
  // CLIs that check `fstat(0).isFIFO() || isFile()` reject Linux socketpair pipes.
  let stdinFd: number | undefined;
  if (options.stdin !== undefined) {
    const stdinFile = join(tmpdir(), `grunt-stdin-${randomUUID()}.txt`);
    try {
      await writeFile(stdinFile, options.stdin, { mode: 0o600, flag: 'wx' });
      stdinFd = openSync(stdinFile, constants.O_RDONLY | constants.O_NOFOLLOW);
    } finally {
      await rm(stdinFile, { force: true }).catch(() => {});
    }
  }
  const stdinStdio = stdinFd !== undefined ? stdinFd : 'ignore';
  const stdio: StdioOptions = options.onOpenerData
    ? [stdinStdio, 'pipe', 'pipe', 'pipe']
    : [stdinStdio, 'pipe', 'pipe'];
  let child: ChildProcess;
  try {
    child = await spawnSandboxed(program, args, spec, {
      stdio,
      ...(options.backend ? { backend: options.backend } : {})
    });
  } finally {
    if (stdinFd !== undefined) {
      try { closeSync(stdinFd); } catch { /* already closed */ }
    }
  }
  if (options.onOpenerData && child.stdio[3]) {
    child.stdio[3].on('data', chunk => options.onOpenerData!(chunk as Buffer));
    child.stdio[3].on('error', () => {});
  }
  const limit = options.maxOutputBytes ?? 4 * 1024 * 1024;
  return await new Promise((resolveResult, reject) => {
    let stdout = '', stderr = '', bytes = 0, failure: unknown;
    const partial = { stdout: '', stderr: '' };
    // A multi-byte character can straddle two chunks.
    const decoder = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') };
    const kill = () => killProcessGroup(child.pid);
    const fail = (err: unknown) => { failure ??= err; kill(); };
    const abort = () => fail(options.signal.reason);
    const timer = options.timeoutMs === undefined ? undefined
      : setTimeout(() => fail(new SourceError('timeout', 'Sandboxed app command timed out')), options.timeoutMs);
    options.signal.addEventListener('abort', abort, { once: true });

    const consume = (chunk: Buffer, stream: 'stdout' | 'stderr') => {
      bytes += chunk.length;
      if (bytes > limit) { fail(new SourceError('upstream', 'Sandboxed app output exceeded limit')); return; }
      const text = decoder[stream].write(chunk);
      if (stream === 'stdout') stdout += text;
      else stderr = (stderr + text).slice(-65536);
      if (!options.onLine) return;
      partial[stream] += text;
      let nl: number;
      while ((nl = partial[stream].indexOf('\n')) !== -1) {
        const line = partial[stream].slice(0, nl).replace(/\r$/, '');
        partial[stream] = partial[stream].slice(nl + 1);
        try { options.onLine(line, stream); } catch (err) { fail(err); return; }
      }
    };

    child.stdout?.on('data', chunk => consume(chunk as Buffer, 'stdout'));
    child.stderr?.on('data', chunk => consume(chunk as Buffer, 'stderr'));
    child.once('error', () => fail(new SourceError('not_installed', missingBinaryMessage(options.backend?.binary ?? (process.platform === 'darwin' ? 'sandbox-exec' : 'bwrap'), 'Sandboxed app command could not start'))));
    child.once('close', code => {
      clearTimeout(timer);
      options.signal.removeEventListener('abort', abort);
      kill();
      for (const stream of ['stdout', 'stderr'] as const) {
        const rest = decoder[stream].end();
        if (stream === 'stdout') stdout += rest;
        else stderr = (stderr + rest).slice(-65536);
        partial[stream] += rest;
      }
      if (!failure && !options.signal.aborted && options.onLine) {
        for (const stream of ['stdout', 'stderr'] as const) {
          if (partial[stream].trim()) {
            try { options.onLine(partial[stream].replace(/\r$/, ''), stream); } catch (err) { failure = err; }
          }
        }
      }
      if (options.signal.aborted) reject(options.signal.reason);
      else if (failure) reject(failure);
      else resolveResult({ stdout, stderr, code });
    });
    if (options.signal.aborted) abort();
  });
}

async function fetchPublicHttpsBytes(
  urlString: string,
  signal: AbortSignal,
  fetcher: typeof fetch = fetch,
  maxBytes = MAX_ARCHIVE_BYTES
): Promise<Buffer> {
  let current = urlString;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!safePublicHttpsUrl(current)) throw new SourceError('refused', 'Archive download URL must be a public HTTPS URL');
    const response = await fetcher(current, { signal, redirect: 'manual' });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!location || hop === MAX_REDIRECTS) throw new SourceError('upstream', 'Archive download redirect failed');
      current = new URL(location, current).href;
      continue;
    }
    if (!response.ok || !response.body) throw new SourceError('upstream', `Archive download returned HTTP ${response.status}`);
    try {
      return await readBoundedBytes(response, signal, maxBytes);
    } catch (error) {
      if (error instanceof ResponseTooLarge) throw new SourceError('upstream', 'Archive exceeds maximum supported size');
      throw error;
    }
  }
  throw new SourceError('upstream', 'Archive download failed');
}

const MAX_TAR_METADATA_BYTES = 64 * 1024;
const TAR_BLOCK_BYTES = 512;

function parseTarOctal(field: Buffer): number | undefined {
  const nul = field.indexOf(0);
  const text = field.subarray(0, nul >= 0 ? nul : field.length).toString('ascii').trim();
  if (!text) return 0;
  if (!/^[0-7]+$/.test(text)) return undefined;
  const value = Number.parseInt(text, 8);
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function parseTarSize(field: Buffer): number | undefined {
  if ((field[0]! & 0x80) !== 0) {
    // GNU base-256 big-endian size; reject negative values.
    if ((field[0]! & 0x40) !== 0) return undefined;
    let value = BigInt(field[0]! & 0x7f);
    for (let i = 1; i < field.length; i++) value = (value << 8n) | BigInt(field[i]!);
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) return undefined;
    return Number(value);
  }
  return parseTarOctal(field);
}

function verifyTarHeaderChecksum(header: Buffer): boolean {
  const expected = parseTarOctal(header.subarray(148, 156));
  if (expected === undefined) return false;
  let unsignedSum = 0;
  let signedSum = 0;
  for (let i = 0; i < TAR_BLOCK_BYTES; i++) {
    const byte = i >= 148 && i < 156 ? 0x20 : header[i]!;
    unsignedSum += byte;
    signedSum += byte >= 128 ? byte - 256 : byte;
  }
  return expected === unsignedSum || expected === signedSum;
}

function readTarNulString(field: Buffer): string {
  const nul = field.indexOf(0);
  return field.subarray(0, nul >= 0 ? nul : field.length).toString('utf8');
}

function parsePaxRecords(data: Buffer): { path?: string; size?: number } {
  const result: { path?: string; size?: number } = {};
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space <= offset) throw new SourceError('refused', 'Could not parse archive PAX metadata');
    const lenText = data.subarray(offset, space).toString('ascii');
    if (!/^\d+$/.test(lenText)) throw new SourceError('refused', 'Could not parse archive PAX metadata');
    const recordLen = Number(lenText);
    if (!Number.isSafeInteger(recordLen) || recordLen <= space - offset + 1 || offset + recordLen > data.length) {
      throw new SourceError('refused', 'Could not parse archive PAX metadata');
    }
    const record = data.subarray(space + 1, offset + recordLen);
    if (record.at(-1) !== 0x0a) throw new SourceError('refused', 'Could not parse archive PAX metadata');
    const eq = record.indexOf(0x3d);
    if (eq <= 0) throw new SourceError('refused', 'Could not parse archive PAX metadata');
    const key = record.subarray(0, eq).toString('utf8');
    const value = record.subarray(eq + 1, record.length - 1).toString('utf8');
    if (key === 'path') {
      result.path = value;
    } else if (key === 'size') {
      if (!/^\d+$/.test(value)) throw new SourceError('refused', 'Invalid archive entry size');
      const parsed = Number(value);
      if (!Number.isSafeInteger(parsed) || parsed < 0) throw new SourceError('refused', 'Invalid archive entry size');
      result.size = parsed;
    }
    offset += recordLen;
  }
  return result;
}

/**
 * Validate tar.gz entries directly from the decompressed POSIX/USTAR/GNU/PAX tar stream
 * so validation is identical across GNU tar (Linux) and BSD tar (macOS) and checks exact
 * member names without trimming whitespace.
 */
export async function validateTarGzArchive(
  archivePath: string,
  signal: AbortSignal,
  options?: { allowedEntries?: ReadonlySet<string>; requiredEntries?: readonly string[] }
): Promise<void> {
  signal.throwIfAborted();
  const maxStreamBytes = MAX_ARCHIVE_UNCOMPRESSED_BYTES + MAX_ARCHIVE_ENTRIES * TAR_BLOCK_BYTES + 16 * 1024 * 1024;

  const seenFiles = new Set<string>();
  let entryCount = 0;
  let totalBytes = 0;
  let streamBytes = 0;
  let pending = Buffer.alloc(0);
  let skipBytes = 0;
  let collectMeta: { kind: 'pax' | 'pax-global' | 'gnu-longname'; size: number; padded: number; chunks: Buffer[]; collected: number } | undefined;
  let globalPax: { path?: string; size?: number } = {};
  let nextPax: { path?: string; size?: number } | undefined;
  let nextLongName: string | undefined;
  let eofReached = false;

  const processHeader = (header: Buffer) => {
    if (header.every(byte => byte === 0)) {
      eofReached = true;
      return;
    }
    if (!verifyTarHeaderChecksum(header)) {
      throw new SourceError('refused', 'Could not parse archive entry metadata');
    }
    const typeByte = header[156]!;
    const typeChar = typeByte === 0 ? '0' : String.fromCharCode(typeByte);
    const headerSize = parseTarSize(header.subarray(124, 136));
    if (headerSize === undefined) throw new SourceError('refused', 'Invalid archive entry size');

    if (typeChar === 'x' || typeChar === 'g' || typeChar === 'L') {
      if (headerSize > MAX_TAR_METADATA_BYTES) {
        throw new SourceError('refused', 'Archive metadata entry exceeds limit');
      }
      const padded = Math.ceil(headerSize / TAR_BLOCK_BYTES) * TAR_BLOCK_BYTES;
      if (padded === 0) {
        if (typeChar === 'x') nextPax = {};
        else if (typeChar === 'g') globalPax = {};
        else nextLongName = '';
        return;
      }
      collectMeta = {
        kind: typeChar === 'x' ? 'pax' : typeChar === 'g' ? 'pax-global' : 'gnu-longname',
        size: headerSize,
        padded,
        chunks: [],
        collected: 0
      };
      return;
    }

    const pax = nextPax ? { ...globalPax, ...nextPax } : globalPax;
    const longName = nextLongName;
    nextPax = undefined;
    nextLongName = undefined;

    if (typeChar !== '0' && typeChar !== '5') {
      throw new SourceError('refused', 'Archive contains disallowed link or special file');
    }
    entryCount++;
    if (entryCount > MAX_ARCHIVE_ENTRIES) {
      throw new SourceError('refused', 'Archive contains too many entries');
    }
    const size = pax.size ?? headerSize;
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new SourceError('refused', 'Invalid archive entry size');
    }
    totalBytes += size;
    if (totalBytes > MAX_ARCHIVE_UNCOMPRESSED_BYTES) {
      throw new SourceError('refused', 'Archive exceeds maximum uncompressed size');
    }

    let entryPath: string;
    if (pax.path !== undefined) {
      entryPath = pax.path;
    } else if (longName !== undefined) {
      entryPath = longName;
    } else {
      const name = readTarNulString(header.subarray(0, 100));
      const magic = header.subarray(257, 263).toString('ascii');
      const prefix = magic === 'ustar\0' || magic === 'ustar ' ? readTarNulString(header.subarray(345, 500)) : '';
      entryPath = prefix ? `${prefix}/${name}` : name;
    }

    if (!entryPath || entryPath.includes('\0') || entryPath.startsWith('/') || entryPath.includes('\\')
      || entryPath.split('/').some(seg => seg === '..')) {
      throw new SourceError('refused', 'Archive contains unsafe path traversal');
    }
    const normalized = entryPath.startsWith('./') ? entryPath.slice(2) : entryPath;
    if (options?.allowedEntries) {
      if (typeChar === '5') {
        if (entryPath !== '.' && entryPath !== './') {
          throw new SourceError('refused', `Archive contains disallowed entry: ${entryPath}`);
        }
      } else {
        if (!options.allowedEntries.has(normalized)) {
          throw new SourceError('refused', `Archive contains disallowed entry: ${entryPath}`);
        }
        if (seenFiles.has(normalized)) {
          throw new SourceError('refused', `Archive contains duplicate entry: ${entryPath}`);
        }
      }
    }
    if (typeChar === '0') seenFiles.add(normalized);
    skipBytes = Math.ceil(size / TAR_BLOCK_BYTES) * TAR_BLOCK_BYTES;
  };

  let validationError: SourceError | undefined;
  try {
    await pipeline(
      createReadStream(archivePath),
      createGunzip(),
      async (source: AsyncIterable<Buffer>) => {
        try {
          for await (const chunk of source) {
            streamBytes += chunk.length;
            if (streamBytes > maxStreamBytes) {
              throw new SourceError('refused', 'Archive exceeds maximum uncompressed size');
            }
            if (eofReached) continue;
            let offset = 0;
            while (offset < chunk.length && !eofReached) {
              if (collectMeta) {
                const need = collectMeta.padded - collectMeta.collected;
                const take = Math.min(need, chunk.length - offset);
                collectMeta.chunks.push(chunk.subarray(offset, offset + take));
                collectMeta.collected += take;
                offset += take;
                if (collectMeta.collected === collectMeta.padded) {
                  const payload = Buffer.concat(collectMeta.chunks).subarray(0, collectMeta.size);
                  if (collectMeta.kind === 'pax') nextPax = { ...nextPax, ...parsePaxRecords(payload) };
                  else if (collectMeta.kind === 'pax-global') globalPax = { ...globalPax, ...parsePaxRecords(payload) };
                  else nextLongName = payload.toString('utf8').replace(/\0+$/, '');
                  collectMeta = undefined;
                }
                continue;
              }
              if (skipBytes > 0) {
                const skip = Math.min(skipBytes, chunk.length - offset);
                skipBytes -= skip;
                offset += skip;
                continue;
              }
              if (pending.length === 0 && chunk.length - offset >= TAR_BLOCK_BYTES) {
                processHeader(chunk.subarray(offset, offset + TAR_BLOCK_BYTES));
                offset += TAR_BLOCK_BYTES;
                continue;
              }
              const need = TAR_BLOCK_BYTES - pending.length;
              const take = Math.min(need, chunk.length - offset);
              pending = pending.length ? Buffer.concat([pending, chunk.subarray(offset, offset + take)]) : Buffer.from(chunk.subarray(offset, offset + take));
              offset += take;
              if (pending.length === TAR_BLOCK_BYTES) {
                const header = pending;
                pending = Buffer.alloc(0);
                processHeader(header);
              }
            }
          }
        } catch (err) {
          if (err instanceof SourceError) validationError ??= err;
          throw err;
        }
      },
      { signal }
    );
    if (collectMeta || skipBytes > 0 || pending.length > 0 || entryCount === 0) {
      throw new SourceError('refused', 'Could not parse archive entry metadata');
    }
    if (options?.requiredEntries) {
      for (const required of options.requiredEntries) {
        if (!seenFiles.has(required)) {
          throw new SourceError('refused', `Archive is missing required entry: ${required}`);
        }
      }
    }
  } catch (error) {
    if (validationError) throw validationError;
    if (error instanceof SourceError) throw error;
    signal.throwIfAborted();
    throw new SourceError('refused', 'Could not parse archive entry metadata');
  }
}

function isFreebuffNpmInstaller(installer: DeclarativeAppInstaller): boolean {
  return installer.type === 'npm' && installer.package === 'freebuff';
}

function uvPackageName(installer: Extract<DeclarativeAppInstaller, { type: 'uv' }>): string {
  return installer.package === 'hermes-agent' ? 'hermes-agent[mcp]' : installer.package;
}

export function installerFingerprint(installer: DeclarativeAppInstaller): string {
  if (installer.type === 'uv') return JSON.stringify({ ...installer, package: uvPackageName(installer) });
  if (isFreebuffNpmInstaller(installer)) return JSON.stringify({ ...installer, strategy: 'freebuff-pinned-binary-v1' });
  return JSON.stringify(installer);
}

/**
 * Resolve an installed binary inside a package directory without allowing symlink escape.
 * Translates sandbox-absolute targets rooted at SANDBOX_PKG (such as symlinks created by
 * `uv tool install` inside bwrap) back into pkgDir while rejecting any path that leaves pkgDir.
 */
export async function resolveInstalledBinary(pkgDir: string, binaryRelPath: string): Promise<string | undefined> {
  let realPkg: string;
  try { realPkg = await realpath(pkgDir); } catch { return undefined; }
  const isInsidePkg = (target: string) => target === realPkg || target.startsWith(realPkg + sep);
  let current = resolve(realPkg, binaryRelPath);

  for (let depth = 0; depth < 16; depth++) {
    if (!isInsidePkg(current)) return undefined;
    let st;
    try { st = await lstat(current); } catch { return undefined; }
    if (!st.isSymbolicLink()) {
      let finalReal: string;
      try { finalReal = await realpath(current); } catch { return undefined; }
      if (!isInsidePkg(finalReal)) return undefined;
      const finalStat = await lstat(finalReal).catch(() => undefined);
      return finalStat?.isFile() ? finalReal : undefined;
    }
    const linkTarget = await readlink(current);
    if (linkTarget === SANDBOX_PKG || linkTarget.startsWith(SANDBOX_PKG + '/')) {
      current = resolve(realPkg, linkTarget.slice(SANDBOX_PKG.length + 1));
    } else if (linkTarget.startsWith('/')) {
      current = resolve(linkTarget);
    } else {
      current = resolve(dirname(current), linkTarget);
    }
  }
  return undefined;
}

/**
 * Install a declarative app into a disposable staging directory (with NO auth home or project mounted),
 * verify the resulting binary stays inside staging, then atomically promote staging -> apps/<id>/pkg.
 */
export async function installDeclarativeApp(
  id: string,
  installer: DeclarativeAppInstaller,
  options: {
    directory?: string; signal: AbortSignal; fetcher?: typeof fetch; backend?: SandboxBackend; npmRegistryUrl?: string;
    appLockHeld?: boolean; beforeFirstInstall?: () => Promise<void>;
  }
): Promise<{ paths: AppSandboxPaths; state: DeclarativeAppState }> {
  const directory = options.directory ?? configRoot();
  const install = async () => {
    options.signal.throwIfAborted();
    const existing = await readAppState(id, directory);
    if (!existing) await options.beforeFirstInstall?.();
    const paths = await prepareAppDirectories(id, directory);
    const fingerprint = installerFingerprint(installer);
    if (existing && existing.installerFingerprint === fingerprint && await resolveInstalledBinary(paths.pkg, existing.binaryRelPath)) {
      return { paths, state: existing };
    }

    const stagingRoot = await mkdtemp(join(paths.appsRoot, `.staging-${id}-`));
    const stagingPkg = join(stagingRoot, 'pkg');
    const stagingWork = join(stagingRoot, 'work');
    await mkdir(stagingPkg, { mode: 0o700 });
    await mkdir(stagingWork, { mode: 0o700 });

    try {
      const backend = options.backend ?? await requireSandboxBackend();
      const visible = sandboxPathsFor(backend, stagingPkg, stagingWork);
      const pinnedFreebuff = isFreebuffNpmInstaller(installer);
      const runtime = await collectHostRuntimeMounts({
        needsNpm: installer.type === 'npm' && !pinnedFreebuff,
        needsUv: installer.type === 'uv'
      });
      const effectiveNodeBin = backend.kind === 'sandbox-exec' ? runtime.hostNodeBin : runtime.nodeBin;
      const effectiveNpmCli = backend.kind === 'sandbox-exec' ? runtime.hostNpmCliPath : runtime.npmCliPath;
      const effectiveUvBin = backend.kind === 'sandbox-exec' ? runtime.hostUvBin : runtime.uvBin;
      const installMounts = [...runtime.mounts];

      let binaryRelPath: string;
      if (installer.type === 'npm' && installer.package === 'freebuff') {
        if (!installer.version || !isStrictFreebuffReleaseVersion(installer.version)) {
          throw new SourceError('refused', `${id} requires a pinned Freebuff release version`);
        }
        const targetKey = resolveFreebuffTargetKey();
        if (!targetKey) {
          throw new SourceError('not_installed', `${id} has no pinned binary for platform ${process.platform}-${process.arch}. Use another free route with: usegrunt status`);
        }
        const metaUrl = `${FREEBUFF_NPM_REGISTRY_ORIGIN}/freebuff/${encodeURIComponent(installer.version)}`;
        const metaBytes = await fetchPublicHttpsBytes(metaUrl, options.signal, options.fetcher, 2 * 1024 * 1024);
        let metaJson: unknown;
        try { metaJson = JSON.parse(metaBytes.toString('utf8')); }
        catch { throw new SourceError('refused', `${id} npm package metadata is not valid JSON`); }
        const expectedChecksum = extractFreebuffChecksum(metaJson, installer.version, targetKey);
        if (!expectedChecksum) {
          throw new SourceError('refused', `${id} has no valid SHA-256 checksum for ${targetKey} (${installer.version})`);
        }
        const archiveUrl = `${FREEBUFF_RELEASE_DOWNLOAD_ORIGIN}/api/releases/download/${encodeURIComponent(installer.version)}/freebuff-${targetKey}.tar.gz`;
        const bytes = await fetchPublicHttpsBytes(archiveUrl, options.signal, options.fetcher);
        const actualChecksum = createHash('sha256').update(bytes).digest('hex');
        if (actualChecksum !== expectedChecksum) {
          throw new SourceError('refused', `${id} release archive SHA-256 mismatch for ${targetKey}`);
        }
        const archivePath = join(stagingWork, 'release.tar.gz');
        await writeFile(archivePath, bytes, { mode: 0o600, flag: 'wx' });
        await validateTarGzArchive(archivePath, options.signal, {
          allowedEntries: FREEBUFF_ARCHIVE_ENTRIES,
          requiredEntries: ['freebuff']
        });
        const stagingBinDir = join(stagingPkg, 'bin');
        await mkdir(stagingBinDir, { mode: 0o700 });
        const spec: SandboxMountSpec = {
          mode: 'install',
          pkgDir: stagingPkg,
          workDir: stagingWork,
          extraRuntimeMounts: installMounts
        };
        const res = await runSandboxedCommand('tar', ['--no-same-owner', '--no-same-permissions', '-xzf', join(visible.work, 'release.tar.gz'), '-C', join(visible.pkg, 'bin')], spec, {
          signal: options.signal, timeoutMs: 60000, maxOutputBytes: 1024 * 1024, backend
        });
        if (res.code !== 0) throw new SourceError('not_installed', `${id} archive extraction failed. Ensure tar is installed (${tarInstallCommand()}), then run: usegrunt add ${id}`);
        const wasmPath = join(stagingBinDir, 'tree-sitter.wasm');
        if (existsSync(wasmPath)) await chmod(wasmPath, 0o600);
        binaryRelPath = FREEBUFF_BINARY;
      } else if (installer.type === 'npm') {
        if (!effectiveNpmCli || !runtime.hostNpmCliPath) throw new SourceError('not_installed', withRunHint(`${id} requires npm alongside Node.js.`, npmInstallCommand(), `usegrunt add ${id}`));
        // Put thin launchers for the exact mounted npm/npx ahead of system PATH so
        // lifecycle scripts (e.g. postinstall) invoke the same npm version as the installer.
        const npmLauncherDir = join(stagingRoot, 'npm-bin');
        await mkdir(npmLauncherDir, { mode: 0o700 });
        await writeFile(
          join(npmLauncherDir, 'npm'),
          `#!/bin/sh\nexec ${shellQuote(effectiveNodeBin)} ${shellQuote(effectiveNpmCli)} "$@"\n`,
          { mode: 0o755, flag: 'wx' }
        );
        const hostNpxCli = join(dirname(runtime.hostNpmCliPath), 'npx-cli.js');
        if (existsSync(hostNpxCli)) {
          const effectiveNpxCli = join(dirname(effectiveNpmCli), 'npx-cli.js');
          await writeFile(
            join(npmLauncherDir, 'npx'),
            `#!/bin/sh\nexec ${shellQuote(effectiveNodeBin)} ${shellQuote(effectiveNpxCli)} "$@"\n`,
            { mode: 0o755, flag: 'wx' }
          );
        }
        installMounts.push({
          hostPath: npmLauncherDir,
          mountPath: '/opt/grunt-rt/npm-bin',
          kind: 'dir',
          pathDir: '/opt/grunt-rt/npm-bin'
        });

        const pkgSpec = installer.version ? `${installer.package}@${installer.version}` : installer.package;
        const npmArgs = [
          effectiveNpmCli,
          'install', '--prefix', visible.pkg, '--no-audit', '--no-fund', '--package-lock=false',
          ...(installer.allowPostinstall ? [] : ['--ignore-scripts']),
          pkgSpec
        ];
        const res = await runSandboxedCommand(effectiveNodeBin, npmArgs, {
          mode: 'install',
          pkgDir: stagingPkg,
          workDir: stagingWork,
          extraRuntimeMounts: installMounts,
          env: {
            npm_config_cache: join(visible.work, 'npm-cache'),
            npm_config_update_notifier: 'false',
            ...(options.npmRegistryUrl ? { npm_config_registry: options.npmRegistryUrl } : {})
          }
        }, {
          signal: options.signal, timeoutMs: 300000, maxOutputBytes: 4 * 1024 * 1024, backend
        });
        if (res.code !== 0) throw new SourceError('not_installed', `${id} npm installation failed. Check npm connectivity, then run: usegrunt add ${id}`);
        binaryRelPath = join('node_modules', '.bin', installer.bin);
      } else if (installer.type === 'uv') {
        const spec: SandboxMountSpec = {
          mode: 'install',
          pkgDir: stagingPkg,
          workDir: stagingWork,
          extraRuntimeMounts: installMounts
        };
        if (!effectiveUvBin) throw new SourceError('not_installed', withRunHint(`${id} requires uv to be installed on PATH.`, uvInstallCommand(), `usegrunt add ${id}`));
        const packageName = uvPackageName(installer);
        const pkgSpec = installer.version ? `${packageName}==${installer.version}` : packageName;
        const res = await runSandboxedCommand(effectiveUvBin, ['tool', 'install', '--no-config', '--force', pkgSpec], {
          ...spec,
          env: {
            UV_TOOL_DIR: join(visible.pkg, 'tools'),
            UV_TOOL_BIN_DIR: join(visible.pkg, 'bin'),
            UV_CACHE_DIR: join(visible.work, 'uv-cache'),
            UV_PYTHON_INSTALL_DIR: join(visible.pkg, 'python')
          }
        }, {
          signal: options.signal, timeoutMs: 300000, maxOutputBytes: 4 * 1024 * 1024, backend
        });
        if (res.code !== 0) throw new SourceError('not_installed', `${id} uv installation failed. Verify uv with uv --version, then run: usegrunt add ${id}`);
        binaryRelPath = join('bin', installer.bin);
      } else {
        const spec: SandboxMountSpec = {
          mode: 'install',
          pkgDir: stagingPkg,
          workDir: stagingWork,
          extraRuntimeMounts: installMounts
        };
        const platform = currentPlatform();
        const url = platform ? installer.urls[platform] : undefined;
        if (!url) throw new SourceError('not_installed', `${id} has no archive for platform ${platform ?? process.platform}. Use another free route with: usegrunt status`);
        if (installer.format === 'zip') throw new SourceError('not_installed', `${id} zip archive format is not supported. Use another free route with: usegrunt status`);
        const bytes = await fetchPublicHttpsBytes(url, options.signal, options.fetcher);
        const archivePath = join(stagingWork, 'release.tar.gz');
        await writeFile(archivePath, bytes, { mode: 0o600, flag: 'wx' });
        await validateTarGzArchive(archivePath, options.signal);
        const res = await runSandboxedCommand('tar', ['--no-same-owner', '--no-same-permissions', '-xzf', join(visible.work, 'release.tar.gz'), '-C', visible.pkg], spec, {
          signal: options.signal, timeoutMs: 60000, maxOutputBytes: 1024 * 1024, backend
        });
        if (res.code !== 0) throw new SourceError('not_installed', `${id} archive extraction failed. Ensure tar is installed (${tarInstallCommand()}), then run: usegrunt add ${id}`);
        binaryRelPath = installer.bin;
      }

      // Verify the resolved executable stays strictly inside stagingPkg (including
      // sandbox-absolute /sandbox/pkg/... symlinks created by uv inside bwrap).
      const realBin = await resolveInstalledBinary(stagingPkg, binaryRelPath);
      if (!realBin) {
        throw new SourceError('refused', `${id} installed binary escaped staging directory`);
      }
      await chmod(realBin, 0o755);

      const backup = join(paths.root, `.pkg-old-${randomUUID()}`);
      let hadOld = false;
      try {
        if (existsSync(paths.pkg)) { await rename(paths.pkg, backup); hadOld = true; }
        await rename(stagingPkg, paths.pkg);
        const state: DeclarativeAppState = {
          ...(existing ? {
            ...(existing.lastSignupAttemptAt !== undefined ? { lastSignupAttemptAt: existing.lastSignupAttemptAt } : {}),
            ...(existing.signupBackoffUntil !== undefined ? { signupBackoffUntil: existing.signupBackoffUntil } : {}),
            ...(existing.lastSignupFailure !== undefined ? { lastSignupFailure: existing.lastSignupFailure } : {})
          } : {}),
          version: 1,
          installerFingerprint: fingerprint,
          installedAt: new Date().toISOString(),
          binaryRelPath
        };
        await writeAppState(id, state, directory);
        if (hadOld) await removeTree(backup);
        return { paths, state };
      } catch (err) {
        if (hadOld && !existsSync(paths.pkg)) await rename(backup, paths.pkg).catch(() => {});
        throw err;
      }
    } finally {
      await removeTree(stagingRoot);
    }
  };
  // Terminal and HTTP completions already hold this lock for their entire request.
  return options.appLockHeld ? install() : withAppLock(`${resolve(directory)}:${id}`, install);
}

export async function appsCommand(args: string[], directory = configRoot()): Promise<void> {
  const sub = args[0] ?? 'list';
  if (sub === 'list') {
    const installed = await listInstalledApps(directory);
    if (!installed.length) {
      console.log('No sandboxed declarative apps installed.');
      return;
    }
    for (const app of installed) {
      console.log(`${app.id}${app.state ? ` (installed ${app.state.installedAt})` : ' (partial)'}`);
    }
    return;
  }
  if (sub === 'clean') {
    const registry = readEffectiveRegistry(directory);
    const adapterFor = (id: string) => {
      const candidate = registry.adapters.find(adapter => adapter.id === id);
      return isDeclarativeAppAdapter(candidate) ? candidate : undefined;
    };
    const target = args[1];
    if (!target || target === '--all') {
      const installed = await listInstalledApps(directory);
      if (!installed.length) { console.log('No sandboxed declarative apps to remove.'); return; }
      for (const app of installed) {
        const adapter = adapterFor(app.id);
        await cleanAppSandbox(app.id, directory, adapter ? { adapter } : undefined);
      }
      console.log(`Removed ${installed.length} sandboxed app(s): ${installed.map(a => a.id).join(', ')}`);
      return;
    }
    if (!ID_PATTERN.test(target)) throw new Error(`Invalid app id: ${target}. Run: usegrunt apps list`);
    const adapter = adapterFor(target);
    const removed = await cleanAppSandbox(target, directory, adapter ? { adapter } : undefined);
    console.log(removed ? `Removed sandboxed app ${target}.` : `Sandboxed app ${target} is not installed.`);
    return;
  }
  throw new Error('Usage: usegrunt apps <list | clean [<id> | --all]>');
}
