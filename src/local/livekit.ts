import { createHash } from 'node:crypto';
import { recordVerifiedCredential } from './attempt-context.js';
import { ensurePrivateDirectory, hashFileBuffer, hasOwnerMode, readPrivateFile, withLockedPrivateFiles, writePrivateFileAtomic } from './private-file.js';
import { assertFreshReceipt, RECEIPT_MAX_AGE_MS } from './provider-grant.js';
import { stripTerminalAnsi } from './declarative-app-session.js';
import { configRoot } from '../brand.js';
import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { FREE_API_PROVIDERS, FreeApi } from './free-api.js';
import { isDeepSeekV41Model } from './model-catalog.js';
import { createActivityTimeout } from './http-transport.js';
import { SourceError } from './source-contract.js';
import type { ModelRequest, Source } from './source-contract.js';

export const LIVEKIT_CLI_VERSION = '2.19.4';
export const LIVEKIT_DEEPSEEK = FREE_API_PROVIDERS.livekit.model;
export const LIVEKIT_GATEWAY = 'https://agent-gateway.livekit.cloud';
// Minted inference tokens are valid for 10m; reuse in memory for 8m and clear on 401/close.
export const LIVEKIT_TOKEN_TTL_MS = 8 * 60 * 1000;
export interface LiveKitFreeBuildReceipt {
  version: 1;
  plan: 'Build';
  payAsYouGo: false;
  paymentMethodPresent: false;
  purchasedCredits: 0;
  projectSelector: string;
  projectId: string;
  projectURL: string;
  checkedAt: string;
}
export function livekitPaths(directory = configRoot(), nativeDirectory = join(homedir(), '.livekit')) {
  const home = resolve(directory, 'livekit');
  return { home, binary: join(home, 'bin', process.platform === 'win32' ? 'lk.exe' : 'lk'),
    work: join(home, 'work'), receipt: join(home, 'free-build.json'), nativeHome: nativeDirectory, nativeConfig: join(nativeDirectory, 'cli-config.yaml') };
}
// A shell's LiveKit credentials or project must not override the native project
// chosen in the verified receipt. Keep HOME unchanged for standard CLI auth.
export function livekitEnvironment(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:livekit_|lk_)/i.test(key)));
}
export interface LiveKitProject { selector: string; id: string; url: string; default: boolean }
// The official CLI's normal table includes an API-key column. Project only
// public identity metadata and never use its secret-bearing JSON output.
const PROJECT_SELECTOR = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,127}$/;
const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const HOST = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.livekit\\.cloud';
const PROJECT_HOST = new RegExp(`^${HOST}$`);
const PROJECT_URL = new RegExp(`^wss://${HOST}/?$`, 'i');
/** The project Grunt creates and verifies is always named grunt-*. */
export const isGruntLiveKitProject = (project: Pick<LiveKitProject, 'url'>) => /^wss:\/\/grunt-[a-z0-9-]+\.livekit\.cloud$/.test(project.url);
export function liveKitFreeBuildReceipt(project: { selector: string; id: string; url: string }, checkedAt = new Date().toISOString()): LiveKitFreeBuildReceipt {
  return { version: 1, plan: 'Build', payAsYouGo: false, paymentMethodPresent: false, purchasedCredits: 0,
    projectSelector: project.selector, projectId: project.id, projectURL: project.url, checkedAt };
}
export function parseLiveKitProjects(output: string): LiveKitProject[] {
  const result: LiveKitProject[] = [];
  const clean = stripTerminalAnsi(output);
  for (const line of clean.split('\n')) {
    const columns = line.split(/[│┃|]/).map(value => value.trim()).filter(Boolean);
    if (columns.length < 4) continue;
    const [label, id, url] = columns;
    if (!label || !id || !url || !PROJECT_URL.test(url)) continue;
    const selector = label.replace(/^\*\s*/, '');
    if (!PROJECT_SELECTOR.test(selector) || !PROJECT_ID.test(id)) continue;
    result.push({ selector, id, url: new URL(url).origin, default: label.startsWith('*') });
  }
  return result;
}
function validateReceipt(value: unknown): LiveKitFreeBuildReceipt {
  const receipt = value as Partial<LiveKitFreeBuildReceipt> | null;
  const invalid = () => new SourceError('logged_out', 'LiveKit Free Build project verification is missing or expired; rerun usegrunt setup');
  let url: URL;
  try { url = new URL(typeof receipt?.projectURL === 'string' ? receipt.projectURL : ''); }
  catch { throw invalid(); }
  assertFreshReceipt(receipt?.checkedAt, RECEIPT_MAX_AGE_MS, invalid);
  if (!receipt || receipt.version !== 1 || receipt.plan !== 'Build' || receipt.payAsYouGo !== false || receipt.paymentMethodPresent !== false || receipt.purchasedCredits !== 0
      || typeof receipt.projectSelector !== 'string' || !PROJECT_SELECTOR.test(receipt.projectSelector)
      || typeof receipt.projectId !== 'string' || !PROJECT_ID.test(receipt.projectId)
      || url.protocol !== 'wss:' || !PROJECT_HOST.test(url.hostname)
      || url.username || url.password || url.port || url.search || url.hash || url.pathname !== '/') {
    throw invalid();
  }
  return liveKitFreeBuildReceipt({ selector: receipt.projectSelector, id: receipt.projectId, url: url.origin }, receipt.checkedAt);
}
async function privateDirectory(path: string, create = false) {
  try { await ensurePrivateDirectory(path, { create }); }
  catch {
    throw new SourceError('logged_out', 'Unsafe LiveKit private directory; rerun usegrunt setup');
  }
}
async function receiptSnapshot(paths: ReturnType<typeof livekitPaths>) {
  await privateDirectory(paths.home);
  let receiptBytes: Buffer | undefined;
  try {
    receiptBytes = await readPrivateFile(paths.receipt, { maxBytes: 4096, rawOpenErrors: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code) throw error;
    throw new SourceError('logged_out', 'Unsafe LiveKit Free Build receipt; rerun usegrunt setup');
  }
  if (!receiptBytes) throw new SourceError('logged_out', 'Unsafe LiveKit Free Build receipt; rerun usegrunt setup');
  return { receipt: validateReceipt(JSON.parse(receiptBytes.toString('utf8'))), receiptBytes };
}
export async function readLiveKitFreeBuildReceipt(directory = configRoot()) {
  return (await receiptSnapshot(livekitPaths(directory))).receipt;
}
// Setup supplies these public metadata and billing facts only after an actual
// browser check. The receipt never contains the CLI-owned API key or secret.
export async function writeLiveKitFreeBuildReceipt(directory: string, receipt: LiveKitFreeBuildReceipt) {
  const value = validateReceipt(receipt), paths = livekitPaths(directory);
  await privateDirectory(paths.home, true);
  await writePrivateFileAtomic(paths.receipt, JSON.stringify(value));
}
// Inspect metadata only. The official CLI remains the only code reading its
// native API keys and signing its short-lived inference token.
export async function validateLiveKitNativeConfig(nativeDirectory = join(homedir(), '.livekit'), allowMissing = false) {
  await privateDirectory(nativeDirectory);
  const auth = await lstat(join(nativeDirectory, 'cli-config.yaml')).catch(error => {
    if (allowMissing && error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (auth && (!auth.isFile() || !hasOwnerMode(auth, 0o600) || !allowMissing && auth.size === 0)) {
    throw new SourceError('logged_out', 'Unsafe LiveKit native login; rerun usegrunt setup');
  }
}
async function cliOutput(binary: string, args: string[], cwd: string, signal: AbortSignal, maxBuffer: number, homeOverride?: string): Promise<string> {
  signal.throwIfAborted();
  const deadline = AbortSignal.timeout(10000), tokenSignal = AbortSignal.any([signal, deadline]);
  const env: NodeJS.ProcessEnv = homeOverride
    ? { ...livekitEnvironment(), HOME: homeOverride, ...(process.platform === 'win32' ? { USERPROFILE: homeOverride } : {}) }
    : livekitEnvironment();
  return await new Promise((resolveOutput, reject) => {
    const child = execFile(binary, args,
    { cwd, env, encoding: 'utf8', signal: tokenSignal, killSignal: 'SIGKILL', maxBuffer, windowsHide: true }, (error, stdout) => {
      if (error) { reject(new SourceError(signal.aborted ? 'cancelled' : deadline.aborted ? 'timeout' : 'logged_out', 'LiveKit native CLI command failed; rerun usegrunt setup')); return; }
      resolveOutput(stdout);
    });
    child.stdin?.end();
  });
}
async function readLiveKitSnapshot(
  paths: ReturnType<typeof livekitPaths>,
  signal?: AbortSignal
): Promise<{
  receipt: LiveKitFreeBuildReceipt;
  nativeConfigBytes: Buffer;
  credentialVersion: string;
}> {
  return withLockedPrivateFiles([paths.receipt, paths.nativeConfig], async () => {
    signal?.throwIfAborted();
    const { receipt, receiptBytes } = await receiptSnapshot(paths);
    await validateLiveKitNativeConfig(paths.nativeHome);
    let nativeConfigBytes: Buffer | undefined;
    try {
      nativeConfigBytes = await readPrivateFile(paths.nativeConfig, { maxBytes: 1024 * 1024, rawOpenErrors: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code) throw error;
      throw new SourceError('logged_out', 'Unsafe LiveKit native login; rerun usegrunt setup');
    }
    if (!nativeConfigBytes?.length) {
      throw new SourceError('logged_out', 'Unsafe LiveKit native login; rerun usegrunt setup');
    }

    const credentialVersion = createHash('sha256')
      .update(`${hashFileBuffer(receiptBytes) ?? ''}:${hashFileBuffer(nativeConfigBytes) ?? ''}`)
      .digest('hex');
    return { receipt, nativeConfigBytes, credentialVersion };
  }, { createDir: false, ...(signal ? { signal } : {}) });
}
async function inferenceToken(binary: string, receipt: LiveKitFreeBuildReceipt, cwd: string, snapshotHome: string, signal: AbortSignal): Promise<string> {
  const config = join(cwd, 'livekit.toml');
  const output = await cliOutput(binary, ['--config', config, 'project', 'list'], cwd, signal, 262144, snapshotHome);
  const selected = parseLiveKitProjects(output).filter(project => project.selector === receipt.projectSelector);
  if (selected.length !== 1 || selected[0]!.id !== receipt.projectId || selected[0]!.url !== receipt.projectURL) {
    throw new SourceError('logged_out', 'LiveKit native project differs from its verified free Build project; rerun usegrunt setup');
  }
  return createLiveKitToken(receipt.projectSelector, cwd, args => cliOutput(binary, args, cwd, signal, 32768, snapshotHome));
}
export async function createLiveKitToken(selector: string, cwd: string, run: (args: string[]) => Promise<string>) {
  const token = (await run(['--project', selector, '--config', join(cwd, 'livekit.toml'), 'token', 'create',
    '--inference', '--token-only', '--valid-for', '10m', '--identity', 'agent'])).trim();
  if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token) || token.length > 16384) {
    throw new SourceError('logged_out', 'LiveKit CLI returned no inference token; rerun usegrunt setup');
  }
  return token;
}
export class LiveKit implements Source {
  readonly inferenceOnly = true;
  readonly reportsOutput = true;
  readonly reportsProgress = true;
  readonly id = 'livekit';
  readonly supportsFunctionTools = true;
  private shutdown = new AbortController();
  private pending = new Set<Promise<unknown>>();
  private cachedToken: { token: string; key: string; credentialVersion: string; expiresAt: number } | undefined;
  private readonly source: FreeApi;
  constructor(private options: { directory?: string; binary?: string; fetcher?: typeof fetch; timeout?: number; nativeDirectory?: string; now?: () => number } = {}) {
    this.source = new FreeApi('livekit', {
      fetcher: options.fetcher ?? fetch, verifyModel: isDeepSeekV41Model,
      timeout: options.timeout ?? 180000, credentialVersion: false
    });
  }
  private get now() { return (this.options.now ?? Date.now)(); }
  private async configured(paths: ReturnType<typeof livekitPaths>) {
    const receipt = await readLiveKitFreeBuildReceipt(this.options.directory);
    await validateLiveKitNativeConfig(paths.nativeHome);
    return receipt;
  }
  hasConfiguredAccess() {
    return this.configured(livekitPaths(this.options.directory, this.options.nativeDirectory)).then(() => true, () => false);
  }
  private async ready() {
    const paths = livekitPaths(this.options.directory, this.options.nativeDirectory);
    try {
      const receipt = await this.configured(paths);
      await access(this.options.binary ?? paths.binary, constants.X_OK);
      return { paths, receipt };
    } catch (error) {
      this.cachedToken = undefined;
      if (error instanceof SourceError) throw error;
      throw new SourceError('logged_out', 'LiveKit native Free Build login is unavailable; rerun usegrunt setup');
    }
  }
  async available() { try { await this.ready(); return !this.shutdown.signal.aborted; } catch { return false; } }
  async healthCheck() { return this.available(); }
  async complete(request: ModelRequest, caller: AbortSignal, output?: () => void) {
    caller.throwIfAborted();
    const task = this.completeOnce(request, caller, output); this.pending.add(task);
    try { return await task; }
    finally { this.pending.delete(task); }
  }
  private async completeOnce(request: ModelRequest, caller: AbortSignal, output?: () => void) {
    const deadline = createActivityTimeout(caller, this.shutdown.signal, this.options.timeout ?? 180000);
    const signal = deadline.signal;
    let temporary: string | undefined;
    try {
      signal.throwIfAborted();
      if (request.imageInput) throw new SourceError('upstream', 'LiveKit requires text input');
      if (request.tools.some(tool => tool.type !== 'function')) throw new SourceError('upstream', 'LiveKit requires function tools');
      const { paths } = await this.ready(); signal.throwIfAborted();
      const snapshot = await readLiveKitSnapshot(paths, signal); signal.throwIfAborted();
      const { receipt, nativeConfigBytes, credentialVersion } = snapshot;
      const cacheKey = JSON.stringify([receipt.projectSelector, receipt.projectId, receipt.projectURL, receipt.checkedAt, credentialVersion]);
      let token: string;
      let dispatchedCredentialVersion: string;
      if (this.cachedToken && this.cachedToken.key === cacheKey && this.now < this.cachedToken.expiresAt) {
        token = this.cachedToken.token;
        dispatchedCredentialVersion = this.cachedToken.credentialVersion;
      } else {
        this.cachedToken = undefined;
        await privateDirectory(paths.work, true);
        temporary = await mkdtemp(join(paths.work, '.token-'));
        await writeFile(join(temporary, 'livekit.toml'), '', { mode: 0o600, flag: 'wx' });
        // Mint strictly from the fixed native-login snapshot so concurrent swaps
        // of ~/.livekit/cli-config.yaml during CLI execution cannot decouple the
        // minted token from the recorded credential version.
        const snapshotHome = join(temporary, 'home');
        const snapshotLivekit = join(snapshotHome, '.livekit');
        await mkdir(snapshotLivekit, { recursive: true, mode: 0o700 });
        await writeFile(join(snapshotLivekit, 'cli-config.yaml'), nativeConfigBytes, { mode: 0o600, flag: 'wx' });
        token = await inferenceToken(this.options.binary ?? paths.binary, receipt, temporary, snapshotHome, signal);
        dispatchedCredentialVersion = credentialVersion;
        this.cachedToken = { token, key: cacheKey, credentialVersion: dispatchedCredentialVersion, expiresAt: this.now + LIVEKIT_TOKEN_TTL_MS };
      }
      signal.throwIfAborted();
      recordVerifiedCredential(this.id, dispatchedCredentialVersion);
      return await this.source.completeWithGrant({ ...request, model: this.id }, caller, { base_url: LIVEKIT_GATEWAY, token }, output,
        undefined, undefined, { deadline, modelMismatch: () => new SourceError('upstream', 'LiveKit returned an unverified model') });
    } catch (error) {
      if (error instanceof SourceError && (error.code === 'logged_out' || error.diagnostics?.httpStatus === 401)) {
        this.cachedToken = undefined;
      }
      caller.throwIfAborted();
      if (this.shutdown.signal.aborted) throw new SourceError('cancelled', 'LiveKit request cancelled during shutdown');
      if (signal.aborted) throw new SourceError('timeout', 'LiveKit request timed out');
      if (error instanceof SourceError) throw error;
      throw new SourceError('upstream', 'LiveKit request failed; rerun usegrunt setup');
    } finally {
      deadline.clear();
      if (temporary) await rm(temporary, { recursive: true, force: true });
    }
  }
  async close() { this.cachedToken = undefined; this.shutdown.abort(); await this.source.close(); await Promise.allSettled([...this.pending]); }
}
