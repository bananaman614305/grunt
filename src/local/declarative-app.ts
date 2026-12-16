import { providerLiveness } from './provider-liveness.js';
import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { configRoot } from '../brand.js';
import {
  DECLARATIVE_APP_PROMPT_FILE,
  ID_PATTERN,
  admittedModels,
  disabledAdapters,
  hasShippedAppMigration,
  isDeclarativeAppAdapter,
  knownAdapters,
  safePublicHttpsOrigin,
  safePublicHttpsUrl,
  safeRelFilePath,
  scoutRetired
} from '../registry.js';
import type { DeclarativeAppAdapter, DeclarativeAppOneshotOutput, Registry } from '../registry.js';
import { dispatchGate } from '../model-gate.js';
import { openAcpClient } from './acp-client.js';
import type { AcpStderrEvent } from './acp-client.js';
import { SQUIRE_CONNECT_COMMAND } from './dependency-hints.js';
import {
  appSandboxPaths,
  collectHostRuntimeMounts,
  createOpenerPipe,
  installDeclarativeApp,
  installerFingerprint,
  prepareAppDirectories,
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
import type { DeclarativeAppState, SandboxBackend, SandboxMountSpec } from './app-sandbox.js';
import { declarativeAppDataSharingPolicy, dataSharingAccepted } from './data-sharing.js';
import { LocalHttpApp } from './declarative-app-http.js';
import { PtyMcpAppTransport, isPtyNativeToolRequest } from './declarative-app-pty.js';
import { augmentAdapter, DEFAULT_PROVIDER_RUNTIME_HOOKS, replaysHistory, runtimeCustomInstaller, runtimeMcpProxyOptions } from './declarative-app-runtime-hooks.js';
import { classifyCliError, getByDotPath, McpSessionManager } from './declarative-app-session.js';
import { stripTerminalAnsi } from './process-utils.js';
import { observeAttemptDispatch } from './diagnostic-types.js';
import { cliPrompt, stageProjectInstructions, userTurns } from './harness.js';
import { hasMultiTurnHistory } from './cli-tool-choice.js';
import type { McpToolEndpoint, UsageTracker } from './mcp-tool-proxy.js';
import { openSandboxPane } from './multiplexer.js';
import { observeAvailabilityFailure, PromptPolicyRefusal } from './provider-error.js';
import { SetupRefusal } from './setup-failure.js';
import {
  SourceError,
  addUsageCounts,
  completionEnding,
  isHostedSearchToolType,
  isTimeoutAbortReason,
  noModelRefusal,
  preventReplay,
  replayTimeout,
  requestRefusal,
  withEnding,
  withUsageCounts
} from './source-contract.js';
import type { Completion, ModelRequest, Source, UsageCounts } from './source-contract.js';
import { DEFAULT_TERMINAL_SIGN_IN_TIMEOUT_MS, runTerminalSignIn } from './terminal-sign-in.js';
import { readTerminalVaultKey } from './vault.js';

const SIGNUP_BACKOFF_MS = 12 * 60 * 60 * 1000;
const SAFE_SESSION_ID = /^[A-Za-z0-9._:][A-Za-z0-9._:-]{0,127}$/;

const forwardsFunctionTools = (app: DeclarativeAppAdapter['declarativeApp'] | undefined) =>
  app?.execution === 'inference' && (app.transport.type === 'local-http' || Boolean(app.mcpToolProxy));

const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

export async function isDeclarativeAppBackedOff(id: string, directory = configRoot(), now = Date.now()): Promise<boolean> {
  const state = await readAppState(id, directory);
  return state?.signupBackoffUntil !== undefined && state.signupBackoffUntil > now;
}

function extractOneshotReply(stdout: string, output: DeclarativeAppOneshotOutput): { text: string; sessionId?: string } {
  if (output.format === 'plain') {
    const text = stripTerminalAnsi(stdout).trim();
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
      if (auth.statusMatch && !new RegExp(auth.statusMatch, 'i').test(stripTerminalAnsi(res.stdout + '\n' + res.stderr))) return false;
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
  prepareAcpPrompt?: (context: { request: ModelRequest; prompt: string; hostWorkspace: string; endpoint?: McpToolEndpoint | undefined }) => Promise<string | undefined>;
  replaysHistory?: boolean;
  allowAcpToolUpdates?: boolean;
  /** Decodes the agent's stderr side channel (usage and diagnostic markers). */
  acpStderr?: (source: string, line: string) => AcpStderrEvent | undefined;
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
  private readonly sessions = new Map<string, string>();
  private readonly busySessions = new Map<string, symbol>();
  private readonly pending = new Set<Promise<unknown>>();
  private readonly http = new LocalHttpApp();
  private readonly session: McpSessionManager;
  private ptyTransport: PtyMcpAppTransport | undefined;

  constructor(readonly id: string, private options: DeclarativeAppOptions = {}) {
    if (!ID_PATTERN.test(id) || knownAdapters.has(id) && !hasShippedAppMigration(id) || disabledAdapters.has(id)) {
      throw new Error(`Invalid declarative app id: ${id}`);
    }
    this.session = new McpSessionManager(id, runtimeMcpProxyOptions(id));
  }

  // Only terminal apps drive a PTY; it shares this app's MCP session manager.
  private get pty(): PtyMcpAppTransport {
    return this.ptyTransport ??= new PtyMcpAppTransport(this.id, DEFAULT_PROVIDER_RUNTIME_HOOKS, this.session);
  }

  private classifyCliError(sample: string, patterns?: Parameters<typeof classifyCliError>[2]): SourceError {
    return classifyCliError(this.id, sample, patterns, DEFAULT_PROVIDER_RUNTIME_HOOKS);
  }

  private get directory(): string { return this.options.directory ?? configRoot(); }
  private get now(): number { return (this.options.now ?? Date.now)(); }
  private get lockKey(): string { return `${resolve(this.directory)}:${this.id}`; }

  private entry(): DeclarativeAppAdapter | undefined {
    const candidate = this.options.adapter?.() ?? this.options.registry?.().adapters.find(a => a.id === this.id);
    if (!isDeclarativeAppAdapter(candidate) || candidate.id !== this.id) return undefined;
    return augmentAdapter(structuredClone(candidate));
  }

  private replaysHistoryFor(adapter: DeclarativeAppAdapter | undefined = this.entry()): boolean {
    return this.options.replaysHistory === true || Boolean(adapter && replaysHistory(adapter));
  }

  // Client tools reach inference apps through their native API or the MCP tool proxy.
  get supportsFunctionTools(): boolean {
    return forwardsFunctionTools(this.entry()?.declarativeApp);
  }

  get supportsMultiTurnHistory(): boolean {
    const entry = this.entry();
    if (!entry) return false;
    if (this.replaysHistoryFor(entry)) return true;
    const { transport } = entry.declarativeApp;
    return transport.type === 'local-http' || (transport.type === 'oneshot-exec' && Boolean(transport.resumeArgs?.length));
  }

  canResumeSession(request: ModelRequest): boolean {
    return this.session.hasPausedSession(request);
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

  get classifiesAbortError(): boolean {
    return this.entry()?.declarativeApp.transport.type === 'pty-tui';
  }

  signupBackedOff(): Promise<boolean> {
    return isDeclarativeAppBackedOff(this.id, this.directory, this.now);
  }

  async hasConfiguredAccess() {
    const authFile = this.entry()?.declarativeApp.auth.authFile;
    if (!authFile) return false;
    try {
      const file = await lstat(join(appSandboxPaths(this.id, this.directory).home, authFile));
      return file.isFile() && !file.isSymbolicLink() && file.size > 0;
    } catch { return false; }
  }

  private async ready(signal: AbortSignal, { probing = false } = {}): Promise<{ adapter: DeclarativeAppAdapter; binaryRelPath?: string }> {
    signal.throwIfAborted();
    const adapter = this.entry();
    if (!adapter || scoutRetired(adapter, this.now)) {
      throw new SourceError('refused', `${this.id} declarative app is retired or unlisted`);
    }
    const policy = declarativeAppDataSharingPolicy(adapter);
    if (!dataSharingAccepted(this.id, [policy])) {
      throw new SourceError('refused', `${this.id} data sharing is not approved; rerun usegrunt setup`);
    }
    let state = await readAppState(this.id, this.directory);
    const paths = appSandboxPaths(this.id, this.directory);
    const customInstaller = runtimeCustomInstaller(adapter.declarativeApp.installer);
    const fingerprint = installerFingerprint(adapter.declarativeApp.installer, customInstaller);
    const needsInstall = !state || state.installerFingerprint !== fingerprint
      || !(await resolveInstalledBinary(paths.pkg, state.binaryRelPath));
    const requireInstallOnDemand = async () => {
      if (!await this.options.installOnDemand?.()) {
        throw new SourceError('not_installed', `${this.id} sandboxed app is not installed; run usegrunt add ${this.id}`);
      }
    };
    if (!state) await requireInstallOnDemand();
    let prepared = adapter;
    if (this.options.prepare) {
      prepared = augmentAdapter(structuredClone(await this.options.prepare(adapter, signal)));
    }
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
        directory: this.directory, signal: AbortSignal.any([signal, AbortSignal.timeout(300000)]),
        ...(this.options.backend ? { backend: this.options.backend } : {}),
        customInstaller
      })).state;
    }
    if (!state || state.installerFingerprint !== fingerprint
      || !(await resolveInstalledBinary(paths.pkg, state.binaryRelPath))) {
      throw new SourceError('not_installed', `${this.id} sandboxed app is not installed; run usegrunt add ${this.id}`);
    }
    const authed = await checkAppAuth(adapter, this.directory, state.binaryRelPath, signal, this.options.backend);
    if (!authed) throw new SourceError('logged_out', `${this.id} app login is missing or expired; run usegrunt add ${this.id}`);
    return { adapter: prepared, binaryRelPath: state.binaryRelPath };
  }

  async available(caller?: AbortSignal): Promise<boolean> {
    const signal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(15000), ...(caller ? [caller] : [])]);
    try {
      await this.ready(signal, { probing: true });
      caller?.throwIfAborted();
      return true;
    } catch (error) {
      caller?.throwIfAborted();
      if (error instanceof SourceError && error.code === 'quota') throw error;
      observeAvailabilityFailure(error);
      return false;
    }
  }

  async complete(request: ModelRequest, caller: AbortSignal, _output?: () => void, beforeNativeWork?: () => void): Promise<Completion> {
    caller.throwIfAborted();
    const task = this.completeOnce(request, caller, beforeNativeWork);
    this.pending.add(task);
    try { return await task; }
    finally { this.pending.delete(task); }
  }

  private async resolveReadyAdapter(
    request: ModelRequest,
    signal: AbortSignal,
    options: { requireNonEmptyPrompt: boolean }
  ) {
    const { adapter, binaryRelPath } = await this.ready(signal);
    const selectFromList = !adapter.model && adapter.models?.length;
    if (selectFromList || (adapter.model && dispatchGate.getStore())) {
      const model = admittedModels(adapter, this.options.registry?.())[0];
      if (!model) throw noModelRefusal(`${this.id} has no admitted live model`);
      adapter.model = model;
    }
    if (!binaryRelPath) throw new SourceError('not_installed', `${this.id} app is not installed`);
    const prompt = cliPrompt(request) ?? '';
    if (options.requireNonEmptyPrompt && !prompt.trim()) throw new SourceError('upstream', `Empty prompt for ${this.id}`);
    return { adapter, binaryRelPath, prompt };
  }

  private async buildExecutionWorkspace(
    request: ModelRequest,
    resolved: { adapter: DeclarativeAppAdapter; binaryRelPath: string; prompt: string },
    options: { includeRequestCwd: boolean }
  ) {
    const { adapter, binaryRelPath, prompt } = resolved;
    const paths = await prepareAppDirectories(this.id, this.directory);
    await seedAppHomeFiles(paths.home, adapter.declarativeApp.seedFiles);
    const reqDir = await mkdtemp(join(paths.tmp, 'req-'));
    try {
      const requestCwd = options.includeRequestCwd ? request.cwd : undefined;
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
      observeAttemptDispatch({ account: 'local_session', ...(adapter.model ? { model: adapter.model } : {}) });
      return {
        adapter,
        binaryRelPath,
        program: join(visible.pkg, binaryRelPath),
        prompt,
        paths,
        reqDir,
        hasProjectInstructions,
        backend,
        visible,
        nodeBin,
        spec
      };
    } catch (error) {
      await rm(reqDir, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  }

  private async prepareExecutionWorkspace(
    request: ModelRequest,
    signal: AbortSignal,
    options: { includeRequestCwd: boolean; requireNonEmptyPrompt: boolean }
  ) {
    const resolved = await this.resolveReadyAdapter(request, signal, options);
    return this.buildExecutionWorkspace(request, resolved, options);
  }

  private async completeOnce(request: ModelRequest, caller: AbortSignal, beforeNativeWork?: () => void): Promise<Completion> {
    const initial = this.entry();
    if (!initial || scoutRetired(initial, this.now)) {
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
    const timeoutMs = initial.declarativeApp.timeoutMs ?? 180000;
    const watchedTransport = providerLiveness() && (transportType === 'acp' || transportType === 'local-http');
    const signal = AbortSignal.any([caller, this.shutdown.signal, ...(watchedTransport ? [] : [AbortSignal.timeout(timeoutMs)])]);
    const throwIfTimedOut = () => {
      if (!signal.aborted) return;
      caller.throwIfAborted();
      if (this.shutdown.signal.aborted) throw new SourceError('cancelled', `${this.id} stopped during shutdown`);
      throw replayTimeout(`${this.id} request timed out`, true);
    };
    throwIfTimedOut();

    const guardFreshMultiTurn = () => {
      if (dispatchGate.getStore()?.automatic && !this.supportsMultiTurnHistory && hasMultiTurnHistory(request)) {
        throw requestRefusal(`${this.id} does not support multi-turn conversation history`, 'request_body');
      }
    };
    const tryResume = (activeSignal: AbortSignal) => {
      if (initial.declarativeApp.mcpToolProxy && dataSharingAccepted(this.id, [declarativeAppDataSharingPolicy(initial)])) {
        return this.session.resume(request, activeSignal, {
          replayHistory: this.replaysHistoryFor(initial)
        });
      }
      return undefined;
    };
    if (transportType !== 'pty-tui' || isPtyNativeToolRequest(initial, request)) {
      const resumed = tryResume(signal);
      if (resumed) return resumed;
      guardFreshMultiTurn();
    }

    let dispatched = false;
    const dispatch = () => {
      if (execution === 'delegated') beforeNativeWork?.();
      dispatched = true;
    };

    try {
      if (transportType === 'pty-tui') {
        return await this.pty.start({
          lockKey: this.lockKey,
          initialAdapter: initial,
          request,
          signal,
          dispatch,
          onLockAcquired: activeSignal => {
            const resumed = tryResume(activeSignal);
            if (resumed) return resumed;
            guardFreshMultiTurn();
            return undefined;
          },
          resolveTarget: async ({ signal: activeSignal }) => {
            throwIfTimedOut();
            const ready = await this.resolveReadyAdapter(request, activeSignal, { requireNonEmptyPrompt: true });
            if (ready.adapter.declarativeApp.transport.type !== 'pty-tui') {
              throw new SourceError('upstream', `${this.id} transport changed during preparation`);
            }
            return {
              adapter: ready.adapter,
              binaryRelPath: ready.binaryRelPath,
              transport: ready.adapter.declarativeApp.transport,
              prompt: ready.prompt,
              timeoutMs,
              terminalTimeoutMs: this.options.terminalTimeoutMs
            };
          },
          prepareWorkspace: async ({ includeRequestCwd, signal: activeSignal, target }) => {
            throwIfTimedOut();
            const ready = target?.binaryRelPath !== undefined
              ? { adapter: target.adapter, binaryRelPath: target.binaryRelPath, prompt: target.prompt }
              : await this.resolveReadyAdapter(request, activeSignal, { requireNonEmptyPrompt: true });
            if (ready.adapter.declarativeApp.transport.type !== 'pty-tui') {
              throw new SourceError('upstream', `${this.id} transport changed during preparation`);
            }
            const ws = await this.buildExecutionWorkspace(request, ready, { includeRequestCwd });
            return {
              adapter: ws.adapter,
              binaryRelPath: ready.binaryRelPath,
              transport: ready.adapter.declarativeApp.transport,
              paths: ws.paths,
              reqDir: ws.reqDir,
              visibleWork: ws.visible.work,
              visiblePkg: ws.visible.pkg,
              backend: ws.backend,
              spec: ws.spec,
              program: ws.program,
              prompt: ws.prompt,
              timeoutMs,
              terminalTimeoutMs: this.options.terminalTimeoutMs
            };
          }
        });
      }

      if (transportType === 'local-http') {
        return await withAppLock(this.lockKey, async () => {
          throwIfTimedOut();
          // Local HTTP apps may reuse the server's startup workspace across requests.
          const ws = await this.prepareExecutionWorkspace(request, signal, {
            includeRequestCwd: false,
            requireNonEmptyPrompt: false
          });
          let retained = false;
          try {
            if (ws.adapter.declarativeApp.transport.type !== 'local-http') {
              throw new SourceError('upstream', `${this.id} transport changed during preparation`);
            }
            const transport = ws.adapter.declarativeApp.transport;
            const httpRequest = execution === 'delegated'
              ? { ...request, messages: [{ role: 'user' as const, content: ws.prompt }], tools: [] }
              : {
                ...request,
                messages: request.messages
                  .slice(Math.max(0, request.messages.findLastIndex(message => message.role === 'user')))
                  .filter(message => message.role !== 'system' && message.role !== 'developer')
                  .map(message => message.role === 'user' ? { ...message, content: ws.prompt } : message)
              };
            if (execution === 'delegated') delete httpRequest.expectedFunctionCall;
            return await this.http.complete({
              id: this.id,
              key: JSON.stringify([ws.adapter.declarativeApp, ws.binaryRelPath, ws.adapter.model]),
              program: ws.program,
              paths: ws.paths,
              spec: ws.spec,
              backend: ws.backend,
              sandboxNode: ws.nodeBin,
              request: httpRequest,
              transport,
              model: ws.adapter.model ?? request.model,
              signal,
              hasProjectInstructions: ws.hasProjectInstructions,
              dispatch,
              retainWorkspace: () => { retained = true; },
              classify: sample => this.classifyCliError(sample, transport.errors)
            });
          } finally {
            if (!retained) await rm(ws.reqDir, { recursive: true, force: true }).catch(() => {});
          }
        });
      }

      const ws = await this.prepareExecutionWorkspace(request, signal, {
        includeRequestCwd: execution === 'inference',
        requireNonEmptyPrompt: true
      });
      const { adapter, reqDir, visible, backend, spec, program: binInSandbox, prompt } = ws;
      const native = adapter.declarativeApp.mcpToolProxy;
      let sessionKey: string | undefined;
      let priorSession: string | undefined;
      let releasePriorSession: (() => void) | undefined;
      if (adapter.declarativeApp.transport.type === 'oneshot-exec' && adapter.declarativeApp.transport.resumeArgs) {
        const turns = userTurns(request);
        const hash = (history: string[]) => createHash('sha256').update(JSON.stringify([this.id, request.cwd, request.sessionId, history])).digest('hex');
        sessionKey = hash(turns);
        const candidate = !request.handoffPrompt && turns.length > 1 ? this.sessions.get(hash(turns.slice(0, -1))) : undefined;
        if (candidate && !this.busySessions.has(candidate)) {
          const reservation = Symbol(candidate);
          priorSession = candidate;
          this.busySessions.set(candidate, reservation);
          releasePriorSession = () => {
            if (this.busySessions.get(candidate) === reservation) {
              this.busySessions.delete(candidate);
            }
          };
        }
      }
      const saveSession = (session: string | undefined) => {
        if (sessionKey && (session || priorSession)) this.sessions.set(sessionKey, session ?? priorSession!);
      };

      let transportOwnsDirectory = false;
      try {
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
            if (res.code !== 0) throw this.classifyCliError(res.stdout + '\n' + res.stderr, transport.errors);
            return extractOneshotReply(res.stdout, transport.output);
          };
          dispatch();
          if (native && request.tools.length) {
            transportOwnsDirectory = true;
            return await this.session.startOneshotMcp({
              request,
              signal,
              timeoutMs,
              adapter,
              reqDir,
              visibleWork: visible.work,
              run: async (extraArgs, runSignal) => {
                const { text, sessionId } = await run([...finalArgs, ...extraArgs], runSignal);
                saveSession(sessionId);
                return text;
              },
              onEnded: releasePriorSession
            });
          }
          const extracted = await run(finalArgs, signal);
          saveSession(extracted.sessionId);
          return { text: extracted.text, ...(adapter.model ? { servedModel: adapter.model } : {}), free: true };
        }

        if (adapter.declarativeApp.transport.type !== 'acp') {
          throw new SourceError('upstream', `${this.id} transport changed during preparation`);
        }
        const transport = adapter.declarativeApp.transport;
        const run = async (runSignal: AbortSignal, endpoint?: McpToolEndpoint): Promise<Completion> => {
          const child = await spawnSandboxed(binInSandbox, transport.args, spec, {
            stdio: ['pipe', 'pipe', 'pipe'],
            backend
          });
          let acpUsage: UsageCounts | undefined;
          let stderrError: SourceError | undefined;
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
            ...(transport.errors ? { classifyError: sample => this.classifyCliError(sample, transport.errors) } : {}),
            onStderrLine: line => {
              const event = this.options.acpStderr?.(this.id, line);
              if (event?.type === 'ignore') return;
              if (event?.type === 'start') {
                if (!dispatched) return;
                if (endpoint?.beginUsage) {
                  if (trackers.size > 64) {
                    for (const [key, tracker] of trackers) if (!tracker.active()) trackers.delete(key);
                  }
                  if (!trackers.has(event.id)) trackers.set(event.id, endpoint.beginUsage());
                } else if (!endpoint) {
                  pendingAcpIds.add(event.id);
                }
                return;
              }
              if (event?.type === 'usage') {
                if (!dispatched) return;
                const { usage, id } = event;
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
                return;
              }
              if (event?.type === 'end') {
                // Keep the tracker until the turn settles so post-stream fallbacks (e.g. step-finish) remain eligible.
                trackers.get(event.id)?.end();
                pendingAcpIds.delete(event.id);
                onUsageWake?.();
                return;
              }
              if (!dispatched) return;
              if (event?.type === 'error') {
                stderrError ??= event.error;
                onUsageWake?.();
                return event.error;
              }
              if (!transport.errors) return;
              const error = this.classifyCliError(line, transport.errors);
              if (error.code === 'upstream') return undefined;
              stderrError ??= error;
              onUsageWake?.();
              return error;
            },
            spawnChild: () => child
          });
          const unregister = registerAppTransport(ws.paths, () => client.close());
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
            const acpPrompt = await this.options.prepareAcpPrompt?.({
              request,
              prompt,
              hostWorkspace: reqDir,
              endpoint
            }) ?? prompt;
            dispatch();
            const result = object(await client.request('session/prompt', {
              sessionId: session.sessionId,
              prompt: [{ type: 'text', text: acpPrompt }]
            }));
            if (stderrError) throw stderrError;
            if (result.stopReason === 'refusal') throw new PromptPolicyRefusal(`${this.id} refused the prompt`);
            if (result.stopReason !== 'end_turn' && result.stopReason !== 'max_tokens') {
              throw new SourceError('upstream', `${this.id} did not return a complete ACP response`);
            }
            let collected = '';
            let sawToolUpdate = false;
            for (const notification of client.notifications) {
              const params = object(notification.params), update = object(params.update), content = object(update.content);
              if (params.sessionId !== session.sessionId) continue;
              if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
                sawToolUpdate = true;
                continue;
              }
              if (update.sessionUpdate === 'agent_message_chunk' && content.type === 'text' && typeof content.text === 'string') {
                collected += content.text;
              }
            }
            const awaitingStderrDiagnostic = sawToolUpdate && (!endpoint || endpoint.completedToolTurns() === 0);
            if (awaitingStderrDiagnostic && !stderrError && !runSignal.aborted) {
              await new Promise<void>(resolveDone => {
                const finish = () => {
                  clearTimeout(timer);
                  onUsageWake = undefined;
                  runSignal.removeEventListener('abort', finish);
                  resolveDone();
                };
                const timer = setTimeout(finish, 25);
                onUsageWake = () => { if (stderrError) finish(); };
                runSignal.addEventListener('abort', finish, { once: true });
                if (runSignal.aborted || stderrError) finish();
              });
            }
            if (stderrError) throw stderrError;
            if (!collected.trim() && result.stopReason !== 'max_tokens') {
              throw new SourceError('upstream', `${this.id} returned no ACP assistant text`);
            }
            const hasUsage = () => Boolean(endpoint ? endpoint.currentUsage?.() : acpUsage);
            const hasPendingResponse = () => endpoint ? Boolean(endpoint.hasPendingUsage?.()) : pendingAcpIds.size > 0;
            if (hasPendingResponse()) {
              await new Promise<void>(resolveDone => {
                let done = false;
                const finish = () => {
                  if (done) return;
                  done = true;
                  onUsageWake = undefined;
                  runSignal.removeEventListener('abort', finish);
                  resolveDone();
                };
                onUsageWake = () => { if (stderrError || !hasPendingResponse()) finish(); };
                runSignal.addEventListener('abort', finish, { once: true });
                if (runSignal.aborted || stderrError || !hasPendingResponse()) finish();
              });
            }
            if (stderrError) throw stderrError;
            if (!hasUsage() && !runSignal.aborted) {
              await new Promise<void>(resolveDone => {
                const finish = () => {
                  clearTimeout(timer);
                  onUsageWake = undefined;
                  runSignal.removeEventListener('abort', finish);
                  resolveDone();
                };
                const timer = setTimeout(finish, 25);
                onUsageWake = finish;
                runSignal.addEventListener('abort', finish, { once: true });
                if (runSignal.aborted || stderrError || hasUsage()) finish();
              });
            }
            if (stderrError) throw stderrError;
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
          transportOwnsDirectory = true;
          return await this.session.startAcpMcp({
            request,
            signal,
            timeoutMs,
            reqDir,
            run
          });
        }
        return await run(signal);
      } finally {
        if (!transportOwnsDirectory) {
          releasePriorSession?.();
          await rm(reqDir, { recursive: true, force: true }).catch(() => {});
        }
      }
    } catch (error) {
      const ptyTerminalError = transportType === 'pty-tui'
        && error instanceof SourceError
        && ['quota', 'logged_out', 'refused'].includes(error.code);
      if (caller.aborted && !isTimeoutAbortReason(caller.reason)) caller.throwIfAborted();
      if (!ptyTerminalError) {
        caller.throwIfAborted();
        if (this.shutdown.signal.aborted) throw new SourceError('cancelled', `${this.id} stopped during shutdown`);
        if (signal.aborted) {
          throw replayTimeout(`${this.id} request timed out`, !dispatched);
        }
      }
      if (execution === 'delegated' && dispatched) throw preventReplay(error, `${this.id} failed after dispatch`);
      if (error instanceof SourceError) throw error;
      throw new SourceError('upstream', `${this.id} request failed`);
    }
  }

  async close(): Promise<void> {
    this.shutdown.abort();
    await this.session.close();
    await Promise.allSettled([...this.pending]);
    await this.http.close();
  }
}

export interface DeclarativeAppSignupSquire {
  signup?(service: string, url: string, goal: string, facts?: Record<string, string>): Promise<void>;
  cancelSignup?(service: string): Promise<void>;
}

function validateAuthUrl(raw: string, auth: { allowedOrigins: string[]; urlPattern?: string }): URL | undefined {
  const cleaned = stripTerminalAnsi(raw).trim().replace(/[),.;]+$/, '');
  if (!safePublicHttpsUrl(cleaned)) return undefined;
  let parsed: URL;
  try { parsed = new URL(cleaned); } catch { return undefined; }
  const allowed = new Set(auth.allowedOrigins.map(o => safePublicHttpsOrigin(o)).filter((v): v is string => Boolean(v)));
  if (!allowed.has(parsed.origin)) return undefined;
  if (auth.urlPattern && !new RegExp(auth.urlPattern).test(parsed.href)) return undefined;
  return parsed;
}

async function resolveExistingAuthFile(homeDir: string, relPath: string): Promise<string | undefined> {
  if (!safeRelFilePath(relPath)) return undefined;
  const realHome = await realpath(homeDir).catch(() => undefined);
  if (!realHome) return undefined;
  const target = join(realHome, relPath);
  const parentReal = await realpath(dirname(target)).catch(() => undefined);
  if (!parentReal || (parentReal !== realHome && !parentReal.startsWith(`${realHome}${sep}`))) return undefined;
  const resolvedTarget = join(parentReal, basename(target));
  const st = await lstat(resolvedTarget).catch(() => undefined);
  if (!st || !st.isFile() || st.isSymbolicLink()) return undefined;
  return resolvedTarget;
}

async function restoreAuthFileBackup(homeDir: string, backupPath: string, targetPath: string): Promise<void> {
  const realHome = await realpath(homeDir).catch(() => undefined);
  if (!realHome) return;
  const current = await lstat(targetPath).catch(() => undefined);
  if (current) {
    if (!current.isFile() || current.isSymbolicLink() || current.size > 0) return;
    await rm(targetPath, { force: true });
  }
  await mkdir(dirname(targetPath), { recursive: true, mode: 0o700 });
  const parentReal = await realpath(dirname(targetPath)).catch(() => undefined);
  if (!parentReal || (parentReal !== realHome && !parentReal.startsWith(`${realHome}${sep}`))) return;
  const safeTarget = join(parentReal, basename(targetPath));
  try {
    await rename(backupPath, safeTarget);
  } catch {
    const content = await readFile(backupPath);
    await writeFile(safeTarget, content, { mode: 0o600, flag: 'wx' });
  }
  await chmod(safeTarget, 0o600);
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
    reauth?: boolean;
    fetcher?: typeof fetch;
    now?: () => number;
    backend?: SandboxBackend;
  }
): Promise<'reused' | void> {
  adapter = augmentAdapter(structuredClone(adapter));
  const { directory, squire, notify, signal: caller } = options;
  const now = (options.now ?? Date.now)();
  if (scoutRetired(adapter, now)) {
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
    customInstaller: runtimeCustomInstaller(adapter.declarativeApp.installer),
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

    const reauthenticate = auth.type !== 'none' && Boolean(options.reauth || options.force);

    // Strict single-login reuse: recheck under the lock so concurrent setup calls
    // never launch a second login.
    if (!reauthenticate && await checkAppAuth(adapter, directory, state.binaryRelPath, signal, options.backend)) {
      notify(`${adapter.id}: sandboxed app reused existing login`);
      return 'reused';
    }

    if (auth.type === 'none') {
      notify(`${adapter.id}: sandboxed app ready (no login required)`);
      return;
    }
    const browser = auth.type === 'terminal' ? auth.browser : auth;
    if (options.background) {
      const method = browser ? 'browser' : 'terminal';
      throw new Error(`${adapter.id} requires foreground ${method} sign-in. Run: usegrunt add ${adapter.id}`);
    }
    if (!options.force && state.signupBackoffUntil !== undefined && state.signupBackoffUntil > currentNow()) {
      throw new Error(`${adapter.id} sign-in is backed off until ${new Date(state.signupBackoffUntil).toISOString()}`);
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
    let authBackupDir: string | undefined;
    let backedUpAuthFile: { target: string; backup: string } | undefined;
    let authed = false;
    try {
      const visible = sandboxPathsFor(backend, paths.pkg, loginWork);
      const binInSandbox = join(visible.pkg, state.binaryRelPath);
      if (reauthenticate && auth.authFile) {
        const existing = await resolveExistingAuthFile(paths.home, auth.authFile);
        if (existing) {
          authBackupDir = await mkdtemp(join(paths.tmp, 'auth-backup-'));
          const backup = join(authBackupDir, 'auth-file');
          if (auth.logoutArgs?.length) {
            const content = await readFile(existing);
            await writeFile(backup, content, { mode: 0o600, flag: 'wx' });
          } else {
            await rename(existing, backup);
            await chmod(backup, 0o600);
          }
          backedUpAuthFile = { target: existing, backup };
        }
      }
      if (reauthenticate && auth.logoutArgs?.length) {
        try {
          await runSandboxedCommand(binInSandbox, auth.logoutArgs, {
            mode: 'run',
            pkgDir: paths.pkg,
            homeDir: paths.home,
            workDir: loginWork,
            extraRuntimeMounts: mounts,
            ...(adapter.declarativeApp.env ? { env: adapter.declarativeApp.env } : {})
          }, {
            signal: AbortSignal.any([loginSignal, AbortSignal.timeout(10000)]),
            timeoutMs: 10000,
            maxOutputBytes: 64 * 1024,
            backend
          });
        } catch {
          // Best-effort logout before re-authentication; never block fresh login.
        }
        loginSignal.throwIfAborted();
        if (backedUpAuthFile) {
          const remaining = await lstat(backedUpAuthFile.target).catch(() => undefined);
          if (remaining?.isFile() && !remaining.isSymbolicLink()) {
            await rm(backedUpAuthFile.target, { force: true });
          }
        }
      }
      if (browser) opener = await createOpenerPipe(paths.tmp, auth.type === 'terminal' ? () => {} : handleCandidateUrl);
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
      if (auth.type === 'terminal') {
        const command = await sandboxInvocation(binInSandbox, auth.command, {
          ...spec, privateTerminal: true, env: { ...spec.env, TERM: 'xterm-256color' }
        }, backend);
        const pane = await openSandboxPane(command, loginSignal);
        try {
          await runTerminalSignIn(adapter.id, auth, pane, loginSignal, key =>
            readTerminalVaultKey(adapter.id, key, adapter.declarativeApp.installer, directory), handleUrls);
          // Some CLIs display success before saving the login to their sandbox home.
          const confirmTimeoutMs = auth.stepTimeoutMs ?? DEFAULT_TERMINAL_SIGN_IN_TIMEOUT_MS;
          const deadline = Date.now() + confirmTimeoutMs;
          const confirmation = AbortSignal.any([loginSignal, AbortSignal.timeout(confirmTimeoutMs)]);
          let pollMs = 250;
          let maxProbeMs = 0;
          while (!confirmation.aborted) {
            const probeStart = Date.now();
            authed = await checkAppAuth(adapter, directory, state.binaryRelPath, confirmation, backend);
            if (authed) break;
            maxProbeMs = Math.max(maxProbeMs, Date.now() - probeStart);
            const remaining = deadline - Date.now();
            if (remaining <= 0) break;
            const reserveMs = Math.min(Math.floor(confirmTimeoutMs / 3), Math.max(250, maxProbeMs * 2 + 100));
            const waitMs = remaining > reserveMs ? Math.min(pollMs, remaining - reserveMs) : remaining;
            await delay(waitMs, undefined, { signal: confirmation }).catch(() => {});
            pollMs = Math.min(1000, pollMs * 2);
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
            const clean = stripTerminalAnsi(line);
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
      if (backedUpAuthFile && !authed) {
        await restoreAuthFileBackup(paths.home, backedUpAuthFile.backup, backedUpAuthFile.target).catch(() => {});
      }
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
      if (authBackupDir) await rm(authBackupDir, { recursive: true, force: true }).catch(() => {});
    }
  });
}
