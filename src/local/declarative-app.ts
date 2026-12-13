import { providerLiveness } from './provider-liveness.js';
import { createHash } from 'node:crypto';
import { lstat, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { configRoot } from '../brand.js';
import {
  DAY_PATTERN,
  DECLARATIVE_APP_PROMPT_FILE,
  ID_PATTERN,
  admittedModels,
  disabledAdapters,
  hasShippedAppMigration,
  isDeclarativeAppAdapter,
  knownAdapters,
  safePublicHttpsOrigin,
  safePublicHttpsUrl
} from '../registry.js';
import type { Adapter, DeclarativeAppAdapter, DeclarativeAppErrorPatterns, DeclarativeAppOneshotOutput, DeclarativeAppTransport, Registry } from '../registry.js';
import { dispatchGate } from '../model-gate.js';
import { acpDiagnosticError, openAcpClient } from './acp-client.js';
import { SQUIRE_CONNECT_COMMAND } from './dependency-hints.js';
import {
  SANDBOX_HOME,
  appSandboxPaths,
  collectHostRuntimeMounts,
  createAppHomeTempDir,
  createOpenerPipe,
  installDeclarativeApp,
  installerFingerprint,
  prepareAppDirectories,
  readAppHomeOutput,
  resolveAppHomeOutputPath,
  readAppState,
  registerAppTransport,
  requireSandboxBackend,
  resolveInstalledBinary,
  runSandboxedCommand,
  sandboxInvocation,
  sandboxPathsFor,
  seedAppHomeFiles,
  spawnSandboxed,
  withAppLock,
  writeAppState
} from './app-sandbox.js';
import type { AppSandboxPaths, DeclarativeAppState, SandboxBackend, SandboxMountSpec } from './app-sandbox.js';
import { declarativeAppDataSharingPolicy, dataSharingAccepted } from './data-sharing.js';
import { LocalHttpApp } from './declarative-app-http.js';
import { cliConversation, withCliToolChoice } from './cli-tool-choice.js';
import type { CliConversation } from './cli-tool-choice.js';
import { FREEBUFF_CLIENT_VERSION, prepareFreebuffClient, withFreebuffBridge } from './freebuff-client.js';
import { observeAttemptDispatch } from './diagnostic-types.js';
import { cliPrompt, stageProjectInstructions, userTurns } from './harness.js';
import { McpToolProxy, withCopilotMcpConfig, withHermesProfileConfig, withMcpConfigFile } from './mcp-tool-proxy.js';
import type { McpToolEndpoint, UsageTracker } from './mcp-tool-proxy.js';
import { openSandboxPane, terminalPasteText } from './multiplexer.js';
import { hasPromptPolicySignal, PromptPolicyRefusal } from './provider-error.js';
import { SetupRefusal } from './setup-failure.js';
import { SourceError, addUsageCounts, completionEnding, isHostedSearchToolType, noModelRefusal, preventReplay, replayTimeout, requestRefusal, withEnding, withUsageCounts } from './source-contract.js';
import type { Completion, ModelRequest, Source, UsageCounts } from './source-contract.js';
import { stripAnsi as stripAnsiCodes } from './process-utils.js';
import { DEFAULT_TERMINAL_SIGN_IN_TIMEOUT_MS, runTerminalSignIn } from './terminal-sign-in.js';
import { readTerminalVaultKey } from './vault.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const SIGNUP_BACKOFF_MS = 12 * 60 * 60 * 1000;
const DEFAULT_TUI_TIMEOUT_MS = 30000;
const SAFE_SESSION_ID = /^[A-Za-z0-9._:][A-Za-z0-9._:-]{0,127}$/;
const HERMES_FREE_MODEL = 'upstage/solar-mini-4-5:free';
const HERMES_NOUS_API = 'https://inference-api.nousresearch.com/v1';
const HERMES_TOOL_PREFIX = 'mcp__grunt__';

function usesHermesNousRoute(adapter: DeclarativeAppAdapter) {
  const { installer, transport } = adapter.declarativeApp;
  return adapter.id === 'hermes' && adapter.model === HERMES_FREE_MODEL && installer.type === 'uv' && installer.package === 'hermes-agent'
    && transport.type === 'pty-tui' && transport.args.some((arg, index) => arg === '--provider' && transport.args[index + 1] === 'nous')
    && transport.args.at(-2) === '--toolsets' && transport.args.at(-1) === 'none';
}

// Freebuff's pinned npm release runs as a patched client whose local tools reach the caller.
function usesFreebuffClientRoute(adapter: DeclarativeAppAdapter) {
  const { execution, installer, transport } = adapter.declarativeApp;
  return adapter.id === 'freebuff-cli' && execution === 'inference' && installer.type === 'npm' && installer.package === 'freebuff'
    && installer.version === FREEBUFF_CLIENT_VERSION && transport.type === 'pty-tui';
}

function withHermesInference<T>(requestCwd: string, visibleWork: string, signal: AbortSignal, run: (apiBase: string) => Promise<T>,
  options?: { endpoint?: McpToolEndpoint; conversation?: CliConversation | undefined; onUsage?: (usage: UsageCounts) => void }) {
  const { endpoint, conversation, onUsage } = options ?? {};
  return withCliToolChoice({
    upstreamBase: HERMES_NOUS_API, label: 'Hermes', model: HERMES_FREE_MODEL,
    toolNames: endpoint?.tools ?? [], expectedTool: () => endpoint?.expectedTool(),
    ...(endpoint ? {
      liveness: endpoint.liveness,
      onUsage: usage => endpoint.recordUsage(usage),
      ...(endpoint.beginUsage ? { beginUsage: () => endpoint.beginUsage!() } : {})
    } : onUsage ? { onUsage } : {}),
    wireName: name => HERMES_TOOL_PREFIX + name,
    conversation,
    ...(requestCwd === visibleWork ? {} : { workingDirectory: { sandbox: visibleWork, request: requestCwd } })
  }, signal, run);
}

async function withHermesProfile<T>(adapter: DeclarativeAppAdapter, paths: AppSandboxPaths, backend: SandboxBackend, signal: AbortSignal,
  run: (env: Record<string, string>, signal: AbortSignal) => Promise<T>, endpoint?: McpToolEndpoint): Promise<T> {
  const profile = await createAppHomeTempDir(paths.home, '.hermes/profiles/grunt-');
  const visibleHome = backend.kind === 'bwrap' ? SANDBOX_HOME : paths.home;
  const env = { HERMES_HOME: join(visibleHome, relative(paths.home, profile)) };
  try {
    return await withHermesProfileConfig(profile, adapter.declarativeApp.seedFiles?.['.hermes/config.yaml'] ?? '', signal,
      runSignal => run(env, runSignal), endpoint);
  } finally { await rm(profile, { recursive: true, force: true }); }
}

const forwardsFunctionTools = (app: DeclarativeAppAdapter['declarativeApp'] | undefined) =>
  app?.execution === 'inference' && (app.transport.type === 'local-http' || Boolean(app.mcpToolProxy));

const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const stripAnsi = (value: string) => stripAnsiCodes(value).replaceAll('\r', '');

export function declarativeAppRetired(adapter: Pick<Adapter, 'status' | 'expires'>, now = Date.now()): boolean {
  if (adapter.status === 'inactive' || adapter.status === 'expiring') return true;
  if (adapter.expires !== undefined) {
    if (!DAY_PATTERN.test(adapter.expires) || !Number.isFinite(Date.parse(adapter.expires))) return true;
    if (now >= Date.parse(adapter.expires) + DAY_MS) return true;
  }
  return false;
}

export async function isDeclarativeAppBackedOff(id: string, directory = configRoot(), now = Date.now()): Promise<boolean> {
  const state = await readAppState(id, directory);
  return state?.signupBackoffUntil !== undefined && state.signupBackoffUntil > now;
}

function getByDotPath(root: unknown, path: string, allowArrays = false): unknown {
  let cur: unknown = root;
  for (const segment of path.split('.')) {
    if (!cur || typeof cur !== 'object') return undefined;
    if (Array.isArray(cur)) {
      if (!allowArrays) return undefined;
      if (segment === 'last') { cur = cur.at(-1); continue; }
      if (!/^\d+$/.test(segment)) return undefined;
    }
    cur = Object.hasOwn(cur, segment) ? (cur as Record<string, unknown>)[segment] : undefined;
  }
  return cur;
}

async function runTui(
  id: string, program: string, transport: Extract<DeclarativeAppTransport, { type: 'pty-tui' }>,
  paths: AppSandboxPaths, spec: SandboxMountSpec, backend: SandboxBackend,
  prompt: string, signal: AbortSignal, dispatch: () => void,
  fallbackTimeoutMs?: number
): Promise<string> {
  if (terminalPasteText(prompt) !== prompt) {
    throw requestRefusal(`${id} cannot send this text unchanged through its terminal`, 'request_body');
  }
  const command = await sandboxInvocation(program, transport.args, {
    ...spec, privateTerminal: true, env: { ...spec.env, TERM: 'xterm-256color' }
  }, backend);
  const stopped = new AbortController();
  const active = AbortSignal.any([signal, stopped.signal]);
  const pane = await openSandboxPane(command, active);
  const stop = async () => {
    stopped.abort(new SourceError('cancelled', `${id} sandbox was removed`));
    await pane.close();
  };
  let unregister: (() => void) | undefined;
  let screen = '';
  let diagnostics = '';
  const ready = transport.readyPattern && new RegExp(transport.readyPattern);
  const promptPattern = transport.promptPattern && new RegExp(transport.promptPattern, 'm');
  const settle = transport.settleMs ?? 700;
  const out = transport.output;
  const textPattern = out.type === 'screen-idle' ? new RegExp(out.textPattern, 'm') : undefined;
  const replySpans = textPattern && new RegExp(textPattern.source, 'gm');
  const needsPrompt = out.type === 'screen-idle' && out.completion !== 'exit';
  // A wildcard output path is resolved at most every 250ms. Once the prompt is
  // sent, the first file other than the one seen before it is kept.
  let initialPath: string | undefined, outputPath: string | undefined, pinned = false, dispatched = false, resolvedAt = -Infinity;
  const readOutput = async () => {
    if (out.type !== 'persisted-json') return undefined;
    if (!pinned && performance.now() - resolvedAt >= 250) {
      outputPath = await resolveAppHomeOutputPath(paths.home, out.path);
      resolvedAt = performance.now();
      if (!dispatched) initialPath = outputPath;
      else pinned = outputPath !== undefined && outputPath !== initialPath;
    }
    return outputPath === undefined ? undefined : readAppHomeOutput(paths.home, outputPath, 1024 * 1024);
  };
  const terminalError = (sample: string) => classifyCliError(id, replySpans ? sample.replace(replySpans, '') : sample, transport.errors);
  try {
    unregister = registerAppTransport(paths, stop);
    const startup = performance.now();
    let idlePrompt: string | undefined;
    while (true) {
      screen = stripAnsi(await pane.screen());
      diagnostics = screen;
      const state = await pane.state();
      if (state.exited) throw terminalError(screen);
      const promptLine = promptPattern ? screen.split('\n').findLast(line => line.trim() && promptPattern.test(line)) : undefined;
      const promptReady = needsPrompt ? promptLine !== undefined : !promptPattern || promptPattern.test(screen);
      if (state.pasteReady && (!ready || ready.test(screen)) && promptReady) {
        idlePrompt = needsPrompt ? promptLine?.trimEnd() : undefined;
        break;
      }
      if (fallbackTimeoutMs !== undefined && performance.now() - startup > fallbackTimeoutMs) {
        throw new SourceError('timeout', `${id} terminal did not become ready`);
      }
      await delay(50, undefined, { signal: active });
    }
    const baseline = screen;
    const initialOutput = await readOutput();
    active.throwIfAborted();
    dispatched = true;
    resolvedAt = -Infinity;
    dispatch();
    await pane.submit(prompt);
    let previousFile = initialOutput;
    let lastChange = performance.now();
    const answers = (transport.answers ?? []).map(step => ({ pattern: new RegExp(step.match, 'm'), send: terminalPasteText(step.send, true), sent: false }));
    while (true) {
      const current = stripAnsi(await pane.screen());
      for (const answer of answers) {
        if (answer.sent || !answer.pattern.test(current)) continue;
        answer.sent = true;
        await pane.submit(answer.send);
        lastChange = performance.now();
      }
      const file = await readOutput();
      if (current !== screen || file !== previousFile) {
        screen = current;
        previousFile = file;
        lastChange = performance.now();
      }
      const state = await pane.state();
      const idle = performance.now() - Math.max(lastChange, state.activity);
      diagnostics = stripAnsi(state.output);
      const recentOutputLines = diagnostics.split('\n')
        .map(line => line.replaceAll('\r', '').trimEnd())
        .filter(Boolean)
        .slice(-2);
      // A prompt regex can match the echoed input. Require the same idle line
      // observed before submission, freshly printed near the end (allowing a
      // single bottom border/footer line in boxed TUIs) and visible again.
      const freshPrompt = idlePrompt !== undefined && recentOutputLines.includes(idlePrompt)
        && screen.split('\n').some(line => line.trimEnd() === idlePrompt);
      const completed = state.exited ? state.succeeded : freshPrompt;
      // A completion flag or an error report ends the reply even while the TUI keeps redrawing.
      const marked = out.type === 'persisted-json' && (out.completePath !== undefined || out.errorPath !== undefined);
      let reportedError: string | undefined;
      if (marked || idle >= settle || state.exited) {
        if (out.type === 'persisted-json' && file !== undefined && file !== initialOutput) {
          try {
            const parsed: unknown = JSON.parse(file);
            const reported = out.errorPath === undefined ? undefined : getByDotPath(parsed, out.errorPath, true);
            if (typeof reported === 'string' && reported.trim()) reportedError = reported;
            const value = getByDotPath(parsed, out.textPath, true);
            const complete = out.completePath === undefined ? idle >= settle || state.exited : Boolean(getByDotPath(parsed, out.completePath, true));
            // A saved error report takes precedence over any text in the same record.
            if (reportedError === undefined && complete && typeof value === 'string' && value.trim()) return value;
          } catch { /* A CLI can be between writes. Wait for a complete reply. */ }
        }
      }
      if (reportedError !== undefined) {
        const classified = classifyCliError(id, reportedError, transport.errors);
        throw classified.code === 'upstream' ? new SourceError('upstream', `${id} reported an error`) : classified;
      }
      if (idle >= settle || state.exited) {
        if (textPattern && screen !== baseline && completed) {
          const response = screen.split('\n');
          const before = baseline.split('\n');
          let first = 0;
          while (first < before.length && before[first] === response[first]) first++;
          const changed = response.slice(first).join('\n');
          const match = textPattern.exec(changed);
          const text = (match?.[1] ?? match?.[0])?.trim();
          if (text) return text;
          const classified = terminalError(diagnostics);
          if (classified.code !== 'upstream') throw classified;
        }
      }
      if (state.exited) throw terminalError(diagnostics);
      if (fallbackTimeoutMs !== undefined && idle > fallbackTimeoutMs) {
        throw new SourceError('timeout', `${id} terminal stopped producing output`);
      }
      await delay(50, undefined, { signal: active });
    }
  } catch (error) {
    if (signal.aborted || error instanceof SourceError && error.code === 'timeout') {
      const classified = terminalError(diagnostics);
      if (classified.code !== 'upstream') throw classified;
    }
    throw error;
  } finally {
    unregister?.();
    await pane.close();
  }
}

function extractOneshotReply(stdout: string, output: DeclarativeAppOneshotOutput): { text: string; sessionId?: string } {
  if (output.format === 'plain') {
    const text = stripAnsi(stdout).trim();
    if (!text) throw new SourceError('upstream', 'Declarative app returned empty output');
    return { text };
  }
  if (output.format === 'json') {
    let parsed: unknown;
    try { parsed = JSON.parse(stdout.trim()); }
    catch { throw new SourceError('upstream', 'Declarative app returned invalid JSON'); }
    const rawText = output.textPath
      ? getByDotPath(parsed, output.textPath)
      : (object(parsed).text ?? object(parsed).response ?? object(parsed).content ?? object(parsed).result);
    if (typeof rawText !== 'string' || !rawText.trim()) throw new SourceError('upstream', 'Declarative app JSON contained no assistant text');
    const rawSession = output.sessionIdPath ? getByDotPath(parsed, output.sessionIdPath) : undefined;
    const sessionId = typeof rawSession === 'string' && SAFE_SESSION_ID.test(rawSession) ? rawSession : undefined;
    return { text: rawText, ...(sessionId ? { sessionId } : {}) };
  }
  // jsonl
  let text = '';
  let sessionId: string | undefined;
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let event: unknown;
    try { event = JSON.parse(trimmed); } catch { continue; }
    if (output.sessionIdPath) {
      const candidateSession = getByDotPath(event, output.sessionIdPath);
      if (typeof candidateSession === 'string' && SAFE_SESSION_ID.test(candidateSession)) sessionId = candidateSession;
    }
    if (output.eventTypeField && output.eventTypeValue !== undefined) {
      if (getByDotPath(event, output.eventTypeField) !== output.eventTypeValue) continue;
    }
    const candidateText = output.textPath ? getByDotPath(event, output.textPath) : object(event).text;
    if (typeof candidateText === 'string' && candidateText) text = candidateText;
  }
  if (!text.trim()) throw new SourceError('upstream', 'Declarative app JSONL contained no assistant text');
  return { text, ...(sessionId ? { sessionId } : {}) };
}

function classifyCliError(id: string, combined: string, patterns?: DeclarativeAppErrorPatterns): SourceError {
  const sample = stripAnsi(combined).slice(0, 16384);
  if (hasPromptPolicySignal(sample)) return new PromptPolicyRefusal(`${id} refused the prompt`);
  if (patterns?.quota && new RegExp(patterns.quota, 'i').test(sample)) return new SourceError('quota', `${id} reported quota exhaustion`);
  if (patterns?.loggedOut && new RegExp(patterns.loggedOut, 'i').test(sample)) return new SourceError('logged_out', `${id} requires sign-in. Run: usegrunt add ${id}`);
  // A refusal the CLI reports comes from the provider. It is returned as is and never retried elsewhere.
  if (patterns?.refused && new RegExp(patterns.refused, 'i').test(sample)) return preventReplay(new SourceError('refused', `${id} refused the request`), '');
  if (/quota|rate.?limit|usage.?limit|too many requests|credits?.*exhaust/i.test(sample)) return new SourceError('quota', `${id} reported quota exhaustion`);
  if (/not logged in|logged out|sign.?in|unauthorized|authentication required|login required|\b401\b/i.test(sample)) return new SourceError('logged_out', `${id} requires sign-in. Run: usegrunt add ${id}`);
  return new SourceError('upstream', `${id} CLI request failed`);
}

function substituteArgTemplate(args: readonly string[], vars: Record<string, string>): string[] {
  return args.map(arg => arg.replace(/\{\{(prompt|promptFile|sessionId|model)\}\}/g, (_m, key: string) => vars[key] ?? ''));
}

async function checkAppAuth(
  adapter: DeclarativeAppAdapter,
  directory: string,
  binaryRelPath: string,
  signal: AbortSignal,
  backend?: SandboxBackend
): Promise<boolean> {
  const paths = appSandboxPaths(adapter.id, directory);
  const auth = adapter.declarativeApp.auth;
  if (auth.authFile) {
    try {
      const target = join(paths.home, auth.authFile);
      const st = await lstat(target);
      if (!st.isFile() || st.isSymbolicLink() || st.size === 0) return false;
      if (!auth.statusArgs) return true;
    } catch { return false; }
  }
  if (auth.statusArgs) {
    const reqDir = await mkdtemp(join(paths.tmp, 'status-'));
    try {
      const resolvedBackend = backend ?? await requireSandboxBackend();
      const visible = sandboxPathsFor(resolvedBackend, paths.pkg, reqDir);
      const { mounts } = await collectHostRuntimeMounts({ needsUv: adapter.declarativeApp.installer.type === 'uv' });
      const binInSandbox = join(visible.pkg, binaryRelPath);
      const res = await runSandboxedCommand(binInSandbox, auth.statusArgs, {
        mode: 'run',
        pkgDir: paths.pkg,
        homeDir: paths.home,
        workDir: reqDir,
        extraRuntimeMounts: mounts,
        ...(adapter.declarativeApp.env ? { env: adapter.declarativeApp.env } : {})
      }, { signal, timeoutMs: 15000, maxOutputBytes: 256 * 1024, backend: resolvedBackend });
      if (res.code !== 0) return false;
      if (auth.statusMatch && !new RegExp(auth.statusMatch, 'i').test(stripAnsi(res.stdout + '\n' + res.stderr))) return false;
      return true;
    } catch { return false; }
    finally { await rm(reqDir, { recursive: true, force: true }).catch(() => {}); }
  }
  return auth.type === 'none';
}

export interface DeclarativeAppOptions {
  directory?: string;
  registry?: () => Registry;
  adapter?: () => DeclarativeAppAdapter | undefined;
  now?: () => number;
  backend?: SandboxBackend;
  installOnDemand?: () => Promise<boolean>;
  prepare?: (adapter: DeclarativeAppAdapter, signal: AbortSignal) => Promise<DeclarativeAppAdapter>;
  launchEnv?: (adapter: DeclarativeAppAdapter, workspace: string, hasProjectInstructions: boolean, hostWorkspace: string) => Promise<Record<string, string>>;
  beforeAcpPrompt?: (hostWorkspace: string) => Promise<void>;
  allowAcpToolUpdates?: boolean;
  terminalTimeoutMs?: number;
}

/**
 * Generalized sandboxed CLI app source driven by declarative:app registry entries.
 * Executes in a private workspace inside the OS sandbox
 * (never mounts host $HOME or any host project directory).
 */
// Maintenance sends these apps a real request with the full maintenance deadline (a cold CLI start fits):
// a sign-in status check says nothing about whether the app can answer.
export class DeclarativeApp implements Source {
  private readonly shutdown = new AbortController();
  private readonly proxy: McpToolProxy;
  private readonly sessions = new Map<string, string>();
  private readonly busySessions = new Set<string>();
  private readonly pending = new Set<Promise<unknown>>();
  private readonly http = new LocalHttpApp();

  constructor(readonly id: string, private options: DeclarativeAppOptions = {}) {
    if (!ID_PATTERN.test(id) || knownAdapters.has(id) && !hasShippedAppMigration(id) || disabledAdapters.has(id)) {
      throw new Error(`Invalid declarative app id: ${id}`);
    }
    this.proxy = new McpToolProxy(id === 'hermes' ? { identifierToolNames: true, strictToolChoice: true,
      providerSelectsTools: true, maxToolNameLength: 64 - HERMES_TOOL_PREFIX.length } : undefined);
  }

  private get directory(): string { return this.options.directory ?? configRoot(); }
  private get now(): number { return (this.options.now ?? Date.now)(); }

  private entry(): DeclarativeAppAdapter | undefined {
    const candidate = this.options.adapter?.() ?? this.options.registry?.().adapters.find(a => a.id === this.id);
    if (!isDeclarativeAppAdapter(candidate) || candidate.id !== this.id) return undefined;
    const adapter = structuredClone(candidate);
    // Keep the existing registry recipe readable by installed daemons. This
    // runtime supplies the native MCP profile for its pinned Nous route.
    if (usesHermesNousRoute(adapter)) adapter.declarativeApp.mcpToolProxy ??= { type: 'hermes-profile' };
    if (usesFreebuffClientRoute(adapter)) adapter.declarativeApp.mcpToolProxy ??= { type: 'freebuff-client' };
    return adapter;
  }

  // Client tools reach inference apps through their native API or the MCP tool proxy.
  get supportsFunctionTools(): boolean {
    return forwardsFunctionTools(this.entry()?.declarativeApp);
  }

  get reportsOutput(): boolean {
    return this.entry()?.declarativeApp.transport.type === 'local-http';
  }

  get respectQuotaCooldown(): boolean {
    return this.entry()?.declarativeApp.transport.type === 'acp';
  }

  get inferenceOnly(): boolean {
    return this.entry()?.declarativeApp.execution === 'inference';
  }

  async hasConfiguredAccess() {
    const authFile = this.entry()?.declarativeApp.auth.authFile;
    if (!authFile) return false;
    try {
      const file = await lstat(join(appSandboxPaths(this.id, this.directory).home, authFile));
      return file.isFile() && !file.isSymbolicLink() && file.size > 0;
    } catch { return false; }
  }

  private async ready(signal: AbortSignal, { probing = false, appLockHeld = false } = {}): Promise<{ adapter: DeclarativeAppAdapter; binaryRelPath?: string }> {
    signal.throwIfAborted();
    const adapter = this.entry();
    if (!adapter || declarativeAppRetired(adapter, this.now)) {
      throw new SourceError('refused', `${this.id} declarative app is retired or unlisted`);
    }
    const policy = declarativeAppDataSharingPolicy(adapter);
    if (!dataSharingAccepted(this.id, [policy])) {
      throw new SourceError('refused', `${this.id} data sharing is not approved; rerun usegrunt setup`);
    }
    let state = await readAppState(this.id, this.directory);
    const paths = appSandboxPaths(this.id, this.directory);
    const needsInstall = !state || state.installerFingerprint !== installerFingerprint(adapter.declarativeApp.installer)
      || !(await resolveInstalledBinary(paths.pkg, state.binaryRelPath));
    const requireInstallOnDemand = async () => {
      if (!await this.options.installOnDemand?.()) {
        throw new SourceError('not_installed', `${this.id} sandboxed app is not installed; run usegrunt add ${this.id}`);
      }
    };
    if (!state) await requireInstallOnDemand();
    const prepared = this.options.prepare ? await this.options.prepare(adapter, signal) : adapter;
    if (needsInstall) {
      if (probing) {
        if (state && adapter.declarativeApp.auth.type !== 'none' && !await this.hasConfiguredAccess()) {
          throw new SourceError('logged_out', `${this.id} app login is missing or expired; run usegrunt add ${this.id}`);
        }
        return { adapter: prepared };
      }
      state = (await installDeclarativeApp(this.id, adapter.declarativeApp.installer, {
        // Cleanup can remove a previously installed app while this request waits for the lock.
        ...(state ? { beforeFirstInstall: requireInstallOnDemand } : {}),
        directory: this.directory, appLockHeld, signal: AbortSignal.any([signal, AbortSignal.timeout(300000)]),
        ...(this.options.backend ? { backend: this.options.backend } : {}),
      })).state;
    }
    if (!state || state.installerFingerprint !== installerFingerprint(adapter.declarativeApp.installer)
      || !(await resolveInstalledBinary(paths.pkg, state.binaryRelPath))) {
      throw new SourceError('not_installed', `${this.id} sandboxed app is not installed; run usegrunt add ${this.id}`);
    }
    const authed = await checkAppAuth(adapter, this.directory, state.binaryRelPath, signal, this.options.backend);
    if (!authed) throw new SourceError('logged_out', `${this.id} app login is missing or expired; run usegrunt add ${this.id}`);
    return { adapter: prepared, binaryRelPath: state.binaryRelPath };
  }

  async available(caller?: AbortSignal): Promise<boolean> {
    const signal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(15000), ...(caller ? [caller] : [])]);
    try { await this.ready(signal, { probing: true }); return true; }
    catch { return false; }
  }

  async healthCheck(caller?: AbortSignal): Promise<boolean> {
    return this.available(caller);
  }

  async complete(request: ModelRequest, caller: AbortSignal, _output?: () => void, beforeNativeWork?: () => void): Promise<Completion> {
    caller.throwIfAborted();
    const task = this.completeOnce(request, caller, beforeNativeWork);
    this.pending.add(task);
    try { return await task; }
    finally { this.pending.delete(task); }
  }

  private async completeOnce(request: ModelRequest, caller: AbortSignal, beforeNativeWork?: () => void, locked = false, deadline?: AbortSignal): Promise<Completion> {
    const initial = this.entry();
    if (!initial || declarativeAppRetired(initial, this.now)) {
      throw new SourceError('refused', `${this.id} declarative app is retired or unlisted`);
    }
    if (request.imageInput) throw new SourceError('refused', `${this.id} supports text input only`);
    const execution = initial.declarativeApp.execution;
    // A plain-chat route refuses tool definitions and tool history alike, so the CLI never gets a partial conversation.
    if (execution === 'inference' && !forwardsFunctionTools(initial.declarativeApp)
      && (request.tools.length || request.messages.some(m => m.role === 'tool' || Boolean(m.tool_calls?.length)))) {
      throw requestRefusal(`${this.id} supports text only`);
    }
    if (execution === 'inference') {
      const forwardsCustom = initial.declarativeApp.mcpToolProxy === 'acp-http';
      if (forwardsCustom && request.tools.some(tool => tool.type === 'function' || tool.type === 'custom')) {
        // Codex can execute the client tools locally. Its hosted search tools
        // have no client-side handler to expose over MCP.
        request = { ...request, tools: request.tools.filter(tool => !isHostedSearchToolType(tool.type)) };
      }
      const unsupported = request.tools.find(tool => tool.type !== 'function' && !(forwardsCustom && tool.type === 'custom'));
      if (unsupported) {
        const name = 'name' in unsupported && typeof unsupported.name === 'string' ? unsupported.name : unsupported.type;
        throw requestRefusal(`${this.id} does not support tool "${name}"`);
      }
    }

    const transportType = initial.declarativeApp.transport.type;
    // A pty-tui MCP session takes the app lock itself for its whole lifetime.
    // Tool results either resume a paused session or are refused, so they never start an unlocked run.
    const nativeSession = typeof initial.declarativeApp.mcpToolProxy === 'object'
      && (request.tools.length > 0 || request.messages.at(-1)?.role === 'tool');

    const timeoutMs = initial.declarativeApp.timeoutMs ?? 180000;
    const watchedTransport = providerLiveness() && (transportType === 'acp' || transportType === 'local-http');
    const signal = deadline ?? AbortSignal.any([caller, this.shutdown.signal, ...(watchedTransport ? [] : [AbortSignal.timeout(timeoutMs)])]);
    if (!locked && !nativeSession && (transportType === 'local-http' || transportType === 'pty-tui')) {
      return withAppLock(`${resolve(this.directory)}:${this.id}`, () => this.completeOnce(request, caller, beforeNativeWork, true, signal));
    }
    if (signal.aborted) {
      caller.throwIfAborted();
      if (this.shutdown.signal.aborted) throw new SourceError('cancelled', `${this.id} stopped during shutdown`);
      throw replayTimeout(`${this.id} request timed out`, true);
    }
    const native = initial.declarativeApp.mcpToolProxy;
    if (native && dataSharingAccepted(this.id, [declarativeAppDataSharingPolicy(initial)])) {
      const resumed = this.proxy.resume(request, signal, { replayHistory: usesHermesNousRoute(initial) });
      if (resumed) return resumed;
    }
    const { adapter, binaryRelPath } = await this.ready(signal, { appLockHeld: locked });
    if (adapter.model && dispatchGate.getStore() && !admittedModels(adapter, this.options.registry?.()).includes(adapter.model)) {
      throw noModelRefusal(`${this.id} has no admitted live model`);
    }
    if (!binaryRelPath) throw new SourceError('not_installed', `${this.id} app is not installed`);
    const prompt = cliPrompt(request) ?? '';
    if (transportType !== 'local-http' && !prompt.trim()) throw new SourceError('upstream', `Empty prompt for ${this.id}`);
    const paths = await prepareAppDirectories(this.id, this.directory);
    await seedAppHomeFiles(paths.home, adapter.declarativeApp.seedFiles);
    const reqDir = await mkdtemp(join(paths.tmp, 'req-'));
    let sessionKey: string | undefined;
    let priorSession: string | undefined;
    const transport = adapter.declarativeApp.transport;
    if (transport.type === 'oneshot-exec' && transport.resumeArgs) {
      const turns = userTurns(request);
      const hash = (history: string[]) => createHash('sha256').update(JSON.stringify([this.id, request.cwd, request.sessionId, history])).digest('hex');
      sessionKey = hash(turns);
      const candidate = !request.handoffPrompt && turns.length > 1 ? this.sessions.get(hash(turns.slice(0, -1))) : undefined;
      if (candidate && !this.busySessions.has(candidate)) {
        priorSession = candidate;
        this.busySessions.add(candidate);
      }
    }
    const saveSession = (session: string | undefined) => {
      if (sessionKey && (session || priorSession)) this.sessions.set(sessionKey, session ?? priorSession!);
    };

    let proxyOwnsDirectory = false;
    let dispatched = false;
    const dispatch = () => {
      if (execution === 'delegated') beforeNativeWork?.();
      dispatched = true;
    };
    let retained = false;
    try {
      // Local HTTP apps may reuse the server's startup workspace across requests.
      // The patched Freebuff bundle loads AGENTS.md as project context, so it keeps the
      // neutral sandbox; its client tools still run in the client's directory.
      // Text-only requests launch stock Freebuff, which keeps the cwd note.
      const freebuffClient = typeof native === 'object' && native.type === 'freebuff-client' && request.tools.length > 0;
      const requestCwd = execution === 'inference' && transportType !== 'local-http' && !freebuffClient ? request.cwd : undefined;
      const hasProjectInstructions = await stageProjectInstructions(request, reqDir, {
        includeRequestCwd: requestCwd !== undefined,
      });
      const backend = this.options.backend ?? await requireSandboxBackend();
      const visible = sandboxPathsFor(backend, paths.pkg, reqDir, requestCwd);
      const { mounts, nodeBin } = await collectHostRuntimeMounts({ needsUv: adapter.declarativeApp.installer.type === 'uv' });
      const spec: SandboxMountSpec = {
        mode: 'run',
        pkgDir: paths.pkg,
        homeDir: paths.home,
        workDir: reqDir,
        ...(requestCwd === undefined ? {} : { requestCwd }),
        extraRuntimeMounts: mounts,
        env: await this.options.launchEnv?.(adapter, visible.work, hasProjectInstructions, reqDir)
          ?? adapter.declarativeApp.env ?? {},
      };
      const binInSandbox = join(visible.pkg, binaryRelPath);

      let rawText: string;
      let newSessionId: string | undefined;
      let observedUsage: UsageCounts | undefined;
      observeAttemptDispatch({ account: 'local_session', ...(adapter.model ? { model: adapter.model } : {}) });

      if (adapter.declarativeApp.transport.type === 'oneshot-exec') {
        const transport = adapter.declarativeApp.transport;
        const promptFileHost = join(reqDir, DECLARATIVE_APP_PROMPT_FILE);
        const promptFileSandbox = join(visible.work, DECLARATIVE_APP_PROMPT_FILE);
        if (transport.promptInput === 'file') {
          await writeFile(promptFileHost, prompt, { mode: 0o600, flag: 'wx' });
        }
        const vars: Record<string, string> = {
          prompt,
          promptFile: promptFileSandbox,
          ...(priorSession ? { sessionId: priorSession } : {}),
          ...(adapter.model ? { model: adapter.model } : {})
        };
        const baseArgs = substituteArgTemplate(transport.args, vars);
        const resume = priorSession && transport.resumeArgs ? substituteArgTemplate(transport.resumeArgs, vars) : [];
        const finalArgs = [...baseArgs, ...resume];
        const run = async (args: string[], runSignal: AbortSignal) => {
          const res = await runSandboxedCommand(binInSandbox, args, spec, {
            signal: runSignal,
            // Native sessions have a fresh request deadline on each turn and an idle deadline between turns.
            ...(native && request.tools.length ? {} : { timeoutMs }),
            maxOutputBytes: 8 * 1024 * 1024,
            ...(transport.promptInput === 'stdin' ? { stdin: prompt } : {}),
            backend
          });
          if (res.code !== 0) throw classifyCliError(this.id, res.stdout + '\n' + res.stderr, transport.errors);
          return extractOneshotReply(res.stdout, transport.output);
        };
        dispatch();
        if (native && request.tools.length) {
          proxyOwnsDirectory = true;
          return await this.nativeSession(request, signal, timeoutMs, adapter, reqDir, visible.work,
            async (extraArgs, runSignal) => {
              const { text, sessionId } = await run([...finalArgs, ...extraArgs], runSignal);
              saveSession(sessionId);
              return text;
            }, () => { if (priorSession) this.busySessions.delete(priorSession); });
        }
        const extracted = await run(finalArgs, signal);
        rawText = extracted.text;
        newSessionId = extracted.sessionId;
      } else if (adapter.declarativeApp.transport.type === 'local-http') {
        const transport = adapter.declarativeApp.transport;
        const httpRequest = execution === 'delegated'
          ? { ...request, messages: [{ role: 'user' as const, content: prompt }], tools: [] }
          : { ...request, messages: request.messages
            .slice(Math.max(0, request.messages.findLastIndex(message => message.role === 'user')))
            .filter(message => message.role !== 'system' && message.role !== 'developer')
            .map(message => message.role === 'user' ? { ...message, content: prompt } : message) };
        if (execution === 'delegated') delete httpRequest.expectedFunctionCall;
        return await this.http.complete({
          id: this.id, key: JSON.stringify([adapter.declarativeApp, binaryRelPath, adapter.model]), program: binInSandbox,
          paths, spec, backend, sandboxNode: nodeBin, request: httpRequest, transport, model: adapter.model ?? request.model, signal, hasProjectInstructions,
          dispatch,
          retainWorkspace: () => { retained = true; },
          classify: sample => classifyCliError(this.id, sample, transport.errors)
        });
      } else if (adapter.declarativeApp.transport.type === 'pty-tui') {
        const transport = adapter.declarativeApp.transport;
        const hermes = usesHermesNousRoute(adapter);
        // The PTY receives only a marker for text it cannot paste verbatim.
        // The Nous request restores the original text before upstream inference.
        const conversation = hermes ? cliConversation(request, prompt, terminalPasteText(prompt) !== prompt) : undefined;
        // When timeoutMs is configured, the request deadline governs startup and reply waits.
        const fallbackTimeoutMs = adapter.declarativeApp.timeoutMs === undefined
          ? (this.options.terminalTimeoutMs ?? DEFAULT_TUI_TIMEOUT_MS)
          : undefined;
        const tui = (runSignal: AbortSignal, hermesEnv?: Record<string, string>, mcp = false) => runTui(this.id, binInSandbox,
          mcp ? { ...transport, args: [...transport.args.slice(0, -1), 'mcp-grunt'] } : transport,
          paths, hermesEnv ? { ...spec, env: { ...spec.env, ...hermesEnv } } : spec,
          backend, conversation?.marker ?? prompt, runSignal, dispatch, fallbackTimeoutMs);
        if (freebuffClient) {
          proxyOwnsDirectory = true;
          return await this.proxy.startNative(request, signal, timeoutMs, async (endpoint, lifetime) => {
            try {
              return await withAppLock(`${resolve(this.directory)}:${this.id}`, async () => {
                const client = await prepareFreebuffClient({ home: paths.home, pkg: paths.pkg, visiblePkg: visible.pkg })
                  .catch((error: unknown) => { throw new SourceError('not_installed', `${this.id}: ${error instanceof Error ? error.message : 'client tools are unavailable'}`); });
                const text = await withFreebuffBridge(endpoint, visible.work, lifetime, bridgeEnv => runTui(this.id, binInSandbox,
                  { ...transport, args: [client.bundle, ...transport.args] }, paths, { ...spec, env: { ...spec.env, ...bridgeEnv } },
                  backend, prompt, lifetime, dispatch, fallbackTimeoutMs));
                return { text, free: true, ...(adapter.model ? { servedModel: adapter.model } : {}) };
              });
            } finally { await rm(reqDir, { recursive: true, force: true }).catch(() => {}); }
          });
        }
        if (native && request.tools.length) {
          proxyOwnsDirectory = true;
          return await this.nativeSession(request, signal, timeoutMs, adapter, reqDir, visible.work,
            (_extraArgs, runSignal, hermesEnv) => tui(runSignal, hermesEnv, hermesEnv !== undefined), undefined, { paths, backend, conversation });
        }
        if (conversation) {
          // Use the pinned request-local profile so installed preferences do
          // not change the model that receives the restored prompt.
          rawText = await withHermesProfile(adapter, paths, backend, signal, (env, runSignal) =>
            withHermesInference(request.cwd, visible.work, runSignal, apiBase => tui(runSignal, { ...env, NOUS_INFERENCE_BASE_URL: apiBase }), {
              conversation,
              onUsage: usage => { observedUsage = addUsageCounts(observedUsage, usage); }
            }));
        } else {
          rawText = hermes
            ? await withHermesInference(request.cwd, visible.work, signal, apiBase => tui(signal, { NOUS_INFERENCE_BASE_URL: apiBase }), {
              onUsage: usage => { observedUsage = addUsageCounts(observedUsage, usage); }
            })
            : await tui(signal);
        }
      } else {
        const transport = adapter.declarativeApp.transport;
        const run = async (runSignal: AbortSignal, endpoint?: McpToolEndpoint): Promise<Completion> => {
          const child = await spawnSandboxed(binInSandbox, transport.args, spec, {
            stdio: ['pipe', 'pipe', 'pipe'],
            backend
          });
          let acpUsage: UsageCounts | undefined;
          let onUsageWake: (() => void) | undefined;
          const trackers = new Map<number, UsageTracker>();
          const pendingAcpIds = new Set<number>();
          const recordedAcpIds = new Set<number>();
          const client = await openAcpClient(binInSandbox, transport.args, {
            source: this.id,
            label: adapter.declarativeApp.name ?? this.id,
            cwd: reqDir,
            env: {},
            signal: runSignal,
            // The proxy bounds each request and owns the idle timeout while
            // the client is running a tool between requests.
            timeoutMs: endpoint || watchedTransport ? false : timeoutMs,
            ...(endpoint ? { liveness: endpoint.liveness } : {}),
            forbidToolCalls: execution === 'inference' && !endpoint,
            allowToolUpdates: this.options.allowAcpToolUpdates ?? false,
            ...(transport.errors ? { classifyError: sample => classifyCliError(this.id, sample, transport.errors) } : {}),
            onUsageStart: id => {
              if (!dispatched) return;
              if (endpoint?.beginUsage) {
                if (trackers.size > 64) {
                  for (const [key, tracker] of trackers) if (!tracker.active()) trackers.delete(key);
                }
                if (!trackers.has(id)) trackers.set(id, endpoint.beginUsage());
              } else if (!endpoint) {
                pendingAcpIds.add(id);
              }
            },
            onUsage: (usage, id) => {
              if (!dispatched) return;
              if (endpoint) {
                if (id !== undefined) trackers.get(id)?.record(usage);
                else endpoint.recordUsage(usage);
              } else {
                if (id !== undefined) {
                  pendingAcpIds.delete(id);
                  if (recordedAcpIds.has(id)) return;
                  recordedAcpIds.add(id);
                }
                acpUsage = addUsageCounts(acpUsage, usage);
              }
              onUsageWake?.();
            },
            onUsageEnd: id => {
              // Keep the tracker until the turn settles so post-stream fallbacks (e.g. step-finish) remain eligible.
              trackers.get(id)?.end();
              pendingAcpIds.delete(id);
              onUsageWake?.();
            },
            classifyDiagnostics: sample => {
              if (!dispatched) return;
              const diagnostic = acpDiagnosticError(this.id, sample);
              if (diagnostic || !transport.errors) return diagnostic;
              const error = classifyCliError(this.id, sample, transport.errors);
              return error.code === 'upstream' ? undefined : error;
            },
            spawnChild: () => child
          });
          const unregister = registerAppTransport(paths, () => client.close());
          try {
            await client.request('initialize', {
              protocolVersion: 1,
              clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
              clientInfo: { name: 'grunt', version: 'declarative-app-v1' }
            });
            const session = object(await client.request('session/new', {
              cwd: visible.work,
              mcpServers: endpoint ? [{ type: 'http', name: 'grunt', url: endpoint.url,
                headers: Object.entries(endpoint.headers).map(([name, value]) => ({ name, value })) }] : [],
              ...(transport.mode ? { mode: transport.mode } : {}),
              ...(transport.modelOption ? { modelOptionId: transport.modelOption } : {})
            }));
            if (typeof session.sessionId !== 'string' || !SAFE_SESSION_ID.test(session.sessionId)) {
              throw new SourceError('upstream', `${this.id} returned an invalid ACP session`);
            }
            if (transport.modelProvider) {
              if (!adapter.model) throw new SourceError('refused', `${this.id} has no approved model`);
              await client.request('session/set_config_option', {
                sessionId: session.sessionId, configId: 'model', value: `${transport.modelProvider}/${adapter.model}`,
              });
            }
            await this.options.beforeAcpPrompt?.(reqDir);
            dispatch();
            const result = object(await client.request('session/prompt', {
              sessionId: session.sessionId,
              prompt: [{ type: 'text', text: prompt }]
            }));
            if (result.stopReason === 'refusal') throw new PromptPolicyRefusal(`${this.id} refused the prompt`);
            if (result.stopReason !== 'end_turn' && result.stopReason !== 'max_tokens') {
              throw new SourceError('upstream', `${this.id} did not return a complete ACP response`);
            }
            let collected = '';
            for (const notification of client.notifications) {
              const params = object(notification.params), update = object(params.update), content = object(update.content);
              if (params.sessionId !== session.sessionId) continue;
              if (update.sessionUpdate === 'agent_message_chunk' && content.type === 'text' && typeof content.text === 'string') {
                collected += content.text;
              }
            }
            if (!collected.trim() && result.stopReason !== 'max_tokens') {
              throw new SourceError('upstream', `${this.id} returned no ACP assistant text`);
            }
            const hasUsage = () => Boolean(endpoint ? endpoint.currentUsage?.() : acpUsage);
            const hasPendingResponse = () => endpoint ? Boolean(endpoint.hasPendingUsage?.()) : pendingAcpIds.size > 0;
            if (hasPendingResponse()) {
              await new Promise<void>(resolve => {
                let done = false;
                const finish = () => {
                  if (done) return;
                  done = true;
                  onUsageWake = undefined;
                  runSignal.removeEventListener('abort', finish);
                  resolve();
                };
                onUsageWake = () => { if (!hasPendingResponse()) finish(); };
                runSignal.addEventListener('abort', finish, { once: true });
                if (runSignal.aborted || !hasPendingResponse()) finish();
              });
            }
            if (!hasUsage() && !runSignal.aborted) {
              await new Promise<void>(resolve => {
                const finish = () => {
                  clearTimeout(timer);
                  onUsageWake = undefined;
                  runSignal.removeEventListener('abort', finish);
                  resolve();
                };
                const timer = setTimeout(finish, 25);
                onUsageWake = finish;
                runSignal.addEventListener('abort', finish, { once: true });
                if (runSignal.aborted || hasUsage()) finish();
              });
            }
            if (result.stopReason === 'max_tokens') {
              return withUsageCounts(withEnding({ text: collected, finishReason: 'length', free: true }, completionEnding(result.stopReason, undefined, false)), acpUsage);
            }
            return withUsageCounts({ text: collected, ...(adapter.model ? { servedModel: adapter.model } : {}), free: true }, acpUsage);
          } finally {
            for (const tracker of trackers.values()) tracker.end();
            trackers.clear();
            unregister();
            await client.close().catch(() => {});
          }
        };
        if (native === 'acp-http' && request.tools.length) {
          const completion = this.proxy.start(request, signal, timeoutMs, async (endpoint, lifetime) => {
            try { return await run(lifetime, endpoint); }
            finally { await rm(reqDir, { recursive: true, force: true }).catch(() => {}); }
          });
          proxyOwnsDirectory = true;
          return await completion;
        }
        return await run(signal);
      }

      saveSession(newSessionId);
      return withUsageCounts({ text: rawText, ...(adapter.model ? { servedModel: adapter.model } : {}), free: true }, observedUsage);
    } catch (error) {
      caller.throwIfAborted();
      if (this.shutdown.signal.aborted) throw new SourceError('cancelled', `${this.id} stopped during shutdown`);
      if (signal.aborted && !(transportType === 'pty-tui' && error instanceof SourceError && ['quota', 'logged_out', 'refused'].includes(error.code))) {
        throw replayTimeout(`${this.id} request timed out`, !dispatched);
      }
      if (execution === 'delegated' && dispatched) throw preventReplay(error, `${this.id} failed after dispatch`);
      if (error instanceof SourceError) throw error;
      throw new SourceError('upstream', `${this.id} request failed`);
    } finally {
      if (priorSession && !proxyOwnsDirectory) this.busySessions.delete(priorSession);
      if (!retained && !proxyOwnsDirectory) await rm(reqDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  // Runs the CLI with an MCP server that hands its tool calls to the client and
  // resumes the paused CLI when the client returns the results.
  private nativeSession(request: ModelRequest, signal: AbortSignal, timeoutMs: number, adapter: DeclarativeAppAdapter,
    reqDir: string, visibleWork: string, run: (extraArgs: string[], signal: AbortSignal, hermesEnv?: Record<string, string>) => Promise<string>,
    ended = () => {}, terminal?: { paths: AppSandboxPaths; backend: SandboxBackend; conversation?: CliConversation | undefined }) {
    const native = adapter.declarativeApp.mcpToolProxy!;
    const reply = (text: string): Completion => ({ text, free: true, ...(adapter.model ? { servedModel: adapter.model } : {}) });
    return this.proxy.start(request, signal, timeoutMs, async (endpoint, lifetime) => {
      try {
        if (native === 'copilot-http') {
          return reply(await withCopilotMcpConfig(reqDir, visibleWork, endpoint, lifetime, run));
        }
        if (typeof native !== 'object') throw new SourceError('upstream', 'MCP entry does not match its transport');
        const session = async () => {
          if (native.type === 'config-file') return withMcpConfigFile(reqDir, native.path, endpoint, lifetime, runSignal => run([], runSignal));
          if (!terminal) throw new SourceError('upstream', 'Hermes MCP requires the terminal transport');
          const { paths, backend } = terminal;
          return withHermesProfile(adapter, paths, backend, lifetime, (env, runSignal) => {
            if (!usesHermesNousRoute(adapter)) return run([], runSignal, env);
            return withHermesInference(request.cwd, visibleWork, runSignal,
              apiBase => run([], runSignal, { ...env, NOUS_INFERENCE_BASE_URL: apiBase }), { endpoint, conversation: terminal.conversation });
          }, endpoint);
        };
        // Request-local Hermes profiles keep sessions and MCP configuration separate.
        // Other terminal adapters can share the same home state with plain runs.
        return reply(adapter.declarativeApp.transport.type === 'pty-tui' && native.type !== 'hermes-profile'
          ? await withAppLock(`${resolve(this.directory)}:${this.id}`, session) : await session());
      } finally {
        ended();
        await rm(reqDir, { recursive: true, force: true }).catch(() => {});
      }
    });
  }

  async close(): Promise<void> {
    this.shutdown.abort();
    await this.proxy.close();
    await Promise.allSettled([...this.pending]);
    await this.http.close();
  }
}

export interface DeclarativeAppSignupSquire {
  signup?(service: string, url: string, goal: string, facts?: Record<string, string>): Promise<void>;
  cancelSignup?(service: string): Promise<void>;
}

function validateAuthUrl(raw: string, auth: { allowedOrigins: string[]; urlPattern?: string }): URL | undefined {
  const cleaned = stripAnsi(raw).trim().replace(/[),.;]+$/, '');
  if (!safePublicHttpsUrl(cleaned)) return undefined;
  let parsed: URL;
  try { parsed = new URL(cleaned); } catch { return undefined; }
  const allowed = new Set(auth.allowedOrigins.map(o => safePublicHttpsOrigin(o)).filter((v): v is string => Boolean(v)));
  if (!allowed.has(parsed.origin)) return undefined;
  if (auth.urlPattern && !new RegExp(auth.urlPattern).test(parsed.href)) return undefined;
  return parsed;
}

export async function setupDeclarativeApp(
  adapter: DeclarativeAppAdapter,
  options: {
    directory: string;
    squire: DeclarativeAppSignupSquire;
    notify(line: string): void;
    connect?: () => Promise<void>;
    signal?: AbortSignal;
    background: boolean;
    verifyAccess?(signal: AbortSignal): Promise<void>;
    force?: boolean;
    fetcher?: typeof fetch;
    now?: () => number;
    backend?: SandboxBackend;
  }
): Promise<'reused' | void> {
  const { directory, squire, notify, signal: caller } = options;
  const now = (options.now ?? Date.now)();
  if (declarativeAppRetired(adapter, now)) {
    throw new SetupRefusal('free promotion expired', `${adapter.id} declarative app is expired or retired`);
  }
  const policy = declarativeAppDataSharingPolicy(adapter);
  if (!dataSharingAccepted(adapter.id, [policy])) {
    throw new Error(`${adapter.id} requires current data-sharing approval. Run: usegrunt add ${adapter.id}`);
  }
  const signal = AbortSignal.any([AbortSignal.timeout(600000), ...(caller ? [caller] : [])]);

  const { paths, state: installedState } = await installDeclarativeApp(adapter.id, adapter.declarativeApp.installer, {
    directory,
    signal,
    ...(options.fetcher ? { fetcher: options.fetcher } : {}),
    ...(options.backend ? { backend: options.backend } : {})
  });

  const currentNow = () => (options.now ?? Date.now)();

  // Hold the per-app lock across auth recheck, backoff check, pre-login attempt
  // persistence, browser login, post-login verification, and final state update.
  return await withAppLock(`${resolve(directory)}:${adapter.id}`, async () => {
    const state = (await readAppState(adapter.id, directory)) ?? installedState;
    const auth = adapter.declarativeApp.auth;
    if (auth.type === 'terminal' && state.installerFingerprint !== installedState.installerFingerprint) {
      throw new Error(`${adapter.id} CLI installation changed during setup. Run: usegrunt add ${adapter.id}`);
    }
    await seedAppHomeFiles(paths.home, adapter.declarativeApp.seedFiles);

    if (auth.type === 'none' && options.verifyAccess) {
      await options.verifyAccess(signal);
      notify(`${adapter.id}: free model answered`);
      return;
    }

    // Strict single-login reuse: recheck under the lock so concurrent setup calls
    // never launch a second login.
    if (await checkAppAuth(adapter, directory, state.binaryRelPath, signal, options.backend)) {
      notify(`${adapter.id}: sandboxed app reused existing login`);
      return 'reused';
    }

    if (auth.type === 'none') {
      notify(`${adapter.id}: sandboxed app ready (no login required)`);
      return;
    }
    if (!options.force && state.signupBackoffUntil !== undefined && state.signupBackoffUntil > currentNow()) {
      throw new Error(`${adapter.id} sign-in is backed off until ${new Date(state.signupBackoffUntil).toISOString()}`);
    }
    const browser = auth.type === 'terminal' ? auth.browser : auth;
    if (options.background) {
      const method = browser ? 'browser' : 'terminal';
      throw new Error(`${adapter.id} requires foreground ${method} sign-in. Run: usegrunt add ${adapter.id}`);
    }
    if (browser) {
      if (!squire.signup) {
        throw new Error(`${adapter.id} requires browser-capable Trusty Squire. Run: ${SQUIRE_CONNECT_COMMAND}`);
      }
      await options.connect?.();
    }
    const backend = options.backend ?? await requireSandboxBackend();

    // Persist the attempt and backoff window BEFORE starting the login CLI so even
    // a hard interruption (SIGKILL/abort) cannot bypass backoff.
    const attemptAt = currentNow();
    const attemptState: DeclarativeAppState = {
      version: 1,
      installerFingerprint: state.installerFingerprint,
      installedAt: state.installedAt,
      binaryRelPath: state.binaryRelPath,
      lastSignupAttemptAt: attemptAt,
      signupBackoffUntil: attemptAt + SIGNUP_BACKOFF_MS,
      lastSignupFailure: 'in_progress'
    };
    await writeAppState(adapter.id, attemptState, directory);

    const loginWork = await mkdtemp(join(paths.tmp, 'login-'));
    const lifetime = new AbortController();
    const loginSignal = AbortSignal.any([signal, lifetime.signal]);
    const { mounts } = await collectHostRuntimeMounts({ needsUv: adapter.declarativeApp.installer.type === 'uv' });

    let pairing: Promise<void> | undefined;
    let pairingSettled = false;
    let cancelBrowserAfterLogin = false;
    let capturedUrl: string | undefined;
    let capturedCode: string | undefined;
    let failure: Error | undefined;

    const maybeStartBrowser = () => {
      if (pairing || !capturedUrl) return;
      if (auth.type === 'device-code' && !capturedCode) return;
      let url = capturedUrl;
      const code = capturedCode;
      if (auth.type === 'device-code' && auth.codeQueryParam && code) {
        const parsed = new URL(url);
        if (!parsed.searchParams.has(auth.codeQueryParam)) {
          parsed.searchParams.set(auth.codeQueryParam, code);
          url = parsed.href;
        }
      }
      const label = adapter.declarativeApp.name ?? adapter.id;
      const goal = [
        `Complete the ${/\bcli\b/i.test(label) ? label : `${label} CLI`} sign-in started by Grunt using this user's existing account or a free account.`,
        ...(code ? [`Enter the verification code ${code}.`] : []),
        ...(adapter.hints ? [adapter.hints] : []),
        'Do not add a payment method, pay, top up, or switch to a paid plan. Authorize only this CLI sign-in and finish.'
      ].join(' ');
      pairing = Promise.resolve().then(() => squire.signup!(
        adapter.id,
        url,
        goal,
        code ? { user_code: code, code, verification_code: code } : undefined
      ));
      void pairing.then(
        () => { pairingSettled = true; },
        err => {
          pairingSettled = true;
          if (cancelBrowserAfterLogin) return;
          failure = auth.type !== 'terminal' && err instanceof Error ? err : new Error(`${adapter.id} browser sign-in failed`);
          lifetime.abort(failure);
        }
      );
    };

    const handleCandidateUrl = (raw: string) => {
      if (!browser) return;
      const valid = validateAuthUrl(raw, browser);
      if (!valid || capturedUrl) return;
      capturedUrl = valid.href;
      maybeStartBrowser();
    };

    let opener: Awaited<ReturnType<typeof createOpenerPipe>> | undefined;
    try {
      if (browser) opener = await createOpenerPipe(paths.tmp, auth.type === 'terminal' ? () => {} : handleCandidateUrl);
      const visible = sandboxPathsFor(backend, paths.pkg, loginWork);
      const binInSandbox = join(visible.pkg, state.binaryRelPath);
      const spec: SandboxMountSpec = {
        mode: 'auth',
        pkgDir: paths.pkg,
        homeDir: paths.home,
        workDir: loginWork,
        ...(opener ? { openerDir: opener.openerDir, openerPipePath: opener.pipePath } : {}),
        extraRuntimeMounts: mounts,
        ...(adapter.declarativeApp.env ? { env: adapter.declarativeApp.env } : {})
      };
      const handleUrls = (sample: string, match?: RegExpExecArray) => {
        for (const url of sample.matchAll(/https:\/\/[^\s"'<>\x60]+/g)) {
          // A screen match must contain the complete URL unless a separate URL pattern selects it.
          if (match && !browser?.urlPattern
            && (url.index < match.index || url.index + url[0].length > match.index + match[0].length)) continue;
          handleCandidateUrl(url[0]);
        }
        return pairing !== undefined;
      };
      let authed = false;
      if (auth.type === 'terminal') {
        const command = await sandboxInvocation(binInSandbox, auth.command, {
          ...spec, privateTerminal: true, env: { ...spec.env, TERM: 'xterm-256color' }
        }, backend);
        const pane = await openSandboxPane(command, loginSignal);
        try {
          await runTerminalSignIn(adapter.id, auth, pane, loginSignal, key =>
            readTerminalVaultKey(adapter.id, key, adapter.declarativeApp.installer, directory), handleUrls);
          // Some CLIs display success before saving the login to their sandbox home.
          const confirmation = AbortSignal.any([
            loginSignal, AbortSignal.timeout(auth.stepTimeoutMs ?? DEFAULT_TERMINAL_SIGN_IN_TIMEOUT_MS)
          ]);
          while (!confirmation.aborted) {
            authed = await checkAppAuth(adapter, directory, state.binaryRelPath, confirmation, backend);
            if (authed) break;
            await delay(250, undefined, { signal: confirmation }).catch(() => {});
          }
          loginSignal.throwIfAborted();
        } finally {
          await pane.close();
        }
      } else {
        const result = await runSandboxedCommand(binInSandbox, auth.command, spec, {
          signal: loginSignal,
          timeoutMs: 600000,
          maxOutputBytes: 256 * 1024,
          backend,
          onOpenerData: opener!.onFd3Data,
          onLine(line) {
            const clean = stripAnsi(line);
            handleUrls(clean);
            if (auth.type === 'device-code' && !capturedCode) {
              const codeMatch = clean.match(new RegExp(auth.codePattern));
              if (codeMatch) {
                capturedCode = (codeMatch[1] ?? codeMatch[0]).trim();
                maybeStartBrowser();
              }
            }
          }
        });
        if (result.code !== 0 || !pairing) throw failure ?? new Error(`${adapter.id} CLI login did not complete. Run: usegrunt add ${adapter.id}`);
      }
      if (failure) throw failure;
      if (auth.type !== 'terminal') {
        if (!pairingSettled && squire.cancelSignup
          && await checkAppAuth(adapter, directory, state.binaryRelPath, signal, backend)) {
          // The browser driver may still be observing after the CLI has saved its login.
          authed = true;
          cancelBrowserAfterLogin = true;
          await squire.cancelSignup(adapter.id).catch(() => {});
          await pairing?.catch(() => {});
        } else {
          await pairing;
          authed = await checkAppAuth(adapter, directory, state.binaryRelPath, signal, backend);
        }
      }
      if (!authed) {
        throw new Error(`${adapter.id} login completed but status check still reports signed out. Run: usegrunt add ${adapter.id}`);
      }
      await writeAppState(adapter.id, {
        version: 1,
        installerFingerprint: state.installerFingerprint,
        installedAt: state.installedAt,
        binaryRelPath: state.binaryRelPath
      }, directory);
      notify(`${adapter.id}: sandboxed app connected`);
    } catch (err) {
      const failedAt = currentNow();
      await writeAppState(adapter.id, {
        ...attemptState,
        lastSignupAttemptAt: attemptAt,
        signupBackoffUntil: Math.max(attemptState.signupBackoffUntil ?? 0, failedAt + SIGNUP_BACKOFF_MS),
        lastSignupFailure: 'signup_failed'
      }, directory).catch(() => {});
      throw failure ?? err;
    } finally {
      lifetime.abort();
      if (pairing && !pairingSettled && squire.cancelSignup) {
        cancelBrowserAfterLogin = true;
        await squire.cancelSignup(adapter.id).catch(() => {});
        if (auth.type !== 'terminal') await pairing.catch(() => {});
      }
      await opener?.close();
      await rm(loginWork, { recursive: true, force: true }).catch(() => {});
    }
  });
}
