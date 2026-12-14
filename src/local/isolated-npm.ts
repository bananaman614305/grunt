import { writeFile, realpath, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { envPathValue, npmInstallCommand, withRunHint } from './dependency-hints.js';

/**
 * Writes blank user and global npmrc files into `directory` and returns `npmArgs`
 * followed by flags that pin npm to them and the public registry and skip
 * lifecycle scripts, audit and funding requests.
 */
async function isolatedNpmArgs(directory: string, npmArgs: readonly string[]): Promise<string[]> {
  const userconfig = join(directory, 'user.npmrc'), globalconfig = join(directory, 'global.npmrc');
  await writeFile(userconfig, '', { flag: 'wx', mode: 0o600 });
  await writeFile(globalconfig, '', { flag: 'wx', mode: 0o600 });
  return [...npmArgs, '--ignore-scripts', '--no-audit', '--no-fund', '--registry=https://registry.npmjs.org',
    '--userconfig', userconfig, '--globalconfig', globalconfig];
}

/** Where a Node installation keeps npm's JavaScript entry point, relative to the directory holding `node`. */
export function npmCliCandidates(nodeDir: string): string[] {
  return [
    join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(nodeDir, '..', 'share', 'npm', 'bin', 'npm-cli.js')
  ];
}

async function isRegularFile(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}

async function findNpmCliFromNodeDir(dir: string): Promise<string | undefined> {
  for (const candidate of npmCliCandidates(dir)) {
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

/**
 * How a caller picks the npm executable: a program name or path it already
 * chose, or npm's JavaScript entry point found next to a Node runtime.
 */
export type NpmExecutable = string | { nodeRuntime: { execPath?: string; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform } };

/**
 * Runs npm with `npmArgs` against blank config files written into
 * `configDirectory`. The caller's `run` keeps its own environment, timeout and
 * cancellation; this helper only prepares the isolated command line.
 */
export async function runIsolatedNpm<T>(
  configDirectory: string,
  npmArgs: readonly string[],
  executable: NpmExecutable,
  run: (binary: string, args: string[]) => Promise<T>
): Promise<T> {
  const args = await isolatedNpmArgs(configDirectory, npmArgs);
  const command = typeof executable === 'string'
    ? { binary: executable, args }
    : await resolveNpmCommand(args, executable.nodeRuntime);
  return run(command.binary, command.args);
}
