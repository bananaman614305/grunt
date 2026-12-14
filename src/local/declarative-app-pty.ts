import { rm } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import type { DeclarativeAppAdapter, DeclarativeAppErrorPatterns } from '../registry.js';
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
import type {
  PreparedProviderTurn,
  ProviderPtyTurnContext,
  ProviderRuntimeHook,
  PtyTransportConfig,
  TuiExecutionOptions
} from './declarative-app-hook.js';
import { McpToolProxy, withCopilotMcpConfig, withMcpConfigFile } from './mcp-tool-proxy.js';
import type { McpToolEndpoint, McpToolProxyOptions, NativeToolEndpoint } from './mcp-tool-proxy.js';
import { openSandboxPane, terminalPasteText } from './multiplexer.js';
import { stripAnsi as stripAnsiCodes } from './process-utils.js';
import { hasPromptPolicySignal, PromptPolicyRefusal } from './provider-error.js';
import { SourceError, preventReplay, requestRefusal, withUsageCounts } from './source-contract.js';
import type { Completion, ModelRequest } from './source-contract.js';

export const DEFAULT_TUI_TIMEOUT_MS = 30000;

export type {
  PreparedProviderTurn,
  ProviderPtyTurnContext,
  ProviderRuntimeHook,
  PtyTransportConfig,
  TuiExecutionOptions
} from './declarative-app-hook.js';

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

export const DEFAULT_PROVIDER_RUNTIME_HOOKS: readonly ProviderRuntimeHook[] = [
  hermesRuntimeHook,
  freebuffRuntimeHook
];

export interface ResolvedPtyTurnTarget {
  adapter: DeclarativeAppAdapter;
  binaryRelPath?: string | undefined;
  transport: PtyTransportConfig;
  prompt: string;
  timeoutMs: number;
  terminalTimeoutMs?: number | undefined;
}

export interface PreparedPtyWorkspace extends ResolvedPtyTurnTarget {
  paths: AppSandboxPaths;
  reqDir: string;
  visibleWork: string;
  visiblePkg: string;
  backend: SandboxBackend;
  spec: SandboxMountSpec;
  program: string;
}

export interface PtyTransportStartOptions {
  lockKey: string;
  initialAdapter: DeclarativeAppAdapter;
  request: ModelRequest;
  signal: AbortSignal;
  dispatch(): void;
  onLockAcquired?(signal: AbortSignal): Promise<Completion> | undefined;
  resolveTarget?(options: {
    appLockHeld: boolean;
    signal: AbortSignal;
  }): Promise<ResolvedPtyTurnTarget>;
  prepareWorkspace(
    options: {
      appLockHeld: boolean;
      includeRequestCwd: boolean;
      signal: AbortSignal;
      target?: ResolvedPtyTurnTarget | undefined;
    }
  ): Promise<PreparedPtyWorkspace>;
}

interface CancelEpoch {
  readonly controller: AbortController;
  readonly operations: Set<Promise<void>>;
}

export function isPtyNativeToolRequest(adapter: DeclarativeAppAdapter, request: ModelRequest): boolean {
  return typeof adapter.declarativeApp.mcpToolProxy === 'object'
    && (request.tools.length > 0 || request.messages.at(-1)?.role === 'tool');
}

export class PtyMcpAppTransport {
  private readonly shutdown = new AbortController();
  private epoch: CancelEpoch = { controller: new AbortController(), operations: new Set() };
  private readonly activeCancelDrains = new Set<Promise<void>>();
  private readonly proxy: McpToolProxy;
  private readonly hooks: readonly ProviderRuntimeHook[];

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
    const activeSignal = AbortSignal.any([options.signal, this.shutdown.signal, this.epoch.controller.signal]);
    return this.proxy.resume(options.request, activeSignal, {
      replayHistory: this.replaysHistory(options.adapter)
    });
  }

  async start(options: PtyTransportStartOptions): Promise<Completion> {
    const epoch = this.epoch;
    const turnSignal = AbortSignal.any([options.signal, this.shutdown.signal, epoch.controller.signal]);
    turnSignal.throwIfAborted();

    const nativeToolRequest = isPtyNativeToolRequest(options.initialAdapter, options.request);

    return this.trackOperation(epoch, async () => {
      // Acquire the app lock before readiness checks and workspace staging so queued cleanup
      // cannot remove the app between readiness and directory creation. Isolated-profile turns
      // release the lock right after workspace preparation; shared-home turns keep it.
      let releaseLock: (() => Promise<void>) | undefined = await acquireHeldAppLock(options.lockKey, turnSignal);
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
        if (!nativeToolRequest) {
          const resumed = options.onLockAcquired?.(turnSignal);
          if (resumed) return await resumed;
        }

        const target = options.resolveTarget
          ? await options.resolveTarget({ appLockHeld: true, signal: turnSignal })
          : undefined;
        let plan = this.prepareTurn(target
          ? { adapter: target.adapter, request: options.request, prompt: target.prompt }
          : { adapter: options.initialAdapter, request: options.request });

        if (target && options.request.messages.at(-1)?.role === 'tool' && !plan.replayHistory) {
          const resumed = this.proxy.resume(options.request, turnSignal, { replayHistory: false });
          if (resumed) return await resumed;
        }

        const planAdapter = target?.adapter ?? options.initialAdapter;
        const includeRequestCwd = plan.includeRequestCwd
          ?? (planAdapter.declarativeApp.execution === 'inference');
        turnSignal.throwIfAborted();
        prepared = await options.prepareWorkspace({
          appLockHeld: true,
          includeRequestCwd,
          signal: turnSignal,
          target
        });
        const ws = prepared;
        if (!target || ws.adapter !== target.adapter || ws.prompt !== target.prompt) {
          plan = this.prepareTurn({ adapter: ws.adapter, request: options.request, prompt: ws.prompt });
        }
        if (plan.isolatedSessionHome === true && releaseLock) {
          const releaseEarly = releaseLock;
          releaseLock = undefined;
          await releaseEarly();
        }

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
          this.runManagedHttpSession(epoch, options.request, turnSignal, ws.timeoutMs, launch, cleanupOnce, () => {
            sessionTookOwnership = true;
          });

        const startNativeMcpSession = (launch: (endpoint: NativeToolEndpoint, lifetime: AbortSignal) => Promise<Completion>) =>
          this.runManagedNativeSession(epoch, options.request, turnSignal, ws.timeoutMs, launch, cleanupOnce, () => {
            sessionTookOwnership = true;
          });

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
    let cleanupPromise: Promise<void> | undefined;
    const cleanupOnce = () => cleanupPromise ??= (async () => {
      options.onEnded?.();
      await rm(options.reqDir, { recursive: true, force: true }).catch(() => {});
    })();

    try {
      const epoch = this.epoch;
      const turnSignal = AbortSignal.any([options.signal, this.shutdown.signal, epoch.controller.signal]);
      const mcp = options.adapter.declarativeApp.mcpToolProxy;
      const reply = (text: string): Completion => ({
        text,
        free: true,
        ...(options.adapter.model ? { servedModel: options.adapter.model } : {})
      });

      return this.runManagedHttpSession(epoch, options.request, turnSignal, options.timeoutMs, async (endpoint, lifetime) => {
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
    } catch (error) {
      return cleanupOnce().then(() => Promise.reject(error));
    }
  }

  startAcpMcp(options: {
    request: ModelRequest;
    signal: AbortSignal;
    timeoutMs: number;
    reqDir: string;
    run(signal: AbortSignal, endpoint: McpToolEndpoint): Promise<Completion>;
  }): Promise<Completion> {
    let cleanupPromise: Promise<void> | undefined;
    const cleanupOnce = () => cleanupPromise ??= rm(options.reqDir, { recursive: true, force: true }).catch(() => {});

    try {
      const epoch = this.epoch;
      const turnSignal = AbortSignal.any([options.signal, this.shutdown.signal, epoch.controller.signal]);
      return this.runManagedHttpSession(
        epoch,
        options.request,
        turnSignal,
        options.timeoutMs,
        (endpoint, lifetime) => options.run(lifetime, endpoint),
        cleanupOnce
      );
    } catch (error) {
      return cleanupOnce().then(() => Promise.reject(error));
    }
  }

  async cancel(reason: unknown = new SourceError('cancelled', `${this.id} transport cancelled`)): Promise<void> {
    const cancelledEpoch = this.epoch;
    this.epoch = { controller: new AbortController(), operations: new Set() };
    const proxyClosing = this.proxy.close(reason);
    cancelledEpoch.controller.abort(reason);
    const drain = (async () => {
      await Promise.allSettled([proxyClosing]);
      while (cancelledEpoch.operations.size > 0) {
        await Promise.allSettled([...cancelledEpoch.operations]);
      }
    })();
    this.activeCancelDrains.add(drain);
    try {
      await drain;
    } finally {
      this.activeCancelDrains.delete(drain);
    }
  }

  async close(): Promise<void> {
    const reason = new SourceError('cancelled', `${this.id} stopped during shutdown`);
    this.shutdown.abort(reason);
    await this.cancel(reason);
    if (this.activeCancelDrains.size > 0) {
      await Promise.allSettled([...this.activeCancelDrains]);
    }
  }

  private registerOperation(epoch: CancelEpoch, operation: Promise<void>): void {
    epoch.operations.add(operation);
    void operation.finally(() => { epoch.operations.delete(operation); });
  }

  private trackOperation<T>(epoch: CancelEpoch, work: () => Promise<T>): Promise<T> {
    const task = work();
    const settled = task.then(() => {}, () => {});
    this.registerOperation(epoch, settled);
    return task;
  }

  private runManagedHttpSession(
    epoch: CancelEpoch,
    request: ModelRequest,
    signal: AbortSignal,
    timeoutMs: number,
    launch: (endpoint: McpToolEndpoint, lifetime: AbortSignal) => Promise<Completion>,
    cleanupOnce: () => Promise<void>,
    onSessionRegistered?: () => void
  ): Promise<Completion> {
    if (signal.aborted) {
      const reason = signal.reason ?? new SourceError('cancelled', `${this.id} transport cancelled`);
      const cleaning = cleanupOnce();
      this.registerOperation(epoch, cleaning);
      return cleaning.then(() => Promise.reject(reason));
    }
    let launchEntered = false;
    let resolveSessionCleanup!: () => void;
    const sessionCleanup = new Promise<void>(resolve => { resolveSessionCleanup = resolve; });
    this.registerOperation(epoch, sessionCleanup);
    const finishCleanup = async () => {
      try {
        await cleanupOnce();
      } finally {
        resolveSessionCleanup();
      }
    };

    try {
      const waitPromise = this.proxy.start(request, signal, timeoutMs, async (endpoint, lifetime) => {
        launchEntered = true;
        const activeLifetime = AbortSignal.any([lifetime, this.shutdown.signal, epoch.controller.signal]);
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
    epoch: CancelEpoch,
    request: ModelRequest,
    signal: AbortSignal,
    timeoutMs: number,
    launch: (endpoint: NativeToolEndpoint, lifetime: AbortSignal) => Promise<Completion>,
    cleanupOnce: () => Promise<void>,
    onSessionRegistered?: () => void
  ): Promise<Completion> {
    if (signal.aborted) {
      const reason = signal.reason ?? new SourceError('cancelled', `${this.id} transport cancelled`);
      const cleaning = cleanupOnce();
      this.registerOperation(epoch, cleaning);
      return cleaning.then(() => Promise.reject(reason));
    }
    let launchEntered = false;
    let resolveSessionCleanup!: () => void;
    const sessionCleanup = new Promise<void>(resolve => { resolveSessionCleanup = resolve; });
    this.registerOperation(epoch, sessionCleanup);
    const finishCleanup = async () => {
      try {
        await cleanupOnce();
      } finally {
        resolveSessionCleanup();
      }
    };

    try {
      const waitPromise = this.proxy.startNative(request, signal, timeoutMs, async (endpoint, lifetime) => {
        launchEntered = true;
        const activeLifetime = AbortSignal.any([lifetime, this.shutdown.signal, epoch.controller.signal]);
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
