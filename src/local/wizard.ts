import { hasOwnerMode } from './private-file.js';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { mkdir, readFile, writeFile, mkdtemp, rm, access, lstat, rename } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { setupFallbacks } from './fallback-setup.js';
import { parallelMap } from './parallel.js';
import { withTerminal } from './terminal.js';
import { BrowserSquire, PROVIDERS, setup } from './setup.js';
import { copyDaemon, daemonFile, legacyDaemonFile } from './daemon-files.js';
import { readEffectiveRegistry, RegistrySync } from './registry.js';
import { bundledRegistry, disabledAdapters, isDeclarativeAdapter, isDeclarativeAppAdapter, isRegistryRetired, isSupportedAdapter, isSupportedRuntimeAdapter, knownAdapters, resolveRegistryMigrations } from '../registry.js';
import type { Registry } from '../registry.js';
import { AUTOMATIC_POOL_FILE, writeAutomaticPool } from './automatic-pool.js';
import { banner } from './banner.js';
import { approveDataSharing, registryDataSharingPolicies } from './data-sharing.js';
import { configurePi, connectHarness, detectHarnesses, HARNESSES, listFreeModels, nextDriver, onPath, probeFreeModel, signupHarness, runHarness, type FreeModel } from './harnesses.js';
import type { Harness } from './harnesses.js';
import type { EmbeddedSignupRuntime, SignupAgent, SignupCeremonyOpenInfo } from './signup-mcp.js';
import { beginSetupSession } from './setup-session.js';
import { configRoot, gruntEnv } from '../brand.js';
import { bootoutService, installedConfigRoot, launchAgent, legacyService, migrateServiceEnvironment, prepareServiceMigration, replaceServiceEntry, serviceEnvironment, systemdEnvironment, systemdQuote, xml } from './service-migration.js';
import { SetupTable } from './setup-table.js';
import { createSetupUI, wrapWords } from './setup-ui.js';
import type { SetupUI } from './setup-ui.js';
import { setupFailureReason, signupOperatorUnavailable } from './setup-failure.js';
import { accountParkedLocally, assertProviderNotRefused, clearProviderRefusal, readProviderRefusal } from './provider-refusal.js';
import { fetchStatus } from './daemon-client.js';
import { postHogKey, queueSetupCompleted } from './telemetry.js';
import { installedRuntimeVersion, runningRuntimeVersion } from './runtime-version.js';
import { registerWindowsService, removeWindowsService, startWindowsService, stopWindowsService, taskScheduler, windowsService, writeWindowsLauncher } from './windows-service.js';
import { SQUIRE_CRASH_RESET_COMMAND, SquireNativeCrashError, saveSquireClientPath } from './squire-client-path.js';
import type { SquireResolutionOptions } from './squire-client-path.js';
import {
  missingBinaryMessage,
  nodeVersionError,
  privateDirFixCommand,
  privateFileFixCommand,
  serviceManagerCheckCommand,
  serviceStatusCommand,
  windowsTaskEnableCommand,
  withRunHint
} from './dependency-hints.js';
import type { DependencyEnv } from './dependency-hints.js';

export const configDir = (env = process.env) => configRoot(env);
export async function command(binary: string, args: string[], interactive = false, signal?: AbortSignal, env?: NodeJS.ProcessEnv) {
  signal?.throwIfAborted();
  const run = () => new Promise<void>((resolve, reject) => {
    signal?.throwIfAborted();
    const child = spawn(binary, args, { stdio: interactive ? 'inherit' : 'ignore', ...(signal ? { signal } : {}), ...(env ? { env } : {}) });
    child.once('error', () => reject(new Error(missingBinaryMessage(binary, `Could not run ${binary}`))));
    child.once('exit', code => {
      if (code === 0) { resolve(); return; }
      const retryHint = binary === 'npm' && args[0] === 'install'
        ? `npm ${args.join(' ')}`
        : serviceStatusCommand();
      reject(new Error(`${binary} failed; inspect its service status before retrying. Run: ${retryHint}`));
    });
  });
  await (interactive ? withTerminal(run) : run());
}
export function formatEmbeddedSignInOpen(
  info: SignupCeremonyOpenInfo,
  options: { backgroundCount?: number; ui?: SetupUI } = {}
): string[] {
  const ui = options.ui ?? createSetupUI();
  const count = options.backgroundCount ?? 0;
  const heading = count > 0
    ? `Sign in with Google for ${count} more free ${count === 1 ? 'provider' : 'providers'}`
    : 'Sign in with Google to add free providers';
  const lines = [
    ui.blank(),
    ui.phaseActive(heading),
    ui.line('Trusty Squire (trustysquire.ai) signs them up'),
    ui.line('in the background.')
  ];
  if (info.browserLocation.kind === 'virtual') {
    lines.push(
      ui.blank(),
      ui.line('Open this link to sign in:'),
      '',
      info.browserLocation.url,
      ''
    );
  } else if (info.browserLocation.kind === 'host_screen') {
    lines.push(
      ui.blank(),
      ui.line('Finish Google sign-in in the opened browser window.')
    );
  }
  return lines;
}
function logEmbeddedSignInOpen(
  info: SignupCeremonyOpenInfo,
  notify: (line: string) => void = console.log,
  options: { backgroundCount?: number; ui?: SetupUI } = {}
) {
  notify(formatEmbeddedSignInOpen(info, options).join('\n'));
}
function squireSignInFailure(error: unknown) {
  const message = error instanceof Error ? error.message : '';
  if (/needs human verification/i.test(message)) return 'Google sign-in needs you to complete it in an interactive setup';
  if (/x11vnc exited/i.test(message)) return 'x11vnc exited before the sign-in browser was ready';
  if (/unshowable|noVNC|display|opened no sign-in/i.test(message)) return 'the sign-in browser could not be shown';
  if (/sign-in ended|sign-in expired/i.test(message)) return 'the sign-in window closed before Google sign-in finished';
  if (/cancelled/i.test(message)) return 'Google sign-in was cancelled';
  if (/timed out|timeout/i.test(message)) return 'Google sign-in timed out';
  if (/\b(?:fetch failed|network|ECONNREFUSED|ENOTFOUND|broker unavailable|broker not running)\b/i.test(message)) return 'the browser service could not be reached';
  const reason = setupFailureReason(error);
  return reason === 'Squire unavailable' || reason === 'setup failed' ? 'Google sign-in could not be started' : reason;
}
export async function connectSquire(options: {
  squire?: BrowserSquire;
  signal?: AbortSignal;
  directory?: string;
  onBrokerStart?: () => void;
  onSignInOpen?: (info: SignupCeremonyOpenInfo) => Promise<void> | void;
  embeddedRuntime?: EmbeddedSignupRuntime;
  squireOptions?: SquireResolutionOptions;
} = {}) {
  options.signal?.throwIfAborted();
  const squire = options.squire ?? new BrowserSquire({
    directory: options.directory ?? installedConfigRoot(),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.onBrokerStart ? { onBrokerStart: options.onBrokerStart } : {}),
    onSignInOpen: options.onSignInOpen ?? logEmbeddedSignInOpen,
    ...(options.embeddedRuntime ? { embeddedRuntime: options.embeddedRuntime } : {}),
    ...(options.squireOptions ? { squireOptions: options.squireOptions } : {})
  });
  try {
    await squire.connect();
    options.signal?.throwIfAborted();
    return squire.connectState;
  } finally {
    if (!options.squire) await squire.close();
  }
}
export async function preflight(run = command, depEnv?: DependencyEnv) {
  const [major = 0, minor = 0] = process.versions.node.split('.').map(Number);
  if (major < 22 || major >= 25 || (major === 22 && minor < 13)) throw new Error(nodeVersionError(process.versions.node, depEnv));
  const platform = depEnv?.platform ?? process.platform;
  if (!['linux', 'darwin', 'win32'].includes(platform)) throw new Error('Run setup on Linux with systemd, macOS with launchd, or Windows with Task Scheduler. Run: npx usegrunt setup');
  try {
    if (platform === 'linux') await run('systemctl', ['--user', 'show-environment']);
    else if (platform === 'darwin') await run('launchctl', ['print', `gui/${process.getuid!()}`]);
    else await run(taskScheduler, ['/query']);
  } catch {
    throw new Error(withRunHint(
      'Sign in to a user session with a working service manager, then run npx usegrunt setup.',
      serviceManagerCheckCommand(depEnv),
      'npx usegrunt setup'
    ));
  }
}
// Without lingering, the systemd user manager and its services stop at logout
// and start again only at the next login, not at boot.
async function enableLinger(signal?: AbortSignal) {
  try { await command('loginctl', ['--no-ask-password', 'enable-linger'], false, signal); }
  catch {
    signal?.throwIfAborted();
    const ui = createSetupUI(process.stdout);
    console.log(ui.info('Service stops at logout (enable-linger off)'));
    console.log(ui.indent('Run: loginctl enable-linger'));
  }
}
const isPublicContextSource = (source: string) => {
  if (source === 'freepi') return true;
  const entry = resolveRegistryMigrations(readEffectiveRegistry(installedConfigRoot())).adapters.find(adapter => adapter.id === source);
  return isDeclarativeAdapter(entry) && entry.declarative.publicContextOnly === true;
};
const supportedSourceId = (id: string, registry: Registry = bundledRegistry) => isSupportedRuntimeAdapter(id, registry);
const supportedAddIds = (registry: Registry) => [
  ...new Set([
    'opencode',
    ...Object.keys(PROVIDERS).filter(id => knownAdapters.has(id)),
    ...registry.adapters.filter(adapter => isDeclarativeAdapter(adapter) || isDeclarativeAppAdapter(adapter)).map(adapter => adapter.id)
  ])
];
export async function installedSources(directory = installedConfigRoot(), registry = readEffectiveRegistry(directory)) {
  try {
    const sources: unknown = JSON.parse(await readFile(join(directory, 'installed-sources.json'), 'utf8'));
    if (!Array.isArray(sources) || sources.some(id => typeof id !== 'string')) throw new Error('Invalid saved grunt sources');
    return [...new Set(sources)].filter(id => supportedSourceId(id, registry)).join(',');
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  return 'opencode,kilo,zro';
}
class ServiceRecoveryError extends Error {}

async function runtimeVersionChanged(port: string, signal?: AbortSignal) {
  const incoming = installedRuntimeVersion();
  const running = await runningRuntimeVersion(Number(port), signal);
  return incoming !== undefined && running !== undefined && incoming !== running;
}

export async function installService(adapters?: string[], options: { signal?: AbortSignal; registry?: Registry } = {}) {
  const windows = process.platform === 'win32';
  const cancellation = windows ? new AbortController() : undefined;
  const cancel = () => cancellation?.abort(new Error('Grunt setup cancelled'));
  const signal = cancellation && options.signal ? AbortSignal.any([cancellation.signal, options.signal]) : cancellation?.signal ?? options.signal;
  const stage = async <T>(operation: () => Promise<T>) => {
    signal?.throwIfAborted();
    const result = await operation();
    signal?.throwIfAborted();
    return result;
  };
  options.signal?.throwIfAborted();
  if (!['linux', 'darwin', 'win32'].includes(process.platform)) throw new Error('grunt background service requires systemd, launchd, or Task Scheduler');
  const directory = resolve(installedConfigRoot()), runtime = join(directory, 'runtime');
  const effectiveRegistry = options.registry ?? readEffectiveRegistry(directory);
  const selected = [...new Set(adapters ?? (await stage(() => installedSources(directory, effectiveRegistry))).split(','))].filter(id => id && !disabledAdapters.has(id));
  if (selected.some(id => !supportedSourceId(id, effectiveRegistry))) throw new Error('Invalid grunt service selection. Run: npx usegrunt setup');
  // npx cache entries can disappear. Keep a backend runtime outside that cache.
  const dist = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? '../../dist/' : '../', import.meta.url));
  const port = gruntEnv('PORT') || '8788';
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) throw new Error('Invalid grunt service port. Set GRUNT_PORT to 1-65535 (or unset it), then run: npx usegrunt setup');
  const entry = join(runtime, daemonFile);
  const env: Record<string, string> = { GRUNT_DAEMON: '1', GRUNT_CONFIG_DIR: directory, GRUNT_PORT: port, GRUNT_SOURCES: selected.join(',') };
  if (process.platform !== 'win32') env.PATH = process.env.PATH || '/usr/local/bin:/usr/bin:/bin';
  else if (process.env.PATH) env.PATH = process.env.PATH;
  const opencodeConfig = join(directory, 'opencode-free.json');
  try { await stage(() => access(opencodeConfig)); env.OPENCODE_CONFIG = opencodeConfig; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }

  await stage(() => mkdir(directory, { recursive: true, mode: 0o700 }));
  await stage(() => saveSquireClientPath(directory));
  const temporary = await mkdtemp(join(directory, '.install-'));
  const next = join(temporary, 'runtime'), previous = join(temporary, 'previous');
  let saved = false, replaced = false, keepBackup = false, effectivePort: string;
  const restoreRuntime = async () => {
    if (!saved && !windows) return;
    if (replaced) { await rename(runtime, next); replaced = false; }
    if (saved) { await rename(previous, runtime); saved = false; }
  };
  const inspectRuntime = async () => {
    try {
      const info = await lstat(runtime);
      if (!info.isDirectory() || !hasOwnerMode(info, 0o700)) throw new Error(withRunHint('Grunt setup requires a private runtime directory.', privateDirFixCommand(runtime), 'npx usegrunt setup'));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return false;
    }
  };
  const swapRuntime = async () => {
    if (await inspectRuntime()) { await rename(runtime, previous); saved = true; }
    await rename(next, runtime);
    replaced = true;
  };
  const copyRuntime = async () => {
    await stage(() => mkdir(next, { mode: 0o700 }));
    await stage(() => copyDaemon(dist, next, signal));
  };
  async function activateWindowsRuntime() {
    // Let a scheduler command settle before checking cancellation. Recovery
    // uses the same bounded commands even after the setup signal is aborted.
    const run = async (binary: string, args: string[]) => (await promisify(execFile)(binary, args, { timeout: 10000 })).stdout;
    await stage(inspectRuntime);
    const existing = await stage(() => windowsService(directory, run));
    if (existing?.state === 1) throw new Error(withRunHint('Enable the installed Grunt task in Task Scheduler, then rerun setup.', windowsTaskEnableCommand(existing.identity), 'npx usegrunt setup'));
    const effective = existing?.environment ?? env;
    const port = effective.GRUNT_PORT;
    if (!port || !/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) throw new Error(`Could not determine the installed Grunt port safely. Inspect with: ${serviceStatusCommand({ platform: 'win32' })}`);
    const sources = effective.GRUNT_SOURCES;
    if (existing?.state === 4 && !await stage(() => runtimeVersionChanged(port, signal))) {
      if (sources) await stage(() => writeAutomaticPool(directory, [...new Set(sources.split(','))], selected, effectiveRegistry));
      return port;
    }
    await copyRuntime();
    await stage(() => writeWindowsLauncher(next, effective));
    const pool = join(directory, AUTOMATIC_POOL_FILE), previousPool = join(temporary, 'previous-pool');
    if (sources) await stage(() => writeAutomaticPool(temporary, [...new Set(sources.split(','))], selected, effectiveRegistry));
    let stopping = false, registering = false, starting = false, savedPool = false, replacedPool = false;
    try {
      if (existing) await stage(async () => { stopping = true; await stopWindowsService(directory, run); });
      await stage(swapRuntime);
      if (sources) await stage(async () => {
        try { await rename(pool, previousPool); savedPool = true; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        await rename(join(temporary, AUTOMATIC_POOL_FILE), pool);
        replacedPool = true;
      });
      if (!existing) await stage(async () => { registering = true; await registerWindowsService(directory, run); });
      await stage(async () => { starting = true; await startWindowsService(directory, run); });
      await stage(() => checkService(Number(port), 90000, signal));
      if ((await stage(() => windowsService(directory, run)))?.state !== 4) throw new Error(`The Grunt Windows task did not stay running. Run: ${serviceStatusCommand({ platform: 'win32' })}`);
      return port;
    } catch (error) {
      try {
        if (starting) await stopWindowsService(directory, run);
        if (registering) await removeWindowsService(directory, run);
        await restoreRuntime();
        if (replacedPool) await rm(pool, { force: true });
        if (savedPool) await rename(previousPool, pool);
        if (stopping && (existing?.state === 4 || existing?.state === 2)) {
          const restored = await windowsService(directory, run);
          if (!restored || restored.state === 1) throw new Error(`The previous Grunt Windows task is unavailable. Run: ${serviceStatusCommand({ platform: 'win32' })}`);
          if (restored.state === 3) await startWindowsService(directory, run);
        }
      } catch (cause) {
        throw new ServiceRecoveryError(`Grunt setup could not restore the previous Windows service. Inspect Task Scheduler and the installation directory before retrying. Run: ${serviceStatusCommand({ platform: 'win32' })}`, { cause });
      }
      throw error;
    }
  }
  if (windows) { process.on('SIGINT', cancel); process.on('SIGTERM', cancel); }
  try {
    if (windows) effectivePort = await activateWindowsRuntime();
    else {
      const installRuntime = async () => { await copyRuntime(); await stage(swapRuntime); };
      effectivePort = await installBackgroundService(entry, env, { ...options, selectedSources: selected, registry: effectiveRegistry, installRuntime, restoreRuntime });
    }
  } catch (error) {
    keepBackup = error instanceof ServiceRecoveryError;
    if (!keepBackup) await restoreRuntime();
    throw error;
  } finally {
    if (windows) { process.off('SIGINT', cancel); process.off('SIGTERM', cancel); }
    if (!keepBackup) await rm(temporary, { recursive: true, force: true });
  }
  await stage(() => writeFile(join(directory, 'installed-sources.json'), JSON.stringify(selected), { mode: 0o600 }));
  const portStage = join(directory, `.installed-port-${randomUUID()}`);
  try {
    await stage(() => writeFile(portStage, JSON.stringify(Number(effectivePort)), { flag: 'wx', mode: 0o600 }));
    await stage(() => rename(portStage, join(directory, 'installed-port.json')));
  } finally { await rm(portStage, { force: true }); }
}
export async function installBackgroundService(entry: string, env: Record<string, string>, options: {
  signal?: AbortSignal; selectedSources?: readonly string[]; registry?: Registry;
  installRuntime?: () => Promise<void>; restoreRuntime?: () => Promise<void>;
} = {}) {
  const name = 'grunt';
  const stage = async <T>(operation: () => Promise<T>) => {
    options.signal?.throwIfAborted();
    const result = await operation();
    options.signal?.throwIfAborted();
    return result;
  };
  const run = (binary: string, args: string[]) => stage(() => command(binary, args, false, options.signal));
  options.signal?.throwIfAborted();
  const linux = process.platform === 'linux';
  const domain = `gui/${process.getuid!()}`;
  const existing: { identity: string; file: string; contents: string }[] = [];
  const read = async (binary: string, args: string[]) =>
    (await stage(() => promisify(execFile)(binary, args, { timeout: 10000, ...(options.signal ? { signal: options.signal } : {}) }))).stdout.trimEnd();
  for (const identity of [name, legacyService]) {
    const file = linux
      ? join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'systemd', 'user', `${identity}.service`)
      : join(homedir(), 'Library', 'LaunchAgents', `ai.${identity}.service.plist`);
    try {
      const info = await stage(() => lstat(file));
      if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o022) || info.size > 262144) throw new Error(withRunHint('The existing Grunt service file is unsafe.', privateFileFixCommand(file), 'npx usegrunt setup'));
      existing.push({ identity, file, contents: await stage(() => readFile(file, 'utf8')) });
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  if (existing.length > 1) throw new Error(`Multiple Grunt service identities are installed; resolve the duplicate before setup. Run: ${linux ? 'ls -la ~/.config/systemd/user/*.service' : 'ls -la ~/Library/LaunchAgents/ai.*.service.plist'}`);
  if (existing[0]) {
    const { identity, file, contents } = existing[0];
    const legacy = identity === legacyService;
    const previousEntry = join(dirname(entry), legacyDaemonFile);
    const replacement = replaceServiceEntry(contents, linux, previousEntry, entry);
    if (replacement === contents && !contents.includes(linux ? systemdQuote(entry) : xml(entry))) throw new Error(`The existing Grunt service uses a different runtime; its configuration was not changed. Inspect with: ${serviceStatusCommand()}`);
    const property = (name: string) => read('systemctl', ['--user', 'show', `${identity}.service`, '-p', name, '--value']);
    const plist = (key: string, format: string) => read('plutil', ['-extract', key, format, '-o', '-', file]);
    const installed: NodeJS.ProcessEnv = linux ? serviceEnvironment(await property('Environment'))
      : legacy ? JSON.parse(await plist('EnvironmentVariables', 'json'))
        : { GRUNT_CONFIG_DIR: await plist('EnvironmentVariables.GRUNT_CONFIG_DIR', 'raw'),
          GRUNT_PORT: await plist('EnvironmentVariables.GRUNT_PORT', 'raw'),
          GRUNT_SOURCES: await plist('EnvironmentVariables.GRUNT_SOURCES', 'raw').catch(() => undefined) };
    const effective = legacy ? migrateServiceEnvironment(installed) : installed;
    if (effective.GRUNT_CONFIG_DIR !== env.GRUNT_CONFIG_DIR) throw new Error(`The existing Grunt service uses a different configuration directory; its configuration was not changed. Inspect with: ${serviceStatusCommand()}`);
    const port = effective.GRUNT_PORT;
    if (!port || !/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) throw new Error(`Could not determine the installed Grunt port safely. Inspect with: ${serviceStatusCommand()}`);
    const serviceSources = effective.GRUNT_SOURCES?.split(',').map(id => id.trim()).filter(Boolean);
    if (options.selectedSources && serviceSources?.length) await stage(() => writeAutomaticPool(env.GRUNT_CONFIG_DIR!, [...new Set(serviceSources)], options.selectedSources, options.registry));
    const loaded = linux ? undefined : await read('launchctl', ['print', `${domain}/ai.${identity}.service`]).catch(() => undefined);
    const wasActive = linux ? await property('ActiveState') === 'active' : /^\s*state = running\s*$/m.test(loaded ?? '');
    const versionChanged = wasActive && await stage(() => runtimeVersionChanged(port, options.signal));
    // Leave a working runtime in place during provider setup. An older daemon
    // may lack version information, so only replace it on a verified change.
    if (wasActive && !versionChanged) return port;
    await options.installRuntime?.();
    const recoveryRun = async (binary: string, args: string[]) =>
      (await promisify(execFile)(binary, args, { timeout: 30000 })).stdout;
    if (legacy) {
      const enabled = linux ? await property('UnitFileState') : undefined;
      const migration = await stage(() => prepareServiceMigration({
        platform: linux ? 'linux' : 'darwin', file, node: process.execPath, entry, previousEntry,
        effective: migrateServiceEnvironment(installed), original: installed,
        ...(enabled !== undefined ? { enabled, enableNew: true } : {}), run: recoveryRun
      }));
      try {
        if (linux) await run('systemctl', ['--user', 'stop', `${identity}.service`]);
        else await stage(() => bootoutService(recoveryRun, domain, `ai.${identity}.service`));
        await stage(() => migration.apply());
        if (linux) await stage(() => enableLinger(options.signal));
        await stage(() => migration.start());
        await checkService(Number(port), 90000, options.signal);
        await migration.finish();
      } catch (error) {
        try {
          await migration.restore();
          await options.restoreRuntime?.();
          if (wasActive) {
            if (linux) await recoveryRun('systemctl', ['--user', 'start', `${identity}.service`]);
            else await recoveryRun('launchctl', ['bootstrap', domain, file]);
          }
        } catch { throw new ServiceRecoveryError(`Grunt setup could not restore the previous service. Inspect the user service manager before retrying. Run: ${serviceStatusCommand()}`); }
        throw error;
      }
    } else {
      const replace = async (value: string) => {
        const temporary = file + '-' + randomUUID();
        try { await writeFile(temporary, value, { mode: 0o600, flag: 'wx' }); await rename(temporary, file); }
        finally { await rm(temporary, { force: true }); }
      };
      let replaced = false, activating = false;
      try {
        if (replacement !== contents) {
          await replace(replacement);
          replaced = true;
          if (linux) await run('systemctl', ['--user', 'daemon-reload']);
        }
        if (linux) {
          await run('systemctl', ['--user', 'enable', 'grunt.service']);
          await stage(() => enableLinger(options.signal));
          activating = true;
          await run('systemctl', ['--user', replaced || versionChanged ? 'restart' : 'start', 'grunt.service']);
        } else {
          activating = true;
          await run('launchctl', ['bootout', `${domain}/ai.grunt.service`]).catch(() => {});
          options.signal?.throwIfAborted();
          await run('launchctl', ['bootstrap', domain, file]);
        }
        await checkService(Number(port), 90000, options.signal);
      } catch (error) {
        try {
          if (replaced) await replace(contents);
          await options.restoreRuntime?.();
          if (linux && replaced) await recoveryRun('systemctl', ['--user', 'daemon-reload']);
          if (activating && wasActive) {
            if (linux) await recoveryRun('systemctl', ['--user', 'restart', 'grunt.service']);
            else {
              await bootoutService(recoveryRun, domain, 'ai.grunt.service');
              await recoveryRun('launchctl', ['bootstrap', domain, file]);
            }
          }
        } catch { throw new ServiceRecoveryError(`Grunt setup could not restore the previous service. Inspect the user service manager before retrying. Run: ${serviceStatusCommand()}`); }
        throw error;
      }
    }
    return port;
  }
  await options.installRuntime?.();
  const declaredSources = env.GRUNT_SOURCES;
  if (options.selectedSources && declaredSources) await stage(() => writeAutomaticPool(env.GRUNT_CONFIG_DIR!, declaredSources.split(','), options.selectedSources, options.registry));
  if (process.platform === 'linux') {
    const units = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'systemd', 'user');
    await stage(() => mkdir(units, { recursive: true }));
    await stage(() => writeFile(join(units, `${name}.service`), `[Unit]\nDescription=grunt model service\nAfter=network-online.target\n\n[Service]\nExecStart=${systemdQuote(process.execPath)} ${systemdQuote(entry)}\n${systemdEnvironment(env)}\nRestart=on-failure\nUMask=0077\n\n[Install]\nWantedBy=default.target\n`, { mode: 0o600 }));
    await run('systemctl', ['--user', 'daemon-reload']);
    await run('systemctl', ['--user', 'enable', `${name}.service`]);
    await stage(() => enableLinger(options.signal));
    await run('systemctl', ['--user', 'restart', `${name}.service`]);
  } else {
    const agents = join(homedir(), 'Library', 'LaunchAgents');
    await stage(() => mkdir(agents, { recursive: true }));
    const plist = join(agents, `ai.${name}.service.plist`), domain = `gui/${process.getuid!()}`;
    await stage(() => writeFile(plist, launchAgent(name, process.execPath, entry, env), { mode: 0o600 }));
    await run('launchctl', ['bootout', `${domain}/ai.${name}.service`]).catch(() => {});
    await run('launchctl', ['bootstrap', domain, plist]);
  }
  return env.GRUNT_PORT!;
}
// /v1/models asks every source whether it is available. Bound the combined probe
// so a hung native CLI cannot leave the installer waiting forever.
const SERVICE_PROBE_TIMEOUT_MS = 35000;
export async function checkService(port = 8788, totalMs = 90000, signal?: AbortSignal) {
  const deadline = Date.now() + totalMs;
  while (Date.now() < deadline) {
    const timeout = Math.max(1, Math.min(SERVICE_PROBE_TIMEOUT_MS, deadline - Date.now()));
    signal?.throwIfAborted();
    const limit = AbortSignal.timeout(timeout);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/v1/models`, { signal: signal ? AbortSignal.any([signal, limit]) : limit });
      if (response.ok) return;
    } catch { signal?.throwIfAborted(); }
    await delay(Math.max(0, Math.min(1000, deadline - Date.now())), undefined, { signal });
  }
  throw new Error(`grunt service did not start; inspect its service status. Run: ${serviceStatusCommand()}`);
}
type Systemctl = (args: string[]) => Promise<string>;
const systemctl: Systemctl = async args => (await promisify(execFile)('systemctl', ['--user', ...args], { timeout: 10000 })).stdout;
// Read the effective source setting and its origin.
export async function serviceSources(run: Systemctl = systemctl): Promise<{ sources: string[]; origin: string; variable: string } | undefined> {
  if (run === systemctl && process.platform !== 'linux') return;
  let environment: string, dropIns: string;
  try { [environment, dropIns] = await Promise.all(['Environment', 'DropInPaths'].map(property => run(['show', 'grunt.service', '-p', property, '--value']))) as [string, string]; }
  catch { return; }
  const effective = serviceEnvironment(environment), variable = 'GRUNT_SOURCES';
  const value = effective[variable];
  if (value === undefined) return;
  let origin = 'grunt.service';
  for (const path of dropIns.trim().split(/\s+/).filter(Boolean)) {
    try { if (new RegExp(`^\\s*Environment=.*${variable}=`,'m').test(await readFile(path, 'utf8'))) origin = path; }
    catch { /* An unreadable drop-in cannot be named. */ }
  }
  return { sources: value.split(',').map(id => id.trim()), origin, variable };
}
async function setupPort() {
  try {
    const saved: unknown = JSON.parse(await readFile(join(installedConfigRoot(), 'installed-port.json'), 'utf8'));
    if (typeof saved === 'number' && Number.isInteger(saved) && saved >= 1 && saved <= 65535) return saved;
  } catch { /* A new installation uses its requested port until service admission. */ }
  return Number(gruntEnv('PORT') || '8788');
}
export async function checkServiceSources(unavailable: string[], notify = console.log, adapters = ['opencode'], read = serviceSources) {
  const unit = await read();
  if (!unit) return;
  for (const id of adapters) {
    if (unit.sources.includes(id)) continue;
    if (!unavailable.includes(id)) unavailable.push(id);
    notify(`${id}: FAIL — ${unit.origin} sets ${unit.variable}=${unit.sources.join(',')}, which lacks ${id}. Setup does not edit it; add ${id} there or remove that setting, then run: systemctl --user daemon-reload && systemctl --user restart grunt.service`);
  }
}
export async function checkFallbackServices(unavailable: string[], port = 8788, notify = console.log, adapters = ['opencode'], wait: { limit: number; interval: number; signal?: AbortSignal; retryPreparing?: boolean } = { limit: 180000, interval: 2000 }) {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-free-check-'));
  try {
    for (const source of adapters) {
      wait.signal?.throwIfAborted();
      if (unavailable.includes(source)) { notify(`${source}: FAIL — setup incomplete`); continue; }
      const deadline = Date.now() + wait.limit;
      let failure: string | undefined, waiting = false;
      for (let attempt = 1; ; attempt++) {
        wait.signal?.throwIfAborted();
        let preparing = false;
        try {
          const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
            method: 'POST', headers: { 'Content-Type': 'application/json', ...(isPublicContextSource(source) ? { 'X-Grunt-Context': 'public' } : {}) },
            body: JSON.stringify({ model: source, cwd: directory, messages: [{ role: 'user', content: `Reply only: grunt is ready (${source}). Do not use tools or change files. Check ${attempt}.` }], stream: false, max_tokens: 256 }),
            signal: AbortSignal.any([AbortSignal.timeout(120000), ...(wait.signal ? [wait.signal] : [])])
          });
          preparing = response.headers.get('x-grunt-preparing')?.split(',').includes(source) ?? false;
          const answered = response.headers.get('x-grunt-source');
          const result = await response.json().catch(() => ({})) as { error?: { code?: string }; choices?: { message?: { content?: string } }[] };
          if (!response.ok) failure = result.error?.code === 'quota' || result.error?.code === 'globally_exhausted' || response.status === 429 || response.status === 402 ? 'quota exhausted' : `grunt returned HTTP ${response.status}`;
          else if (answered !== source) failure = `${answered ?? 'an unnamed source'} answered instead of ${source}`;
          else if (!result.choices?.[0]?.message?.content?.trim()) failure = 'no text returned';
          else failure = undefined;
        } catch { failure = 'grunt did not answer'; }
        // Retry only while grunt still runs this adapter's background setup. Each attempt
        // is a new prompt, so the router does not keep a fallback source from an earlier try.
        if (!failure || wait.retryPreparing === false || !preparing || Date.now() + wait.interval > deadline) break;
        if (!waiting) { waiting = true; notify(`${source}: grunt is still preparing this adapter; waiting`); }
        await delay(wait.interval, undefined, wait.signal ? { signal: wait.signal } : {});
      }
      if (failure) { unavailable.push(source); notify(`${source}: FAIL — ${failure}`); }
      else notify(`${source}: PASS — ${source} answered through the grunt service`);
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
}
export { configurePi };
export type RegistryOrigin = 'remote' | 'cache' | 'bundled';
// Same URL and validation as the daemon's RegistrySync; says where the list came from.
export async function loadRegistry(options: { url?: string; fetcher?: typeof fetch } = {}) {
  let offline = false, cached = false;
  const registry = new RegistrySync({ directory: installedConfigRoot(), ...options, notify: () => { offline = true; } });
  try {
    await registry.load();
    cached = registry.current.published !== bundledRegistry.published || JSON.stringify(registry.current) !== JSON.stringify(bundledRegistry);
    await registry.sync();
    return { registry: registry.current, origin: (offline ? cached ? 'cache' : 'bundled' : 'remote') as RegistryOrigin };
  } finally { await registry.close(); }
}
export type HarnessSetupStatus = 'ready' | 'installed' | 'failed';
export async function chooseSetupHarness(
  table = new SetupTable(process.stdout, { live: false, rail: true }),
  options: { onStatus?: (status: HarnessSetupStatus, detail?: string) => void } = {}
): Promise<Harness | undefined> {
  const pi = HARNESSES.find(tool => tool.id === 'pi');
  if (!pi) return undefined;
  if (await onPath(pi.binary)) {
    options.onStatus?.('ready');
    return pi;
  }
  try {
    await table.wait('Installing Pi signup helper', () => command('npm', ['install', '--global', '@earendil-works/pi-coding-agent']), true);
    options.onStatus?.('installed');
    return pi;
  } catch (error) {
    options.onStatus?.('failed', setupFailureReason(error));
    return undefined;
  }
}
// A text reply can pass on a source that cannot drive an MCP tool. Require
// an actual, correctly formed tool call from the exact newly admitted source.
// Fixed probe outcomes. Model text and upstream bodies are never copied.
export class OperatorProbeFailure extends Error {}
// Resolves true when the source answers the tool-call probe itself; throws
// with the reason otherwise, so setup can say why a source cannot drive.
export async function probeSetupOperator(port: number, source: string, signal: AbortSignal) {
  const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(isPublicContextSource(source) ? { 'X-Grunt-Context': 'public' } : {}) },
    signal: AbortSignal.any([signal, AbortSignal.timeout(45000)]),
    body: JSON.stringify({ model: source, max_tokens: 256, messages: [
      { role: 'user', content: `Call the setup_ready tool once with no arguments. Check ${randomUUID()}.` }
    ], tools: [{ type: 'function', function: { name: 'setup_ready', parameters: { type: 'object', properties: {}, additionalProperties: false } } }] })
  });
  if (response.status === 429 || response.status === 402) throw new OperatorProbeFailure('quota exhausted');
  if (!response.ok) throw new OperatorProbeFailure(`tool-call probe returned HTTP ${response.status}`);
  const answered = response.headers.get('x-grunt-source');
  if (answered !== source) throw new OperatorProbeFailure(`tool-call probe was answered by ${answered && /^[a-z0-9-]{1,40}$/.test(answered) ? answered : 'another source'}`);
  const result = await response.json() as { choices?: { message?: { tool_calls?: { function?: { name?: string; arguments?: string } }[] } }[] };
  const calls = result.choices?.[0]?.message?.tool_calls;
  if (calls?.length === 1 && calls[0]?.function?.name === 'setup_ready' && /^\{\s*\}$/.test(calls[0].function.arguments ?? '')) return true;
  throw new OperatorProbeFailure(calls?.length ? 'model made the wrong tool call' : 'model answered without a tool call');
}
// One real completion through model grunt: the router picks the route, as it
// will for the person's own requests. Fixed outcomes; model text is never copied.
export async function smokeTest(port: number, signal: AbortSignal) {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-smoke-'));
  try {
    const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
      body: JSON.stringify({ model: 'grunt', cwd: directory, stream: false, max_tokens: 256,
        messages: [{ role: 'user', content: `Reply only: grunt is ready. Do not use tools or change files. Check ${randomUUID()}.` }] })
    });
    if (response.status === 429 || response.status === 402) throw new Error('quota exhausted');
    if (!response.ok) throw new Error(`grunt returned HTTP ${response.status}`);
    const result = await response.json().catch(() => ({})) as { choices?: { message?: { content?: string } }[] };
    if (!result.choices?.[0]?.message?.content?.trim()) throw new Error('grunt printed no answer');
  } finally { await rm(directory, { recursive: true, force: true }); }
}
// Setup explicitly hands off the remaining signups after releasing its session.
export async function resumeBackground(port: number) {
  await fetchStatus({ port, setupComplete: true }).catch(() => {});
}
type HarnessOptions = { harnesses?: Harness[]; choose?: (found: Harness[]) => Promise<Harness[]>; run?: typeof runHarness; table?: SetupTable };
type HarnessPlan = (() => Promise<Harness[]>) & { discoverLater?: true };
export async function prepareHarnesses(port: number, options: HarnessOptions = {}): Promise<HarnessPlan> {
  const found = await detectHarnesses(options.harnesses);
  if (!found.length) return Object.assign(async () => [] as Harness[], { discoverLater: true as const });
  const table = options.table ?? new SetupTable();
  for (const harness of found) table.set('tool', harness.name, 'connecting');
  return async () => {
    const connected: Harness[] = [];
    for (const harness of found) {
      try {
        await connectHarness(harness, port, options.run);
        table.set('tool', harness.name, '✓ connected');
        connected.push(harness);
      } catch (error) {
        table.set('tool', harness.name, `✗ connection failed (${setupFailureReason(error)})`);
      }
    }
    return connected;
  };
}
export async function connectHarnesses(port: number, options: HarnessOptions = {}) {
  return (await prepareHarnesses(port, options))();
}
const wizardActions = { smokeTest, resumeBackground, probeOperator: probeSetupOperator, chooseHarness: chooseSetupHarness, connectHarness, signupHarness, listFreeModels, installedSources,
  createSquire: (onSignInOpen: (info: SignupCeremonyOpenInfo) => void, onBrokerStart: () => void) =>
    new BrowserSquire({ directory: installedConfigRoot(), onSignInOpen, onBrokerStart }),
  banner, preflight, connectSquire, setup, setupFallbacks, installService, configurePi, checkService, checkFallbackServices, loadRegistry, checkServiceSources, connectHarnesses, prepareHarnesses, approveDataSharing };
type Optional = 'probeOperator' | 'chooseHarness' | 'connectHarness' | 'signupHarness' | 'listFreeModels' | 'installedSources' | 'createSquire' | 'banner' | 'loadRegistry' | 'checkServiceSources' | 'connectHarnesses' | 'prepareHarnesses' | 'configurePi' | 'approveDataSharing';
// Shown whenever the build reports usage; docs/router.md#4-usage-telemetry lists every field.
export const TELEMETRY_NOTICE = 'Telemetry & data sharing on (no prompts/keys)';
export const HARNESS_GUIDE_URL = 'https://grunt.run/harnesses';
export async function wizard(add?: string, actions: Omit<typeof wizardActions, Optional> & Partial<Pick<typeof wizardActions, Optional>> = wizardActions, options: { force?: boolean } = {}) {
  if (add === '') throw new Error('Specify a provider name. Run: usegrunt add <provider>');
  if (add && disabledAdapters.has(add)) throw new Error(`${add} routing is disabled. Run: usegrunt status`);
  const ui = createSetupUI(process.stdout);
  // The table appears once, when multiple providers run, and stays in place until setup ends.
  const table = new SetupTable(process.stdout, { live: false, rail: true });
  let loadedRegistry: Registry | undefined;
  const bundledAddIds = supportedAddIds(bundledRegistry);
  if (add && !bundledAddIds.includes(add)) {
    if (!/^[a-z][a-z0-9-]{0,63}$/.test(add)) throw new Error(`Choose a supported provider: ${bundledAddIds.join(', ')}. Run: usegrunt add <provider>`);
    loadedRegistry = actions.loadRegistry
      ? (await table.wait('Loading provider registry', () => actions.loadRegistry!(), { tty: true, log: false })).registry
      : readEffectiveRegistry(installedConfigRoot());
    const effectiveAddIds = supportedAddIds(loadedRegistry);
    if (!effectiveAddIds.includes(add)) throw new Error(`Choose a supported provider: ${effectiveAddIds.join(', ')}. Run: usegrunt add <provider>`);
  }
  let squireStage: string | undefined;
  let pendingBackgroundCount = 0;
  const onBrokerStart = () => {
    squireStage = 'Starting Trusty Squire browser service';
    if (!process.stdout.isTTY) table.notice(ui.info(squireStage));
  };
  const onSignInOpen = (info: SignupCeremonyOpenInfo) => {
    squireStage = 'Waiting for Google sign-in';
    logEmbeddedSignInOpen(info, line => table.notice(line), { backgroundCount: pendingBackgroundCount, ui });
  };
  const squire = actions.createSquire?.(onSignInOpen, onBrokerStart);
  let session: Awaited<ReturnType<typeof beginSetupSession>> | undefined;
  let connection: Promise<unknown> | undefined;
  let closing: Promise<void> | undefined;
  const closeSquire = () => closing ??= (async () => { await squire?.close(); })();
  const abortSetup = () => { void closeSquire().catch(() => {}); };
  const connectState = () => connection ??= actions.connectSquire({
    ...(squire ? { squire } : { onSignInOpen, onBrokerStart }), ...(session ? { signal: session.signal } : {})
  }).finally(() => { squireStage = undefined; });
  const squireWait = (name: string) => () => squireStage ?? name;
  const connect = async (stepSummary = 'Connecting Trusty Squire') => {
    if (connection) await connection;
    else await table.wait(squireWait(stepSummary), connectState, { tty: true, log: false });
  };
  // The setup table prints only the classified outcome for each provider.
  const notify = (_line: string) => {};
  try {
    await actions.banner?.();
    console.log(ui.header(add ? `grunt add ${add}` : 'grunt setup'));
    console.log(ui.blank());
    console.log(ui.phase(add ? `Adding ${add}` : 'Local setup'));
    await table.wait('Checking environment', () => actions.preflight(), { tty: true, log: false });
    const revised = !add && Boolean(actions.chooseHarness);
    if (revised) squire?.useBatchSignup();
    let harnessStatus: HarnessSetupStatus | undefined;
    const harness = revised
      ? await (actions.chooseHarness === chooseSetupHarness
        ? chooseSetupHarness(table, { onStatus: status => { harnessStatus = status; } })
        : actions.chooseHarness!(table))
      : undefined;
    // Keys pressed from here on are ignored rather than echoed into the output.
    table.captureKeys();
    if (revised) {
      if (harnessStatus === 'installed') console.log(ui.success('Installed Pi signup helper'));
      else if (harness) console.log(ui.success(`Signup helper ready (${harness.name})`));
      else if (harnessStatus === 'failed') console.log(ui.warn('Pi install failed; continuing without Pi'));
      else console.log(ui.info('Signup helper skipped (using browser)'));
    }
    const registry = loadedRegistry ?? (actions.loadRegistry
      ? (await table.wait('Loading provider registry', () => actions.loadRegistry!(), { tty: true, log: false })).registry
      : readEffectiveRegistry(installedConfigRoot()));
    if (add) {
      if (isRegistryRetired(registry, add)) throw new Error(`${add}: free offer is retired. Run: usegrunt status`);
      const directory = installedConfigRoot();
      if (!options.force && !accountParkedLocally(directory, add)) await assertProviderNotRefused(directory, add);
    }
    const previous = ((await actions.installedSources?.(installedConfigRoot(), registry))?.split(',') ?? [])
      .filter(id => id && !disabledAdapters.has(id) && !isRegistryRetired(registry, id));
    squire?.useRegistry?.(() => registry);
    const defaults = registry.adapters.filter(adapter =>
      isSupportedAdapter(adapter) && !isRegistryRetired(registry, adapter.id)
    ).map(adapter => adapter.id);
    const requested = add ? [add] : (await Promise.all(defaults.map(async id => {
      if (!await readProviderRefusal(installedConfigRoot(), id)) return id;
      table.set('source', id, 'off (account refused)');
    }))).filter(id => id !== undefined);
    const sources = add ? [...new Set([...(previous.length ? previous : defaults), add])] : requested;
    const extraPolicies = registryDataSharingPolicies(registry);
    const consent = await table.wait('Checking data sharing settings', () => (actions.approveDataSharing ?? approveDataSharing)({
      directory: installedConfigRoot(), providers: [...new Set([...sources, 'opencode'])],
      ...(extraPolicies.length ? { extraPolicies } : {}), notice: () => {}
    }), { tty: true, log: false });
    const emitDisclosure = () => {
      const telemetryOn = Boolean(postHogKey());
      if (!consent.skipped.length) {
        console.log(ui.info(telemetryOn ? TELEMETRY_NOTICE : 'Data sharing on (no prompts/keys)'));
        return;
      }
      if (telemetryOn) console.log(ui.info('Telemetry on (no prompts/keys)'));
      const skippedLines = wrapWords(`Data sharing off: ${consent.skipped.join(', ')}`, 49);
      console.log(ui.info(skippedLines[0]!));
      for (const extra of skippedLines.slice(1)) console.log(ui.indent(ui.chalk.dim(extra)));
    };
    const skipped = new Set(consent.skipped);
    const ids = requested.filter(id => !skipped.has(id));
    for (const id of requested) if (skipped.has(id)) table.set('source', id, 'off (data sharing disabled)');
    if (!ids.length) {
      emitDisclosure();
      return;
    }
    if (add) {
      table.set('source', add, 'connecting');
      if (!['opencode', 'nous', 'reflection-beam', 'antseed-vikey'].includes(add)) {
        await connect(`Connecting Trusty Squire for ${add}`);
        console.log(ui.success('Signed in with Trusty Squire'));
      }
      table.start();
      try {
        const directory = installedConfigRoot();
        await table.wait(`Setting up ${add}`, async () => {
          await clearProviderRefusal(directory, add, true);
          if (add === 'opencode') {
            if (options.force) await clearProviderRefusal(directory, add);
            const result = await actions.setupFallbacks({ directory, run: command, adapters: [add], notify, connect,
              registry: () => registry, ...(squire ? { squire } : {}) });
            if (result.unavailable.includes(add)) throw new Error('OpenCode free model check failed. Run: usegrunt add opencode');
          } else {
            await actions.setup(notify, [add], { ...(squire ? { squire } : {}), directory, registry: () => registry,
              ...(add === 'beatapi' ? { upgradeBeatAPI: true } : {}), ...(options.force ? { force: true } : {}) });
          }
        }, { tty: true, log: false });
        const nextSources = sources.filter(id => !skipped.has(id));
        const port = await table.wait('Updating local service', async () => {
          if (nextSources.some(id => !supportedSourceId(id, bundledRegistry))) await actions.installService(nextSources, { registry });
          else await actions.installService(nextSources);
          const port = await setupPort();
          await actions.resumeBackground?.(port);
          await actions.checkService(port);
          return port;
        }, { tty: true, log: false });
        const unavailable: string[] = [];
        await table.wait(`Verifying ${add}`, () => actions.checkFallbackServices(unavailable, port, notify, [add]), { tty: true, log: false });
        if (add === 'opencode' && unavailable.includes(add)) throw new Error('OpenCode did not answer through the local service. Run: usegrunt add opencode');
        table.set('source', add, unavailable.includes(add) ? 'skipped (key test failed)' : '✓ ready');
      } catch (error) { table.set('source', add, `skipped (${squire?.signupFailure(add) ?? setupFailureReason(error)})`); throw error; }
      table.finish();
      emitDisclosure();
      console.log(ui.blank());
      console.log(ui.end('Ready'));
      return;
    }
    const pool = [...new Set(ids)];
    const skipAnonymous = gruntEnv('SETUP_NO_ANONYMOUS') === '1';
    session = await table.wait('Preparing local setup session', () =>
      beginSetupSession(installedConfigRoot(), revised ? pool : ids, { anonymousKilo: revised && !skipAnonymous }));
    session.signal.addEventListener('abort', abortSetup, { once: true });
    session.signal.throwIfAborted();
    await table.wait('Starting local service', () => actions.installService(pool, { signal: session!.signal, registry }), { tty: true, log: false });
    const port = await setupPort();
    const plan = !revised && actions.prepareHarnesses
      ? await table.wait('Detecting coding tools', () => actions.prepareHarnesses!(port, { table }), { tty: true, log: false }) : undefined;
    const applyHarnesses = () => table.wait<Harness[] | void>('Configuring coding tools', plan ?? (async () => {
      if (actions.connectHarnesses) await actions.connectHarnesses(port, { table });
      else await actions.configurePi?.(port);
    }));
    await table.wait(`Starting local service (port ${port})`, () => actions.checkService(port), { tty: true, log: false });
    console.log(ui.success(`Local service running (port ${port})`));
    const unavailable: string[] = [];
    let activeChecks = 0;
    const queuedChecks: (() => void)[] = [];
    const check = async (task: () => Promise<void>) => {
      if (activeChecks < 3) activeChecks++;
      else await new Promise<void>(resolve => queuedChecks.push(resolve));
      try { await task(); }
      finally { const next = queuedChecks.shift(); if (next) next(); else activeChecks--; }
    };
    const settled = new Map<string, Promise<void>>();
    let firstReady: Promise<Harness[] | void> | undefined;
    // Harnesses setup configured and checked: each gets its launch line in the Ready footer.
    const configured = new Map<string, Harness>();
    let readyCount = 0;
    let firstReadyId: string | undefined;
    let tableStarted = false;
    let harnessReady = false;
    // Foreground setup ends at the first ready route that also answers a real
    // request through model grunt. The daemon's route pass opens the rest.
    let smoked = false, passes = 0, smokedAt = 0;
    const smoke = async () => {
      if (smoked || !readyCount || passes <= smokedAt) return smoked;
      smokedAt = passes;
      try {
        await table.wait('Testing live reply from Grunt', () => actions.smokeTest(port, session!.signal), { tty: true, log: false });
        smoked = true;
      } catch (error) {
        session!.signal.throwIfAborted();
        table.step(ui.info(`Smoke test failed (${setupFailureReason(error)}); retrying`));
      }
      return smoked;
    };
    const onSettled = (id: string, available: boolean, reason?: string, checkLabel?: string): Promise<void> => {
      if (!ids.includes(id)) return Promise.reject(new Error('Unexpected provider setup result'));
      const existing = settled.get(id);
      if (existing) return existing;
      const task = (async () => {
        let passed = false;
        if (available) {
          try {
            await table.wait(checkLabel ?? `Verifying ${id}`, () => check(async () => {
              session!.signal.throwIfAborted();
              await session!.verify(id);
              await actions.checkServiceSources?.(unavailable, notify, [id]);
              if (!unavailable.includes(id)) await actions.checkFallbackServices(unavailable, port, line => { if (line.endsWith('FAIL — quota exhausted')) reason = 'quota exhausted'; }, [id], { limit: 180000, interval: 2000, signal: session!.signal, retryPreparing: false });
              session!.signal.throwIfAborted();
              passed = !unavailable.includes(id);
            }), checkLabel ? { tty: true, log: false } : false);
          } catch { passed = false; }
        }
        if (passed) {
          await session!.release(id);
          readyCount++;
          passes++;
          if (!firstReadyId) firstReadyId = id;
          table.set('source', id, '✓ ready');
          if (!revised) {
            firstReady ??= applyHarnesses();
            await firstReady;
          }
        } else {
          if (!unavailable.includes(id)) unavailable.push(id);
          await session!.hold(id);
          const why = reason ?? (available ? 'key test failed' : 'setup failed');
          table.set('source', id, `skipped (${why})`);
        }
      })();
      settled.set(id, task);
      return task;
    };
    squire?.onBrowserQueue?.((id, state) => {
      if (ids.includes(id) && !settled.has(id)) table.set('source', id, state === 'waiting' ? 'waiting' : 'connecting');
    });
    const provision = async (adapters: string[], kiloAccount = false) => {
      const outcome = await actions.setupFallbacks({ directory: installedConfigRoot(), run: command, adapters, notify, onSettled, connect,
        registry: () => registry,
        onStarted: (id: string) => { if (!settled.has(id)) table.set('source', id, 'connecting'); },
        signal: session!.signal, ...(squire ? { squire } : {}), ...(kiloAccount ? { kiloAccount } : {}) });
      await parallelMap(adapters, id => onSettled(id, !outcome.unavailable.includes(id)));
    };
    if (!revised) {
      tableStarted = true;
      table.start();
      await table.wait('Setting up free AI providers', () => provision(ids), { tty: true, log: false });
    }
    else {
      // Anonymous OpenCode first: it needs no signup, so its row shows what the
      // free-model check already knows. In this loop Kilo is an account signup.
      const ordered = ['opencode', 'kilo', 'pollinations', 'beatapi', 'zro', 'tokenharbor', 'runcrate', ...ids];
      const remaining = [...new Set(ordered)].filter(id => ids.includes(id));
      let driving = false;
      // Anonymous OpenCode drives only until an account route can: it bypasses
      // grunt routing, so it would never move to a better route by itself.
      let anonymousDriver = false;
      let operator: string | undefined;
      let operatorFailure: string | undefined;
      const deferred: string[] = [];
      const configure = () => table.wait(`Configuring ${harness!.name}`, () =>
        (actions.connectHarness ?? connectHarness)(harness!, port,
          (binary, args, env) => runHarness(binary, args, env, 45000, { signal: session!.signal })), { tty: true, log: false });
      // OpenCode runs its own tools, so the router cannot reach it from another
      // harness. It and Pi's own providers drive through their own CLIs on free
      // models, whichever harness was chosen. The first that answers drives; the
      // rest follow it in order when it cannot run (docs/router.md).
      let freeAgent: SignupAgent | undefined;
      let freeLabel = '';
      const exhaustedFreeModels = new Set<string>();
      const freeModelId = ({ harness, model }: FreeModel) => `${harness}:${model}`;
      const freeDriver = async () => {
        if (!harness || skipAnonymous) return false;
        if (freeAgent) return true;
        const openCode = !isRegistryRetired(registry, 'opencode') && !await readProviderRefusal(installedConfigRoot(), 'opencode')
          && consent.approved.includes('opencode') && await onPath('opencode');
        const reach = { openCode, pi: await onPath('pi') };
        if (!reach.openCode && !reach.pi) return false;
        const listed = await table.wait('Finding free signup models', () => (actions.listFreeModels ?? listFreeModels)(reach, undefined, session!.signal));
        const models = listed.filter(model => !exhaustedFreeModels.has(freeModelId(model)));
        for (const [index, model] of models.entries()) {
          try { await table.wait(`Testing free model ${model.model}`, () => probeFreeModel(model, session!.signal)); }
          catch (error) {
            session!.signal.throwIfAborted();
            if (setupFailureReason(error) === 'quota exhausted') exhaustedFreeModels.add(freeModelId(model));
            continue;
          }
          const [first, ...rest] = models.slice(index).map((candidate): SignupAgent => {
            const id = freeModelId(candidate);
            const tool = HARNESSES.find(item => item.id === candidate.harness)!;
            const drive = (actions.signupHarness ?? signupHarness)(tool, port, undefined, candidate.model);
            return async input => {
              if (exhaustedFreeModels.has(id)) throw new Error('Free signup model quota exhausted');
              try { await drive(input); }
              catch (error) {
                input.signal.throwIfAborted();
                if (setupFailureReason(error) === 'quota exhausted') exhaustedFreeModels.add(id);
                throw error;
              }
            };
          });
          freeAgent = nextDriver(first!, ...rest);
          freeLabel = model.model;
          return true;
        }
        return false;
      };
      const useOperator = (free = false) => {
        const agent = free ? freeAgent! : (actions.signupHarness ?? signupHarness)(harness!, port);
        squire?.useSignupAgent(async input => {
          try { await agent(input); }
          catch (error) {
            const reason = setupFailureReason(error);
            if (signupOperatorUnavailable(reason)) {
              operatorFailure = reason;
              if (free) freeAgent = undefined;
            }
            throw error;
          }
        });
      };
      const useFree = () => {
        useOperator(true);
        driving = Boolean(squire);
        anonymousDriver = driving;
        table.step(ui.success(`Signup model: ${freeLabel} (free)`));
      };
      const activate = async (source: string, bootstrap: boolean) => {
        if (!harness || !squire || unavailable.includes(source)) return false;
        try {
          if (!await table.wait(`Checking ${source} for signup driving`, () =>
            (actions.probeOperator ?? probeSetupOperator)(port, source, session!.signal), { tty: true, log: false })) throw new OperatorProbeFailure('tool-call probe failed');
        } catch (error) {
          session!.signal.throwIfAborted();
          const detail = error instanceof OperatorProbeFailure ? error.message : setupFailureReason(error);
          for (const [index, line] of wrapWords(`Operator ${source} skipped (${detail})`, 49).entries()) {
            console.log(index === 0 ? ui.info(line) : ui.indent(ui.chalk.dim(line)));
          }
          return false;
        }
        try {
          await configure();
          harnessReady = true;
          useOperator();
        } catch (error) {
          session!.signal.throwIfAborted();
          const detail = `${harness.id} setup failed: ${setupFailureReason(error)}`;
          for (const [index, line] of wrapWords(`Operator ${source} skipped (${detail})`, 49).entries()) {
            console.log(index === 0 ? ui.info(line) : ui.indent(ui.chalk.dim(line)));
          }
          return false;
        }
        table.step(ui.success(bootstrap ? `Operator: ${source} via ${harness.id}` : 'Signup model: grunt (kilo anonymous)'));
        operator = source;
        anonymousDriver = false;
        table.set('source', source, '✓ ready · operator');
        return true;
      };
      if (ids.includes('kilo') && !skipAnonymous) {
        table.set('source', 'kilo', 'connecting');
        await onSettled('kilo', true, undefined, 'Checking free provider (kilo)');
        const anonymousKilo = () => { remaining.splice(remaining.indexOf('kilo'), 1); };
        if (!unavailable.includes('kilo') && await smoke()) anonymousKilo();
        else if (!unavailable.includes('kilo') && ((driving = await activate('kilo', false)) || !harness)) anonymousKilo();
        else {
          settled.delete('kilo');
          table.set('source', 'kilo', 'waiting');
          const failed = unavailable.indexOf('kilo');
          if (failed !== -1) unavailable.splice(failed, 1);
          else readyCount--;
          if (firstReadyId === 'kilo') firstReadyId = undefined;
          await session.hold('kilo');
          await session.useKiloAccount();
        }
      }
      if (!smoked) {
        if (!driving && await freeDriver()) useFree();
        if (!driving && harness) {
          console.log(ui.info(skipAnonymous
            ? 'Anonymous Kilo off; using Trusty Squire'
            : 'No anonymous driver; using Trusty Squire'));
        }
        tableStarted = true;
        table.start();
        const checkOperator = async () => {
          if (!operatorFailure) return;
          driving = false;
          squire?.useSignupAgent(undefined);
          if (operator && !unavailable.includes(operator)) table.set('source', operator, '✓ ready');
          operator = undefined;
          const failure = operatorFailure;
          operatorFailure = undefined;
          if (await freeDriver()) { table.step(ui.info(`Operator ${failure}; using ${freeLabel}`)); useFree(); }
          else table.step(ui.info(`Operator ${failure}; using Trusty Squire`));
        };
        for (const id of remaining) {
          if (smoked) break;
          await checkOperator();
          const label = !driving && harness && id !== 'opencode' ? `Signing up ${id} via Trusty Squire` : `Signing up ${id}`;
          table.set('source', id, 'connecting');
          await table.wait(label, () => provision([id], id === 'kilo'), { tty: true, log: false });
          if (!driving && id === 'opencode' && !unavailable.includes(id) && await freeDriver()) useFree();
          if (await smoke()) break;
          if ((!driving || anonymousDriver) && id !== 'opencode') driving = await activate(id, true) || driving;
          // The operator stopped mid-signup: retry this one with the next driver.
          if (harness && operatorFailure) {
            deferred.push(id);
            table.set('source', id, 'waiting (retry)');
          }
        }
        for (const id of deferred) {
          if (smoked) break;
          await checkOperator();
          settled.delete(id);
          const failed = unavailable.indexOf(id);
          if (failed !== -1) unavailable.splice(failed, 1);
          table.set('source', id, 'connecting');
          await table.wait(`Retrying ${id} signup`, () => provision([id], id === 'kilo'), { tty: true, log: false });
          if (!driving && id === 'opencode' && !unavailable.includes(id) && await freeDriver()) useFree();
          if (await smoke()) break;
          if ((!driving || anonymousDriver) && id !== 'opencode') driving = await activate(id, true) || driving;
        }
      }
    }
    await Promise.all(settled.values());
    session.signal.throwIfAborted();
    if (!readyCount) throw new Error('No adapters passed verification. Run usegrunt setup to resume.');
    if (revised && !smoked) throw new Error('Grunt did not answer a request through model grunt. Run usegrunt status, then usegrunt setup to resume.');
    const version = installedRuntimeVersion();
    // Queued for the daemon to send, so setup never waits on the network.
    await queueSetupCompleted({ directory: installedConfigRoot(), sourcesConfigured: readyCount, ...(version ? { version } : {}) });
    if (plan?.discoverLater && actions.connectHarnesses) {
      firstReady = table.wait('Configuring coding tools', () => actions.connectHarnesses!(port, { table }));
    }
    for (const connected of (await firstReady) ?? []) configured.set(connected.id, connected);
    if (harnessReady && harness) configured.set(harness.id, harness);
    // Sources setup did not reach, or left for a retry, continue in the daemon's route pass.
    const background = [...new Set([...ids.filter(id => !settled.has(id)), ...table.rowsWith('waiting (retry)')])];
    pendingBackgroundCount = background.length;
    table.setBackground(background);
    // Keep the single checkmark line for a clean 1-row Kilo happy path, and show
    // the compact rail provider list whenever another provider was refused/skipped.
    if (revised && !tableStarted && table.rowCount() > 1) {
      tableStarted = true;
      table.start();
    }
    // Finish the table and restore terminal mode before configuring harnesses or connecting Squire.
    table.finish();
    if (revised && !tableStarted && firstReadyId) {
      console.log(ui.success(`First free provider ready (${firstReadyId})`));
    }
    emitDisclosure();
    // Setup ended before a route drove signups: point the chosen coding tool at grunt now.
    if (revised && smoked && harness && !harnessReady) {
      try {
        await table.wait(`Configuring ${harness.name}`, () => (actions.connectHarness ?? connectHarness)(harness, port,
          (binary, args, env) => runHarness(binary, args, env, 45000, { signal: session!.signal })), { tty: true, log: false });
        harnessReady = true;
        configured.set(harness.id, harness);
      } catch (error) {
        session.signal.throwIfAborted();
        console.log(ui.warn(`${harness.name} config failed: ${setupFailureReason(error)}`));
      }
    }
    let squireNativeCrashed = false;
    let squireConnected = false;
    if (revised && (connection || background.length)) {
      try {
        await table.wait(squireWait('Connecting Trusty Squire'), connectState, { tty: true, log: false });
        squireConnected = true;
      } catch (error) {
        session.signal.throwIfAborted();
        if (error instanceof SquireNativeCrashError) {
          squireNativeCrashed = true;
          const detail = error.signal
            ? `${error.signal} / Node ABI mismatch`
            : error.abiMismatch
              ? 'Node ABI mismatch'
              : 'native crash / Node ABI mismatch';
          console.log(ui.warn('Trusty Squire native addon crashed'));
          console.log(ui.indent(`(${detail})`));
          console.log(ui.indent('Reset cache and reconnect:'));
          for (const step of SQUIRE_CRASH_RESET_COMMAND.split(' && ')) {
            console.log(ui.indent(step));
          }
        } else {
          console.log(ui.error('Trusty Squire sign-in failed'));
          for (const line of wrapWords(squireSignInFailure(error), 49)) console.log(ui.indent(line));
        }
      }
    }
    if (revised) {
      await table.wait(background.length ? 'Starting background signups' : 'Finishing local setup', async () => {
        await closeSquire();
        await session!.close();
        await actions.resumeBackground(port);
      }, { tty: true, log: false });
      if (squireConnected) {
        console.log(ui.success(background.length > 0
          ? `Signed in — ${background.length} more ${background.length === 1 ? 'provider' : 'providers'} in background`
          : 'Signed in with Trusty Squire'));
      }
    }
    const guideHost = HARNESS_GUIDE_URL.replace(/^https?:\/\//, '');
    console.log(ui.blank());
    console.log(ui.end('Ready! Use Grunt with any coding tool:'));
    console.log(ui.footerRow('API:', `http://127.0.0.1:${port} (model: grunt)`));
    for (const tool of configured.values()) {
      console.log(ui.footerRow(`${tool.name}:`, tool.launch(port)));
    }
    console.log(ui.footerRow('All tools:', guideHost));
    console.log(ui.footerRow('Progress:', background.length > 0 && squireNativeCrashed
      ? 'npx usegrunt status (background paused)'
      : 'npx usegrunt status'));
    console.log(ui.footerRow('Dashboard:', 'npx usegrunt dashboard'));
  } finally {
    table.finish();
    session?.signal.removeEventListener('abort', abortSetup);
    try { await (squire ? table.wait('Closing browser helper', closeSquire) : closeSquire()); }
    finally { if (session) await table.wait('Closing local setup session', () => session!.close()); }
  }
}
