import { rm } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import type { DeclarativeAppAdapter, DeclarativeAppErrorPatterns, DeclarativeAppTransport } from '../registry.js';
import {
  readAppHomeOutput,
  registerAppTransport,
  resolveAppHomeOutputPath,
  sandboxInvocation,
  withAppLock
} from './app-sandbox.js';
import type { AppSandboxPaths, SandboxBackend, SandboxMountSpec } from './app-sandbox.js';
import { freebuffRuntimeHook } from './declarative-app-freebuff.js';
import { hermesRuntimeHook } from './declarative-app-hermes.js';
import { McpToolProxy, withCopilotMcpConfig, withMcpConfigFile } from './mcp-tool-proxy.js';
import type { McpToolEndpoint, McpToolProxyOptions, NativeToolEndpoint } from './mcp-tool-proxy.js';
import { openSandboxPane, terminalPasteText } from './multiplexer.js';
import { stripAnsi as stripAnsiCodes } from './process-utils.js';
import { hasPromptPolicySignal, PromptPolicyRefusal } from './provider-error.js';
import { SourceError, preventReplay, requestRefusal, withUsageCounts } from './source-contract.js';
import type { Completion, ModelRequest, UsageCounts } from './source-contract.js';

export const DEFAULT_TUI_TIMEOUT_MS = 30000;

type PtyTransportConfig = Extract<DeclarativeAppTransport, { type: 'pty-tui' }>;

export const stripTerminalAnsi = (value: string): string => stripAnsiCodes(value).replaceAll('\r', '');

export function getByDotPath(root: unknown, path: string, allowArrays = false): unknown {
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

export function classifyCliError(id: string, combined: string, patterns?: DeclarativeAppErrorPatterns): SourceError {
  const sample = stripTerminalAnsi(combined).slice(0, 16384);
  if (hasPromptPolicySignal(sample)) return new PromptPolicyRefusal(`${id} refused the prompt`);
  if (patterns?.quota && new RegExp(patterns.quota, 'i').test(sample)) return new SourceError('quota', `${id} reported quota exhaustion`);
  if (patterns?.loggedOut && new RegExp(patterns.loggedOut, 'i').test(sample)) return new SourceError('logged_out', `${id} requires sign-in. Run: usegrunt add ${id}`);
  // A refusal the CLI reports comes from the provider. It is returned as is and never retried elsewhere.
  if (patterns?.refused && new RegExp(patterns.refused, 'i').test(sample)) return preventReplay(new SourceError('refused', `${id} refused the request`), '');
  if (/quota|rate.?limit|usage.?limit|too many requests|credits?.*exhaust/i.test(sample)) return new SourceError('quota', `${id} reported quota exhaustion`);
  if (/not logged in|logged out|sign.?in|unauthorized|authentication required|login required|\b401\b/i.test(sample)) return new SourceError('logged_out', `${id} requires sign-in. Run: usegrunt add ${id}`);
  return new SourceError('upstream', `${id} CLI request failed`);
}

export async function runTui(
  id: string,
  program: string,
  transport: PtyTransportConfig,
  paths: AppSandboxPaths,
  spec: SandboxMountSpec,
  backend: SandboxBackend,
  prompt: string,
  signal: AbortSignal,
  dispatch: () => void,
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
      screen = stripTerminalAnsi(await pane.screen());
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
      const current = stripTerminalAnsi(await pane.screen());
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
      diagnostics = stripTerminalAnsi(state.output);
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

export async function acquireHeldAppLock(lockKey: string, signal: AbortSignal): Promise<() => Promise<void>> {
  signal.throwIfAborted();
  let releaseInner: (() => void) | undefined;
  let onAcquired!: () => void;
  let onAborted!: (reason: unknown) => void;
  const acquired = new Promise<void>((resolveAcquire, rejectAcquire) => {
    onAcquired = resolveAcquire;
    onAborted = rejectAcquire;
  });
  let cancelledBeforeAcquire = false;
  const abortWait = () => {
    cancelledBeforeAcquire = true;
    onAborted(signal.reason);
  };
  signal.addEventListener('abort', abortWait, { once: true });

  const held = withAppLock(lockKey, () => {
    signal.removeEventListener('abort', abortWait);
    if (cancelledBeforeAcquire || signal.aborted) {
      if (!cancelledBeforeAcquire) onAborted(signal.reason);
      return Promise.resolve();
    }
    return new Promise<void>(resolveRelease => {
      releaseInner = resolveRelease;
      onAcquired();
    });
  });

  await acquired;
  let released = false;
  return async () => {
    if (!released) {
      released = true;
      releaseInner?.();
    }
    await held;
  };
}

export interface TuiExecutionOptions {
  signal: AbortSignal;
  prompt: string;
  args?: readonly string[] | undefined;
  env?: Record<string, string> | undefined;
}

export interface ProviderPtyTurnContext {
  readonly appId: string;
  readonly adapter: DeclarativeAppAdapter;
  readonly transport: PtyTransportConfig;
  readonly request: ModelRequest;
  readonly paths: AppSandboxPaths;
  readonly reqDir: string;
  readonly visibleWork: string;
  readonly visiblePkg: string;
  readonly backend: SandboxBackend;
  readonly spec: SandboxMountSpec;
  readonly program: string;
  readonly prompt: string;
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
  execTui(options: TuiExecutionOptions): Promise<string>;
  startHttpMcpSession(launch: (endpoint: McpToolEndpoint, lifetime: AbortSignal) => Promise<Completion>): Promise<Completion>;
  startNativeMcpSession(launch: (endpoint: NativeToolEndpoint, lifetime: AbortSignal) => Promise<Completion>): Promise<Completion>;
}

export interface PreparedProviderTurn {
  includeRequestCwd?: boolean | undefined;
  isolatedSessionHome?: boolean | undefined;
  replayHistory?: boolean | undefined;
  runMcpTurn?: ((context: ProviderPtyTurnContext) => Promise<Completion>) | undefined;
  runPlainTurn?: ((context: ProviderPtyTurnContext) => Promise<{ text: string; usage?: UsageCounts | undefined }>) | undefined;
}

export interface ProviderRuntimeHook {
  readonly id: string;
  mcpProxyOptions?(appId: string): McpToolProxyOptions | undefined;
  augmentAdapter?(adapter: DeclarativeAppAdapter): void;
  replaysHistory?(adapter: DeclarativeAppAdapter): boolean;
  prepareTurn?(options: {
    adapter: DeclarativeAppAdapter;
    request: ModelRequest;
    prompt?: string | undefined;
  }): PreparedProviderTurn | undefined;
}

export const DEFAULT_PROVIDER_RUNTIME_HOOKS: readonly ProviderRuntimeHook[] = [
  hermesRuntimeHook,
  freebuffRuntimeHook
];

export interface PreparedPtyWorkspace {
  adapter: DeclarativeAppAdapter;
  transport: PtyTransportConfig;
  paths: AppSandboxPaths;
  reqDir: string;
  visibleWork: string;
  visiblePkg: string;
  backend: SandboxBackend;
  spec: SandboxMountSpec;
  program: string;
  prompt: string;
  timeoutMs: number;
  terminalTimeoutMs?: number | undefined;
}

export interface PtyTransportStartOptions {
  lockKey: string;
  initialAdapter: DeclarativeAppAdapter;
  request: ModelRequest;
  signal: AbortSignal;
  dispatch(): void;
  prepareWorkspace(options: {
    appLockHeld: boolean;
    includeRequestCwd: boolean;
    signal: AbortSignal;
  }): Promise<PreparedPtyWorkspace>;
}

export class PtyMcpAppTransport {
  private readonly shutdown = new AbortController();
  private cancelController = new AbortController();
  private readonly proxy: McpToolProxy;
  private readonly hooks: readonly ProviderRuntimeHook[];
  private readonly activeOperations = new Set<Promise<void>>();

  constructor(
    private readonly id: string,
    hooks: readonly ProviderRuntimeHook[] = DEFAULT_PROVIDER_RUNTIME_HOOKS
  ) {
    this.hooks = hooks;
    let proxyOptions: McpToolProxyOptions | undefined;
    for (const hook of hooks) {
      proxyOptions ??= hook.mcpProxyOptions?.(id);
    }
    this.proxy = new McpToolProxy(proxyOptions);
  }

  augmentAdapter(adapter: DeclarativeAppAdapter): void {
    for (const hook of this.hooks) {
      hook.augmentAdapter?.(adapter);
    }
  }

  replaysHistory(adapter: DeclarativeAppAdapter): boolean {
    return this.hooks.some(hook => hook.replaysHistory?.(adapter) === true);
  }

  prepareTurn(options: {
    adapter: DeclarativeAppAdapter;
    request: ModelRequest;
    prompt?: string | undefined;
  }): PreparedProviderTurn {
    for (const hook of this.hooks) {
      const prepared = hook.prepareTurn?.(options);
      if (prepared) return prepared;
    }
    return {};
  }

  resume(options: {
    adapter: DeclarativeAppAdapter;
    request: ModelRequest;
    signal: AbortSignal;
  }): Promise<Completion> | undefined {
    const activeSignal = AbortSignal.any([options.signal, this.shutdown.signal, this.cancelController.signal]);
    return this.proxy.resume(options.request, activeSignal, {
      replayHistory: this.replaysHistory(options.adapter)
    });
  }

  async start(options: PtyTransportStartOptions): Promise<Completion> {
    const turnSignal = AbortSignal.any([options.signal, this.shutdown.signal, this.cancelController.signal]);
    turnSignal.throwIfAborted();

    const initialPlan = this.prepareTurn({ adapter: options.initialAdapter, request: options.request });
    const needsLock = initialPlan.isolatedSessionHome !== true;
    const includeRequestCwd = initialPlan.includeRequestCwd ?? (options.initialAdapter.declarativeApp.execution === 'inference');

    return this.trackOperation(async () => {
      const releaseLock = needsLock ? await acquireHeldAppLock(options.lockKey, turnSignal) : undefined;
      let prepared: PreparedPtyWorkspace | undefined;
      let sessionTookOwnership = false;
      let cleanupPromise: Promise<void> | undefined;
      const cleanupOnce = () => cleanupPromise ??= (async () => {
        try {
          if (prepared) {
            await rm(prepared.reqDir, { recursive: true, force: true }).catch(() => {});
          }
        } finally {
          await releaseLock?.();
        }
      })();

      try {
        turnSignal.throwIfAborted();
        prepared = await options.prepareWorkspace({
          appLockHeld: needsLock,
          includeRequestCwd,
          signal: turnSignal
        });
        const ws = prepared;
        const fallbackTimeoutMs = ws.adapter.declarativeApp.timeoutMs === undefined
          ? (ws.terminalTimeoutMs ?? DEFAULT_TUI_TIMEOUT_MS)
          : undefined;

        const execTui = (tuiOptions: TuiExecutionOptions) => runTui(
          this.id,
          ws.program,
          tuiOptions.args ? { ...ws.transport, args: [...tuiOptions.args] } : ws.transport,
          ws.paths,
          tuiOptions.env ? { ...ws.spec, env: { ...ws.spec.env, ...tuiOptions.env } } : ws.spec,
          ws.backend,
          tuiOptions.prompt,
          tuiOptions.signal,
          options.dispatch,
          fallbackTimeoutMs
        );

        const startHttpMcpSession = (launch: (endpoint: McpToolEndpoint, lifetime: AbortSignal) => Promise<Completion>) =>
          this.runManagedHttpSession(options.request, turnSignal, ws.timeoutMs, launch, cleanupOnce, () => {
            sessionTookOwnership = true;
          });

        const startNativeMcpSession = (launch: (endpoint: NativeToolEndpoint, lifetime: AbortSignal) => Promise<Completion>) =>
          this.runManagedNativeSession(options.request, turnSignal, ws.timeoutMs, launch, cleanupOnce, () => {
            sessionTookOwnership = true;
          });

        const plan = this.prepareTurn({ adapter: ws.adapter, request: options.request, prompt: ws.prompt });
        const context: ProviderPtyTurnContext = {
          appId: this.id,
          adapter: ws.adapter,
          transport: ws.transport,
          request: options.request,
          paths: ws.paths,
          reqDir: ws.reqDir,
          visibleWork: ws.visibleWork,
          visiblePkg: ws.visiblePkg,
          backend: ws.backend,
          spec: ws.spec,
          program: ws.program,
          prompt: ws.prompt,
          signal: turnSignal,
          timeoutMs: ws.timeoutMs,
          execTui,
          startHttpMcpSession,
          startNativeMcpSession
        };

        if (plan.runMcpTurn) {
          return await plan.runMcpTurn(context);
        }

        const mcp = ws.adapter.declarativeApp.mcpToolProxy;
        if (mcp && options.request.tools.length > 0) {
          if (typeof mcp !== 'object' || mcp.type !== 'config-file') {
            throw new SourceError('upstream', 'MCP entry does not match its transport');
          }
          return await startHttpMcpSession(async (endpoint, lifetime) => {
            const text = await withMcpConfigFile(ws.reqDir, mcp.path, endpoint, lifetime, runSignal =>
              execTui({ signal: runSignal, prompt: ws.prompt })
            );
            return { text, free: true, ...(ws.adapter.model ? { servedModel: ws.adapter.model } : {}) };
          });
        }

        if (plan.runPlainTurn) {
          const { text, usage } = await plan.runPlainTurn(context);
          return withUsageCounts({ text, ...(ws.adapter.model ? { servedModel: ws.adapter.model } : {}), free: true }, usage);
        }

        const text = await execTui({ signal: turnSignal, prompt: ws.prompt });
        return { text, ...(ws.adapter.model ? { servedModel: ws.adapter.model } : {}), free: true };
      } finally {
        if (!sessionTookOwnership) {
          await cleanupOnce();
        }
      }
    });
  }

  startOneshotMcp(options: {
    request: ModelRequest;
    signal: AbortSignal;
    timeoutMs: number;
    adapter: DeclarativeAppAdapter;
    reqDir: string;
    visibleWork: string;
    run(extraArgs: string[], signal: AbortSignal): Promise<string>;
    onEnded?: (() => void) | undefined;
  }): Promise<Completion> {
    const turnSignal = AbortSignal.any([options.signal, this.shutdown.signal, this.cancelController.signal]);
    let cleanupPromise: Promise<void> | undefined;
    const cleanupOnce = () => cleanupPromise ??= (async () => {
      options.onEnded?.();
      await rm(options.reqDir, { recursive: true, force: true }).catch(() => {});
    })();

    const mcp = options.adapter.declarativeApp.mcpToolProxy;
    const reply = (text: string): Completion => ({
      text,
      free: true,
      ...(options.adapter.model ? { servedModel: options.adapter.model } : {})
    });

    return this.runManagedHttpSession(options.request, turnSignal, options.timeoutMs, async (endpoint, lifetime) => {
      if (mcp === 'copilot-http') {
        return reply(await withCopilotMcpConfig(options.reqDir, options.visibleWork, endpoint, lifetime, options.run));
      }
      if (typeof mcp !== 'object') {
        throw new SourceError('upstream', 'MCP entry does not match its transport');
      }
      if (mcp.type === 'config-file') {
        return reply(await withMcpConfigFile(options.reqDir, mcp.path, endpoint, lifetime, runSignal => options.run([], runSignal)));
      }
      throw new SourceError('upstream', 'Hermes MCP requires the terminal transport');
    }, cleanupOnce);
  }

  startAcpMcp(options: {
    request: ModelRequest;
    signal: AbortSignal;
    timeoutMs: number;
    reqDir: string;
    run(signal: AbortSignal, endpoint: McpToolEndpoint): Promise<Completion>;
  }): Promise<Completion> {
    const turnSignal = AbortSignal.any([options.signal, this.shutdown.signal, this.cancelController.signal]);
    let cleanupPromise: Promise<void> | undefined;
    const cleanupOnce = () => cleanupPromise ??= rm(options.reqDir, { recursive: true, force: true }).catch(() => {});

    return this.runManagedHttpSession(
      options.request,
      turnSignal,
      options.timeoutMs,
      (endpoint, lifetime) => options.run(lifetime, endpoint),
      cleanupOnce
    );
  }

  async cancel(reason: unknown = new SourceError('cancelled', `${this.id} transport cancelled`)): Promise<void> {
    const previousCancel = this.cancelController;
    this.cancelController = new AbortController();
    previousCancel.abort(reason);
    await this.proxy.close();
    await Promise.allSettled([...this.activeOperations]);
  }

  async close(): Promise<void> {
    const reason = new SourceError('cancelled', `${this.id} stopped during shutdown`);
    this.shutdown.abort(reason);
    await this.cancel(reason);
  }

  private trackOperation<T>(work: () => Promise<T>): Promise<T> {
    const task = work();
    const settled = task.then(() => {}, () => {});
    this.activeOperations.add(settled);
    settled.finally(() => { this.activeOperations.delete(settled); });
    return task;
  }

  private runManagedHttpSession(
    request: ModelRequest,
    signal: AbortSignal,
    timeoutMs: number,
    launch: (endpoint: McpToolEndpoint, lifetime: AbortSignal) => Promise<Completion>,
    cleanupOnce: () => Promise<void>,
    onSessionRegistered?: () => void
  ): Promise<Completion> {
    let launchEntered = false;
    let resolveSessionCleanup!: () => void;
    const sessionCleanup = new Promise<void>(resolve => { resolveSessionCleanup = resolve; });
    this.activeOperations.add(sessionCleanup);
    const finishCleanup = async () => {
      try {
        await cleanupOnce();
      } finally {
        this.activeOperations.delete(sessionCleanup);
        resolveSessionCleanup();
      }
    };

    try {
      const waitPromise = this.proxy.start(request, signal, timeoutMs, async (endpoint, lifetime) => {
        launchEntered = true;
        const activeLifetime = AbortSignal.any([lifetime, this.shutdown.signal, this.cancelController.signal]);
        try {
          return await launch(endpoint, activeLifetime);
        } finally {
          await finishCleanup();
        }
      });
      onSessionRegistered?.();
      return waitPromise.catch(async error => {
        if (!launchEntered) await finishCleanup();
        throw error;
      });
    } catch (error) {
      void finishCleanup();
      throw error;
    }
  }

  private runManagedNativeSession(
    request: ModelRequest,
    signal: AbortSignal,
    timeoutMs: number,
    launch: (endpoint: NativeToolEndpoint, lifetime: AbortSignal) => Promise<Completion>,
    cleanupOnce: () => Promise<void>,
    onSessionRegistered?: () => void
  ): Promise<Completion> {
    let launchEntered = false;
    let resolveSessionCleanup!: () => void;
    const sessionCleanup = new Promise<void>(resolve => { resolveSessionCleanup = resolve; });
    this.activeOperations.add(sessionCleanup);
    const finishCleanup = async () => {
      try {
        await cleanupOnce();
      } finally {
        this.activeOperations.delete(sessionCleanup);
        resolveSessionCleanup();
      }
    };

    try {
      const waitPromise = this.proxy.startNative(request, signal, timeoutMs, async (endpoint, lifetime) => {
        launchEntered = true;
        const activeLifetime = AbortSignal.any([lifetime, this.shutdown.signal, this.cancelController.signal]);
        try {
          return await launch(endpoint, activeLifetime);
        } finally {
          await finishCleanup();
        }
      });
      onSessionRegistered?.();
      return waitPromise.catch(async error => {
        if (!launchEntered) await finishCleanup();
        throw error;
      });
    } catch (error) {
      void finishCleanup();
      throw error;
    }
  }
}
