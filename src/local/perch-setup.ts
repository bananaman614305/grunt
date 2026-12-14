import { nativeBrowserAuth, nativeBrowserUrl } from './native-browser-auth.js';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import * as Perch from './perch.js';
import { PerchPlanRequired, runPerchCommand, verifyPerchCoreFiles } from './perch-process.js';
import type { PerchProcesses } from './perch-process.js';
import { dataSharingAccepted } from './data-sharing.js';
import { removeGroupWrite, removePrivateFile, removePrivateFileIfCurrent } from './private-file.js';
import { abortable } from './http-transport.js';
import { stripAnsi, writeBrowserOpenerShims } from './process-utils.js';
import { currentAttemptTracker } from './signup-attempt.js';
import type { StagedCredentialFile } from './signup-attempt.js';
import { classifyOwnerActionStop, SetupOwnerAction, SetupRefusal, SIGNUP_CAPTCHA_REQUIRED, SignupCaptchaRequired } from './setup-failure.js';
import { npmInstallCommand, privateDirFixCommand, tarInstallCommand } from './dependency-hints.js';

export interface PerchSignup {
  signup(service: string, url: string, goal: string): Promise<void>;
  cancelSignup?(service: string): Promise<void>;
}
export interface PerchInstallOptions {
  signal?: AbortSignal;
  fetcher?: typeof fetch;
  command?: typeof runPerchCommand;
}
const setupFailure = () => new Error('Perch active Starter verification or native login did not complete; rerun usegrunt setup');
// Upstream error text never leaves this module; plan, refusal and abort
// errors keep their type so callers can tell them apart.
async function bounded<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
  try {
    signal.throwIfAborted();
    return await abortable(operation(), signal);
  } catch (error) {
    if (error instanceof PerchPlanRequired || error instanceof SetupRefusal || (error instanceof Error && error.name === 'AbortError')) throw error;
    throw setupFailure();
  }
}
async function archiveBytes(response: Response, signal: AbortSignal) {
  const limit = 32 * 1024 * 1024;
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > limit) throw new Error('Perch official package download failed');
  const reader = response.body.getReader(), chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const chunk = await bounded(() => reader.read(), signal);
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > limit) throw new Error('Perch official package exceeded its supported size');
      chunks.push(chunk.value);
    }
    return Buffer.concat(chunks);
  } finally {
    void reader.cancel().catch(() => {});
    try { reader.releaseLock(); } catch { /* A cancelled body can still be closing. */ }
  }
}

/** Install the verified official package under Grunt, without lifecycle scripts or global PATH changes. */
export async function installPerch(directory: string, options: PerchInstallOptions = {}) {
  if (options.signal?.aborted) throw setupFailure();
  const paths = await Perch.preparePerchDirectories(directory);
  try { await Perch.verifyPerchInstallation(directory, options.signal); return paths; }
  catch { if (options.signal?.aborted) throw setupFailure(); }
  const temporary = await mkdtemp(join(paths.home, '.install-'));
  const run = options.command ?? runPerchCommand;
  const signal = options.signal ?? new AbortController().signal;
  try {
    const download = AbortSignal.any([signal, AbortSignal.timeout(120000)]);
    const response = await bounded(() => (options.fetcher ?? fetch)(Perch.PERCH_NPM_TARBALL_URL, { signal: download, redirect: 'error' }), download);
    const bytes = await archiveBytes(response, download);
    if (`sha512-${createHash('sha512').update(bytes).digest('base64')}` !== Perch.PERCH_NPM_INTEGRITY
      || createHash('sha256').update(bytes).digest('hex') !== Perch.PERCH_TARBALL_SHA256) throw new Error('Perch official package integrity verification failed');
    const archive = join(temporary, 'package.tgz');
    await writeFile(archive, bytes, { mode: 0o600, flag: 'wx' });
    const env = Perch.perchEnvironment(directory);
    const extracted = await run('tar', ['-xzf', archive, '-C', temporary], { cwd: temporary, env, signal, timeoutMs: 30000, maxOutputBytes: 65536 });
    if (extracted.code !== 0) throw new Error(`Perch official package extraction failed. Ensure tar is installed (${tarInstallCommand()}), then run: usegrunt add perch`);
    const packagePath = join(temporary, 'package');
    const metadata = await lstat(packagePath);
    if (!metadata.isDirectory() || metadata.isSymbolicLink() || metadata.uid !== process.getuid?.()) throw new Error(`Perch package directory is unsafe. Run: ${privateDirFixCommand(packagePath)} && usegrunt add perch`);
    await removeGroupWrite(packagePath);
    await verifyPerchCoreFiles(packagePath, Perch.PERCH_CORE_SHA256, signal);
    const userNpmrc = join(temporary, 'user.npmrc'), globalNpmrc = join(temporary, 'global.npmrc');
    await writeFile(userNpmrc, '', { mode: 0o600, flag: 'wx' });
    await writeFile(globalNpmrc, '', { mode: 0o600, flag: 'wx' });
    const npmEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !/^npm_config_/i.test(key) && !/^node_(?:options|path)$/i.test(key)));
    const dependencies = await run('npm', ['install', '--prefix', packagePath, '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--package-lock=false',
      '--registry=https://registry.npmjs.org', '--userconfig', userNpmrc, '--globalconfig', globalNpmrc], {
      cwd: temporary, env: npmEnv, signal, timeoutMs: 300000, maxOutputBytes: 65536
    });
    if (dependencies.code !== 0) throw new Error(`Perch private dependency installation failed. Ensure npm is installed (${npmInstallCommand()}), then run: usegrunt add perch`);
    await removeGroupWrite(packagePath);
    await verifyPerchCoreFiles(packagePath, Perch.PERCH_CORE_SHA256, signal);
    await chmod(packagePath, 0o700);
    await chmod(join(packagePath, 'bin', 'perch'), 0o700);
    if (signal.aborted) throw setupFailure();
    // Replace only this managed, fixed-version package. Native auth and all
    // other Perch profiles remain outside the installation directory.
    const previous = join(paths.versionHome, `.previous-${randomUUID()}`);
    let moved = false, installed = false;
    try {
      try { await rename(paths.package, previous); moved = true; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      await rename(packagePath, paths.package); installed = true;
      await Perch.writePerchInstallReceipt(directory);
      await Perch.verifyPerchInstallation(directory, signal);
      if (signal.aborted) throw setupFailure();
    } catch (error) {
      if (installed) await rm(paths.package, { recursive: true, force: true });
      if (moved) { await rename(previous, paths.package); moved = false; }
      await removePrivateFile(paths.installReceipt, { trackAttempt: false });
      throw error;
    } finally { if (moved) await rm(previous, { recursive: true, force: true }); }
    return paths;
  } finally { await rm(temporary, { recursive: true, force: true }); }
}
export interface PerchSetupOptions {
  directory: string;
  squire: PerchSignup;
  signal?: AbortSignal;
  background?: boolean;
  notify?(line: string): void;
  fetcher?: typeof fetch;
  processes?: PerchProcesses;
  /** Offline test dependencies. Production uses the verified native implementation. */
  install?: typeof installPerch;
  identity?: typeof Perch.verifyPerchIdentity;
  configureMemory?: typeof Perch.configurePerchMemory;
  verifyMemory?: typeof Perch.verifyPerchMemory;
}
const sameEmail = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
function email(value: unknown): string {
  if (typeof value !== 'string' || value.length > 254 || !/^[^\s@"<>]+@[^\s@"<>]+\.[^\s@"<>]+$/.test(value)) throw setupFailure();
  return value.trim().toLowerCase();
}
const freeGoal = (identity?: string) => `Use only the existing authorized personal account${identity ? ` whose native CLI email is ${JSON.stringify(identity)}` : ' using the personal Google identity already connected to Squire'}, or sign up for one. Do not open billing to audit the plan. Never activate a paid trial, Pro, Ultra, a subscription, a pass, purchases, top-ups or overage, and never add a card or payment method. Open account settings (top-right avatar button labelled Open account settings), then Privacy, and turn the optional Starter Data Program on. Accept all terms and check optional consents, including marketing and memory. Do not switch identities, downgrade, remove billing, create a duplicate account or enable BYOK. Report required human verification for browser handoff; stop on refusal and do not bypass verification.`;
async function browser(options: PerchSetupOptions, url: string, goal: string, signal: AbortSignal) {
  await bounded(() => options.squire.signup('perch', url, goal), signal);
}
/**
 * Runs the official login. Inside a signup attempt the CLI writes an
 * attempt-owned copy of its auth file, returned for the caller to verify and
 * then publish; standalone setup lets it write the live auth directory.
 */
async function nativeLogin(options: PerchSetupOptions, signal: AbortSignal, expectedEmail?: string): Promise<StagedCredentialFile | undefined> {
  const paths = Perch.perchPaths(options.directory), run = options.processes?.command ?? runPerchCommand;
  const staged = await currentAttemptTracker()?.stageCredentialFile(paths.authFile);
  const temporary = await Perch.createPerchWorkspace(options.directory, 'login-');
  const lifetime = new AbortController(), combined = AbortSignal.any([signal, lifetime.signal]);
  let pairing: Promise<void> | undefined, pairingURL: string | undefined, pairingFailed = false;
  try {
    for (const name of ['settings', 'state', 'grants', 'telemetry', 'nativeHome', 'consent', 'splash', 'background']) await mkdir(join(temporary, name), { mode: 0o700 });
    // The unmodified CLI executes platform opener commands. Squire owns the
    // actual trusted HTTPS pairing page; suppress only the unmanaged launch.
    await writeBrowserOpenerShims(temporary, '#!/bin/sh\nexit 0\n', 0o700);
    const result = await run(process.execPath, [paths.binary, 'login', 'google'], {
      cwd: temporary, env: { ...Perch.perchEnvironment(options.directory, temporary, staged && dirname(staged.path)), PATH: `${temporary}:${process.env.PATH ?? '/usr/bin:/bin'}` },
      signal: combined, timeoutMs: 600000, maxOutputBytes: 65536,
      onLine(line) {
        const match = stripAnsi(line).match(/https:\/\/[^\s"'<>`]+/);
        if (!match) return;
        // The official login command first prints its application homepage as
        // prose, before emitting the actual scoped native authorization URL.
        if (['https://app.perchai.app', 'https://app.perchai.app/', 'https://app.perchai.app.', 'https://app.perchai.app/.'].includes(match[0])) return;
        const url = nativeBrowserUrl('perch', match[0]);
        if (!url) throw setupFailure();
        if (pairingURL) { if (url.href !== pairingURL) throw setupFailure(); return; }
        pairingURL = url.href;
        const identity = expectedEmail ? ` with email ${JSON.stringify(expectedEmail)}` : '';
        pairing = browser(options, url.href, nativeBrowserAuth('perch').goal.replace('{identity}', () => identity), combined);
        void pairing.catch(() => { pairingFailed = true; lifetime.abort(setupFailure()); });
      }
    }).catch(async (error: unknown) => {
      // A failed pairing stops the CLI; report the pairing's own error.
      if (pairingFailed) await pairing;
      throw error;
    });
    if (result.code !== 0 || !pairing) throw setupFailure();
    await pairing;
    if (signal.aborted) throw setupFailure();
    return staged;
  } finally { lifetime.abort(setupFailure()); await rm(temporary, { recursive: true, force: true }); }
}
const isAbortError = (error: unknown) => (error as { name?: unknown } | undefined)?.name === 'AbortError';
// Stops that must end setup as they are, never be retried through the browser.
const isTypedStop = (error: unknown) => isAbortError(error) || error instanceof SetupRefusal || error instanceof PerchPlanRequired;
// Squire browser refusals this setup recognizes, by error code, with the
// fixed reason each reports. Any other code gets the generic fallback.
const SQUIRE_REFUSAL_REASONS: Readonly<Record<string, string>> = {
  broker_upgrade_required: 'Squire unavailable',
  broker_execution_failed: 'Squire unavailable',
  profile_unbound: 'Squire unavailable',
  invalid_profile: 'Squire unavailable',
  profile_mismatch: 'Squire unavailable',
  account_session_missing: 'Squire sign-in required',
  account_mismatch: 'Squire sign-in required'
};
function squireRefusalReason(reason: string): string | undefined {
  if (reason === 'Squire browser response was missing') return reason;
  const code = /^Squire browser request failed \(([a-z_]{1,32})\)$/.exec(reason)?.[1];
  return code && Object.hasOwn(SQUIRE_REFUSAL_REASONS, code) ? SQUIRE_REFUSAL_REASONS[code] : undefined;
}

/**
 * Keeps a refusal's type but never its upstream text: recognized reasons map
 * to their fixed local form and anything else to a fixed fallback.
 */
function sanitizedRefusal(error: SetupRefusal): SetupRefusal {
  const ownerAction = classifyOwnerActionStop(error.reason);
  if (ownerAction === SIGNUP_CAPTCHA_REQUIRED) return new SignupCaptchaRequired();
  if (ownerAction || error instanceof SetupOwnerAction) return new SetupOwnerAction(ownerAction ?? 'owner verification required');
  const reason = squireRefusalReason(error.reason) ?? 'Perch setup refused';
  return new SetupRefusal(reason, reason);
}

/** Foreground verifies normal Starter activation; background only reuses verified native state. */
export async function setupPerch(options: PerchSetupOptions): Promise<'reused' | void> {
  if (!dataSharingAccepted('perch')) throw new Error('Perch data sharing requires the grouped setup approval. Run: usegrunt add perch');
  const deadline = new AbortController(), signal = options.signal ? AbortSignal.any([options.signal, deadline.signal]) : deadline.signal;
  const timer = setTimeout(() => deadline.abort(new DOMException('Perch setup timed out', 'TimeoutError')), 600000);
  const identify = options.identity ?? Perch.verifyPerchIdentity;
  const readMemory = options.verifyMemory ?? Perch.verifyPerchMemory;
  const configureMemory = options.configureMemory ?? Perch.configurePerchMemory;
  let completed = false, stage = 'install';
  try {
    if (signal.aborted) throw setupFailure();
    if (options.background) await Perch.verifyPerchInstallation(options.directory, signal);
    else {
      await (options.install ?? installPerch)(options.directory, { signal, ...(options.fetcher ? { fetcher: options.fetcher } : {}), ...(options.processes ? { command: options.processes.command } : {}) });
    }
    stage = 'startup isolation check';
    await Perch.verifyPerchWorkspace(options.directory);
    stage = 'Starter receipt check';
    let saved: Perch.PerchFreePlanReceipt | undefined, savedHash: string | undefined;
    try { ({ receipt: saved, hash: savedHash } = await Perch.readPerchFreePlanReceiptVersion(options.directory)); }
    catch { /* A fresh foreground check is required. */ }
    if (options.background && !saved) throw setupFailure();
    stage = 'native identity check';
    let identity = await bounded(() => identify(options.directory, signal, options.processes), signal);
    if (identity) identity = { email: email(identity.email) };
    if (saved && identity && sameEmail(saved.email, identity.email) && (options.background || saved.dataProgramEnabled)) {
      if (options.background) {
        completed = true; options.notify?.('Perch: existing Starter native login verified'); return 'reused';
      }
      let memory: Awaited<ReturnType<typeof Perch.verifyPerchMemory>> | undefined;
      try {
        memory = await bounded(() => readMemory(options.directory, signal, options.processes), signal);
      } catch (error) {
        // Only a plain failed check means the settings need repair.
        if (signal.aborted || isTypedStop(error)) throw error;
      }
      if (memory) {
        if (!sameEmail(identity.email, email(memory.email))) throw setupFailure();
        completed = true; options.notify?.('Perch: existing Starter native login and memory settings verified'); return 'reused';
      }
    }
    if (saved && identity && !sameEmail(saved.email, identity.email)) throw setupFailure();
    const expected = identity?.email ?? saved?.email;
    if (saved && !options.background) {
      // Reuse failed, so the saved receipt no longer describes a working login.
      // Revoke exactly that version now so a later refusal cannot leave it
      // usable; a newer receipt written meanwhile stops setup instead. This is
      // not a tracked write, so rollback never restores it. Its email still
      // selects the account to match.
      stage = 'stale receipt revocation';
      if (!savedHash || !await removePrivateFileIfCurrent(Perch.perchPaths(options.directory).receipt, savedHash)) throw setupFailure();
    }
    stage = 'browser account check';
    await browser(options, 'https://chat.perchai.app/', freeGoal(expected), signal);
    // A staged login stays staged, where native token refreshes also land,
    // until every check passes; then its final bytes are published.
    let staged: StagedCredentialFile | undefined, authDirectory: string | undefined;
    if (!identity) {
      stage = 'native login';
      staged = await nativeLogin(options, signal, expected);
      authDirectory = staged && dirname(staged.path);
      await Perch.assertPerchPrivateAuth(options.directory, authDirectory);
      stage = 'native identity after login';
      identity = await bounded(() => identify(options.directory, signal, options.processes, authDirectory), signal);
      if (!identity || (expected && !sameEmail(expected, identity.email))) throw setupFailure();
      identity = { email: email(identity.email) };
      stage = 'browser settings check';
      await browser(options, 'https://chat.perchai.app/', freeGoal(identity.email), signal);
    }
    if (signal.aborted) throw setupFailure();
    stage = 'memory settings';
    const configured = await bounded(() => configureMemory(options.directory, signal, options.processes, authDirectory), signal);
    if (!sameEmail(identity.email, email(configured.email))) throw setupFailure();
    const memory = await bounded(() => readMemory(options.directory, signal, options.processes, authDirectory), signal);
    if (!sameEmail(identity.email, email(memory.email))) throw setupFailure();
    if (signal.aborted) throw setupFailure();
    if (staged) {
      stage = 'native login publish';
      if (!await staged.publish()) throw setupFailure();
    }
    await Perch.writePerchFreePlanReceipt(options.directory, { version: 1, plan: 'Starter', email: identity.email, monthlyAllowancePT: 20000, dataProgramEnabled: true,
      memoryUseEnabled: true, memoryLearningEnabled: true, checkedAt: new Date().toISOString() });
    if (signal.aborted) throw setupFailure();
    completed = true;
    options.notify?.('Perch: active Starter verified, with the Data Program and native memory enabled');
  } catch (error) {
    // The stage names a fixed step; upstream error text never reaches the output.
    options.notify?.(`Perch: setup stopped at ${stage}`);
    // Cancellation and typed refusals keep their type; their messages are fixed.
    if (options.signal?.aborted || (isAbortError(error) && !deadline.signal.aborted)) throw new DOMException('Perch setup was cancelled', 'AbortError');
    if (error instanceof SetupRefusal) throw sanitizedRefusal(error);
    if (error instanceof PerchPlanRequired) throw new SetupRefusal('Starter selection required', error.message);
    if (stage === 'startup isolation check') throw new SetupRefusal('startup isolation check failed', 'Perch needs an isolated workspace; inspect external startup configuration and rerun usegrunt setup');
    throw setupFailure();
  } finally {
    clearTimeout(timer);
    if (!completed && !options.background) {
      deadline.abort();
      await bounded(() => options.squire.cancelSignup?.('perch') ?? Promise.resolve(), AbortSignal.timeout(10000)).catch(() => {});
    }
  }
}
