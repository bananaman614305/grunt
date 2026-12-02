import { nativeBrowserAuth, nativeBrowserUrl } from './native-browser-auth.js';
import { execFile, spawn, type ChildProcessByStdio } from 'node:child_process';
import { constants } from 'node:fs';
import { access, lstat, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { gruntEnv } from '../brand.js';
import { executable } from './multiplexer.js';
import { checkNousProfile, nousHermesPaths } from './nous.js';
import { privateDirFixCommand, uvAndGitInstallCommand, withRunHint } from './dependency-hints.js';

const hermesRevision = 'd2184961137dce23c92dc587040ce652be6dcb61';
const exec = promisify(execFile);

interface NousSetupOptions {
  directory: string;
  background?: boolean;
  signal?: AbortSignal;
  notify: (line: string) => void;
  // Squire's browser is signed in to the person's account and approves the
  // device login. Without it, Nous waits for the person instead.
  squire?: { signup(service: string, url: string, goal: string): Promise<void> };
  connect?: () => Promise<void>;
  // Test hook for the Hermes login command.
  spawnLogin?: () => ChildProcessByStdio<null, Readable, null>;
}

// setupFailureReason maps this message to 'needs Nous login'.
export const NOUS_LOGIN_NEEDED = 'Nous login needs you';

export function nousApprovalURL(line: string): URL | undefined {
  const match = /^\s*1\. Open:\s*(https:\/\/\S+)\s*$/.exec(line);
  if (!match?.[1]) return;
  return nativeBrowserUrl('nous', match[1]);
}

async function ensureHermes(directory: string, signal: AbortSignal) {
  let paths = nousHermesPaths(directory);
  const checkRuntime = async () => {
    await access(paths.python, constants.X_OK);
    await access(paths.entry, constants.R_OK);
    await exec(paths.python, ['-c', 'import aiohttp; from hermes_cli.proxy.server import create_app'], {
      cwd: paths.root, env: paths.env, signal, timeout: 10_000, maxBuffer: 65536
    });
  };
  try {
    await checkRuntime();
    return paths;
  } catch {
    signal.throwIfAborted();
    if (gruntEnv('HERMES_ROOT')) throw new Error('The configured official Hermes Agent is missing its proxy dependencies. Unset GRUNT_HERMES_ROOT or run: usegrunt add nous');
    paths = nousHermesPaths(directory, { ...process.env, GRUNT_HERMES_ROOT: join(directory, 'nous-client') });
  }
  const [gitResult, uvResult] = await Promise.allSettled([executable('git'), executable('uv')]);
  if (gitResult.status === 'rejected' || uvResult.status === 'rejected') {
    const missing: ('git' | 'uv')[] = [
      ...(gitResult.status === 'rejected' ? ['git' as const] : []),
      ...(uvResult.status === 'rejected' ? ['uv' as const] : [])
    ];
    throw new Error(withRunHint(
      'Install uv and Git, or install the official Hermes Agent, then rerun usegrunt setup.',
      uvAndGitInstallCommand(missing),
      'npx usegrunt setup'
    ));
  }
  const git = gitResult.value;
  const uv = uvResult.value;
  await mkdir(directory, { mode: 0o700, recursive: true });
  const parent = await lstat(directory);
  if (!parent.isDirectory() || parent.uid !== process.getuid?.() || (parent.mode & 0o777) !== 0o700) {
    throw new Error(withRunHint('Nous installation needs a private Grunt configuration directory.', privateDirFixCommand(directory), 'usegrunt add nous'));
  }
  const stage = await mkdtemp(join(directory, '.nous-client-'));
  try {
    const run = (command: string, args: string[], env: NodeJS.ProcessEnv = {}) => exec(command, args, {
      cwd: stage, signal, timeout: 420_000, maxBuffer: 1024 * 1024,
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin', LANG: 'C.UTF-8', GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_SYSTEM: '/dev/null', GIT_TERMINAL_PROMPT: '0', ...env
      }
    });
    await run(git, ['init', '--quiet']);
    await run(git, ['fetch', '--quiet', '--no-tags', '--depth=1', 'https://github.com/NousResearch/hermes-agent.git', hermesRevision]);
    await run(git, ['checkout', '--quiet', '--detach', hermesRevision]);
    // This Hermes extra adds only aiohttp, which the official proxy requires.
    await run(uv, ['sync', '--no-config', '--frozen', '--no-dev', '--no-install-project', '--extra', 'homeassistant', '--python', '3.11'], {
      UV_PROJECT_ENVIRONMENT: join(stage, 'venv'),
      UV_CACHE_DIR: join(directory, 'nous-dependency-cache'),
      UV_PYTHON_INSTALL_DIR: join(directory, 'nous-python')
    });
    await run(join(stage, 'venv', 'bin', 'python'), ['-c', 'import aiohttp; from hermes_cli.proxy.server import create_app']);
    await rename(stage, paths.root);
  } catch {
    signal.throwIfAborted();
    // Another foreground setup may have finished the same installation.
    try { await checkRuntime(); }
    catch { throw new Error('Could not install the pinned official Hermes Agent. Verify git and uv are on PATH, then run: usegrunt add nous'); }
  } finally { await rm(stage, { recursive: true, force: true }); }
  await access(paths.python, constants.X_OK);
  await access(paths.entry, constants.R_OK);
  return paths;
}

export async function setupNous({ directory, background, signal: caller, notify, squire, connect, spawnLogin }: NousSetupOptions) {
  caller?.throwIfAborted();
  const signal = AbortSignal.any([...(caller ? [caller] : []), AbortSignal.timeout(1_080_000)]);
  if (!await checkNousProfile(directory, signal)) {
    if (background || gruntEnv('SETUP_NO_HUMAN') === '1') throw new Error('Nous needs foreground Hermes device approval. Run: usegrunt add nous');
    let login: ChildProcessByStdio<null, Readable, null>;
    if (spawnLogin) login = spawnLogin();
    else {
      const paths = await ensureHermes(directory, signal);
      await mkdir(paths.home, { recursive: true, mode: 0o700 });
      const info = await lstat(paths.home);
      if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o700) {
        throw new Error(withRunHint('Nous needs a private Hermes profile.', privateDirFixCommand(paths.home), 'usegrunt add nous'));
      }
      signal.throwIfAborted();
      login = spawn(paths.python, [paths.entry, 'auth', 'add', 'nous', '--type', 'oauth', '--no-browser', '--scope', 'inference:invoke'], {
        cwd: paths.root, env: paths.env, signal, stdio: ['ignore', 'pipe', 'ignore']
      });
    }
    const lines = createInterface({ input: login.stdout });
    // The login link and code never reach the console. Squire approves them;
    // if it cannot, setup reports that Nous needs the person.
    let approval: Promise<void> | undefined;
    let settle: NodeJS.Timeout | undefined;
    const approve = (link: URL) => (async () => {
      if (!squire) throw new Error(NOUS_LOGIN_NEEDED);
      await connect?.();
      signal.throwIfAborted();
      try { await squire.signup('nous', link.href, nativeBrowserAuth('nous').goal.replace('{url}', () => link.href)); }
      catch { signal.throwIfAborted(); throw new Error(NOUS_LOGIN_NEEDED); }
    })();
    const linked = new Promise<never>((_resolve, reject) => {
      lines.on('line', line => {
        if (approval) return;
        let link: URL | undefined;
        try { link = nousApprovalURL(line); } catch { return; }
        if (!link) return;
        approval = approve(link);
        // Hermes exits once the portal approves the code. Do not wait for the
        // code to expire if it does not.
        approval.then(() => { settle = setTimeout(() => login.kill(), 120_000); }, reject);
      });
    });
    linked.catch(() => {});
    try {
      const exit = await Promise.race([linked, new Promise<number | null>((resolve, reject) => {
        login.once('error', () => reject(new Error('Hermes device approval could not complete')));
        login.once('close', resolve);
      })]);
      if (exit !== 0 || !await checkNousProfile(directory, signal)) {
        throw new Error(approval ? NOUS_LOGIN_NEEDED : 'Nous Free plan could not be verified after device approval');
      }
    } finally {
      lines.close();
      clearTimeout(settle);
      if (login.exitCode === null && login.signalCode === null) login.kill();
    }
  }
  notify('Nous: Free plan connected through the official Hermes client');
}
