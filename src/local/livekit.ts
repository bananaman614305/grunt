import { createHash } from 'node:crypto';
import { recordVerifiedCredential, withVerifiedCredentialCapture } from './attempt-context.js';
import { hashFileBuffer, hasOwnerMode, openPrivateFile, withLockedPrivateFiles, writePrivateFileAtomic } from './private-file.js';
import { configRoot } from '../brand.js';
import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { FreeApi, isDeepSeekV41Model } from './free-api.js';
import { createActivityTimeout } from './http-transport.js';
import { verifiedDeepSeekFetch } from './deepseek-response.js';
import { SourceError } from './source-contract.js';
import type { ModelRequest, Source } from './source-contract.js';

export const LIVEKIT_CLI_VERSION = '2.19.4';
export const LIVEKIT_DEEPSEEK = 'deepseek-ai/deepseek-v4.1-flash';
export const LIVEKIT_GATEWAY = 'https://agent-gateway.livekit.cloud';
export const LIVEKIT_RECEIPT_MAX_AGE_MS = 30 * 86400000;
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
const configDirectory = () => configRoot();
export function livekitPaths(directory = configDirectory(), nativeDirectory = join(homedir(), '.livekit')) {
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
export function parseLiveKitProjects(output: string): LiveKitProject[] {
  const result: LiveKitProject[] = [];
  const clean = output.replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replaceAll('\r', '');
  for (const line of clean.split('\n')) {
    const columns = line.split(/[│┃|]/).map(value => value.trim()).filter(Boolean);
    if (columns.length < 4) continue;
    const [label, id, url] = columns;
    if (!label || !id || !url || !/^wss:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.livekit\.cloud\/?$/i.test(url)) continue;
    const selector = label.replace(/^\*\s*/, '');
    if (!/^[A-Za-z0-9][A-Za-z0-9 _.-]{0,127}$/.test(selector) || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id)) continue;
    result.push({ selector, id, url: new URL(url).origin, default: label.startsWith('*') });
  }
  return result;
}
function validateReceipt(value: unknown): LiveKitFreeBuildReceipt {
  const receipt = value as Partial<LiveKitFreeBuildReceipt> | null;
  const checked = typeof receipt?.checkedAt === 'string' ? Date.parse(receipt.checkedAt) : NaN;
  let url: URL;
  try { url = new URL(typeof receipt?.projectURL === 'string' ? receipt.projectURL : ''); }
  catch { throw new SourceError('logged_out', 'LiveKit Free Build project verification is missing or expired; rerun usegrunt setup'); }
  if (!receipt || receipt.version !== 1 || receipt.plan !== 'Build' || receipt.payAsYouGo !== false || receipt.paymentMethodPresent !== false || receipt.purchasedCredits !== 0
      || typeof receipt.projectSelector !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9 _.-]{0,127}$/.test(receipt.projectSelector)
      || typeof receipt.projectId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(receipt.projectId)
      || url.protocol !== 'wss:' || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.livekit\.cloud$/.test(url.hostname)
      || url.username || url.password || url.port || url.search || url.hash || url.pathname !== '/'
      || !Number.isFinite(checked) || checked > Date.now() + 60000 || Date.now() - checked > LIVEKIT_RECEIPT_MAX_AGE_MS) {
    throw new SourceError('logged_out', 'LiveKit Free Build project verification is missing or expired; rerun usegrunt setup');
  }
  return { version: 1, plan: 'Build', payAsYouGo: false, paymentMethodPresent: false, purchasedCredits: 0,
    projectSelector: receipt.projectSelector, projectId: receipt.projectId, projectURL: url.origin, checkedAt: receipt.checkedAt! };
}
async function privateDirectory(path: string, create = false) {
  if (create) await mkdir(path, { recursive: true, mode: 0o700 });
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || !hasOwnerMode(stat, 0o700)) {
    throw new SourceError('logged_out', 'Unsafe LiveKit private directory; rerun usegrunt setup');
  }
}
export async function readLiveKitFreeBuildReceipt(directory = configDirectory()) {
  await privateDirectory(livekitPaths(directory).home);
  const file = await openPrivateFile(livekitPaths(directory).receipt, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || !hasOwnerMode(stat, 0o600) || stat.size > 4096) throw new SourceError('logged_out', 'Unsafe LiveKit Free Build receipt; rerun usegrunt setup');
    return validateReceipt(JSON.parse(await file.readFile('utf8')));
  } finally { await file.close(); }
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
export async function validateLiveKitNativeConfig(nativeDirectory = join(homedir(), '.livekit')) {
  const home = await lstat(nativeDirectory), auth = await lstat(join(nativeDirectory, 'cli-config.yaml'));
  if (!home.isDirectory() || home.isSymbolicLink() || !hasOwnerMode(home, 0o700)
      || !auth.isFile() || auth.isSymbolicLink() || !hasOwnerMode(auth, 0o600) || auth.size === 0) {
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
    await privateDirectory(paths.home);
    const receiptHandle = await openPrivateFile(paths.receipt, constants.O_RDONLY | constants.O_NOFOLLOW);
    let receiptBytes: Buffer;
    try {
      const stat = await receiptHandle.stat();
      if (!stat.isFile() || !hasOwnerMode(stat, 0o600) || stat.size > 4096) {
        throw new SourceError('logged_out', 'Unsafe LiveKit Free Build receipt; rerun usegrunt setup');
      }
      receiptBytes = await receiptHandle.readFile();
    } finally { await receiptHandle.close(); }
    const receipt = validateReceipt(JSON.parse(receiptBytes.toString('utf8')));

    await validateLiveKitNativeConfig(paths.nativeHome);
    const configHandle = await openPrivateFile(paths.nativeConfig, constants.O_RDONLY | constants.O_NOFOLLOW);
    let nativeConfigBytes: Buffer;
    try {
      const stat = await configHandle.stat();
      if (!stat.isFile() || !hasOwnerMode(stat, 0o600) || stat.size === 0 || stat.size > 1024 * 1024) {
        throw new SourceError('logged_out', 'Unsafe LiveKit native login; rerun usegrunt setup');
      }
      nativeConfigBytes = await configHandle.readFile();
    } finally { await configHandle.close(); }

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
  const token = (await cliOutput(binary, ['--project', receipt.projectSelector, '--config', config, 'token', 'create',
    '--inference', '--token-only', '--valid-for', '10m', '--identity', 'agent'], cwd, signal, 32768, snapshotHome)).trim();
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
  constructor(private options: { directory?: string; binary?: string; fetcher?: typeof fetch; timeout?: number; nativeDirectory?: string; now?: () => number } = {}) {}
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
    const touchProgress = () => { deadline.touch(); output?.(); };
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
      const source = new FreeApi('livekit', { fetcher: verifiedDeepSeekFetch(this.options.fetcher), verifyModel: isDeepSeekV41Model, timeout: this.options.timeout ?? 180000,
        loadGrant: async () => ({ base_url: LIVEKIT_GATEWAY, token }) });
      try {
        return await withVerifiedCredentialCapture(() => {}, () => source.complete({ ...request, model: this.id }, signal, touchProgress), { forward: false });
      }
      finally { await source.close(); }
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
  async close() { this.cachedToken = undefined; this.shutdown.abort(); await Promise.allSettled([...this.pending]); }
}
