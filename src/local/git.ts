import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const SAFE_GIT_ARGS = [
  '--no-pager',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.fsmonitor=false'
] as const;

export interface SafeGitEnvOptions {
  env?: NodeJS.ProcessEnv | undefined;
  /**
   * Strip inherited `GIT_*` environment overrides (including inline
   * `GIT_CONFIG_COUNT` / `GIT_CONFIG_PARAMETERS`), ignore system and user-global
   * Git configuration, attribute, and exclude files (`core.attributesFile=/dev/null`,
   * `core.excludesFile=/dev/null`), and disable replacement refs and graft files.
   * Repository-local `.git/config` settings other than those overrides, the `-c`
   * overrides in `SAFE_GIT_ARGS` (`core.hooksPath=/dev/null`,
   * `core.fsmonitor=false`), and any caller `-c` flags remain in effect, so
   * callers operating on untrusted repositories must still validate sensitive
   * `.git/config` keys before running network, filter, or diff commands.
   */
  isolatedConfig?: boolean | undefined;
  /** Set false to pass `GIT_OPTIONAL_LOCKS=0` for read-only status/rev queries. */
  optionalLocks?: boolean | undefined;
}

export function safeGitArgs(
  args: readonly string[],
  options: { gitDir?: string | undefined } = {}
): string[] {
  return [
    ...SAFE_GIT_ARGS,
    ...(options.gitDir ? [`--git-dir=${options.gitDir}`] : []),
    ...args
  ];
}

export function safeGitEnv(options: SafeGitEnvOptions = {}): NodeJS.ProcessEnv {
  const base: NodeJS.ProcessEnv = options.isolatedConfig
    ? (options.env ? { ...options.env } : { PATH: process.env.PATH, HOME: process.env.HOME })
    : { ...(options.env ?? process.env) };
  if (options.isolatedConfig) {
    for (const key of Object.keys(base)) {
      if (key.toUpperCase().startsWith('GIT_')) delete base[key];
    }
    base.GIT_CONFIG_NOSYSTEM = '1';
    base.GIT_CONFIG_GLOBAL = '/dev/null';
    base.GIT_ATTR_NOSYSTEM = '1';
    base.GIT_NO_REPLACE_OBJECTS = '1';
    base.GIT_GRAFT_FILE = '/dev/null';
    base.GIT_CONFIG_COUNT = '2';
    base.GIT_CONFIG_KEY_0 = 'core.attributesFile';
    base.GIT_CONFIG_VALUE_0 = '/dev/null';
    base.GIT_CONFIG_KEY_1 = 'core.excludesFile';
    base.GIT_CONFIG_VALUE_1 = '/dev/null';
  }
  base.GIT_TERMINAL_PROMPT = '0';
  if (options.optionalLocks === false) {
    base.GIT_OPTIONAL_LOCKS = '0';
  }
  return base;
}

export interface RunSafeGitOptions extends SafeGitEnvOptions {
  binary?: string | undefined;
  cwd?: string | undefined;
  gitDir?: string | undefined;
  timeoutMs?: number | undefined;
  maxBufferBytes?: number | undefined;
  signal?: AbortSignal | undefined;
}

export async function runSafeGit(
  args: readonly string[],
  options: RunSafeGitOptions = {}
): Promise<{ stdout: string; stderr: string }> {
  const result = await execFileAsync(
    options.binary ?? 'git',
    safeGitArgs(args, { gitDir: options.gitDir }),
    {
      ...(options.cwd ? { cwd: options.cwd } : {}),
      env: safeGitEnv(options),
      timeout: options.timeoutMs ?? 30_000,
      maxBuffer: options.maxBufferBytes ?? 4 * 1024 * 1024,
      ...(options.signal ? { signal: options.signal } : {}),
      encoding: 'utf8',
      windowsHide: true
    }
  );
  return { stdout: result.stdout, stderr: result.stderr };
}

export function runSafeGitSync(
  args: readonly string[],
  options: Omit<RunSafeGitOptions, 'signal'> = {}
): { stdout: string; stderr: string } {
  const result = spawnSync(
    options.binary ?? 'git',
    safeGitArgs(args, { gitDir: options.gitDir }),
    {
      ...(options.cwd ? { cwd: options.cwd } : {}),
      env: safeGitEnv(options),
      timeout: options.timeoutMs ?? 5_000,
      maxBuffer: options.maxBufferBytes ?? 4 * 1024 * 1024,
      encoding: 'utf8',
      windowsHide: true
    }
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = (result.stderr ?? '').trim();
    throw Object.assign(
      new Error(detail ? `git exited with code ${result.status}: ${detail}` : `git exited with code ${result.status ?? 'signal'}`),
      { status: result.status, signal: result.signal, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
    );
  }
  return { stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}
