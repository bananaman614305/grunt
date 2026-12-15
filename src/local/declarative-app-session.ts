import { rm } from 'node:fs/promises';
import type { DeclarativeAppAdapter, DeclarativeAppErrorPatterns } from '../registry.js';
import { McpToolProxy, withCopilotMcpConfig, withMcpConfigFile } from './mcp-tool-proxy.js';
import type { McpToolEndpoint, McpToolProxyOptions, NativeToolEndpoint } from './mcp-tool-proxy.js';
import { stripTerminalAnsi } from './process-utils.js';
import { PromptPolicyRefusal } from './provider-error.js';
import { hasPromptPolicySignal } from './wire-inspection.js';
import type { ProviderRuntimeHook } from './declarative-app-hook.js';
import { SourceError, preventReplay } from './source-contract.js';
import type { Completion, ModelRequest } from './source-contract.js';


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

export function classifyCliError(
  id: string,
  combined: string,
  patterns?: DeclarativeAppErrorPatterns,
  hooks?: readonly ProviderRuntimeHook[]
): SourceError {
  const sample = stripTerminalAnsi(combined).slice(0, 16384);
  if (hasPromptPolicySignal(sample)) return new PromptPolicyRefusal(`${id} refused the prompt`);
  for (const hook of hooks ?? []) {
    const classified = hook.classifyCliError?.(id, sample);
    if (classified) return classified;
  }
  if (patterns?.quota && new RegExp(patterns.quota, 'i').test(sample)) return new SourceError('quota', `${id} reported quota exhaustion`);
  if (patterns?.loggedOut && new RegExp(patterns.loggedOut, 'i').test(sample)) return new SourceError('logged_out', `${id} requires sign-in. Run: usegrunt add ${id}`);
  // A refusal the CLI reports comes from the provider. It is returned as is and never retried elsewhere.
  if (patterns?.refused && new RegExp(patterns.refused, 'i').test(sample)) return preventReplay(new SourceError('refused', `${id} refused the request`), '');
  if (/quota|rate.?limit|usage.?limit|too many requests|credits?.*exhaust/i.test(sample)) return new SourceError('quota', `${id} reported quota exhaustion`);
  if (/not logged in|logged out|sign.?in|unauthorized|authentication required|login required|\b401\b/i.test(sample)) return new SourceError('logged_out', `${id} requires sign-in. Run: usegrunt add ${id}`);
  return new SourceError('upstream', `${id} CLI request failed`);
}

export interface CancelEpoch {
  readonly controller: AbortController;
  readonly operations: Set<Promise<void>>;
}

export class McpSessionManager {
  readonly shutdown = new AbortController();
  private epoch: CancelEpoch = { controller: new AbortController(), operations: new Set() };
  private readonly activeCancelDrains = new Set<Promise<void>>();
  private readonly proxy: McpToolProxy;

  constructor(private readonly id: string, proxyOptions?: McpToolProxyOptions) {
    this.proxy = new McpToolProxy(proxyOptions);
  }

  currentEpoch(): CancelEpoch {
    return this.epoch;
  }

  turnSignal(signal: AbortSignal, epoch = this.epoch): AbortSignal {
    return AbortSignal.any([signal, this.shutdown.signal, epoch.controller.signal]);
  }

  resume(request: ModelRequest, signal: AbortSignal, options?: { replayHistory: boolean }): Promise<Completion> | undefined {
    return this.proxy.resume(request, this.turnSignal(signal), options);
  }

  hasPausedSession(request: ModelRequest): boolean {
    return this.proxy.hasPausedSession(request);
  }

  registerOperation(epoch: CancelEpoch, operation: Promise<void>): void {
    epoch.operations.add(operation);
    void operation.finally(() => { epoch.operations.delete(operation); });
  }

  trackOperation<T>(epoch: CancelEpoch, work: () => Promise<T>): Promise<T> {
    const task = work();
    const settled = task.then(() => {}, () => {});
    this.registerOperation(epoch, settled);
    return task;
  }

  runManagedSession(
    mode: 'http',
    epoch: CancelEpoch,
    request: ModelRequest,
    signal: AbortSignal,
    timeoutMs: number,
    launch: (endpoint: McpToolEndpoint, lifetime: AbortSignal) => Promise<Completion>,
    cleanupOnce: () => Promise<void>,
    onSessionRegistered?: () => void,
    options?: { classifyDeadlineAbort?: boolean }
  ): Promise<Completion>;
  runManagedSession(
    mode: 'native',
    epoch: CancelEpoch,
    request: ModelRequest,
    signal: AbortSignal,
    timeoutMs: number,
    launch: (endpoint: NativeToolEndpoint, lifetime: AbortSignal) => Promise<Completion>,
    cleanupOnce: () => Promise<void>,
    onSessionRegistered?: () => void,
    options?: { classifyDeadlineAbort?: boolean }
  ): Promise<Completion>;
  runManagedSession(
    mode: 'http' | 'native',
    epoch: CancelEpoch,
    request: ModelRequest,
    signal: AbortSignal,
    timeoutMs: number,
    launch: ((endpoint: McpToolEndpoint, lifetime: AbortSignal) => Promise<Completion>)
      | ((endpoint: NativeToolEndpoint, lifetime: AbortSignal) => Promise<Completion>),
    cleanupOnce: () => Promise<void>,
    onSessionRegistered?: () => void,
    options?: { classifyDeadlineAbort?: boolean }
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
      const runLaunch = async (endpoint: McpToolEndpoint | NativeToolEndpoint, lifetime: AbortSignal) => {
        launchEntered = true;
        const activeLifetime = AbortSignal.any([lifetime, this.shutdown.signal, epoch.controller.signal]);
        try {
          return mode === 'http'
            ? await (launch as (endpoint: McpToolEndpoint, lifetime: AbortSignal) => Promise<Completion>)(endpoint as McpToolEndpoint, activeLifetime)
            : await (launch as (endpoint: NativeToolEndpoint, lifetime: AbortSignal) => Promise<Completion>)(endpoint as NativeToolEndpoint, activeLifetime);
        } finally {
          await finishCleanup();
        }
      };
      const waitPromise = mode === 'http'
        ? this.proxy.start(request, signal, timeoutMs, runLaunch, options)
        : this.proxy.startNative(request, signal, timeoutMs, runLaunch, options);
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
      const turnSignal = this.turnSignal(options.signal, epoch);
      const mcp = options.adapter.declarativeApp.mcpToolProxy;
      const reply = (text: string): Completion => ({
        text,
        free: true,
        ...(options.adapter.model ? { servedModel: options.adapter.model } : {})
      });

      return this.runManagedSession('http', epoch, options.request, turnSignal, options.timeoutMs, async (endpoint, lifetime) => {
        if (mcp === 'copilot-http') {
          return reply(await withCopilotMcpConfig(options.reqDir, options.visibleWork, endpoint, lifetime, options.run));
        }
        if (typeof mcp === 'object' && mcp.type === 'config-file') {
          return reply(await withMcpConfigFile(options.reqDir, mcp.path, endpoint, lifetime, runSignal => options.run([], runSignal)));
        }
        throw new SourceError('upstream', 'MCP entry does not match its transport');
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
      const turnSignal = this.turnSignal(options.signal, epoch);
      return this.runManagedSession(
        'http',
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
}
