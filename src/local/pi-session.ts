// Managed by Grunt: Pi session runtime.
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import type * as PiContextBundle from './pi-context.js';
import type * as PiReceiptsBundle from './pi-receipts.js';
import type * as PiAuditBundle from './pi-audit.js';
import type * as PiToolsBundle from './pi-tools.js';
import { carryOverPiReport } from './pi-carryover.js';
import type { PiCarryoverMessage } from './pi-carryover.js';
import {
  formatGruntFailoverWarning,
  classifyGruntRouteError,
  resolveGruntBaseUrl,
  resumePiTurn,
  waitForGruntFailover,
  RESUME_BACKOFF_BASE_MS,
  RESUME_BACKOFF_MAX_MS
} from './pi-resume.js';
import type { GruntRouteError } from './pi-resume.js';
import type {
  PiAgentMessage,
  PiAiModule,
  PiAssistantMessageEventStream,
  PiRuntimeTools,
  PiSessionContext,
  PiStreamContext,
  PiStreamEvent,
  PiStreamModel,
  PiStreamOptions,
  PiStreamSimpleFn,
  PiToolHookEvents,
  RuntimeEntry
} from './pi-session-types.js';
import { GRUNT_TOOLS, registerGruntWebTools } from './pi-web-tools.js';

type PiContextHooks = ReturnType<typeof PiContextBundle.createPiContext>;
type PiMessage = Parameters<PiContextHooks['withoutThinking']>[0];
type PiToolCallEvent = Parameters<PiContextHooks['toolCall']>[0];
type PiToolResultEvent = Parameters<PiContextHooks['toolResult']>[0] & Parameters<PiReceiptsBundle.PiReceipts['toolResult']>[0];
interface PiInputEvent { source?: string }
interface PiBeforeAgentStartEvent { systemPrompt: string }
interface PiCompactPreparation {
  messagesToSummarize: PiMessage[];
  turnPrefixMessages?: PiMessage[];
  entriesToSummarize: Array<{ type: 'message'; message: PiMessage } | { type?: string; message?: PiMessage }>;
  userWantsSummary?: boolean;
}
interface PiSessionBeforeCompactEvent { preparation: PiCompactPreparation }
interface PiSessionBeforeTreeEvent { preparation: PiCompactPreparation }
interface PiProviderHeadersEvent { headers: Record<string, string> }
interface PiHookEvents extends PiToolHookEvents {
  tool_call: [event: PiToolCallEvent, ctx: PiSessionContext];
  tool_execution_start: [event: unknown, ctx: PiSessionContext];
  tool_result: [event: PiToolResultEvent, ctx: PiSessionContext];
  message_update: [event: { message: PiAgentMessage }, ctx: PiSessionContext];
  message_end: [event: { message: PiMessage & PiAgentMessage }, ctx: PiSessionContext];
  context: [event: Parameters<PiContextHooks['context']>[0], ctx: PiSessionContext];
  input: [event: PiInputEvent, ctx: PiSessionContext];
  before_agent_start: [event: PiBeforeAgentStartEvent, ctx: PiSessionContext];
  agent_start: [event: unknown, ctx: PiSessionContext];
  agent_settled: [event: unknown, ctx: PiSessionContext];
  session_before_compact: [event: PiSessionBeforeCompactEvent, ctx: PiSessionContext];
  session_before_tree: [event: PiSessionBeforeTreeEvent, ctx: PiSessionContext];
  session_compact: [event: RuntimeEntry, ctx: PiSessionContext];
  before_provider_headers: [event: PiProviderHeadersEvent, ctx: PiSessionContext];
  agent_end: [event: { messages: PiAgentMessage[] }, ctx: PiSessionContext];
}
interface PiRuntime extends PiRuntimeTools, Pick<PiToolsBundle.PiExtensionLike, 'getSettings'> {
  on: <K extends keyof PiHookEvents>(event: K, listener: (...args: PiHookEvents[K]) => unknown) => void;
  appendEntry?: (kind: string, data: RuntimeEntry) => unknown;
  registerProvider?: (name: string, config: Record<string, unknown>) => void;
  registerTool?: (tool: object) => void;
  sendMessage?: (message: PiCarryoverMessage) => void;
  sendUserMessage?: (message: string, options: { deliverAs: 'steer' }) => void;
  setActiveTools?: (names: string[]) => void;
}

function lazyBundleImport<T>(file: string) {
  const specifier = './' + file;
  let pending: Promise<T> | undefined;
  let retry = '';
  return () => pending ??= (import(specifier + retry) as Promise<T>).catch(error => {
    pending = undefined;
    retry = `?retry=${randomUUID()}`;
    throw error;
  });
}

const loadContextBundle = lazyBundleImport<typeof PiContextBundle>('__PI_CONTEXT_MODULE_FILE__');
const loadReceiptsBundle = lazyBundleImport<typeof PiReceiptsBundle>('__PI_RECEIPTS_MODULE_FILE__');
const loadAuditBundle = lazyBundleImport<typeof PiAuditBundle>('__PI_AUDIT_MODULE_FILE__');
const loadToolsBundle = lazyBundleImport<typeof PiToolsBundle>('__PI_TOOLS_MODULE_FILE__');

interface PiAddonSettings {
  contextPruner?: boolean;
  receipts?: boolean;
  outlineHashline?: boolean;
  carryOver?: boolean;
  resumeSteer?: boolean;
  veritaserum?: boolean;
}

function readAddonSettings(): PiAddonSettings | undefined {
  for (const path of ['../../grunt-addons.json', './grunt-addons.json']) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Pi addon settings must be an object');
      const settings = parsed as Record<string, unknown>;
      for (const key of ['contextPruner', 'receipts', 'outlineHashline', 'carryOver', 'resumeSteer', 'veritaserum']) {
        if (settings[key] !== undefined && typeof settings[key] !== 'boolean') throw new Error(`Pi addon setting ${key} must be a boolean`);
      }
      return settings as PiAddonSettings;
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return undefined;
}

function resolveInnerOpenAICompletionsStream(piAi?: PiAiModule): PiStreamSimpleFn | undefined {
  return piAi?.getApiProvider?.('openai-completions')?.streamSimple
    ?? piAi?.openAICompletionsApi?.()?.streamSimple
    ?? piAi?.streamSimpleOpenAICompletions
    ?? piAi?.streamSimple;
}

function hasGruntProvider(ctx?: PiSessionContext): boolean {
  const registry = ctx?.modelRegistry;
  if (typeof registry?.getProvider === 'function') return Boolean(registry.getProvider('grunt'));
  if (typeof registry?.find === 'function') return Boolean(registry.find('grunt', 'grunt'));
  return false;
}

function hasAssistantOutput(message: PiAgentMessage | undefined): boolean {
  if (!message) return false;
  if (typeof message.content === 'string') return message.content.length > 0;
  if (!Array.isArray(message.content)) return false;
  return message.content.some(part => {
    if (!part || typeof part !== 'object') return false;
    const block = part as { type?: unknown; text?: unknown; thinking?: unknown };
    if (block.type === 'text') return typeof block.text === 'string' && block.text.length > 0;
    if (block.type === 'thinking') return typeof block.thinking === 'string' && block.thinking.length > 0;
    return true;
  });
}

function buildTerminalMessage(
  model: PiStreamModel,
  stopReason: 'aborted' | 'error',
  errorMessage: string,
  template?: PiAgentMessage
): PiAgentMessage {
  return {
    ...(template ?? {}),
    role: 'assistant',
    content: [],
    api: template?.api ?? model.api ?? 'openai-completions',
    provider: template?.provider ?? model.provider,
    model: template?.model ?? model.id ?? 'grunt',
    usage: template?.usage ?? {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
    },
    stopReason,
    errorMessage,
    timestamp: Date.now()
  };
}

export default function gruntSessionExtension(pi: PiRuntime, nativePi?: PiToolsBundle.NativePiToolsModule, piAi?: PiAiModule) {
  const settings = readAddonSettings();
  const enabled = (name: string, setting: unknown) => process.env[name] === undefined ? setting !== false : process.env[name] !== '0';
  const contextPruner = enabled('GRUNT_PI_CONTEXT_PRUNER', settings?.contextPruner);
  const recordReceipts = enabled('GRUNT_PI_RECEIPTS', settings?.receipts);
  const outlineHashline = enabled('GRUNT_PI_OUTLINE_HASHLINE', settings?.outlineHashline);
  const carryOver = enabled('GRUNT_PI_CARRYOVER', settings?.carryOver);
  const resumeSteer = enabled('GRUNT_PI_RESUME_STEER', settings?.resumeSteer);
  const veritaserum = enabled('GRUNT_PI_VERITASERUM', settings?.veritaserum);
  let resumeBackoffMs = RESUME_BACKOFF_BASE_MS;
  let managedRead = false;
  let activeCtx: PiSessionContext | undefined;
  let providerRegistered = false;
  let turnId: string | undefined;
  let turnExposedOutput = false;
  let turnStartedTool = false;
  const replayBlocked = () => turnExposedOutput || turnStartedTool;
  const resetTurn = (ctx?: PiSessionContext) => {
    turnId = ctx?.model?.provider === 'grunt' ? randomUUID() : undefined;
    turnExposedOutput = false;
    turnStartedTool = false;
  };
  const handledStreamErrors = new WeakSet<object>();
  const completedRouteErrors = new WeakMap<object, GruntRouteError | 'terminal'>();
  let lastWrapperError: { errorMessage?: string | undefined; timestamp?: number | undefined } | undefined;
  const recordWrapperError = (message: PiAgentMessage | undefined) => {
    if (!message || typeof message !== 'object') return;
    handledStreamErrors.add(message);
    lastWrapperError = { errorMessage: message.errorMessage, timestamp: message.timestamp };
  };
  const wasHandledByWrapper = (message: PiAgentMessage | undefined): boolean => {
    if (!message) return false;
    if (handledStreamErrors.has(message)) return true;
    return Boolean(
      lastWrapperError
      && lastWrapperError.errorMessage === message.errorMessage
      && (lastWrapperError.timestamp === undefined || message.timestamp === undefined || lastWrapperError.timestamp === message.timestamp)
    );
  };
  const wrapGruntStream = (
    model: PiStreamModel,
    context: PiStreamContext,
    options: PiStreamOptions | undefined,
    innerStreamSimple: PiStreamSimpleFn,
    createStream: () => PiAssistantMessageEventStream
  ): PiAssistantMessageEventStream => {
    if (model?.provider !== 'grunt' || !resumeSteer) {
      return innerStreamSimple(model, context, options);
    }
    const out = createStream();
    const signal = options?.signal;
    let workingMessageSet = false;
    const setWorking = (message?: string) => {
      workingMessageSet = message !== undefined;
      activeCtx?.ui?.setWorkingMessage?.(message);
    };
    const clearWorking = () => {
      if (!workingMessageSet) return;
      workingMessageSet = false;
      activeCtx?.ui?.setWorkingMessage?.(undefined);
    };
    let terminated = false;
    const finishWithEvent = (event: PiStreamEvent) => {
      if (terminated) return;
      terminated = true;
      clearWorking();
      out.push(event);
      out.end();
    };
    void (async () => {
      try {
        for (;;) {
          if (signal?.aborted) {
            const aborted = buildTerminalMessage(model, 'aborted', 'Request was aborted');
            recordWrapperError(aborted);
            finishWithEvent({ type: 'error', reason: 'aborted', error: aborted });
            return;
          }
          let inner: PiAssistantMessageEventStream;
          try {
            // Grunt owns route failover. Pi's adapter can retry HTTP failures
            // before it emits a stream event unless this dispatch disables it.
            inner = innerStreamSimple(model, context, { ...options, maxRetries: 0 });
          } catch (err) {
            const reason = signal?.aborted ? 'aborted' : 'error';
            const message = buildTerminalMessage(
              model,
              reason,
              reason === 'aborted' ? 'Request was aborted' : (err instanceof Error ? err.message : String(err))
            );
            recordWrapperError(message);
            finishWithEvent({ type: 'error', reason, error: message });
            return;
          }
          let bufferedStart: PiStreamEvent | undefined;
          let emittedOutput = false;
          let retryableFailure: { event: PiStreamEvent; routeError: GruntRouteError; message: PiAgentMessage } | undefined;
          for await (const event of inner) {
            if (event.type === 'start') {
              bufferedStart = event;
              continue;
            }
            if (event.type === 'error') {
              const errorEvent = event as { type: 'error'; reason: 'error' | 'aborted'; error: PiAgentMessage };
              const routeError = !replayBlocked() && errorEvent.reason === 'error'
                && errorEvent.error?.stopReason !== 'aborted' && !signal?.aborted
                ? classifyGruntRouteError(errorEvent.error?.errorMessage) : null;
              if (routeError && routeError !== 'terminal' && resolveGruntBaseUrl(activeCtx, model)) {
                retryableFailure = { event: errorEvent, routeError, message: errorEvent.error };
                break;
              }
              recordWrapperError(errorEvent.error);
              finishWithEvent(errorEvent);
              return;
            }
            if (event.type === 'done') {
              clearWorking();
              resumeBackoffMs = RESUME_BACKOFF_BASE_MS;
              lastWrapperError = undefined;
              if (bufferedStart && !emittedOutput) {
                out.push(bufferedStart);
                bufferedStart = undefined;
              }
              finishWithEvent(event);
              return;
            }
            if (!emittedOutput) {
              emittedOutput = true;
              turnExposedOutput = true;
              clearWorking();
              resumeBackoffMs = RESUME_BACKOFF_BASE_MS;
              lastWrapperError = undefined;
              if (bufferedStart) {
                out.push(bufferedStart);
                bufferedStart = undefined;
              }
            }
            out.push(event);
          }
          if (!retryableFailure) {
            clearWorking();
            if (!terminated) {
              terminated = true;
              out.end();
            }
            return;
          }
          const ready = await waitForGruntFailover({
            pi,
            ctx: activeCtx,
            model,
            messages: context?.messages,
            tools: context?.tools,
            sessionId: typeof options?.sessionId === 'string' ? options.sessionId : undefined,
            error: retryableFailure.routeError,
            backoffMs: resumeBackoffMs,
            signal,
            onConfirmedRetryable: (confirmedError) => {
              const warning = formatGruntFailoverWarning(confirmedError, retryableFailure?.message?.errorMessage);
              activeCtx?.ui?.notify?.(warning, 'warning');
              setWorking('Waiting for next Grunt route...');
            }
          });
          if (signal?.aborted) {
            const aborted = buildTerminalMessage(model, 'aborted', 'Request was aborted', retryableFailure.message);
            recordWrapperError(aborted);
            finishWithEvent({ type: 'error', reason: 'aborted', error: aborted });
            return;
          }
          if (!ready) {
            recordWrapperError(retryableFailure.message);
            finishWithEvent(retryableFailure.event);
            return;
          }
          resumeBackoffMs = Math.min(resumeBackoffMs * 3, RESUME_BACKOFF_MAX_MS);
          setWorking('Retrying on next Grunt route...');
        }
      } catch (err) {
        if (!terminated) {
          const reason = signal?.aborted ? 'aborted' : 'error';
          const message = buildTerminalMessage(
            model,
            reason,
            reason === 'aborted' ? 'Request was aborted' : (err instanceof Error ? err.message : String(err))
          );
          recordWrapperError(message);
          finishWithEvent({ type: 'error', reason, error: message });
        }
      } finally {
        clearWorking();
        if (!terminated) {
          terminated = true;
          out.end();
        }
      }
    })();
    return out;
  };
  const ensureGruntStreamWrapper = (ctx?: PiSessionContext) => {
    if (ctx) activeCtx = ctx;
    if (!resumeSteer || providerRegistered || typeof pi.registerProvider !== 'function' || !hasGruntProvider(ctx ?? activeCtx)) return;
    const createStream = piAi?.createAssistantMessageEventStream;
    const innerStreamSimple = resolveInnerOpenAICompletionsStream(piAi);
    if (typeof createStream !== 'function' || typeof innerStreamSimple !== 'function') return;
    try {
      pi.registerProvider('grunt', {
        api: 'openai-completions',
        streamSimple: (model: PiStreamModel, context: PiStreamContext, options?: PiStreamOptions) =>
          wrapGruntStream(model, context, options, innerStreamSimple, createStream)
      });
      providerRegistered = true;
    } catch {
      // Keep agent_end fallback active if provider registration fails.
    }
  };
  let piContext: Promise<PiContextHooks | undefined> | undefined;
  function loadPiContext() {
    if (contextPruner) return piContext ??= loadContextBundle()
      .then(({ createPiContext }) => createPiContext())
      .catch(() => { piContext = undefined; return undefined; });
  }
  let receipts: Promise<{ state: PiReceiptsBundle.PiReceipts; gate: typeof PiReceiptsBundle.evaluatePiCompletionGate } | undefined> | undefined;
  let compactedState: PiMessage | undefined;
  function receiptHooks(ctx: PiSessionContext) {
    if (!recordReceipts || ctx?.model?.provider !== 'grunt' || !ctx.cwd) return;
    return receipts ??= loadReceiptsBundle().then(module => ({
      state: new module.PiReceipts(ctx.sessionManager?.getBranch?.bind(ctx.sessionManager), () => ctx.sessionManager?.getSessionFile?.()),
      gate: module.evaluatePiCompletionGate
    })).catch(() => { receipts = undefined; return undefined; });
  }
  const hiddenTools = new Set();
  const syncGruntTools = (model: PiSessionContext['model']) => {
    if (typeof pi.registerTool !== 'function' || typeof pi.getActiveTools !== 'function' || typeof pi.setActiveTools !== 'function') return;
    const active = pi.getActiveTools();
    const isGrunt = model?.provider === 'grunt';
    if (!isGrunt) {
      const toHide = GRUNT_TOOLS.filter(name => active.includes(name));
      if (toHide.length) {
        for (const name of toHide) hiddenTools.add(name);
        pi.setActiveTools(active.filter((name: string) => !GRUNT_TOOLS.includes(name)));
      }
    } else if (hiddenTools.size) {
      const toRestore = GRUNT_TOOLS.filter(name => hiddenTools.has(name) && !active.includes(name));
      hiddenTools.clear();
      if (toRestore.length) {
        pi.setActiveTools([...active, ...toRestore]);
      }
    }
  };

  pi.on('session_start', (event, ctx) => {
    resumeBackoffMs = RESUME_BACKOFF_BASE_MS;
    resetTurn();
    piContext = undefined;
    receipts = undefined;
    compactedState = undefined;
    lastWrapperError = undefined;
    if (event?.reason === 'reload') providerRegistered = false;
    ensureGruntStreamWrapper(ctx);
    syncGruntTools(ctx?.model);
    if (carryOver && ctx?.model?.provider === 'grunt') return carryOverPiReport(pi, event, ctx);
  });

  pi.on('tool_execution_start', (_event, ctx) => {
    if (resumeSteer && ctx.model?.provider === 'grunt') turnStartedTool = true;
  });

  pi.on('tool_call', async (event, ctx) => {
    resumeBackoffMs = RESUME_BACKOFF_BASE_MS;
    if (ctx?.model?.provider === 'grunt' && event.toolName === 'bash' && event.input.timeout === undefined) {
      event.input.timeout = 120;
    }
    const hooks = await receiptHooks(ctx);
    await hooks?.state.toolCall(event, ctx.cwd);
    if (ctx?.model?.provider === 'grunt' && event.toolName === 'read') {
      return (await loadPiContext())?.toolCall(event, ctx, managedRead);
    }
  });

  pi.on('tool_result', async (event, ctx) => {
    if (ctx?.model?.provider !== 'grunt') return;
    const [hooks, context] = await Promise.all([receiptHooks(ctx), loadPiContext()]);
    if (hooks) {
      const preview = context && event.toolName === 'bash'
        ? (reservedBytes: number) => context.toolResult(event, ctx, reservedBytes) : undefined;
      const receipt = await hooks.state.toolResult(event, ctx.cwd, (kind, data) => pi.appendEntry?.(kind, data), preview,
        context?.toolOutputBudget?.(event));
      if (receipt) return receipt;
    }
    return context?.toolResult(event, ctx);
  });

  pi.on('message_update', ({ message }) => {
    if (resumeSteer && message.provider === 'grunt' && hasAssistantOutput(message)) turnExposedOutput = true;
  });

  pi.on('message_end', async (event, ctx) => {
    const { message } = event;
    if (ctx.model?.provider !== 'grunt' || message.role !== 'assistant') return;
    (await loadPiContext())?.messageEnd?.(event, ctx);
    if (!resumeSteer || message.provider !== 'grunt') return;
    turnExposedOutput ||= hasAssistantOutput(message);

    if (message.stopReason !== 'error' && message.stopReason !== 'length') return;
    const overflow = piAi?.isContextOverflow?.(message, ctx.model.contextWindow);
    const nativeRetry = message.stopReason === 'error' && (piAi?.isRetryableAssistantError?.(message) ?? true);
    const lengthRecovery = message.stopReason === 'length' && piAi?.isRecoverableLength?.(message, ctx.model.maxTokens ?? 0);

    // Pi classifies the saved message after agent_end, before its retry timer
    // exists. Preserve output and errors that already stop without a replay.
    if (replayBlocked() && (nativeRetry || overflow || lengthRecovery)) {
      const errorMessage = turnStartedTool
        ? 'Grunt stopped after tool execution. Continue manually from the existing tool results.'
        : 'Grunt response interrupted after output. Continue manually.';
      return { message: { ...message, stopReason: 'error', errorMessage } };
    }

    // Before output, preserve native overflow recovery and failures outside
    // Grunt's route policy. Save route details for the agent_end fallback.
    if (!nativeRetry || overflow) return;
    const routeError = classifyGruntRouteError(message.errorMessage);
    if (!routeError) return;
    const terminalMessage = {
      ...message,
      errorMessage: 'Grunt could not complete the request. Check Grunt status before starting another request.'
    };
    const disposition = wasHandledByWrapper(message) ? 'terminal' : routeError;
    completedRouteErrors.set(message, disposition);
    completedRouteErrors.set(terminalMessage, disposition);
    return { message: terminalMessage };
  });

  pi.on('context', async (event, ctx) => {
    activeCtx = ctx;
    if (ctx?.model?.provider !== 'grunt') return;
    const { messages } = event;
    const stateStart = messages.findLastIndex(message => message.role !== 'custom' || message.customType !== 'grunt_state') + 1;
    const state = compactedState ? [compactedState] : messages.slice(stateStart);
    // Refresh receipt state in the request only, before the user or the compaction summary.
    // Older sessions may still contain trailing receipt notes.
    const promptIndex = Math.max(0, messages.findLastIndex(message => message.role === 'user'));
    const withState = state.length ? [
      ...messages.slice(0, promptIndex), ...state, ...messages.slice(promptIndex, stateStart)
    ] : messages;
    const context = await loadPiContext();
    const projected = (await context?.context({ ...event, messages: withState }, ctx))?.messages ?? withState;

    // Pi sends custom messages as user messages. Move Grunt's context ahead of
    // the active tool chain or instruction after all note sources have run.
    const isNote = (message: PiMessage) => message.role === 'custom' && typeof message.customType === 'string' && /^grunt(?:[-_]|$)/.test(message.customType);
    if (!context && !state.length && !messages.some(isNote)) return;
    const instruction = projected.findLastIndex((message: PiMessage) => typeof message.role === 'string' && ['user', 'compactionSummary', 'branchSummary'].includes(message.role));
    const turnStart = Math.max(instruction, projected.findLastIndex((message: PiMessage) => message.role === 'assistant' && message.stopReason === 'stop'));
    const toolChain = projected.findIndex((message: PiMessage, index: number) => index > turnStart && message.role === 'assistant'
      && Array.isArray(message.content) && message.content.some(part => part.type === 'toolCall'));
    const anchor = toolChain >= 0 ? toolChain : instruction >= 0 ? instruction : projected.findIndex((message: PiMessage) => !isNote(message));
    if (anchor < 0) return { messages: [] };
    const suffix = projected.slice(anchor);
    return { messages: [...projected.slice(0, anchor), ...suffix.filter(isNote), ...suffix.filter((message: PiMessage) => !isNote(message))] };
  });

  pi.on('input', async (event, ctx) => {
    activeCtx = ctx;
    if (event.source === 'extension') return;
    const hooks = await receiptHooks(ctx);
    if (hooks) await hooks.state.beginPrompt(ctx.cwd);
  });

  async function stateMessage(hooks: { state: PiReceiptsBundle.PiReceipts }, cwd: string): Promise<PiMessage> {
    return { role: 'custom', customType: 'grunt_state', display: false, timestamp: Date.now(), content: await hooks.state.state(cwd) };
  }

  pi.on('before_agent_start', async (event, ctx) => {
    resetTurn(ctx);
    compactedState = undefined;
    lastWrapperError = undefined;
    ensureGruntStreamWrapper(ctx);
    const hooks = await receiptHooks(ctx);
    if (!hooks) return;
    if (!hooks.state.baseline) await hooks.state.beginPrompt(ctx.cwd);
    return { systemPrompt: event.systemPrompt + '\n\n' + await hooks.state.state(ctx.cwd) };
  });

  // Extension-triggered runs may begin without a before_agent_start event.
  pi.on('agent_start', (_event, ctx) => {
    if (ctx.model?.provider === 'grunt') turnId ??= randomUUID();
  });
  pi.on('agent_settled', () => resetTurn());

  pi.on('session_before_compact', async (event, ctx) => {
    if (ctx?.model?.provider !== 'grunt') return;
    const context = await loadPiContext();
    if (context) {
      // Pi serializes these outbound copies into a summarization prompt.
      const { preparation } = event;
      preparation.messagesToSummarize = preparation.messagesToSummarize.map(message => context.withoutThinking(message));
      if (preparation.turnPrefixMessages) preparation.turnPrefixMessages = preparation.turnPrefixMessages.map(message => context.withoutThinking(message));
    }
    const hooks = await receiptHooks(ctx);
    if (hooks) event.preparation.messagesToSummarize.push(await stateMessage(hooks, ctx.cwd));
  });

  pi.on('session_before_tree', async (event, ctx) => {
    if (ctx?.model?.provider !== 'grunt' || !event.preparation.userWantsSummary) return;
    const context = await loadPiContext();
    if (!context) return;
    const entries = event.preparation.entriesToSummarize;
    for (const [index, entry] of entries.entries()) {
      if (entry.type !== 'message' || !entry.message) continue;
      const message = context.withoutThinking(entry.message);
      if (message !== entry.message) entries[index] = { ...entry, message };
    }
  });

  pi.on('session_compact', async (_event, ctx) => {
    const hooks = await receiptHooks(ctx);
    if (hooks) compactedState = await stateMessage(hooks, ctx.cwd);
  });

  pi.on('before_provider_headers', (event, ctx) => {
    activeCtx = ctx;
    if (ctx.model?.provider !== 'grunt') return;
    const sessionId = ctx.sessionManager?.getSessionId?.();
    if (typeof sessionId === 'string' && sessionId.trim()) {
      event.headers['X-Grunt-Session-Id'] = sessionId.trim();
    }
    if (turnId && resolveGruntBaseUrl(ctx)) event.headers['X-Grunt-Turn-Id'] = turnId;
  });

  pi.on('agent_end', async (event, ctx) => {
    activeCtx = ctx;
    const last = event.messages.at(-1);
    const completedError = last && completedRouteErrors.get(last);
    if (last) completedRouteErrors.delete(last);
    if (last?.role === 'assistant' && last.provider === 'grunt' && last.stopReason === 'error'
      && (replayBlocked() || hasAssistantOutput(last) || completedError === 'terminal')) {
      lastWrapperError = undefined;
      return;
    }
    const error = last?.role === 'assistant' && last.provider === 'grunt' && last.stopReason === 'error'
      ? completedError ?? classifyGruntRouteError(last.errorMessage) : null;
    if (!error || error === 'terminal') {
      lastWrapperError = undefined;
      resumeBackoffMs = RESUME_BACKOFF_BASE_MS;
      const sessionId = ctx.sessionManager?.getSessionId?.();
      if (!sessionId || !ctx.cwd) return;
      if (last?.role === 'assistant' && last.stopReason !== 'error' && last.stopReason !== 'aborted') {
        const hooks = await receiptHooks(ctx);
        if (hooks) {
          const text = typeof last.content === 'string' ? last.content : Array.isArray(last.content)
            ? last.content.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n') : '';
          const feedback = await hooks.gate(hooks.state, ctx.cwd, text);
          if (feedback) {
            pi.sendUserMessage?.(feedback, { deliverAs: 'steer' });
            return;
          }
        }
      }
      if (veritaserum) {
        let auditResult: Awaited<ReturnType<typeof PiAuditBundle.auditPiTurn>> | undefined;
        try {
          const { auditPiTurn } = await loadAuditBundle();
          auditResult = await auditPiTurn({ cwd: ctx.cwd, sessionId, messages: event.messages, blocking: true });
        } catch { /* An unavailable audit must let the turn end. */ }
        if (auditResult?.blocked && auditResult.revisionMessage) pi.sendUserMessage?.(auditResult.revisionMessage, { deliverAs: 'steer' });
      }
      return;
    }
    if (wasHandledByWrapper(last)) {
      lastWrapperError = undefined;
      return;
    }
    if (!resumeSteer || !pi.sendUserMessage
      || !await resumePiTurn(pi, ctx, event.messages, error, resumeBackoffMs)) return;
    resumeBackoffMs = Math.min(resumeBackoffMs * 3, RESUME_BACKOFF_MAX_MS);
    pi.sendUserMessage('Providers are back. Continue where you left off.', { deliverAs: 'steer' });
  });

  pi.on('model_select', (event, ctx) => {
    ensureGruntStreamWrapper(ctx);
    syncGruntTools(event?.model);
  });

  if (typeof pi.registerTool !== 'function') return;

  registerGruntWebTools(pi.registerTool.bind(pi));

  if (!outlineHashline) return;
  return loadToolsBundle()
    .then(mod => {
      if (typeof mod?.registerGruntPiTools !== 'function') return;
      mod.registerGruntPiTools(pi, {
        ...(nativePi ? { nativePi } : {}),
        captureReadSource: async (...args) => (await loadPiContext())?.captureReadSource?.(...args)
      });
      managedRead = true;
    })
    .catch(() => {});
}
