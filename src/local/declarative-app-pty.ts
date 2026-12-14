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
import { classifyCliError, getByDotPath, McpSessionManager, stripTerminalAnsi } from './declarative-app-session.js';
import { withMcpConfigFile } from './mcp-tool-proxy.js';
import type { McpToolEndpoint, McpToolProxyOptions, NativeToolEndpoint } from './mcp-tool-proxy.js';
import { openSandboxPane, terminalPasteText } from './multiplexer.js';
import { hasPromptPolicySignal, PromptPolicyRefusal } from './provider-error.js';
import { SourceError, isTimeoutAbortReason, preventReplay, requestRefusal, withUsageCounts } from './source-contract.js';
import type { Completion, ModelRequest } from './source-contract.js';

export const DEFAULT_TUI_TIMEOUT_MS = 30000;

const MODAL_LINE_START = String.raw`^\s*(?:│\s*)?`;
const MODAL_LINE_END = String.raw`(?:\s*│)?\s*$`;
const EXPLICIT_STATUS_START = `${MODAL_LINE_START}(?:⚠\\s*|error:\\s+|status:\\s+)`;
const OPTIONAL_STATUS_START = `${MODAL_LINE_START}(?:⚠\\s*)?(?:(?:error|status):\\s*)?`;
const WRAPPED_GAP = String.raw`(?:\s*│?\s*\n\s*│?\s*|\s+)`;

const BOX_TOP_RE = /^ {0,2}[┌╭╔┏]([^┐╮╗┓\n]*)[┐╮╗┓]\s*$/;
const BOX_BOTTOM_RE = /^ {0,2}[└╰╚┗][^┘╯╝┛\n]*[┘╯╝┛]\s*$/;
const BOX_BODY_RE = /^ {0,2}[│║┃](.*)[│║┃]\s*$/;
const BOX_STATUS_HEADER_RE = /^(?:⚠\s*)?(?:error|warning|status|auth(?:entication)?|login|sign[- ]?in|quota|limit|refused|blocked)(?:\b|:)/i;
const ACTIVE_COMPOSER_LINE_RE = /^[ \t]*(?:[>❯│║┃]\s*)?(?:enter a coding task(?: or \/ for commands)?|add to the current task(?: \(\/ for commands\))?|ctrl-c to cancel queued messages)(?:\s*[│║┃])?\s*$/im;
const CHROME_OR_PROMPT_LINE_RE = /^(?:[>❯$%•]+|[┌┐└┘╭╮╰╯╔╗╚╝┏┓┗┛─━═│║┃█▀▄▌▐░▒▓\s]+|freebuff|codebuff|(?:[>❯│║┃]\s*)?(?:enter a coding task(?: or \/ for commands)?|add to the current task(?: \(\/ for commands\))?|ctrl-c to cancel queued messages)(?:\s*[│║┃])?)$/i;

// Provider modal/status patterns used only inside verified provider status regions
// (boxed error/status panels, full-screen modal takeovers, or unmixed explicit status
// banners) so quoted CLI output inside an assistant reply never aborts a pending transcript.
const LIVE_QUOTA_METER_LINE = new RegExp(`${OPTIONAL_STATUS_START}0\\/\\d+\\s+hours?\\s+remaining[.!]?${MODAL_LINE_END}`, 'i');
const LIVE_QUOTA_PANEL_PATTERN = new RegExp(
  [
    `${OPTIONAL_STATUS_START}0\\/\\d+\\s+hours?\\s+remaining[.!]?${MODAL_LINE_END}`,
    `${OPTIONAL_STATUS_START}(?:you have )?no (?:free )?hours? (?:left|remaining)[.!]?${MODAL_LINE_END}`,
    `${OPTIONAL_STATUS_START}(?:you are )?out of free time[.!]?${MODAL_LINE_END}`,
    `${OPTIONAL_STATUS_START}(?:you(?:'ve| have)\\s+)?(?:reached|exceeded|hit)\\s+(?:your\\s+|the\\s+)?daily limit[.!]?${MODAL_LINE_END}`,
    `${OPTIONAL_STATUS_START}daily limit (?:reached|exceeded)[.!]?${MODAL_LINE_END}`
  ].join('|'),
  'im'
);
const LIVE_QUOTA_EXPLICIT_PATTERN = new RegExp(
  [
    `${OPTIONAL_STATUS_START}0\\/\\d+\\s+hours?\\s+remaining[.!]?${MODAL_LINE_END}`,
    `${EXPLICIT_STATUS_START}(?:you have )?no (?:free )?hours? (?:left|remaining)[.!]?${MODAL_LINE_END}`,
    `${EXPLICIT_STATUS_START}(?:you are )?out of free time[.!]?${MODAL_LINE_END}`,
    `${EXPLICIT_STATUS_START}(?:you(?:'ve| have)\\s+)?(?:reached|exceeded|hit)\\s+(?:your\\s+|the\\s+)?daily limit[.!]?${MODAL_LINE_END}`,
    `${EXPLICIT_STATUS_START}daily limit (?:reached|exceeded)[.!]?${MODAL_LINE_END}`
  ].join('|'),
  'im'
);
const LIVE_INVALID_KEY_BANNER_PATTERN = new RegExp(
  `${OPTIONAL_STATUS_START}(?:we${WRAPPED_GAP})?found${WRAPPED_GAP}an?${WRAPPED_GAP}api${WRAPPED_GAP}key${WRAPPED_GAP}but${WRAPPED_GAP}it(?:'s|${WRAPPED_GAP}appears${WRAPPED_GAP}to${WRAPPED_GAP}be)${WRAPPED_GAP}invalid\\.${WRAPPED_GAP}please${WRAPPED_GAP}log${WRAPPED_GAP}?in${WRAPPED_GAP}again(?:${WRAPPED_GAP}to${WRAPPED_GAP}continue)?\\.?${MODAL_LINE_END}`,
  'im'
);
const LIVE_LOGIN_CTA_LINE = new RegExp(`${MODAL_LINE_START}press enter to login(?:\\.{3})?${MODAL_LINE_END}`, 'im');
const LIVE_LOGIN_MODAL_AUX_LINE = new RegExp(
  `${MODAL_LINE_START}(?:⚠\\s*)?(?:press enter to login(?:\\.{3})?|open this url(?: in your browser)? to login:|loading\\.{3}|please(?: restart the cli and)? try again|(?:you are )?not logged in[.!]?|please log ?in again(?: to continue)?[.!]?|(?:(?:your )?session (?:has )?expired|authentication (?:required|failed)|invalid api key)[.!]?(?:\\s+please log ?in again(?:\\s+to continue)?[.!]?)?|freebuff login|sign[- ]?in(?: required)?|login required)${MODAL_LINE_END}`,
  'i'
);
const LIVE_LOGGED_OUT_EXPLICIT_PATTERN = new RegExp(
  `${EXPLICIT_STATUS_START}(?:you are )?(?:not logged in|please log ?in again(?:\\s+to continue)?)[.!]?${MODAL_LINE_END}`,
  'im'
);
const LIVE_LOGGED_OUT_PANEL_PATTERN = new RegExp(
  `${OPTIONAL_STATUS_START}(?:you are )?(?:not logged in|please log ?in again(?:\\s+to continue)?)[.!]?${MODAL_LINE_END}`,
  'im'
);
const LIVE_FREEBUFF_REFUSAL_PATTERN = new RegExp(
  `${OPTIONAL_STATUS_START}freebuff${WRAPPED_GAP}did${WRAPPED_GAP}not${WRAPPED_GAP}send${WRAPPED_GAP}this${WRAPPED_GAP}message\\b[\\s\\S]{0,160}\\busage${WRAPPED_GAP}policy(?:\\s*\\([^)]{1,80}\\))?\\.?${MODAL_LINE_END}`,
  'im'
);
const LIVE_REFUSED_PANEL_PATTERN = new RegExp(
  [
    `${OPTIONAL_STATUS_START}(?:(?:your |this )?(?:request|message|prompt)\\s+(?:was\\s+)?)?(?:blocked by|breaks|violat\\w*|against)\\s+(?:the\\s+|our\\s+)?usage policy(?:\\s*\\([^)\\n]+\\))?[.!]?${MODAL_LINE_END}`,
    LIVE_FREEBUFF_REFUSAL_PATTERN.source
  ].join('|'),
  'im'
);
const LIVE_REFUSED_EXPLICIT_PATTERN = new RegExp(
  [
    `${EXPLICIT_STATUS_START}(?:(?:your |this )?(?:request|message|prompt)\\s+(?:was\\s+)?)?(?:blocked by|breaks|violat\\w*|against)\\s+(?:the\\s+|our\\s+)?usage policy(?:\\s*\\([^)\\n]+\\))?[.!]?${MODAL_LINE_END}`,
    LIVE_FREEBUFF_REFUSAL_PATTERN.source
  ].join('|'),
  'im'
);
const EXPLICIT_STATUS_LINE_PATTERN = /^\s*(?:│\s*)?(?:⚠\s*\S|(?:error|status):\s+\S|free mode is only available through the freebuff cli)/i;

function extractBoxedStatusPanels(text: string): { panels: string[]; boxLineIndices: Set<number> } {
  const lines = text.split('\n');
  const panels: string[] = [];
  const boxLineIndices = new Set<number>();
  for (let i = 0; i < lines.length; i++) {
    const topMatch = BOX_TOP_RE.exec(lines[i]!);
    if (!topMatch) continue;
    const title = topMatch[1]!.replace(/[─━═]+/g, ' ').trim();
    const body: string[] = [];
    let closed = false;
    let j = i + 1;
    for (; j < lines.length; j++) {
      if (BOX_BOTTOM_RE.test(lines[j]!)) {
        closed = true;
        break;
      }
      const bodyMatch = BOX_BODY_RE.exec(lines[j]!);
      if (!bodyMatch) break;
      body.push(bodyMatch[1]!.trim());
    }
    if (!closed || body.length === 0) continue;
    const firstNonEmpty = body.find(line => line.length > 0) ?? '';
    if (BOX_STATUS_HEADER_RE.test(title) || BOX_STATUS_HEADER_RE.test(firstNonEmpty)) {
      const content = [title, ...body].filter(Boolean).join('\n');
      if (content) {
        panels.push(content);
        for (let k = i; k <= j; k++) boxLineIndices.add(k);
      }
    }
    i = j;
  }
  return { panels, boxLineIndices };
}

export function classifyLivePersistedJsonScreen(options: {
  id: string;
  sample: string;
  statusText: string;
  baselineLines: ReadonlySet<string>;
  baselineHadReady: boolean;
  dispatched: boolean;
  ready?: RegExp | undefined;
  patterns?: DeclarativeAppErrorPatterns | undefined;
  hooks?: readonly ProviderRuntimeHook[] | undefined;
}): SourceError | undefined {
  const { id, sample, statusText, baselineLines, baselineHadReady, dispatched, ready, patterns } = options;
  const hooks = options.hooks ?? DEFAULT_PROVIDER_RUNTIME_HOOKS;
  const classifyRegion = (
    region: string,
    context: { inStatusPanel: boolean; allowModalCta: boolean }
  ): SourceError | undefined => {
    if (hasPromptPolicySignal(region)) return new PromptPolicyRefusal(`${id} refused the prompt`);
    for (const hook of hooks) {
      const classified = hook.classifyCliError?.(id, region);
      if (classified) return classified;
    }
    if (!patterns) return undefined;
    const quotaRe = context.inStatusPanel ? LIVE_QUOTA_PANEL_PATTERN : LIVE_QUOTA_EXPLICIT_PATTERN;
    if (patterns.quota && new RegExp(patterns.quota, 'i').test(region) && quotaRe.test(region)) {
      return new SourceError('quota', `${id} reported quota exhaustion`);
    }
    if (patterns.loggedOut && new RegExp(patterns.loggedOut, 'i').test(region)) {
      const matchedLoggedOut = LIVE_INVALID_KEY_BANNER_PATTERN.test(region)
        || LIVE_LOGGED_OUT_EXPLICIT_PATTERN.test(region)
        || (context.allowModalCta && (LIVE_LOGIN_CTA_LINE.test(region) || (context.inStatusPanel && LIVE_LOGGED_OUT_PANEL_PATTERN.test(region))));
      if (matchedLoggedOut) {
        return new SourceError('logged_out', `${id} requires sign-in. Run: usegrunt add ${id}`);
      }
    }
    const refusedRe = context.inStatusPanel ? LIVE_REFUSED_PANEL_PATTERN : LIVE_REFUSED_EXPLICIT_PATTERN;
    if (patterns.refused && new RegExp(patterns.refused, 'i').test(region) && refusedRe.test(region)) {
      return preventReplay(new SourceError('refused', `${id} refused the request`), '');
    }
    return undefined;
  };

  const { panels, boxLineIndices } = extractBoxedStatusPanels(statusText);
  const outsideLines = statusText.split('\n')
    .filter((_line, index) => !boxLineIndices.has(index))
    .map(line => line.trim())
    .filter(line => line.length > 0 && !baselineLines.has(line) && !CHROME_OR_PROMPT_LINE_RE.test(line));
  if (panels.length === 0 && outsideLines.length === 0) return undefined;
  const outsideText = outsideLines.join('\n');
  const modalTakeover = !dispatched || (ready !== undefined && baselineHadReady && !ready.test(sample) && !ACTIVE_COMPOSER_LINE_RE.test(sample));
  const hasInvalidKeyBanner = LIVE_INVALID_KEY_BANNER_PATTERN.test(outsideText)
    || panels.some(panel => LIVE_INVALID_KEY_BANNER_PATTERN.test(panel));
  const allowModalCta = modalTakeover || hasInvalidKeyBanner;
  if (outsideLines.length > 0) {
    const remainder = outsideText
      .replace(new RegExp(LIVE_INVALID_KEY_BANNER_PATTERN.source, 'gim'), '')
      .replace(new RegExp(LIVE_FREEBUFF_REFUSAL_PATTERN.source, 'gim'), '')
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean);
    const allRecognizedStatusLines = remainder.every(line =>
      EXPLICIT_STATUS_LINE_PATTERN.test(line)
      || LIVE_QUOTA_METER_LINE.test(line)
      || (allowModalCta && LIVE_LOGIN_MODAL_AUX_LINE.test(line))
    );
    if (!allRecognizedStatusLines) return undefined;
  }
  for (const panel of panels) {
    const panelError = classifyRegion(panel, { inStatusPanel: true, allowModalCta });
    if (panelError) return panelError;
  }
  if (outsideLines.length === 0) return undefined;
  return classifyRegion(outsideText, { inStatusPanel: false, allowModalCta });
}

export type {
  PreparedProviderTurn,
  ProviderPtyTurnContext,
  ProviderRuntimeHook,
  PtyTransportConfig,
  TuiExecutionOptions
} from './declarative-app-hook.js';

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripConversationSegment(sample: string, text: string): string {
  const trimmed = text.trim();
  if (trimmed.length < 3 || !sample) return sample;
  const exactAt = sample.indexOf(trimmed);
  if (exactAt >= 0) {
    const before = exactAt > 0 ? sample[exactAt - 1]! : '';
    const after = exactAt + trimmed.length < sample.length ? sample[exactAt + trimmed.length]! : '';
    if (!/\w/.test(before) && !/\w/.test(after)) {
      return sample.slice(0, exactAt) + sample.slice(exactAt + trimmed.length);
    }
  }
  if (trimmed.length <= 4096) {
    const tokens = trimmed.split(/\s+/).filter(Boolean);
    if (tokens.length > 1) {
      const pattern = new RegExp(tokens.map(escapeRegExp).join('\\s+'));
      const match = pattern.exec(sample);
      if (match) {
        const start = match.index;
        const end = start + match[0].length;
        const before = start > 0 ? sample[start - 1]! : '';
        const after = end < sample.length ? sample[end]! : '';
        if (!/\w/.test(before) && !/\w/.test(after)) {
          return sample.slice(0, start) + sample.slice(end);
        }
      }
    }
  }
  return sample;
}

function extractConversationTexts(root: unknown, errorLeaf?: string): string[] {
  const collected: string[] = [];
  const seen = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (trimmed.length >= 4 && !seen.has(trimmed)) {
      seen.add(trimmed);
      collected.push(trimmed);
    }
  };
  const visit = (node: unknown, depth: number) => {
    if (depth > 8 || !node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1);
      return;
    }
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (errorLeaf && key === errorLeaf) continue;
      if (key === 'content' || key === 'text') add(value);
      else if (value && typeof value === 'object') visit(value, depth + 1);
    }
  };
  visit(root, 0);
  // Strip longer conversation segments first so sub-fragments do not leave partial lines behind.
  return collected.sort((a, b) => b.length - a.length);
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
  fallbackTimeoutMs?: number,
  hooks: readonly ProviderRuntimeHook[] = DEFAULT_PROVIDER_RUNTIME_HOOKS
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
  let transcriptTexts: string[] = [];
  const baselineLines = new Set<string>();
  let baselineHadReady = false;
  const errorLeaf = out.type === 'persisted-json' && out.errorPath ? out.errorPath.split('.').at(-1) : undefined;
  const stripConversationText = (sample: string): string => {
    let cleaned = replySpans ? sample.replace(replySpans, '') : sample;
    if (dispatched) cleaned = stripConversationSegment(cleaned, prompt);
    for (const text of transcriptTexts) cleaned = stripConversationSegment(cleaned, text);
    return cleaned;
  };
  const terminalError = (sample: string) =>
    classifyCliError(id, stripConversationText(sample).slice(-16384), transport.errors, hooks);
  // Live persisted-json screen checks require provider status context (boxed error/status
  // panels with no surrounding assistant prose, full-screen modal takeover, or unmixed
  // explicit status banners) so quoted CLI output or sample dialogs inside an assistant
  // reply never abort a healthy delayed transcript.
  const classifyLiveScreenStatus = (sample: string): SourceError | undefined =>
    classifyLivePersistedJsonScreen({
      id,
      sample,
      statusText: stripConversationText(sample),
      baselineLines,
      baselineHadReady,
      dispatched,
      ready: ready instanceof RegExp ? ready : undefined,
      patterns: transport.errors,
      hooks
    });
  const classifyTerminal = () => {
    const fromScreen = screen ? terminalError(screen) : undefined;
    if (fromScreen && fromScreen.code !== 'upstream') return fromScreen;
    return terminalError(diagnostics);
  };
  try {
    unregister = registerAppTransport(paths, stop);
    const startup = performance.now();
    let idlePrompt: string | undefined;
    const screenOptions = { scrollback: out.type !== 'persisted-json' };
    while (true) {
      screen = stripTerminalAnsi(await pane.screen(screenOptions));
      diagnostics = screen;
      const state = await pane.state();
      if (state.exited) throw terminalError(screen);
      if (out.type === 'persisted-json') {
        const screenError = classifyLiveScreenStatus(screen);
        if (screenError) throw screenError;
      }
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
    for (const line of baseline.split('\n')) {
      const trimmed = line.trim();
      if (trimmed) baselineLines.add(trimmed);
    }
    baselineHadReady = ready instanceof RegExp && ready.test(baseline);
    const initialOutput = await readOutput();
    active.throwIfAborted();
    dispatched = true;
    resolvedAt = -Infinity;
    dispatch();
    await pane.submit(prompt);
    let previousFile = initialOutput;
    let lastChange = performance.now();
    let lastScreenChange = lastChange;
    const answers = (transport.answers ?? []).map(step => ({ pattern: new RegExp(step.match, 'm'), send: terminalPasteText(step.send, true), sent: false }));
    while (true) {
      const current = stripTerminalAnsi(await pane.screen(screenOptions));
      for (const answer of answers) {
        if (answer.sent || !answer.pattern.test(current)) continue;
        answer.sent = true;
        await pane.submit(answer.send);
        lastChange = performance.now();
        lastScreenChange = lastChange;
      }
      const file = await readOutput();
      if (current !== screen) {
        screen = current;
        lastScreenChange = performance.now();
        lastChange = lastScreenChange;
      }
      if (file !== previousFile) {
        previousFile = file;
        lastChange = performance.now();
      }
      const state = await pane.state();
      const idle = performance.now() - Math.max(lastChange, state.activity);
      const screenIdle = performance.now() - lastScreenChange;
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
      if (out.type === 'persisted-json' && file !== undefined && file !== initialOutput) {
        try {
          const parsed: unknown = JSON.parse(file);
          transcriptTexts = extractConversationTexts(parsed, errorLeaf);
          if (marked || idle >= settle || state.exited) {
            const reported = out.errorPath === undefined ? undefined : getByDotPath(parsed, out.errorPath, true);
            if (typeof reported === 'string' && reported.trim()) reportedError = reported;
            const value = getByDotPath(parsed, out.textPath, true);
            const complete = out.completePath === undefined ? idle >= settle || state.exited : Boolean(getByDotPath(parsed, out.completePath, true));
            if (reportedError === undefined && complete && typeof value === 'string' && value.trim()) return value;
          }
        } catch { /* A CLI can be between writes. Wait for a complete reply. */ }
      }
      if (reportedError !== undefined) {
        const classified = classifyCliError(id, reportedError, transport.errors, hooks);
        throw classified.code === 'upstream' ? new SourceError('upstream', `${id} reported an error`) : classified;
      }
      if (out.type === 'persisted-json' && (screenIdle >= settle || state.exited)) {
        const screenError = classifyLiveScreenStatus(current);
        if (screenError) throw screenError;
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
          const classified = classifyTerminal();
          if (classified.code !== 'upstream') throw classified;
        }
      }
      if (state.exited) throw classifyTerminal();
      if (fallbackTimeoutMs !== undefined && idle > fallbackTimeoutMs) {
        throw new SourceError('timeout', `${id} terminal stopped producing output`);
      }
      await delay(50, undefined, { signal: active });
    }
  } catch (error) {
    if ((signal.aborted && isTimeoutAbortReason(signal.reason)) || (error instanceof SourceError && error.code === 'timeout')) {
      const classified = classifyTerminal();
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

export function ptyMcpProxyOptions(id: string, hooks: readonly ProviderRuntimeHook[] = DEFAULT_PROVIDER_RUNTIME_HOOKS): McpToolProxyOptions | undefined {
  for (const hook of hooks) {
    const options = hook.mcpProxyOptions?.(id);
    if (options) return options;
  }
  return undefined;
}

export function isPtyNativeToolRequest(adapter: DeclarativeAppAdapter, request: ModelRequest): boolean {
  return typeof adapter.declarativeApp.mcpToolProxy === 'object'
    && (request.tools.length > 0 || request.messages.at(-1)?.role === 'tool');
}

export class PtyMcpAppTransport {
  private readonly session: McpSessionManager;
  private readonly hooks: readonly ProviderRuntimeHook[];

  constructor(
    private readonly id: string,
    hooks: readonly ProviderRuntimeHook[] = DEFAULT_PROVIDER_RUNTIME_HOOKS,
    session?: McpSessionManager
  ) {
    this.hooks = hooks;
    this.session = session ?? new McpSessionManager(id, ptyMcpProxyOptions(id, hooks));
  }

  augmentAdapter(adapter: DeclarativeAppAdapter): void {
    for (const hook of this.hooks) {
      hook.augmentAdapter?.(adapter);
    }
  }

  replaysHistory(adapter: DeclarativeAppAdapter): boolean {
    return this.hooks.some(hook => hook.replaysHistory?.(adapter) === true);
  }

  classifyCliError(sample: string, patterns?: DeclarativeAppErrorPatterns): SourceError {
    return classifyCliError(this.id, sample, patterns, this.hooks);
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

  async start(options: PtyTransportStartOptions): Promise<Completion> {
    const epoch = this.session.currentEpoch();
    const turnSignal = this.session.turnSignal(options.signal, epoch);
    turnSignal.throwIfAborted();

    const nativeToolRequest = isPtyNativeToolRequest(options.initialAdapter, options.request);

    return this.session.trackOperation(epoch, async () => {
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
          const resumed = this.session.resume(options.request, turnSignal, { replayHistory: false });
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
          fallbackTimeoutMs,
          this.hooks
        );

        const startHttpMcpSession = (launch: (endpoint: McpToolEndpoint, lifetime: AbortSignal) => Promise<Completion>) =>
          this.session.runManagedSession('http', epoch, options.request, turnSignal, ws.timeoutMs, launch, cleanupOnce, () => {
            sessionTookOwnership = true;
          }, { classifyDeadlineAbort: true });

        const startNativeMcpSession = (launch: (endpoint: NativeToolEndpoint, lifetime: AbortSignal) => Promise<Completion>) =>
          this.session.runManagedSession('native', epoch, options.request, turnSignal, ws.timeoutMs, launch, cleanupOnce, () => {
            sessionTookOwnership = true;
          }, { classifyDeadlineAbort: true });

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

  cancel(reason?: unknown): Promise<void> {
    return this.session.cancel(reason);
  }

  close(): Promise<void> {
    return this.session.close();
  }
}
