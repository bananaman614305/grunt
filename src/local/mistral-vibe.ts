import { recordVerifiedCredential } from './attempt-context.js';
import { hashPrivateFiles, hasOwnerMode, readPrivateFile, readPrivateJson, writePrivateFileAtomic } from './private-file.js';
import { runProcessGroup } from './process-utils.js';
import { observeAttemptDispatch, recordAttemptFailure, recordTransport } from './diagnostic-types.js';
import type { SafeDiagnosticMetadata } from './diagnostic-types.js';
import { configRoot } from '../brand.js';
import { nativeMcpToolProxy } from '../registry.js';
import { cliPrompt, stageProjectInstructions } from './harness.js';
import { cliConversation, withCliToolChoice } from './cli-tool-choice.js';
import { constants } from 'node:fs';
import { access, chmod, lstat, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { PromptPolicyRefusal } from './provider-error.js';
import { hasPromptPolicySignal } from './wire-inspection.js';
import { addUsageCounts, endingOf, extractUsageCounts, preservePiLengthStop, replayTimeout, RequestError, SourceError, requestRefusal, subtractUsageCounts, withEnding, withUsageCounts } from './source-contract.js';
import { McpToolProxy } from './mcp-tool-proxy.js';
import type { NativeToolEndpoint } from './mcp-tool-proxy.js';
import { assertFreshReceipt, RECEIPT_MAX_AGE_MS } from './provider-grant.js';
import { MISTRAL_VIBE_API, withVibeToolSession } from './mistral-vibe-tools.js';
import { providerLiveness } from './provider-liveness.js';
import type { Completion, ModelRequest, Source, UsageCounts } from './source-contract.js';

export const MISTRAL_VIBE_VERSION = '3.1.2';
export const MISTRAL_VIBE_MODEL = 'zai-glm-5-3-flash';
export const MISTRAL_VIBE_WIRE_MODEL = 'zai-glm-5-3-flash-vibe-free';
// The one model preset Grunt configures; completions must report its exact limits.
const VIBE_MODEL_PRESET = { name: MISTRAL_VIBE_WIRE_MODEL, alias: MISTRAL_VIBE_MODEL, provider: 'mistral', max_context_length: 262144, auto_compact_threshold: 202144, thinking: 'high', thinking_levels: ['low', 'high', 'max'] };
/** Matches the pinned CLI's `--version` output. */
export const MISTRAL_VIBE_VERSION_PATTERN = new RegExp(`(?:^|\\s)v?${MISTRAL_VIBE_VERSION.replaceAll('.', '\\.')}\\s*$`);
export interface MistralVibeFreePlanReceipt {
  version: 1;
  plan: 'Free';
  payAsYouGo: false;
  paymentMethodPresent: false;
  purchasedCredits: 0;
  checkedAt: string;
}
export function mistralVibePaths(directory = configRoot()) {
  const home = resolve(directory, 'mistral-vibe');
  return { home, binary: join(home, 'bin', process.platform === 'win32' ? 'vibe.exe' : 'vibe'), python: join(home, 'tools', 'mistral-vibe', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'), work: join(home, 'work'), receipt: join(home, 'free-plan.json') };
}
// Native authentication remains CLI-owned. A shell's general Mistral API key
// must never silently replace this private Free Vibe login. `home` replaces
// the live Vibe home, so a native login can write to an attempt-owned staging
// directory instead.
export function mistralVibeEnvironment(directory = configRoot(), home?: string): NodeJS.ProcessEnv {
  return { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^vibe_/i.test(key) && !/^mistral_api_key$/i.test(key))), VIBE_HOME: home ?? mistralVibePaths(directory).home, VIBE_TEST_DISABLE_KEYRING: '1', PYTHON_KEYRING_BACKEND: 'keyring.backends.fail.Keyring' };
}
function validateReceipt(value: unknown): MistralVibeFreePlanReceipt {
  const receipt = value as Partial<MistralVibeFreePlanReceipt> | null;
  const expired = () => new SourceError('logged_out', 'Mistral Vibe Free plan verification is missing or expired; rerun usegrunt setup');
  if (!receipt || receipt.version !== 1 || receipt.plan !== 'Free' || receipt.payAsYouGo !== false || receipt.paymentMethodPresent !== false || receipt.purchasedCredits !== 0) {
    throw expired();
  }
  assertFreshReceipt(receipt.checkedAt, RECEIPT_MAX_AGE_MS, expired);
  return receipt as MistralVibeFreePlanReceipt;
}
// This receipt records the browser's Free/billing check, not a new entitlement.
// Recheck it at least every 30 days; never enable overage billing during setup.
export async function readMistralVibeFreePlanReceipt(directory = configRoot()) {
  let value: unknown;
  try { value = await readPrivateJson(mistralVibePaths(directory).receipt, { maxBytes: 4096, rawOpenErrors: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code) throw error;
    throw new SourceError('logged_out', 'Unsafe Mistral Vibe plan receipt; rerun usegrunt setup');
  }
  return validateReceipt(value);
}
export async function writeMistralVibeFreePlanReceipt(directory: string, receipt: MistralVibeFreePlanReceipt) {
  await writePrivateFileAtomic(mistralVibePaths(directory).receipt, JSON.stringify(validateReceipt(receipt)));
}

export interface MistralVibeProcessResult { stdout: string; code: number | null }
// Each invocation has a private process group, so cancellation reaches its
// Python app server without touching other CLI sessions or browser processes.
export async function runMistralVibeProcess(binary: string, args: string[], options: {
  cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal; maxOutputBytes?: number; onStdout?: (chunk: string) => void;
}): Promise<MistralVibeProcessResult> {
  options.signal.throwIfAborted();
  const started = performance.now();
  let result;
  try {
    result = await runProcessGroup(binary, args, {
      cwd: options.cwd,
      env: options.env,
      signal: options.signal,
      maxStdoutBytes: options.maxOutputBytes ?? 16 * 1024 * 1024,
      // Never relay native stderr: authentication URLs and provider error payloads
      // can contain credentials. The structured export gives sanitized outcomes.
      maxStderrBytes: 0,
      ...(options.onStdout ? { onStdout: (chunk: Buffer) => options.onStdout!(chunk.toString()) } : {})
    });
  } catch {
    const cancelled = options.signal.aborted;
    recordTransport({
      source: 'mistral-vibe', transport: 'cli', endpointLabel: 'cli',
      durationMs: Math.max(0, performance.now() - started),
      outcome: cancelled ? 'cancelled' : 'failed'
    });
    if (cancelled) throw options.signal.reason;
    throw new SourceError('not_installed', 'Mistral Vibe CLI could not start; rerun usegrunt setup');
  }
  const cancelled = options.signal.aborted || result.aborted;
  recordTransport({
    source: 'mistral-vibe', transport: 'cli', endpointLabel: 'cli',
    durationMs: Math.max(0, performance.now() - started),
    outcome: cancelled ? 'cancelled' : result.oversized || result.code !== 0 ? 'failed' : 'passed',
    ...(Number.isInteger(result.code) ? { exitCode: result.code! } : {})
  });
  if (cancelled) throw options.signal.reason;
  if (result.oversized) throw new SourceError('upstream', 'Mistral Vibe output exceeded the supported size');
  return { stdout: result.stdout, code: result.code };
}
type ObjectValue = Record<string, unknown>;
const object = (value: unknown): ObjectValue => value && typeof value === 'object' && !Array.isArray(value) ? value as ObjectValue : {};
const invalidCompletion = (message: string, failureReason: SafeDiagnosticMetadata['failureReason']) =>
  new SourceError('upstream', message, undefined, undefined, { transport: 'cli', endpointLabel: 'cli', ...(failureReason ? { failureReason } : {}) });
// These outcomes map to exit 3 in the pinned Vibe export. Provider messages
// can inform routing but must never become diagnostic metadata.
const nativeStopOutcomes = ['turn_limit', 'token_limit', 'price_limit', 'deadline', 'terminated', 'length', 'refusal'] as const;
function nativeFailure(value: ObjectValue, exitCode?: number | null) {
  const error = object(value.error), hint = `${typeof error.code === 'string' ? error.code : ''} ${typeof error.message === 'string' ? error.message : ''}`;
  const policyRefusal = value.outcome === 'refusal' || hasPromptPolicySignal(error);
  const code = policyRefusal ? 'refused' : /quota|rate.?limit|budget|credits?.*(?:exhaust|insufficient)|payment.required|429|402/i.test(hint) ? 'quota'
    : /unauthori|authenticat|sign.?in|logged.?out|invalid.?key|401/i.test(hint) ? 'logged_out'
      : value.outcome === 'deadline' ? 'timeout' : /\b403\b/.test(hint) ? 'refused' : 'upstream';
  const reportedExitCode = exitCode ?? value.exit_code;
  const failureReason = reportedExitCode === 3 && value.exit_code === 3
    ? nativeStopOutcomes.find(outcome => outcome === value.outcome) : undefined;
  const failure = new SourceError(code, `Mistral Vibe request failed (${code}); check the native Free plan or rerun usegrunt setup`, undefined, undefined,
    { transport: 'cli', endpointLabel: 'cli',
      ...(typeof reportedExitCode === 'number' && Number.isInteger(reportedExitCode) ? { exitCode: reportedExitCode } : {}),
      ...(failureReason ? { failureReason } : {}) });
  return policyRefusal ? new PromptPolicyRefusal(failure.message, failure.diagnostics) : failure;
}
// Vibe 3.1.2 keeps these built-in tools in the model schema even when disabled via
// --enabled-tools and denies them before execution with tool_denied.
const VIBE_DENIED_BUILTINS = new Set(['file_system.read_file', 'file_system.write_file', 'file_system.edit', 'file_system.bash', 'skill.read']);
function isPolicyDeniedEffect(entry: ObjectValue): boolean {
  const state = object(entry.state), output = object(state.output);
  return state.status === 'failed'
    && state.decision === 'skip'
    && state.approvalType === 'never'
    && state.approvalSource === 'never'
    && state.outputText === ''
    && object(state.error).code === 'tool_denied'
    && output.type === 'failure'
    && Array.isArray(output.content) && output.content.length === 0
    && object(output.error).code === 'tool_denied';
}
function isAllowedEffect(entry: ObjectValue, allowedTools: ReadonlySet<string>): boolean {
  const detail = object(entry.detail), toolName = String(detail.toolName ?? '');
  if (allowedTools.has(toolName)) return true;
  if (!allowedTools.size) return false;
  // Vibe 3.1.2 registers MCP tools programmatically, so Core emits a read-only
  // catalog search effect before invoking mcp_grunt.<tool>.
  if (detail.kind === 'tool' && toolName === 'search_tool_functions'
      && typeof entry.id === 'string' && /^effect-tool-discovery-.+/.test(entry.id)) return true;
  return VIBE_DENIED_BUILTINS.has(toolName) && isPolicyDeniedEffect(entry);
}
export function parseMistralVibeCompletion(stdout: string, exported: unknown, mcpTools: readonly string[] = [], apiBase = MISTRAL_VIBE_API, fallbackUsage?: UsageCounts): Completion {
  const run = object(exported), config = object(run.config), models = object(config.models), selected = object(models[MISTRAL_VIBE_MODEL]);
  const providers = Array.isArray(config.providers) ? config.providers.map(object) : [];
  const provider = providers.find(row => row.name === 'mistral');
  if (config.active_model !== MISTRAL_VIBE_MODEL || selected.name !== MISTRAL_VIBE_WIRE_MODEL || selected.provider !== 'mistral'
      || selected.max_context_length !== VIBE_MODEL_PRESET.max_context_length || selected.auto_compact_threshold !== VIBE_MODEL_PRESET.auto_compact_threshold
      || object(config.compaction_model).name !== MISTRAL_VIBE_WIRE_MODEL || object(config.compaction_model).provider !== 'mistral'
      || provider?.api_base !== apiBase) throw invalidCompletion('Mistral Vibe did not use the vetted Free GLM model', 'completion_model');
  const truncated = run.exit_code === 3 && ['length', 'token_limit', 'max_tokens'].includes(String(run.outcome));
  if ((!truncated && (run.outcome !== 'finished' || run.exit_code !== 0)) || run.error) throw nativeFailure(run);
  let history: unknown;
  try { history = JSON.parse(stdout); } catch { throw invalidCompletion('Mistral Vibe returned invalid completion JSON', 'response_json'); }
  if (!Array.isArray(history)) throw invalidCompletion('Mistral Vibe returned invalid completion history', 'response_body');
  const allowedTools = new Set<string>();
  for (const tool of mcpTools) {
    allowedTools.add(tool);
    allowedTools.add(`grunt.${tool}`);
    if (tool.startsWith('grunt_')) allowedTools.add(`mcp_grunt.${tool.slice('grunt_'.length)}`);
  }
  const entries = history.map(object);
  if (entries.some(entry => (entry.type === 'effect' && !isAllowedEffect(entry, allowedTools))
      || (Array.isArray(entry.content) && entry.content.map(object)
        .some(part => /tool_call|tool_use/.test(String(part.type)) && !allowedTools.has(String(part.name ?? part.toolName)))))) {
    throw new SourceError('refused', 'Mistral Vibe attempted an unexpected native tool', undefined, undefined,
      { transport: 'cli', endpointLabel: 'cli', failureReason: 'response_tools' });
  }
  const answer = [...entries].reverse().find(entry => entry.type === 'message' && entry.role === 'assistant' && entry.generationStatus === 'completed'
    && object(entry.outcome).type !== 'discarded' && Array.isArray(entry.content));
  const text = Array.isArray(answer?.content) ? answer.content.map(object).filter(part => part.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n\n') : '';
  const usage = object(run.usage);
  if (!text.trim() && !truncated) throw invalidCompletion('Mistral Vibe returned no complete answer or valid native usage', 'response_content');
  const hasExportUsage = Number.isSafeInteger(usage.input_tokens) && Number(usage.input_tokens) >= 0
    && Number.isSafeInteger(usage.output_tokens) && Number(usage.output_tokens) >= 0;
  const exportUsage = hasExportUsage ? extractUsageCounts(usage) : undefined;
  if (!exportUsage && !fallbackUsage)
    throw invalidCompletion('Mistral Vibe returned no complete answer or valid native usage', 'completion_usage');
  const completion: Completion = { text, ...(truncated ? { finishReason: 'length' as const } : {}) };
  return withUsageCounts(withUsageCounts(completion, exportUsage), fallbackUsage);
}
export class MistralVibe implements Source {
  readonly inferenceOnly = true;
  readonly id = 'mistral-vibe';
  get supportsFunctionTools() { return process.platform !== 'win32' && (this.options.mcpToolProxy ?? nativeMcpToolProxy(this.id)); }
  private readonly proxy = new McpToolProxy({ identifierToolNames: true, strictToolChoice: true });
  private shutdown = new AbortController();
  private pending = new Set<Promise<unknown>>();
  constructor(private options: { directory?: string; binary?: string; timeout?: number; mcpToolProxy?: boolean } = {}) {}
  private async configured(paths: ReturnType<typeof mistralVibePaths>) {
    await readMistralVibeFreePlanReceipt(this.options.directory);
    const home = await lstat(paths.home), auth = await lstat(join(paths.home, '.env'));
    if (!home.isDirectory() || home.isSymbolicLink() || !hasOwnerMode(home, 0, 0o077)
        || !auth.isFile() || auth.isSymbolicLink() || !hasOwnerMode(auth, 0o600) || auth.size === 0) throw new Error('Unsafe native auth');
  }
  hasConfiguredAccess() {
    return this.configured(mistralVibePaths(this.options.directory)).then(() => true, () => false);
  }
  private async ready() {
    const paths = mistralVibePaths(this.options.directory);
    try {
      await this.configured(paths);
      await access(this.options.binary ?? paths.binary, constants.X_OK);
    } catch (error) {
      if (error instanceof SourceError) throw error;
      throw new SourceError('logged_out', 'Mistral Vibe Free login is unavailable; rerun usegrunt setup');
    }
    return paths;
  }
  async available() { try { await this.ready(); return !this.shutdown.signal.aborted; } catch { return false; } }
  async healthCheck() { return this.available(); }
  async complete(request: ModelRequest, caller: AbortSignal) {
    caller.throwIfAborted();
    if (request.imageInput) throw new SourceError('refused', 'Mistral Vibe does not support image inputs through this route');
    const supportsTools = this.supportsFunctionTools;
    if (!supportsTools && (request.tools.length || request.messages.some(m => m.role === 'tool' || Boolean(m.tool_calls?.length)))) {
      if (request.model === this.id) throw new RequestError('Mistral Vibe supports text only', { failureReason: 'request_tools' });
      throw requestRefusal('Mistral Vibe supports text only');
    }
    const timeout = this.options.timeout ?? 180000;
    const signal = AbortSignal.any([caller, this.shutdown.signal, ...(providerLiveness() ? [] : [AbortSignal.timeout(timeout)])]);
    const run = async (lifetime: AbortSignal, endpoint?: NativeToolEndpoint) => this.rejectEmptyTruncation(request,
      request.maxTokens === 0 ? { text: '', finishReason: 'length', inputTokens: 0, outputTokens: 0 }
        : await this.completeText(request, lifetime, endpoint));
    const task = (supportsTools ? this.proxy.resume(request, signal, { replayHistory: true }) : undefined)
      ?? (request.tools.length ? this.proxy.startNative(request, signal, timeout, (endpoint, lifetime) => run(lifetime, endpoint)) : run(signal));
    this.pending.add(task);
    try { return await task; }
    catch (error) {
      caller.throwIfAborted();
      if (this.shutdown.signal.aborted) throw new SourceError('cancelled', 'Mistral Vibe request cancelled during shutdown');
      if (error instanceof SourceError) throw error;
      if (error instanceof Error && error.name === 'TimeoutError') throw replayTimeout('Mistral Vibe request timed out', true);
      throw new SourceError('upstream', 'Mistral Vibe request failed');
    } finally { this.pending.delete(task); }
  }
  private rejectEmptyTruncation(request: ModelRequest, completion: Completion) {
    if (request.model !== this.id && completion.finishReason === 'length' && !completion.text.trim() && !preservePiLengthStop(request)) {
      const failure = invalidCompletion('Mistral Vibe stopped at the output limit without usable output', 'length');
      recordAttemptFailure(this.id, failure.diagnostics, true);
      throw failure;
    }
    return completion;
  }
  private async completeText(request: ModelRequest, signal: AbortSignal, endpoint?: NativeToolEndpoint) {
    let temporary: string | undefined;
    try {
      signal.throwIfAborted(); const paths = await this.ready(); signal.throwIfAborted();
      const work = temporary = await mkdtemp(join(paths.home, '.request-'));
      await chmod(work, 0o700);
      const prompt = cliPrompt(request);
      if (!prompt?.trim()) throw new SourceError('upstream', 'No text in the Mistral Vibe request');
      const conversation = cliConversation(request, prompt);
      const promptFile = join(temporary, 'prompt.txt'), output = join(temporary, 'export');
      const hasProjectInstructions = await stageProjectInstructions(request, temporary, { includeRequestCwd: true });
      await writeFile(promptFile, conversation?.marker ?? prompt, { mode: 0o600, flag: 'wx' });
      const cap = request.maxTokens;
      const mcpTools = endpoint?.tools.map(tool => 'grunt_' + tool.name) ?? [];
      if (endpoint) {
        // Start with the CLI's native login in a fresh home, without other
        // configured servers or hooks.
        const loginEnv = await readPrivateFile(join(paths.home, '.env'), {
          maxBytes: 65536,
          rawOpenErrors: true,
          message: 'Mistral Vibe Free login is unavailable; rerun usegrunt setup'
        }).catch(error => {
          if ((error as NodeJS.ErrnoException).code) throw error;
          throw new SourceError('logged_out', 'Mistral Vibe Free login is unavailable; rerun usegrunt setup');
        });
        if (!loginEnv?.length) throw new SourceError('logged_out', 'Mistral Vibe Free login is unavailable; rerun usegrunt setup');
        await writeFile(join(temporary, '.env'), loginEnv, { mode: 0o600, flag: 'wx' });
      }
      const env: NodeJS.ProcessEnv = { ...mistralVibeEnvironment(this.options.directory),
        VIBE_ACTIVE_MODEL: MISTRAL_VIBE_MODEL, VIBE_ALLOWED_MODELS: JSON.stringify([MISTRAL_VIBE_WIRE_MODEL]),
        // These are the authenticated native Free preset's actual limits. Pin
        // the wire ID before inference; Vibe's non-admin allowlist fails open.
        VIBE_MODELS: JSON.stringify([VIBE_MODEL_PRESET]),
        VIBE_COMPACTION_MODEL: JSON.stringify(VIBE_MODEL_PRESET),
        VIBE_UTILITY_MODELS: '{"title":"active","smart_approve":"active"}',
        ...(cap === undefined ? {} : { VIBE_AGENT_MAX_OUTPUT_TOKENS: String(cap) }), VIBE_OUTPUT_LIMIT_RETRIES: '0', VIBE_ENABLE_UPDATE_CHECKS: 'false',
        VIBE_ENABLE_MCP: 'false',
        ...(endpoint ? { VIBE_HOME: temporary, VIBE_ENABLED_TOOLS: JSON.stringify(mcpTools) } : { VIBE_DISABLED_TOOLS: '["*"]' }),
        VIBE_ENABLE_CONNECTORS: 'false', VIBE_ENABLE_SUBAGENTS: 'false', VIBE_ENABLE_BACKGROUND_PROCESSES: 'false',
        VIBE_SESSION_LOGGING: '{"enabled":false,"generate_titles":false}' };
      const tools = endpoint ? ['--auto-approve', ...mcpTools.flatMap(name => ['--enabled-tools', name])] : ['--disabled-tools', '*'];
      observeAttemptDispatch({ model: MISTRAL_VIBE_WIRE_MODEL, account: 'local_session', maxOutputTokens: cap });
      const credentialVersion = await hashPrivateFiles([join(paths.home, 'free-plan.json'), join(paths.home, '.env')]);
      if (credentialVersion) recordVerifiedCredential(this.id, credentialVersion);
      const run = async (socketPath?: string, apiBase = MISTRAL_VIBE_API) => {
        const result = await runMistralVibeProcess(this.options.binary ?? paths.binary, ['--model', MISTRAL_VIBE_MODEL,
          ...(socketPath ? ['--agent-socket', socketPath] : []), ...tools, '--prompt-file', promptFile,
          // Vibe reads AGENTS.md only in a trusted workspace. This directory was just created for this turn.
          ...(hasProjectInstructions ? ['--trust'] : []),
          '--output', 'json', '--output-dir', output, '--max-turns', endpoint ? '16' : '2',
          ...(!endpoint ? ['--time-limit', String(Math.max(1, Math.ceil((this.options.timeout ?? 180000) / 1000)))] : [])],
        { cwd: work, env: { ...env, VIBE_PROVIDERS: JSON.stringify([{ name: 'mistral', api_base: apiBase,
          api_key_env_var: 'MISTRAL_API_KEY', backend: 'mistral', api_style: 'openai' }]) }, signal,
          onStdout: () => (endpoint?.liveness ?? providerLiveness)()?.activity() });
        return { result, apiBase };
      };
      let proxyUsage: UsageCounts | undefined;
      const { result, apiBase } = endpoint
        ? await withVibeToolSession(endpoint, MISTRAL_VIBE_WIRE_MODEL, signal, run, fetch, conversation)
        : await withCliToolChoice({ upstreamBase: MISTRAL_VIBE_API, label: 'Mistral Vibe', model: MISTRAL_VIBE_WIRE_MODEL,
          toolNames: [], expectedTool: () => undefined, wireName: name => name, conversation,
          onUsage: usage => { proxyUsage = addUsageCounts(proxyUsage, usage); } }, signal, base => run(undefined, base));
      signal.throwIfAborted();
      let exported: unknown;
      try {
        exported = await readPrivateJson(join(output, 'export.json'), { maxBytes: 1024 * 1024, mode: 0, mask: 0o022, rawOpenErrors: true });
      } catch { throw new SourceError('upstream', 'Mistral Vibe produced no readable completion export'); }
      if (result.code !== object(exported).exit_code || (result.code !== 0 && result.code !== 3)) throw nativeFailure(object(exported), result.code);
      const finalTurnUsage = endpoint ? endpoint.currentUsage?.() : proxyUsage;
      const completion = parseMistralVibeCompletion(result.stdout, exported, mcpTools, apiBase, finalTurnUsage);
      const exportRawUsage = object(object(exported).usage);
      const hasExportOutput = Number.isSafeInteger(exportRawUsage.output_tokens) && Number(exportRawUsage.output_tokens) >= 0;
      const prior = endpoint?.priorToolUsage?.();
      const aggregateOutput = hasExportOutput
        ? Number(exportRawUsage.output_tokens)
        : finalTurnUsage
          ? (prior?.total?.outputTokens ?? 0) + finalTurnUsage.outputTokens
          : completion.outputTokens;
      const budget = cap === undefined ? undefined : cap * (1 + (endpoint?.completedToolTurns() ?? 0));
      if (budget !== undefined && aggregateOutput !== undefined && aggregateOutput > budget) throw new SourceError('upstream', 'Mistral Vibe exceeded the aggregate output budget', undefined, undefined,
        { transport: 'cli', endpointLabel: 'cli', failureReason: 'token_limit' });
      if (endpoint && endpoint.completedToolTurns() > 0) {
        if (finalTurnUsage) return withUsageCounts(completion, finalTurnUsage, true);
        const delta = prior?.complete && prior.total ? subtractUsageCounts(completion, prior.total) : undefined;
        const { inputTokens: _i, outputTokens: _o, cachedInputTokens: _c, reasoningTokens: _r, ...withoutUsage } = completion;
        const existingEnding = endingOf(completion);
        const base = existingEnding ? withEnding(withoutUsage, existingEnding) : withoutUsage;
        return withUsageCounts(base, delta, true);
      }
      return completion;
    } finally { if (temporary) await rm(temporary, { recursive: true, force: true }); }
  }
  async close() { this.shutdown.abort(); await this.proxy.close(); await Promise.allSettled([...this.pending]); }
}
