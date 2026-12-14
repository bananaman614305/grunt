// Managed by Grunt: Pi session runtime.
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import type * as PiContextBundle from './pi-context.js';
import type * as PiReceiptsBundle from './pi-receipts.js';
import type * as PiAuditBundle from './pi-audit.js';
import type * as PiToolsBundle from './pi-tools.js';
import { carryOverPiReport } from './pi-carryover.js';
import type { PiCarryoverMessage } from './pi-carryover.js';
import { gruntRouteError, resumePiTurn, RESUME_BACKOFF_BASE_MS, RESUME_BACKOFF_MAX_MS } from './pi-resume.js';
import type { PiAgentMessage, PiRuntimeTools, PiSessionContext, PiToolHookEvents, RuntimeEntry } from './pi-session-types.js';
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
  tool_result: [event: PiToolResultEvent, ctx: PiSessionContext];
  message_end: [event: Parameters<PiContextHooks['messageEnd']>[0], ctx: PiSessionContext];
  context: [event: Parameters<PiContextHooks['context']>[0], ctx: PiSessionContext];
  input: [event: PiInputEvent, ctx: PiSessionContext];
  before_agent_start: [event: PiBeforeAgentStartEvent, ctx: PiSessionContext];
  session_before_compact: [event: PiSessionBeforeCompactEvent, ctx: PiSessionContext];
  session_before_tree: [event: PiSessionBeforeTreeEvent, ctx: PiSessionContext];
  session_compact: [event: RuntimeEntry, ctx: PiSessionContext];
  before_provider_headers: [event: PiProviderHeadersEvent, ctx: PiSessionContext];
  agent_end: [event: { messages: PiAgentMessage[] }, ctx: PiSessionContext];
}
interface PiRuntime extends PiRuntimeTools, Pick<PiToolsBundle.PiExtensionLike, 'getSettings'> {
  on: <K extends keyof PiHookEvents>(event: K, listener: (...args: PiHookEvents[K]) => unknown) => void;
  appendEntry?: (kind: string, data: RuntimeEntry) => unknown;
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

export default function gruntSessionExtension(pi: PiRuntime, nativePi?: PiToolsBundle.NativePiToolsModule) {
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
    piContext = undefined;
    receipts = undefined;
    compactedState = undefined;
    syncGruntTools(ctx?.model);
    if (carryOver && ctx?.model?.provider === 'grunt') return carryOverPiReport(pi, event, ctx);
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

  pi.on('message_end', async (event, ctx) => {
    if (ctx?.model?.provider === 'grunt' && event.message.role === 'assistant') {
      (await loadPiContext())?.messageEnd?.(event, ctx);
    }
  });

  pi.on('context', async (event, ctx) => {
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
    if (event.source === 'extension') return;
    const hooks = await receiptHooks(ctx);
    if (hooks) await hooks.state.beginPrompt(ctx.cwd);
  });

  async function stateMessage(hooks: { state: PiReceiptsBundle.PiReceipts }, cwd: string): Promise<PiMessage> {
    return { role: 'custom', customType: 'grunt_state', display: false, timestamp: Date.now(), content: await hooks.state.state(cwd) };
  }

  pi.on('before_agent_start', async (event, ctx) => {
    compactedState = undefined;
    const hooks = await receiptHooks(ctx);
    if (!hooks) return;
    if (!hooks.state.baseline) await hooks.state.beginPrompt(ctx.cwd);
    return { systemPrompt: event.systemPrompt + '\n\n' + await hooks.state.state(ctx.cwd) };
  });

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
    if (ctx.model?.provider !== 'grunt') return;
    const sessionId = ctx.sessionManager?.getSessionId?.();
    if (typeof sessionId === 'string' && sessionId.trim()) {
      event.headers['X-Grunt-Session-Id'] = sessionId.trim();
    }
  });

  pi.on('agent_end', async (event, ctx) => {
    const last = event.messages.at(-1);
    const error = last?.role === 'assistant' && last.provider === 'grunt' && last.stopReason === 'error'
      ? gruntRouteError(last.errorMessage) : null;
    if (!error) {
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
    if (!resumeSteer || !pi.sendUserMessage
      || !await resumePiTurn(pi, ctx, event.messages, error, resumeBackoffMs)) return;
    resumeBackoffMs = Math.min(resumeBackoffMs * 3, RESUME_BACKOFF_MAX_MS);
    // Deliver the follow-up before the next request, including when Pi retries
    // the failed request automatically based on the provider's error text.
    pi.sendUserMessage('Providers are back. Continue where you left off.', { deliverAs: 'steer' });
  });

  if (typeof pi.registerTool !== 'function') return;

  pi.on('model_select', (event) => syncGruntTools(event?.model));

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
