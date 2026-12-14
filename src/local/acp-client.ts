import { providerLiveness } from './provider-liveness.js';
import type { ProviderLiveness } from './provider-liveness.js';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { recordTransport } from './diagnostic-types.js';
import { killProcessGroup } from './process-utils.js';
import { AccountBanError, hasAccountBanSignal, PromptPolicyRefusal } from './provider-error.js';
import { hasPromptPolicySignal } from './wire-inspection.js';
import { quotaRetryAfter } from './quota-timing.js';
import { SourceError, extractUsageCounts } from './source-contract.js';
import type { UsageCounts } from './source-contract.js';

import { ACP_NATIVE_TOOL_NAMES } from './opencode-runtime-plugin.js';

export { ACP_NATIVE_TOOL_NAMES };
export type AcpJson = Record<string, unknown>;
const acpToolKinds = new Set(['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'switch_mode', 'other']);
const toolLabel = (kind: unknown) => typeof kind === 'string' && acpToolKinds.has(kind) ? ` (${kind})` : '';

export type AcpUsageEvent =
  | { type: 'start'; id: number }
  | { type: 'end'; id: number }
  | { type: 'usage'; usage: UsageCounts; id?: number };

export function parseAcpUsage(line: string): UsageCounts | undefined {
  const event = parseAcpUsageEvent(line);
  return event?.type === 'usage' ? event.usage : undefined;
}

export function parseAcpUsageEvent(line: string): AcpUsageEvent | undefined {
  if (line.length > 4096) return undefined;
  const start = /^GRUNT_ACP_USAGE_START ([1-9]\d{0,14})$/.exec(line);
  if (start) {
    const id = Number(start[1]);
    return Number.isSafeInteger(id) ? { type: 'start', id } : undefined;
  }
  const end = /^GRUNT_ACP_USAGE_END ([1-9]\d{0,14})$/.exec(line);
  if (end) {
    const id = Number(end[1]);
    return Number.isSafeInteger(id) ? { type: 'end', id } : undefined;
  }
  if (!line.startsWith('GRUNT_ACP_USAGE ')) return undefined;
  try {
    const parsed: unknown = JSON.parse(line.slice('GRUNT_ACP_USAGE '.length));
    const usage = extractUsageCounts(parsed);
    if (!usage) return undefined;
    const rawId = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>).id : undefined;
    if (rawId !== undefined) {
      if (typeof rawId !== 'number' || !Number.isSafeInteger(rawId) || rawId <= 0) return undefined;
      return { type: 'usage', usage, id: rawId };
    }
    return { type: 'usage', usage };
  } catch {
    return undefined;
  }
}

export function acpDiagnosticError(source: string, line: string): SourceError | undefined {
  if (line === 'GRUNT_ACP_POLICY_REFUSAL') return new PromptPolicyRefusal(`${source} refused the prompt`);
  if (line === 'GRUNT_ACP_AUTH_REQUIRED') return new SourceError('logged_out', `${source} requires sign-in. Run: usegrunt add ${source}`);
  const native = /^GRUNT_ACP_NATIVE_ACTION(?: ([a-z]+))?$/.exec(line);
  if (native) {
    const name = native[1] && ACP_NATIVE_TOOL_NAMES.includes(native[1]) ? ` (${native[1]})` : '';
    return new SourceError('refused', `${source} attempted an unexpected native action${name}`);
  }
  if (line === 'GRUNT_ACP_PROVIDER_ERROR') return new SourceError('upstream', `${source} model request failed`);
  const http = /^GRUNT_ACP_HTTP_([45]\d\d)(?: (.{0,128}))?$/.exec(line);
  if (!http) return;
  const status = Number(http[1]);
  const diagnostics = { httpStatus: status };
  if (status === 429) return new SourceError('quota', `${source} reported quota exhaustion`, quotaRetryAfter(http[2]?.trim() || null), undefined, diagnostics);
  if (status === 401) return new SourceError('logged_out', `${source} requires sign-in. Run: usegrunt add ${source}`, undefined, undefined, diagnostics);
  if (status === 403) return new PromptPolicyRefusal(`${source} refused the prompt`, diagnostics);
  return new SourceError('upstream', `${source} model request failed`, undefined, undefined, diagnostics);
}

export interface AcpClient {
  request(method: string, params: AcpJson): Promise<unknown>;
  readonly notifications: AcpJson[];
  close(): Promise<void>;
}

export interface AcpClientOptions {
  source: string;
  label?: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  maxOutputBytes?: number;
  timeoutMs?: number | false;
  forbidToolCalls?: boolean;
  allowToolUpdates?: boolean;
  classifyError?(message: string): SourceError;
  classifyDiagnostics?(message: string): SourceError | undefined;
  onUsage?(usage: UsageCounts, id?: number): void;
  onUsageStart?(id: number): void;
  onUsageEnd?(id: number): void;
  onNotify?(notification: AcpJson): void;
  spawnChild?: () => ChildProcess;
  liveness?: () => ProviderLiveness | undefined;
}

// On Windows, child.kill avoids process.kill on exited PIDs that may be reused.
function terminateChild(child: ChildProcess) {
  if (process.platform === 'win32') {
    try { child.kill('SIGKILL'); } catch { /* Already exited. */ }
  } else {
    killProcessGroup(child.pid, 'SIGKILL');
  }
}

/** Shared newline-delimited JSON-RPC 2.0 ACP client over stdio. Never exposes stderr or raw protocol text. */
export async function openAcpClient(program: string, args: string[], options: AcpClientOptions): Promise<AcpClient> {
  options.signal.throwIfAborted();
  const label = options.label ?? options.source;
  const started = performance.now();
  const child = options.spawnChild
    ? options.spawnChild()
    : spawn(program, args, { cwd: options.cwd, env: options.env, stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
  const notifications: AcpJson[] = [];
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: unknown): void }>();
  let prompt: { id: number; sessionId: unknown; liveness: () => ProviderLiveness | undefined } | undefined;
  const decoder = new StringDecoder('utf8');
  const stderrDecoder = new StringDecoder('utf8');
  const limit = options.maxOutputBytes ?? 2 * 1024 * 1024;
  const forbidTools = options.forbidToolCalls !== false;
  let nextId = 1, bytes = 0, partial = '', closed = false, expectedClose = false, failure: unknown;
  let stderrTail = '';
  let exit!: () => void;
  const exited = new Promise<void>(resolveExit => { exit = resolveExit; });

  const fail = (error: unknown) => {
    failure ??= error;
    for (const operation of pending.values()) operation.reject(error);
    pending.clear();
    terminateChild(child);
  };
  const abort = () => fail(options.signal.reason);
  const timer = options.timeoutMs === false ? undefined : setTimeout(
    () => fail(new SourceError('timeout', `${label} ACP timed out`)), Math.min(options.timeoutMs ?? 175000, 600000));
  const send = (value: unknown) => {
    if (closed || !child.stdin || child.stdin.destroyed) throw new SourceError('upstream', `${label} ACP is closed`);
    child.stdin.write(JSON.stringify(value) + '\n');
  };
  const receive = (line: string) => {
    if (!line.trim()) return;
    let value: AcpJson;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid frame');
      value = parsed as AcpJson;
    } catch { throw new SourceError('upstream', `${label} returned an invalid ACP message`); }
    if (value.jsonrpc !== '2.0') throw new SourceError('upstream', `${label} returned an invalid ACP version`);
    if (typeof value.method === 'string') {
      if (value.id !== undefined) {
        // Deny before executing anything. This client exposes no filesystem, terminals or permissions.
        if (value.method === 'session/request_permission') send({ jsonrpc: '2.0', id: value.id, result: { outcome: { outcome: 'cancelled' } } });
        else send({ jsonrpc: '2.0', id: value.id, error: { code: -32601, message: 'No client tools are available' } });
        if (forbidTools) {
          const tool = (value.params as { toolCall?: { kind?: unknown } } | undefined)?.toolCall;
          throw new SourceError('refused', `${label} requested an unexpected native action${toolLabel(tool?.kind)}`);
        }
        return;
      }
      if (value.method !== 'session/update') throw new SourceError('refused', `${label} returned an unexpected ACP notification`);
      const params = value.params as { sessionId?: unknown; update?: { sessionUpdate?: unknown; kind?: unknown } } | undefined;
      const update = params?.update;
      if (forbidTools && !options.allowToolUpdates && (update?.sessionUpdate === 'tool_call' || update?.sessionUpdate === 'tool_call_update')) {
        throw new SourceError('refused', `${label} attempted an unexpected native action${toolLabel(update.kind)}`);
      }
      if (prompt && params?.sessionId === prompt.sessionId && typeof update?.sessionUpdate === 'string') {
        prompt.liveness()?.accept();
      }
      options.onNotify?.(value);
      notifications.push(value);
      return;
    }
    if (!Number.isSafeInteger(value.id) || !pending.has(value.id as number)) {
      throw new SourceError('upstream', `${label} returned an uncorrelated ACP reply`);
    }
    const operation = pending.get(value.id as number)!;
    pending.delete(value.id as number);
    if (prompt?.id === value.id) prompt = undefined;
    if (value.error) {
      const error = value.error as { code?: unknown; message?: unknown; data?: unknown };
      const text = typeof error.message === 'string' ? error.message : '';
      if (hasPromptPolicySignal(error)) {
        operation.reject(new PromptPolicyRefusal(`${label} ACP refused the prompt`));
        return;
      }
      const status = typeof error.code === 'number' && error.code >= 400 && error.code <= 599 ? error.code : undefined;
      if (hasAccountBanSignal(error, status)) {
        operation.reject(new AccountBanError(status === undefined ? undefined : { httpStatus: status }));
        return;
      }
      const classified = options.classifyError?.(text);
      if (classified && classified.code !== 'upstream') {
        operation.reject(classified);
        return;
      }
      const code = status === 429 || /quota|usage.?limit|rate.?limit|allowance/i.test(text) ? 'quota'
        : error.code === -32000 || /auth|sign.?in|logged.?out/i.test(text) ? 'logged_out'
          : error.code === 403 || /plan|required.*(?:starter|pro)|pricing|forbidden|refus|denied|\b403\b/i.test(text) ? 'refused' : 'upstream';
      operation.reject(new SourceError(code, `${label} ACP did not complete the request`));
      return;
    }
    if (!Object.hasOwn(value, 'result')) throw new SourceError('upstream', `${label} ACP returned no result`);
    operation.resolve(value.result);
  };

  options.signal.addEventListener('abort', abort, { once: true });
  child.stdin?.on('error', () => {});
  child.stdout?.on('data', (chunk: Buffer) => {
    if (chunk.length) prompt?.liveness()?.activity();
    bytes += chunk.length;
    if (bytes > limit) { fail(new SourceError('upstream', `${label} output exceeded the supported size`)); return; }
    partial += decoder.write(chunk);
    let newline: number;
    try {
      while ((newline = partial.indexOf('\n')) !== -1) {
        const line = partial.slice(0, newline);
        partial = partial.slice(newline + 1);
        receive(line);
      }
    } catch (error) { fail(error); }
  });
  const hasUsageHandler = Boolean(options.onUsage || options.onUsageStart || options.onUsageEnd);
  const handleStderrLine = (raw: string) => {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line.startsWith('GRUNT_ACP_USAGE')) {
      const event = parseAcpUsageEvent(line);
      if (event?.type === 'start') options.onUsageStart?.(event.id);
      else if (event?.type === 'end') options.onUsageEnd?.(event.id);
      else if (event?.type === 'usage') options.onUsage?.(event.usage, event.id);
      return;
    }
    if (options.classifyDiagnostics) {
      const classified = options.classifyDiagnostics(line);
      if (classified) fail(classified);
    }
  };
  child.stderr?.on('data', (chunk: Buffer) => {
    bytes += chunk.length;
    if (bytes > limit) fail(new SourceError('upstream', `${label} output exceeded the supported size`));
    if ((options.classifyDiagnostics || hasUsageHandler) && !failure) {
      const lines = (stderrTail + stderrDecoder.write(chunk)).split('\n');
      stderrTail = lines.pop()!.slice(-4096);
      for (const line of lines) {
        handleStderrLine(line);
        if (failure) break;
      }
    }
  });
  child.stderr?.on('end', () => {
    if ((options.classifyDiagnostics || hasUsageHandler) && !failure) {
      const tail = (stderrTail + stderrDecoder.end()).trim();
      stderrTail = '';
      if (tail) handleStderrLine(tail);
    }
  });
  child.once('error', () => fail(new SourceError('not_installed', `${label} CLI could not start; rerun usegrunt setup`)));
  child.once('close', code => {
    recordTransport({
      source: options.source,
      transport: 'cli',
      endpointLabel: 'cli',
      durationMs: Math.max(0, performance.now() - started),
      ...(options.signal.aborted ? { outcome: 'cancelled' as const } : failure || !expectedClose ? { outcome: 'failed' as const } : code === 0 ? { outcome: 'passed' as const } : {}),
      ...(Number.isInteger(code) ? { exitCode: code! } : {})
    });
    closed = true;
    clearTimeout(timer);
    options.signal.removeEventListener('abort', abort);
    fail(failure ?? new SourceError('upstream', `${label} ACP closed before completing the request`));
    exit();
  });
  if (options.signal.aborted) abort();

  return {
    notifications,
    request: async (method, params) => {
      options.signal.throwIfAborted();
      if (failure) throw failure;
      if (closed) throw new SourceError('upstream', `${label} ACP is closed`);
      return await new Promise((resolveResult, reject) => {
        const id = nextId++;
        pending.set(id, { resolve: resolveResult, reject });
        if (method === 'session/prompt') {
          const current = providerLiveness();
          const liveness = options.liveness ?? (() => current);
          prompt = { id, sessionId: (params as { sessionId?: unknown } | undefined)?.sessionId, liveness };
          liveness()?.awaitAcceptance();
        }
        try { send({ jsonrpc: '2.0', id, method, params }); }
        catch (error) { pending.delete(id); if (prompt?.id === id) prompt = undefined; reject(error); }
      });
    },
    close: async () => {
      if (!closed) {
        expectedClose = true;
        child.stdin?.end();
        terminateChild(child);
      }
      await exited;
    }
  };
}
