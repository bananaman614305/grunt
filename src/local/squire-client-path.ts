import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants, existsSync } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { hasOwnerMode, openPrivateFile, removeGroupWrite } from './private-file.js';
import { SetupRefusal } from './setup-failure.js';
import {
  SQUIRE_CONNECT_COMMAND,
  npmInstallCommand,
  privateDirFixCommand,
  privateFileFixCommand,
  withRunHint
} from './dependency-hints.js';

const execute = promisify(execFile);

export const SQUIRE_PACKAGE_NAME = '@trusty-squire/mcp';
export const SQUIRE_COMPATIBLE_MAJOR = 1;
export const SQUIRE_RUNTIME_DIR = 'squire-runtime';
export const SQUIRE_ABI_FILENAME = 'node-abi.json';
export const SQUIRE_LATEST_URL = 'https://registry.npmjs.org/@trusty-squire%2Fmcp/latest';
export const SQUIRE_CHECK_COOLDOWN_MS = 15 * 60 * 1000;
export const SQUIRE_FAILURE_COOLDOWN_MS = 2 * 60 * 1000;
export const SQUIRE_METADATA_TIMEOUT_MS = 5_000;
export const SQUIRE_INSTALL_TIMEOUT_MS = 120_000;
export const SQUIRE_PROBE_TIMEOUT_MS = 15_000;

const HINT_FILENAME = 'squire-client-path';
const VERSIONS_DIR = 'versions';
const BROKER_RUNTIME_MARKER = '.broker-service';
const STATE_FILENAME = 'state.json';
const MAX_METADATA_BYTES = 512 * 1024;
const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_STATE_BYTES = 32 * 1024;
const MAX_ABI_BYTES = 4 * 1024;
const MAX_RETAINED_VERSIONS = 2;
const MISSING_SQUIRE_MESSAGE = withRunHint(
  'Connect Trusty Squire separately, then rerun usegrunt setup.',
  SQUIRE_CONNECT_COMMAND,
  'npx usegrunt setup'
);

const POSIX_SIGNAL_CODES: Record<number, string> = {
  132: 'SIGILL',
  134: 'SIGABRT',
  135: 'SIGBUS',
  136: 'SIGFPE',
  139: 'SIGSEGV'
};
const WINDOWS_CRASH_CODES = new Set([3221225477, -1073741819, 3221225495, -1073741801, 3221226505, -1073740791]);

export const SQUIRE_CRASH_RESET_COMMAND = 'rm -rf ~/.npm/_npx ~/.config/grunt/squire-runtime && npx usegrunt setup';

export function isNodeAbiMismatchText(text: string): boolean {
  return /NODE_MODULE_VERSION|was compiled against a different Node\.js/i.test(text);
}

export function classifyNativeCrashExit(code: number | null | undefined, signal: string | null | undefined): {
  crashed: boolean;
  signal: string | undefined;
  exitCode: number | undefined;
} {
  if (signal) {
    return { crashed: true, signal, exitCode: undefined };
  }
  if (typeof code === 'number') {
    const posixSignal = POSIX_SIGNAL_CODES[code];
    if (posixSignal || code >= 128 || WINDOWS_CRASH_CODES.has(code)) {
      return { crashed: true, signal: posixSignal, exitCode: code };
    }
  }
  return { crashed: false, signal: undefined, exitCode: typeof code === 'number' ? code : undefined };
}

export class SquireNativeCrashError extends SetupRefusal {
  readonly signal: string | undefined;
  readonly exitCode: number | undefined;
  readonly abiMismatch: boolean;
  constructor(
    signal: string | undefined,
    exitCode: number | undefined,
    options: string | { nodeVersion?: string; abiMismatch?: boolean } = {}
  ) {
    const normalized = typeof options === 'string' ? { nodeVersion: options } : options;
    const nodeVersion = normalized.nodeVersion ?? process.version;
    const abiMismatch = normalized.abiMismatch ?? false;
    const detail = signal
      ? `${signal} / Node ABI mismatch`
      : abiMismatch
        ? 'Node ABI mismatch'
        : exitCode !== undefined
          ? `exit ${exitCode} / Node ABI mismatch`
          : 'native crash / Node ABI mismatch';
    const reason = `native addon crashed (${detail} on Node ${nodeVersion}); reset cache and reconnect: ${SQUIRE_CRASH_RESET_COMMAND}`;
    super(reason, `Trusty Squire ${reason}`);
    this.name = 'SquireNativeCrashError';
    this.signal = signal;
    this.exitCode = exitCode;
    this.abiMismatch = abiMismatch;
  }
}

const STABLE_SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const ANY_SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string | undefined;
  raw: string;
}

export type SquireInstallRun = (
  binary: string,
  args: string[],
  options?: { signal?: AbortSignal; timeout?: number; env?: NodeJS.ProcessEnv }
) => Promise<string>;

export interface SquireResolutionOptions {
  autoUpdate?: boolean;
  fetcher?: typeof fetch;
  run?: SquireInstallRun;
  execPath?: string;
  now?: () => number;
  signal?: AbortSignal;
  bundled?: boolean;
  packagedDir?: string | null;
  metadataTimeoutMs?: number;
  installTimeoutMs?: number;
  probeTimeoutMs?: number;
  cooldownMs?: number;
  failureCooldownMs?: number;
  env?: NodeJS.ProcessEnv;
  nodeModulesVersion?: string;
  platform?: NodeJS.Platform;
  arch?: string;
}

export interface SquireNodeAbi {
  nodeModulesVersion: string;
  platform: NodeJS.Platform;
  arch: string;
}

export function currentSquireNodeAbi(options?: Pick<SquireResolutionOptions, 'nodeModulesVersion' | 'platform' | 'arch'>): SquireNodeAbi {
  return {
    nodeModulesVersion: options?.nodeModulesVersion ?? process.versions.modules,
    platform: options?.platform ?? process.platform,
    arch: options?.arch ?? process.arch
  };
}

export interface ResolvedSquirePackage {
  source: 'packaged' | 'hinted' | 'managed';
  packageDir: string;
  version?: string;
  binPath: string;
  clientEntry: string;
  updated: boolean;
}

interface LocalSquireCandidate {
  source: 'packaged' | 'hinted' | 'managed';
  packageDir: string;
  version?: string;
  parsedVersion?: ParsedSemver;
  binPath: string;
  clientEntry: string;
}

interface SquireUpdateState {
  checkedAt?: number;
  failedAt?: number;
  latestVersion?: string;
  activeVersion?: string;
  nodeModulesVersion?: string;
}

type RemoteVersionResult =
  | { status: 'compatible'; version: string; parsed: ParsedSemver }
  | { status: 'incompatible'; version?: string };

const inFlightResolutions = new Map<string, Promise<ResolvedSquirePackage[]>>();

export function parseStableSemver(value: string): ParsedSemver | undefined {
  const match = STABLE_SEMVER.exec(value);
  if (!match) return undefined;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: undefined,
    raw: value
  };
}

export function parseSemver(value: string): ParsedSemver | undefined {
  const match = ANY_SEMVER.exec(value);
  if (!match) return undefined;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4],
    raw: value
  };
}

export function compareSemver(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.prerelease === b.prerelease) return 0;
  if (a.prerelease === undefined) return 1;
  if (b.prerelease === undefined) return -1;
  const aParts = a.prerelease.split('.');
  const bParts = b.prerelease.split('.');
  for (let i = 0; i < Math.max(aParts.length, bParts.length); i++) {
    const ap = aParts[i];
    const bp = bParts[i];
    if (ap === undefined) return -1;
    if (bp === undefined) return 1;
    const aNum = /^\d+$/.test(ap);
    const bNum = /^\d+$/.test(bp);
    if (aNum && bNum) {
      const diff = Number(ap) - Number(bp);
      if (diff !== 0) return diff;
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1;
    } else if (ap !== bp) {
      return ap < bp ? -1 : 1;
    }
  }
  return 0;
}

const isBundledDaemon = (options?: SquireResolutionOptions): boolean =>
  options?.bundled ?? (typeof GRUNT_DAEMON_BUNDLE !== 'undefined');

const packagedClient = () => join(dirname(fileURLToPath(import.meta.resolve(SQUIRE_PACKAGE_NAME))), 'bin.js');

function shouldAutoUpdate(options?: SquireResolutionOptions): boolean {
  if (options?.autoUpdate !== undefined) return options.autoUpdate;
  const env = options?.env ?? process.env;
  if (env.GRUNT_SQUIRE_AUTO_UPDATE === '0') return false;
  if (env.GRUNT_SQUIRE_AUTO_UPDATE === '1') return true;
  if (env.VITEST && options?.fetcher === undefined && options?.run === undefined) return false;
  return true;
}

const defaultRun: SquireInstallRun = async (binary, args, options = {}) => {
  const { stdout } = await execute(binary, args, {
    ...options,
    windowsHide: true,
    timeout: options.timeout ?? SQUIRE_INSTALL_TIMEOUT_MS,
    maxBuffer: 2 * 1024 * 1024
  });
  return stdout;
};

function envPathValue(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | undefined {
  if (platform !== 'win32') return env.PATH;
  const entry = Object.entries(env).find(([key]) => key.toUpperCase() === 'PATH');
  return entry?.[1];
}

async function isRegularFile(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}

async function findNpmCliFromNodeDir(dir: string): Promise<string | undefined> {
  const candidates = [
    join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(dir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(dir, '..', 'share', 'npm', 'bin', 'npm-cli.js')
  ];
  for (const candidate of candidates) {
    if (await isRegularFile(candidate)) return candidate;
  }
  return undefined;
}

async function findNpmCliScript(
  execPath: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform
): Promise<string | undefined> {
  const visitedDirs = new Set<string>();
  const checkNodeDir = async (dir: string): Promise<string | undefined> => {
    const normalized = resolve(dir);
    if (visitedDirs.has(normalized)) return undefined;
    visitedDirs.add(normalized);
    return findNpmCliFromNodeDir(normalized);
  };

  const execDir = dirname(execPath);
  const direct = await checkNodeDir(execDir);
  if (direct) return direct;

  const realExecPath = await realpath(execPath).catch(() => undefined);
  if (realExecPath) {
    const fromRealExec = await checkNodeDir(dirname(realExecPath));
    if (fromRealExec) return fromRealExec;
  }

  const rawPath = envPathValue(env, platform);
  if (!rawPath) return undefined;
  const delimiter = platform === 'win32' ? ';' : ':';

  for (const rawEntry of rawPath.split(delimiter)) {
    const entry = (platform === 'win32' ? rawEntry.trim().replace(/^"(.*)"$/, '$1') : rawEntry.trim());
    if (!entry) continue;

    const fromPathDir = await checkNodeDir(entry);
    if (fromPathDir) return fromPathDir;

    if (platform === 'win32') {
      const realCmd = await realpath(join(entry, 'npm.cmd')).catch(() => undefined);
      if (realCmd) {
        const fromCmd = await checkNodeDir(dirname(realCmd));
        if (fromCmd) return fromCmd;
      }
    } else {
      const realNpm = await realpath(join(entry, 'npm')).catch(() => undefined);
      if (realNpm) {
        if (basename(realNpm) === 'npm-cli.js' && await isRegularFile(realNpm)) {
          return realNpm;
        }
        const sibling = join(dirname(realNpm), 'npm-cli.js');
        if (await isRegularFile(sibling)) return sibling;
        const fromNpmDir = await checkNodeDir(dirname(realNpm));
        if (fromNpmDir) return fromNpmDir;
      }
    }
  }

  return undefined;
}

/**
 * Resolves npm's JavaScript entry point (`npm-cli.js`) and runs it via
 * `process.execPath` with separate arguments so Windows never passes a `.cmd`
 * wrapper to `execFile` or invokes a shell.
 */
export async function resolveNpmCommand(
  npmArgs: readonly string[],
  options: { execPath?: string; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform } = {}
): Promise<{ binary: string; args: string[] }> {
  const platform = options.platform ?? process.platform;
  const execPath = options.execPath ?? process.execPath;
  const env = options.env ?? process.env;
  const npmCli = await findNpmCliScript(execPath, env, platform);
  if (npmCli) {
    return { binary: execPath, args: [npmCli, ...npmArgs] };
  }
  if (platform === 'win32') {
    throw new Error(withRunHint('Could not locate npm-cli.js for Node on Windows.', npmInstallCommand({ platform: 'win32' }), 'npx usegrunt setup'));
  }
  return { binary: 'npm', args: [...npmArgs] };
}

export function sanitizeSquireEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(([key]) =>
      !/^npm_config_/i.test(key) && !/^(?:node_options|node_path|tar_options)$/i.test(key)
    )
  );
}

async function assertOwnedPrivateDir(dirPath: string): Promise<void> {
  const info = await lstat(dirPath);
  if (!info.isDirectory() || info.isSymbolicLink() || !hasOwnerMode(info, 0o700)) {
    throw new Error(`Managed Squire runtime directory is unsafe. Run: ${privateDirFixCommand(dirPath)}`);
  }
}

async function assertOwnedNonWritableDir(dirPath: string): Promise<void> {
  const info = await lstat(dirPath);
  if (!info.isDirectory() || info.isSymbolicLink() || !hasOwnerMode(info, 0o000, 0o022)) {
    throw new Error(`Managed Squire package directory is unsafe. Run: ${privateDirFixCommand(dirPath)}`);
  }
}

async function assertOwnedNonWritableFile(filePath: string): Promise<void> {
  const info = await lstat(filePath);
  if (!info.isFile() || info.isSymbolicLink() || !hasOwnerMode(info, 0o000, 0o022)) {
    throw new Error(`Managed Squire package file is unsafe. Run: ${privateFileFixCommand(filePath)}`);
  }
}

async function ensurePrivateDir(dirPath: string): Promise<void> {
  try {
    await mkdir(dirPath, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  await assertOwnedPrivateDir(dirPath);
}

async function readManifestFromPackageDir(packageDir: string, strictOwned: boolean): Promise<{ name?: unknown; version?: unknown }> {
  const manifestPath = join(packageDir, 'package.json');
  if (strictOwned) {
    const file = await openPrivateFile(manifestPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || !hasOwnerMode(info, 0o000, 0o022) || info.size > MAX_MANIFEST_BYTES) {
        throw new Error('Managed Squire package manifest is unsafe');
      }
      return JSON.parse(await file.readFile('utf8')) as { name?: unknown; version?: unknown };
    } finally {
      await file.close();
    }
  }
  const info = await stat(manifestPath);
  if (!info.isFile() || info.size > MAX_MANIFEST_BYTES) {
    throw new Error('Squire package manifest is invalid');
  }
  return JSON.parse(await readFile(manifestPath, 'utf8')) as { name?: unknown; version?: unknown };
}

async function readManagedNodeAbi(versionDir: string): Promise<SquireNodeAbi | undefined> {
  const abiPath = join(versionDir, SQUIRE_ABI_FILENAME);
  let file: Awaited<ReturnType<typeof openPrivateFile>>;
  try {
    file = await openPrivateFile(abiPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return undefined;
  }
  try {
    const info = await file.stat();
    if (!info.isFile() || !hasOwnerMode(info, 0o600) || info.size > MAX_ABI_BYTES) return undefined;
    const raw = JSON.parse(await file.readFile('utf8')) as Record<string, unknown>;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    if (typeof raw.nodeModulesVersion !== 'string' || !raw.nodeModulesVersion) return undefined;
    if (typeof raw.platform !== 'string' || !raw.platform) return undefined;
    if (typeof raw.arch !== 'string' || !raw.arch) return undefined;
    return {
      nodeModulesVersion: raw.nodeModulesVersion,
      platform: raw.platform as NodeJS.Platform,
      arch: raw.arch
    };
  } catch {
    return undefined;
  } finally {
    await file.close();
  }
}

function matchesNodeAbi(recorded: SquireNodeAbi | undefined, expected: SquireNodeAbi): boolean {
  return recorded !== undefined
    && recorded.nodeModulesVersion === expected.nodeModulesVersion
    && recorded.platform === expected.platform
    && recorded.arch === expected.arch;
}

async function verifyManagedVersionDir(
  versionDir: string,
  expectedVersion: string,
  expectedAbi: SquireNodeAbi
): Promise<LocalSquireCandidate | undefined> {
  const parsedExpected = parseStableSemver(expectedVersion);
  if (!parsedExpected || parsedExpected.major !== SQUIRE_COMPATIBLE_MAJOR) return undefined;
  try {
    await assertOwnedPrivateDir(versionDir);
    const recordedAbi = await readManagedNodeAbi(versionDir);
    if (!matchesNodeAbi(recordedAbi, expectedAbi)) {
      return undefined;
    }
    const nodeModulesDir = join(versionDir, 'node_modules');
    const scopeDir = join(nodeModulesDir, '@trusty-squire');
    const packageDir = join(scopeDir, 'mcp');
    const distDir = join(packageDir, 'dist');
    const clientEntry = join(distDir, 'client.js');
    const binPath = join(distDir, 'bin.js');

    await assertOwnedNonWritableDir(nodeModulesDir);
    await assertOwnedNonWritableDir(scopeDir);
    await assertOwnedNonWritableDir(packageDir);
    await assertOwnedNonWritableDir(distDir);
    await assertOwnedNonWritableFile(clientEntry);
    await assertOwnedNonWritableFile(binPath);

    const manifest = await readManifestFromPackageDir(packageDir, true);
    if (manifest.name !== SQUIRE_PACKAGE_NAME || manifest.version !== expectedVersion) {
      return undefined;
    }

    return {
      source: 'managed',
      packageDir,
      version: expectedVersion,
      parsedVersion: parsedExpected,
      binPath,
      clientEntry
    };
  } catch {
    return undefined;
  }
}

async function inspectPackagedDir(packageDir: string): Promise<LocalSquireCandidate | undefined> {
  try {
    const distDir = join(packageDir, 'dist');
    const clientEntry = join(distDir, 'client.js');
    const binPath = join(distDir, 'bin.js');
    const signupInfo = await stat(clientEntry);
    if (!signupInfo.isFile()) return undefined;
    const manifest = await readManifestFromPackageDir(packageDir, false);
    if (manifest.name !== SQUIRE_PACKAGE_NAME || typeof manifest.version !== 'string') {
      return undefined;
    }
    const parsedVersion = parseSemver(manifest.version);
    if (!parsedVersion) return undefined;
    return {
      source: 'packaged',
      packageDir,
      version: manifest.version,
      parsedVersion,
      binPath,
      clientEntry
    };
  } catch {
    return undefined;
  }
}

async function findPackagedSquireDir(): Promise<string | undefined> {
  if (typeof import.meta.resolve === 'function') {
    try {
      const distDir = dirname(fileURLToPath(import.meta.resolve(SQUIRE_PACKAGE_NAME)));
      return dirname(distDir);
    } catch {
      // Fall through to ancestor node_modules lookup.
    }
  }
  let current = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    const candidate = join(current, 'node_modules', '@trusty-squire', 'mcp');
    try {
      const info = await stat(join(candidate, 'package.json'));
      if (info.isFile()) return candidate;
    } catch {
      // Continue walking up ancestor directories.
    }
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

async function readPackagedSquirePackage(options?: SquireResolutionOptions): Promise<LocalSquireCandidate | undefined> {
  if (options?.packagedDir === null) return undefined;
  if (typeof options?.packagedDir === 'string') {
    return inspectPackagedDir(options.packagedDir);
  }
  const packageDir = await findPackagedSquireDir();
  if (!packageDir) return undefined;
  return inspectPackagedDir(packageDir);
}

async function readHintedSquirePackage(directory: string): Promise<LocalSquireCandidate | undefined> {
  let file: Awaited<ReturnType<typeof openPrivateFile>>;
  try {
    file = await openPrivateFile(
      join(directory, HINT_FILENAME),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
  } catch {
    return undefined;
  }
  let binPath: string;
  try {
    const info = await file.stat();
    if (!info.isFile() || !hasOwnerMode(info, 0o600) || info.size > 32768) return undefined;
    binPath = (await file.readFile('utf8')).trim();
    if (!isAbsolute(binPath) || binPath.includes('\0')) return undefined;
  } finally {
    await file.close();
  }

  const distDir = dirname(binPath);
  const clientEntry = join(distDir, 'client.js');
  const packageDir = dirname(distDir);

  try {
    const signupInfo = await stat(clientEntry);
    if (!signupInfo.isFile()) return undefined;
  } catch {
    return undefined;
  }

  try {
    const manifest = await readManifestFromPackageDir(packageDir, false);
    if (manifest.name === SQUIRE_PACKAGE_NAME && typeof manifest.version === 'string') {
      const parsedVersion = parseSemver(manifest.version);
      if (parsedVersion) {
        return {
          source: 'hinted',
          packageDir,
          version: manifest.version,
          parsedVersion,
          binPath,
          clientEntry
        };
      }
    }
  } catch {
    // Allow hinted bin/signup paths even when package.json is unavailable.
  }

  return {
    source: 'hinted',
    packageDir,
    binPath,
    clientEntry
  };
}

async function readManagedSquirePackages(
  directory: string,
  expectedAbi: SquireNodeAbi
): Promise<LocalSquireCandidate[]> {
  const runtimeRoot = join(directory, SQUIRE_RUNTIME_DIR);
  const versionsDir = join(runtimeRoot, VERSIONS_DIR);
  try {
    await assertOwnedPrivateDir(runtimeRoot);
    await assertOwnedPrivateDir(versionsDir);
  } catch {
    return [];
  }

  let entries: string[];
  try {
    entries = await readdir(versionsDir);
  } catch {
    return [];
  }

  const compatible = entries
    .map(name => ({ name, parsed: parseStableSemver(name) }))
    .filter((item): item is { name: string; parsed: ParsedSemver } =>
      item.parsed !== undefined && item.parsed.major === SQUIRE_COMPATIBLE_MAJOR
    )
    .sort((a, b) => compareSemver(b.parsed, a.parsed));

  const verified: LocalSquireCandidate[] = [];
  for (const entry of compatible) {
    const candidate = await verifyManagedVersionDir(join(versionsDir, entry.name), entry.name, expectedAbi);
    if (candidate) verified.push(candidate);
  }
  return verified;
}

function sourcePriority(source: LocalSquireCandidate['source']): number {
  switch (source) {
    case 'packaged': return 3;
    case 'managed': return 2;
    case 'hinted': return 1;
  }
}


async function readUpdateState(directory: string): Promise<SquireUpdateState | undefined> {
  const runtimeRoot = join(directory, SQUIRE_RUNTIME_DIR);
  try {
    await assertOwnedPrivateDir(runtimeRoot);
  } catch {
    return undefined;
  }
  let file: Awaited<ReturnType<typeof openPrivateFile>>;
  try {
    file = await openPrivateFile(
      join(runtimeRoot, STATE_FILENAME),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
  } catch {
    return undefined;
  }
  try {
    const info = await file.stat();
    if (!info.isFile() || !hasOwnerMode(info, 0o600) || info.size > MAX_STATE_BYTES) return undefined;
    const raw = JSON.parse(await file.readFile('utf8')) as Record<string, unknown>;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const state: SquireUpdateState = {};
    if (typeof raw.checkedAt === 'number' && Number.isFinite(raw.checkedAt)) state.checkedAt = raw.checkedAt;
    if (typeof raw.failedAt === 'number' && Number.isFinite(raw.failedAt)) state.failedAt = raw.failedAt;
    if (typeof raw.latestVersion === 'string') state.latestVersion = raw.latestVersion;
    if (typeof raw.activeVersion === 'string') state.activeVersion = raw.activeVersion;
    if (typeof raw.nodeModulesVersion === 'string') state.nodeModulesVersion = raw.nodeModulesVersion;
    return state;
  } catch {
    return undefined;
  } finally {
    await file.close();
  }
}

async function writeUpdateState(directory: string, state: SquireUpdateState): Promise<void> {
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const runtimeRoot = join(directory, SQUIRE_RUNTIME_DIR);
    await ensurePrivateDir(runtimeRoot);
    const temporary = join(runtimeRoot, `.${STATE_FILENAME}-${randomUUID()}`);
    try {
      await writeFile(temporary, JSON.stringify(state) + '\n', { flag: 'wx', mode: 0o600 });
      await rename(temporary, join(runtimeRoot, STATE_FILENAME));
    } finally {
      await rm(temporary, { force: true });
    }
  } catch {
    // Cooldown metadata is best-effort; never break embedded signup if writing state fails.
  }
}

async function readBoundedBytes(response: Response, limit: number, signal: AbortSignal): Promise<Buffer> {
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel().catch(() => {});
    throw new Error('Registry response unavailable or too large');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > limit) throw new Error('Registry response too large');
      chunks.push(part.value);
    }
    return Buffer.concat(chunks);
  } finally {
    await reader.cancel().catch(() => {});
    try {
      reader.releaseLock();
    } catch {
      // Reader lock may already be released on cancellation.
    }
  }
}

async function fetchLatestCompatibleVersion(
  fetcher: typeof fetch,
  timeoutMs: number,
  callerSignal?: AbortSignal
): Promise<RemoteVersionResult> {
  const signal = callerSignal
    ? AbortSignal.any([callerSignal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs);
  const response = await fetcher(SQUIRE_LATEST_URL, {
    signal,
    redirect: 'error',
    headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' }
  });
  const payload = JSON.parse((await readBoundedBytes(response, MAX_METADATA_BYTES, signal)).toString('utf8')) as {
    name?: unknown;
    version?: unknown;
  } | null;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { status: 'incompatible' };
  }
  if (payload.name !== SQUIRE_PACKAGE_NAME || typeof payload.version !== 'string') {
    return { status: 'incompatible' };
  }
  const parsed = parseStableSemver(payload.version);
  if (!parsed || parsed.major !== SQUIRE_COMPATIBLE_MAJOR) {
    return { status: 'incompatible', version: payload.version };
  }
  return { status: 'compatible', version: parsed.raw, parsed };
}

async function pruneOldManagedVersions(versionsDir: string, keepVersion: string): Promise<void> {
  try {
    const entries = await readdir(versionsDir);
    const valid = entries
      .map(name => ({ name, parsed: parseStableSemver(name) }))
      .filter((item): item is { name: string; parsed: ParsedSemver } =>
        item.parsed !== undefined && item.parsed.major === SQUIRE_COMPATIBLE_MAJOR
      )
      .sort((a, b) => compareSemver(b.parsed, a.parsed));

    const retained = new Set<string>([keepVersion]);
    for (const item of valid) {
      if (retained.size >= MAX_RETAINED_VERSIONS) break;
      retained.add(item.name);
    }

    for (const item of valid) {
      if (!retained.has(item.name)) {
        // The user service may still execute this copy after Grunt updates.
        if (await lstat(join(versionsDir, item.name, BROKER_RUNTIME_MARKER)).catch(() => undefined)) continue;
        await rm(join(versionsDir, item.name), { recursive: true, force: true }).catch(() => {});
      }
    }
  } catch {
    // Pruning older runtime copies is best-effort.
  }
}

export function squireBrokerRuntimeMarker(directory: string, candidate: ResolvedSquirePackage): string | undefined {
  if (candidate.source === 'managed' && candidate.version) {
    return join(directory, SQUIRE_RUNTIME_DIR, VERSIONS_DIR, candidate.version, BROKER_RUNTIME_MARKER);
  }
}

async function installManagedVersion(
  directory: string,
  targetVersion: string,
  options?: SquireResolutionOptions
): Promise<LocalSquireCandidate> {
  const parsed = parseStableSemver(targetVersion);
  if (!parsed || parsed.major !== SQUIRE_COMPATIBLE_MAJOR) {
    throw new Error('Refusing incompatible Squire version');
  }
  const abi = currentSquireNodeAbi(options);

  await mkdir(directory, { recursive: true, mode: 0o700 });
  const runtimeRoot = join(directory, SQUIRE_RUNTIME_DIR);
  await ensurePrivateDir(runtimeRoot);
  const versionsDir = join(runtimeRoot, VERSIONS_DIR);
  await ensurePrivateDir(versionsDir);

  const targetDir = join(versionsDir, targetVersion);
  const existing = await verifyManagedVersionDir(targetDir, targetVersion, abi);
  if (existing) return existing;

  const temporary = await mkdtemp(join(runtimeRoot, '.install-'));
  if (process.platform !== 'win32') await chmod(temporary, 0o700);

  try {
    const staging = join(temporary, 'runtime');
    await mkdir(staging, { mode: 0o700 });
    await writeFile(
      join(staging, 'package.json'),
      JSON.stringify({
        name: 'grunt-squire-runtime',
        version: '1.0.0',
        private: true,
        type: 'module',
        dependencies: {
          [SQUIRE_PACKAGE_NAME]: targetVersion
        }
      }) + '\n',
      { flag: 'wx', mode: 0o600 }
    );

    const userNpmrc = join(temporary, 'user.npmrc');
    const globalNpmrc = join(temporary, 'global.npmrc');
    await writeFile(userNpmrc, '', { flag: 'wx', mode: 0o600 });
    await writeFile(globalNpmrc, '', { flag: 'wx', mode: 0o600 });

    const run = options?.run ?? defaultRun;
    const rawEnv = options?.env ?? process.env;
    const installTimeoutMs = options?.installTimeoutMs ?? SQUIRE_INSTALL_TIMEOUT_MS;
    const npmCommand = await resolveNpmCommand(
      [
        'install',
        '--prefix', staging,
        '--omit=dev',
        '--ignore-scripts',
        '--no-audit',
        '--no-fund',
        '--package-lock=false',
        '--workspaces=false',
        '--registry=https://registry.npmjs.org',
        '--userconfig', userNpmrc,
        '--globalconfig', globalNpmrc
      ],
      {
        env: rawEnv,
        ...(options?.execPath ? { execPath: options.execPath } : {})
      }
    );
    await run(
      npmCommand.binary,
      npmCommand.args,
      {
        env: sanitizeSquireEnv(rawEnv),
        timeout: installTimeoutMs,
        ...(options?.signal ? { signal: options.signal } : {})
      }
    );

    await writeFile(
      join(staging, SQUIRE_ABI_FILENAME),
      JSON.stringify(abi) + '\n',
      { flag: 'wx', mode: 0o600 }
    );

    if (process.platform !== 'win32') {
      await removeGroupWrite(staging);
      await chmod(staging, 0o700);
    }

    const verifiedStaging = await verifyManagedVersionDir(staging, targetVersion, abi);
    if (!verifiedStaging) {
      throw new Error('Installed Squire package failed verification');
    }

    const staleBackup = join(temporary, 'stale');
    let movedStale = false;
    options?.signal?.throwIfAborted();
    try {
      await rename(staging, targetDir);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST' || code === 'ENOTEMPTY') {
        const raced = await verifyManagedVersionDir(targetDir, targetVersion, abi);
        if (raced) return raced;
        options?.signal?.throwIfAborted();
        await rename(targetDir, staleBackup);
        movedStale = true;
        try {
          options?.signal?.throwIfAborted();
          await rename(staging, targetDir);
        } catch (swapError) {
          if (movedStale) await rename(staleBackup, targetDir).catch(() => {});
          throw swapError;
        }
      } else {
        throw error;
      }
    }

    const publishedTarget: LocalSquireCandidate = {
      ...verifiedStaging,
      packageDir: join(targetDir, 'node_modules', '@trusty-squire', 'mcp'),
      binPath: join(targetDir, 'node_modules', '@trusty-squire', 'mcp', 'dist', 'bin.js'),
      clientEntry: join(targetDir, 'node_modules', '@trusty-squire', 'mcp', 'dist', 'client.js')
    };

    await pruneOldManagedVersions(versionsDir, targetVersion);
    return publishedTarget;
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

function toResolved(candidate: LocalSquireCandidate, updated: boolean): ResolvedSquirePackage {
  return {
    source: candidate.source,
    packageDir: candidate.packageDir,
    ...(candidate.version !== undefined ? { version: candidate.version } : {}),
    binPath: candidate.binPath,
    clientEntry: candidate.clientEntry,
    updated
  };
}

async function resolveLocalCandidates(
  directory: string,
  options?: SquireResolutionOptions
): Promise<LocalSquireCandidate[]> {
  const bundled = isBundledDaemon(options);
  const abi = currentSquireNodeAbi(options);
  const [managed, hinted, packaged] = await Promise.all([
    readManagedSquirePackages(directory, abi),
    bundled ? readHintedSquirePackage(directory) : Promise.resolve(undefined),
    readPackagedSquirePackage(options)
  ]);
  return orderLocalCandidates([...managed, packaged, hinted], options);
}

async function orderLocalCandidates(
  candidates: readonly (LocalSquireCandidate | undefined)[],
  options?: SquireResolutionOptions
): Promise<LocalSquireCandidate[]> {
  const ranked = candidates.filter((candidate): candidate is LocalSquireCandidate => candidate !== undefined);
  const compareCandidates = (a: LocalSquireCandidate, b: LocalSquireCandidate) => {
    if (a.parsedVersion && b.parsedVersion) {
      const cmp = compareSemver(b.parsedVersion, a.parsedVersion);
      if (cmp !== 0) return cmp;
    } else if (a.parsedVersion) return -1;
    else if (b.parsedVersion) return 1;
    return sourcePriority(b.source) - sourcePriority(a.source);
  };

  if (isBundledDaemon(options) && options?.packagedDir === undefined) {
    const hasProfileModule = (candidate: LocalSquireCandidate) => existsSync(join(dirname(candidate.clientEntry), 'profile-env.js'));
    const packagedCandidate = ranked.find(candidate => candidate.source === 'packaged');
    const packagedProfileReady = packagedCandidate !== undefined && hasProfileModule(packagedCandidate);
    const preferred = ranked
      .filter(candidate =>
        candidate.source !== 'packaged'
        && (!packagedProfileReady || hasProfileModule(candidate))
        && !(candidate.source === 'hinted' && packagedCandidate !== undefined && compareCandidates(packagedCandidate, candidate) < 0)
      )
      .sort(compareCandidates)[0];
    const remaining = ranked.filter(candidate => candidate !== preferred).sort(compareCandidates);
    ranked.splice(0, ranked.length, ...(preferred ? [preferred, ...remaining] : remaining));
  } else {
    ranked.sort(compareCandidates);
  }

  const unique: LocalSquireCandidate[] = [];
  const seen = new Set<string>();
  for (const candidate of ranked) {
    const canonicalEntry = await realpath(candidate.clientEntry).catch(() => resolve(candidate.clientEntry));
    if (seen.has(canonicalEntry)) continue;
    seen.add(canonicalEntry);
    unique.push(candidate);
  }
  return unique;
}

async function resolveSquireCandidatesUncoalesced(
  directory: string,
  options?: SquireResolutionOptions
): Promise<ResolvedSquirePackage[]> {
  options?.signal?.throwIfAborted();
  const abi = currentSquireNodeAbi(options);
  let candidates = await resolveLocalCandidates(directory, options);
  const bestLocal = candidates[0];
  if (!shouldAutoUpdate(options)) {
    if (bestLocal) return candidates.map(candidate => toResolved(candidate, false));
    throw new Error(MISSING_SQUIRE_MESSAGE);
  }
  const now = options?.now ?? Date.now;
  const currentTime = now();
  const cooldownMs = options?.cooldownMs ?? SQUIRE_CHECK_COOLDOWN_MS;
  const failureCooldownMs = options?.failureCooldownMs ?? SQUIRE_FAILURE_COOLDOWN_MS;
  const state = await readUpdateState(directory);
  if (bestLocal && state && state.nodeModulesVersion === abi.nodeModulesVersion) {
    const success = state.checkedAt !== undefined && currentTime >= state.checkedAt && currentTime - state.checkedAt < cooldownMs;
    const failure = state.failedAt !== undefined && currentTime >= state.failedAt && currentTime - state.failedAt < failureCooldownMs;
    if (success || failure) return candidates.map(candidate => toResolved(candidate, false));
  }
  const fetcher = options?.fetcher ?? fetch;
  const metadataTimeoutMs = options?.metadataTimeoutMs ?? SQUIRE_METADATA_TIMEOUT_MS;
  let remote: RemoteVersionResult;
  try {
    remote = await fetchLatestCompatibleVersion(fetcher, metadataTimeoutMs, options?.signal);
  } catch (error) {
    if (options?.signal?.aborted) throw error;
    await writeUpdateState(directory, { ...state, failedAt: now(), nodeModulesVersion: abi.nodeModulesVersion });
    if (bestLocal) return candidates.map(candidate => toResolved(candidate, false));
    throw new Error(MISSING_SQUIRE_MESSAGE);
  }
  if (remote.status === 'incompatible') {
    await writeUpdateState(directory, { checkedAt: now(), nodeModulesVersion: abi.nodeModulesVersion,
      ...(remote.version ? { latestVersion: remote.version } : {}), ...(candidates.find(c => c.source === 'managed')?.version ? { activeVersion: candidates.find(c => c.source === 'managed')!.version } : {}) });
    if (bestLocal) return candidates.map(candidate => toResolved(candidate, false));
    throw new Error(MISSING_SQUIRE_MESSAGE);
  }
  if (bestLocal?.parsedVersion && compareSemver(remote.parsed, bestLocal.parsedVersion) <= 0) {
    await writeUpdateState(directory, { checkedAt: now(), latestVersion: remote.version, nodeModulesVersion: abi.nodeModulesVersion,
      ...(candidates.find(c => c.source === 'managed')?.version ? { activeVersion: candidates.find(c => c.source === 'managed')!.version } : {}) });
    return candidates.map(candidate => toResolved(candidate, false));
  }
  try {
    options?.signal?.throwIfAborted();
    const installed = await installManagedVersion(directory, remote.version, options);
    await writeUpdateState(directory, { checkedAt: now(), latestVersion: remote.version, activeVersion: remote.version, nodeModulesVersion: abi.nodeModulesVersion });
    options?.signal?.throwIfAborted();
    candidates = await resolveLocalCandidates(directory, options);
    const installedEntry = await realpath(installed.clientEntry).catch(() => resolve(installed.clientEntry));
    const updatedCandidates = await Promise.all(candidates.map(async candidate => ({
      candidate,
      updated: candidate.source === 'managed'
        && (await realpath(candidate.clientEntry).catch(() => resolve(candidate.clientEntry))) === installedEntry
    })));
    return updatedCandidates.map(({ candidate, updated }) => toResolved(candidate, updated));
  } catch (error) {
    if (options?.signal?.aborted) throw error;
    await writeUpdateState(directory, { ...state, failedAt: now(), nodeModulesVersion: abi.nodeModulesVersion });
    if (bestLocal) return candidates.map(candidate => toResolved(candidate, false));
    throw new Error(MISSING_SQUIRE_MESSAGE);
  }
}

export function resolveSquireCandidates(directory: string, options?: SquireResolutionOptions): Promise<ResolvedSquirePackage[]> {
  const abi = currentSquireNodeAbi(options);
  const canCoalesce = options?.fetcher === undefined && options?.run === undefined && options?.now === undefined
    && options?.signal === undefined && options?.packagedDir === undefined && options?.nodeModulesVersion === undefined
    && options?.platform === undefined && options?.arch === undefined && shouldAutoUpdate(options);
  if (!canCoalesce) return resolveSquireCandidatesUncoalesced(directory, options);
  const key = `${resolve(directory)}:${isBundledDaemon(options) ? '1' : '0'}:${abi.nodeModulesVersion}`;
  const existing = inFlightResolutions.get(key);
  if (existing) return existing;
  const pending = resolveSquireCandidatesUncoalesced(directory, options).finally(() => {
    if (inFlightResolutions.get(key) === pending) inFlightResolutions.delete(key);
  });
  inFlightResolutions.set(key, pending);
  return pending;
}

export async function resolveSquirePackage(directory: string, options?: SquireResolutionOptions): Promise<ResolvedSquirePackage> {
  const candidates = await resolveSquireCandidates(directory, options);
  const candidate = candidates[0];
  if (!candidate) throw new Error(MISSING_SQUIRE_MESSAGE);
  return candidate;
}

const SQUIRE_LOAD_PROBE_SCRIPT = `
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const entryPath = process.argv[1];
await import(pathToFileURL(entryPath).href);
const sqliteHelper = join(dirname(entryPath), 'bot', 'sqlite-native.js');
if (existsSync(sqliteHelper)) {
  const req = createRequire(entryPath);
  let Database;
  try {
    Database = req('better-sqlite3');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (process.env.GRUNT_SQUIRE_REJECT_ABI_MISMATCH === '1'
      && /NODE_MODULE_VERSION|was compiled against a different Node\\.js/i.test(message)) {
      throw error;
    }
  }
  if (typeof Database === 'function') {
    try {
      const db = new Database(':memory:');
      db.close();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (process.env.GRUNT_SQUIRE_REJECT_ABI_MISMATCH === '1'
        && /NODE_MODULE_VERSION|was compiled against a different Node\\.js/i.test(message)) {
        throw error;
      }
    }
  }
}
`;

const probedClientEntries = new Map<string, Promise<void>>();

/**
 * Verifies in an isolated child Node process that importing Squire's client
 * entry point (and initializing any native addons such as sharp and
 * better-sqlite3) does not terminate with a native crash signal (e.g. SIGSEGV).
 * Safe to call repeatedly; verified entries are cached by path, ABI, and stat.
 */
export async function probeSquireClientEntry(
  clientEntry: string,
  options?: Pick<SquireResolutionOptions, 'execPath' | 'env' | 'signal' | 'probeTimeoutMs'> & { rejectAbiMismatch?: boolean }
): Promise<void> {
  options?.signal?.throwIfAborted();
  const execPath = options?.execPath ?? process.execPath;
  const info = await stat(clientEntry);
  const cacheKey = `${resolve(clientEntry)}\0${execPath}\0${process.versions.modules}\0${info.mtimeMs}:${info.size}\0${options?.rejectAbiMismatch ? '1' : '0'}`;
  let pending = probedClientEntries.get(cacheKey);
  if (!pending) {
    pending = (async () => {
      const rawEnv = options?.env ?? process.env;
      const env: NodeJS.ProcessEnv = {
        ...sanitizeSquireEnv(rawEnv),
        ...(options?.rejectAbiMismatch ? { GRUNT_SQUIRE_REJECT_ABI_MISMATCH: '1' } : {})
      };
      try {
        await execute(
          execPath,
          ['--input-type=module', '-e', SQUIRE_LOAD_PROBE_SCRIPT, '--', clientEntry],
          {
            env,
            windowsHide: true,
            timeout: options?.probeTimeoutMs ?? SQUIRE_PROBE_TIMEOUT_MS,
            maxBuffer: 256 * 1024,
            ...(options?.signal ? { signal: options.signal } : {})
          }
        );
      } catch (error) {
        if (options?.signal?.aborted) throw options.signal.reason ?? error;
        const execError = error as NodeJS.ErrnoException & {
          signal?: string | null;
          killed?: boolean;
          code?: number | string | null;
          stderr?: string;
        };
        if (execError.killed && execError.signal === 'SIGTERM') {
          throw new Error('Trusty Squire native load probe timed out');
        }
        const crash = classifyNativeCrashExit(
          typeof execError.code === 'number' ? execError.code : null,
          execError.signal
        );
        if (crash.crashed) {
          throw new SquireNativeCrashError(crash.signal, crash.exitCode);
        }
        const stderr = typeof execError.stderr === 'string' ? execError.stderr : '';
        if (isNodeAbiMismatchText(stderr)) {
          throw new SquireNativeCrashError(undefined, crash.exitCode, { abiMismatch: true });
        }
        const detail = stderr
          ? stderr.split('\n').map(line => line.trim()).filter(Boolean).slice(-2).join(' ')
          : '';
        throw new Error(detail || 'Trusty Squire signup module failed load probe');
      }
    })().catch(error => {
      if (probedClientEntries.get(cacheKey) === pending) {
        probedClientEntries.delete(cacheKey);
      }
      throw error;
    });
    probedClientEntries.set(cacheKey, pending);
  }
  return pending;
}

export async function saveSquireClientPath(directory: string) {
  const temporary = join(directory, `.${HINT_FILENAME}-${randomUUID()}`);
  try {
    await writeFile(temporary, packagedClient(), { flag: 'wx', mode: 0o600 });
    await rename(temporary, join(directory, HINT_FILENAME));
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function squireClientPath(directory: string, options?: SquireResolutionOptions): Promise<string> {
  const resolved = await resolveSquirePackage(directory, {
    autoUpdate: false,
    ...options
  });
  return resolved.binPath;
}
