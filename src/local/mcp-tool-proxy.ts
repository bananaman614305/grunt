import { providerLiveness } from './provider-liveness.js';
import type { ProviderLiveness } from './provider-liveness.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { isDeepStrictEqual } from 'node:util';
import { watch } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createServer } from 'node:http';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { currentDiagnosticContext } from './diagnostic-types.js';
import type { DiagnosticSink } from './diagnostic-types.js';
import { safeRelFilePath } from '../registry.js';
import { SourceError, addUsageCounts, extractUsageCounts, isTimeoutAbortReason, messageText, requestRefusal, withUsageCounts } from './source-contract.js';
import type { Completion, Message, ModelRequest, ToolCall, UsageCounts } from './source-contract.js';
import { canonicalJson } from '../validation-constants.js';
import { compileToolSchemas } from './tool-schema.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

export const HERMES_MCP_TOOL_PREFIX = 'mcp__grunt__';
export const MCP_STRIPPED_TOOL_PREFIXES = [HERMES_MCP_TOOL_PREFIX, 'grunt-'] as const;
export const MCP_RESERVED_TOOL_PREFIXES = ['grunt_alias_', ...MCP_STRIPPED_TOOL_PREFIXES] as const;
const reservedToolPrefixRe = new RegExp(`^(?:${MCP_RESERVED_TOOL_PREFIXES.join('|')})`);
const strippedToolPrefixRe = new RegExp(`^(?:${MCP_STRIPPED_TOOL_PREFIXES.join('|')})`);

const mismatch = () => requestRefusal('Tool results do not match the paused CLI turn');
export interface UsageTracker {
  record(usage: UsageCounts): void;
  end(): void;
  active(): boolean;
}
export interface PriorToolUsage {
  complete: boolean;
  total?: UsageCounts;
}
interface ToolEndpointBase {
  timeoutMs: number;
  completedToolTurns(): number;
  expectedTool(): { name?: string } | undefined;
  liveness(): ProviderLiveness | undefined;
  recordUsage(usage: UsageCounts): void;
  beginUsage?(): UsageTracker;
  currentUsage?(): UsageCounts | undefined;
  hasPendingUsage?(): boolean;
  priorToolUsage?(): PriorToolUsage;
}

export interface McpToolEndpoint extends ToolEndpointBase {
  url: string;
  headers: { Authorization: string };
  tools: readonly string[];
  /** Maps client tool names to the MCP tool aliases exposed on the grunt server. */
  toolAliases?: ReadonlyMap<string, string>;
}

type Launch = (endpoint: McpToolEndpoint, signal: AbortSignal) => Promise<Completion>;
interface NativeTool {
  name: string;
  description: string | undefined;
  inputSchema: Record<string, unknown>;
}
export interface NativeToolEndpoint extends ToolEndpointBase {
  tools: readonly NativeTool[];
  callTool(name: string, args: unknown): Promise<string>;
}
type NativeLaunch = (endpoint: NativeToolEndpoint, signal: AbortSignal) => Promise<Completion>;

// Keep the bearer in a private per-request file. Removing the app from another
// process unlinks this file and cancels the same sandbox process group.
export function withCopilotMcpConfig<T>(directory: string, visible: string, endpoint: McpToolEndpoint, signal: AbortSignal,
  run: (args: string[], signal: AbortSignal) => Promise<T>) {
  const tools = endpoint.tools.map(name => 'grunt-' + name);
  const args = ['--additional-mcp-config=@' + join(visible, 'mcp.json'), '--allow-tool=grunt', '--available-tools', ...tools];
  return withWatchedMcpConfig(
    join(directory, 'mcp.json'),
    JSON.stringify({ mcpServers: { grunt: { type: 'http', url: endpoint.url, headers: endpoint.headers, tools: endpoint.tools } } }),
    signal,
    runSignal => run(args, runSignal)
  );
}

// Writes the server as a standard `mcpServers` HTTP entry to `path` inside the
// request's fresh work directory before the CLI starts. Grunt never writes to the app
// home, and the work directory, with the file, is removed after the session. Removing
// the file or the app cancels the run.
export async function withMcpConfigFile<T>(workDir: string, path: string, endpoint: McpToolEndpoint, signal: AbortSignal,
  run: (signal: AbortSignal) => Promise<T>) {
  if (!safeRelFilePath(path)) throw new SourceError('refused', 'Unsafe MCP config path');
  const file = join(workDir, path);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  return withWatchedMcpConfig(file, JSON.stringify({ mcpServers: { grunt: { type: 'http', url: endpoint.url, headers: endpoint.headers } } }), signal, run);
}

export function withHermesProfileConfig<T>(profile: string, baseConfig: string, signal: AbortSignal,
  run: (signal: AbortSignal) => Promise<T>, endpoint?: McpToolEndpoint) {
  const servers = endpoint
    ? { grunt: { url: endpoint.url, headers: endpoint.headers, skip_preflight: true, timeout: Math.ceil(endpoint.timeoutMs / 1000) } }
    : {};
  return withWatchedMcpConfig(join(profile, 'config.yaml'), `${baseConfig.trimEnd()}\nmcp_servers: ${JSON.stringify(servers)}\n`, signal, run);
}

async function withWatchedMcpConfig<T>(file: string, content: string, signal: AbortSignal, run: (signal: AbortSignal) => Promise<T>) {
  await writeFile(file, content, { mode: 0o600, flag: 'wx' });
  const removed = new AbortController();
  const cancel = () => removed.abort(new SourceError('cancelled', 'MCP configuration removed'));
  const watcher = watch(file, cancel);
  watcher.once('error', cancel);
  try {
    return await run(AbortSignal.any([signal, removed.signal]));
  } finally { watcher.close(); }
}

function comparableCall(call: ToolCall) {
  const args = call.function?.arguments;
  let normalized = args;
  try { normalized = canonicalJson(JSON.parse(args)); } catch { /* Keep malformed historical arguments verbatim. */ }
  return [call.id, call.type, call.function?.name, normalized, call.customInput];
}

function mcpInputSchema(schema: Record<string, unknown>) {
  const input = { ...schema, type: 'object' as const };
  if (!schema.properties) return input;
  // The SDK requires each top-level property schema to be an object.
  const properties = Object.fromEntries(Object.entries(schema.properties).map(([name, property]) => {
    if (property === true) return [name, {}];
    if (property === false) return [name, { not: {} }];
    return [name, property];
  }));
  return { ...input, properties };
}

const historyKey = (messages: ModelRequest['messages'], content = (message: Message) => message.content) => createHash('sha256')
  .update(canonicalJson(messages.map(m => [m.role, content(m), m.tool_call_id, m.tool_calls?.map(comparableCall)]))).digest('hex');
const conversationKey = (r: ModelRequest) => JSON.stringify([r.cwd, r.sessionId, r.model]);
// Older Pi sessions can still replay archived tool results from their transcripts.
const piToolStub = /^\[Earlier tool result: (\S+) .* \(\d+ bytes\)\. See Pi transcript entry [\w-]+ or rerun \1 with the original arguments if needed\.\]$/;

export interface McpToolProxyOptions {
  // Restrict exposed MCP names to JS identifiers ([A-Za-z_][A-Za-z0-9_]*) so CLIs
  // that normalize punctuation cannot collide distinct client tools (e.g. read-file vs read_file).
  identifierToolNames?: boolean;
  // Enforce expectedFunctionCall on both initial and resumed turns, including length cutoffs.
  strictToolChoice?: boolean;
  // A provider-side selector can apply different choices without re-discovering MCP tools.
  providerSelectsTools?: boolean;
  maxToolNameLength?: number;
}

class Session {
  readonly lifetime = new AbortController();
  private liveness = providerLiveness();
  readonly key: string;
  readonly scope: string;
  history: string;
  private readonly piToolResults?: Map<string, string>;
  private readonly pending = new Map<string, ReturnType<typeof deferred<string>>>();
  private queued: ToolCall[] = [];
  issued: ToolCall[] = [];
  private turn = deferred<Completion>();
  private readonly terminal = deferred<Completion>();
  private batch: NodeJS.Timeout | undefined;
  private idle?: NodeJS.Timeout;
  private abortGraceTimer: NodeJS.Timeout | undefined;
  private abortedWith?: { reason: unknown };
  private listener?: ReturnType<typeof createServer>;
  private readonly validators: ReturnType<typeof compileToolSchemas>;
  private readonly names = new Map<string, string>();
  private readonly custom = new Set<string>();
  private readonly tools: NativeTool[];
  private completedToolTurns = 0;
  private expected: ModelRequest['expectedFunctionCall'];
  private turnHadCalls = false;
  private readonly strictToolChoice: boolean;
  private readonly providerSelectsTools: boolean;
  private turnGeneration = 0;
  private turnUsage: UsageCounts | undefined;
  private pendingByTurn = new Map<number, number>();
  private waitingForUsage = false;
  private usageWaiters: (() => void)[] = [];
  private priorToolTurnsComplete = true;
  private priorToolUsageTotal: UsageCounts | undefined;
  private turnAttempts = new Map<number, { requestId: string; attemptId: string; sink: DiagnosticSink }>();

  private readonly classifyDeadlineAbort: boolean;
  private readonly launchModel = currentDiagnosticContext()?.attemptModel?.dispatched;

  constructor(request: ModelRequest, private timeout: number, options?: McpToolProxyOptions, direct = false, classifyDeadlineAbort = false) {
    this.classifyDeadlineAbort = classifyDeadlineAbort;
    this.key = conversationKey(request);
    this.scope = canonicalJson(request.tools);
    if (request.piSession) this.piToolResults = new Map();
    this.history = this.historyFor(request.messages, true);
    this.expected = request.expectedFunctionCall;
    this.strictToolChoice = options?.strictToolChoice === true;
    this.providerSelectsTools = options?.providerSelectsTools === true;
    const normalized = request.tools.map(tool => {
      if (tool.type === 'custom' && 'name' in tool && typeof tool.name === 'string') {
        this.custom.add(tool.name);
        return { type: 'function', function: {
          name: tool.name, ...(typeof tool.description === 'string' ? { description: tool.description } : {}),
          parameters: { type: 'object', properties: { input: { type: 'string' } }, required: ['input'], additionalProperties: false }
        } };
      }
      if (tool.type !== 'function') {
        const name = 'name' in tool && typeof tool.name === 'string' ? tool.name : tool.type;
        throw requestRefusal(`Unsupported MCP tool "${name}"`);
      }
      const fn = tool.function as { name: string; description?: string; parameters?: Record<string, unknown> };
      const schema = fn?.parameters === undefined ? {} : fn.parameters;
      if (!fn || typeof fn.name !== 'string' || !schema || typeof schema !== 'object' || Array.isArray(schema)
        || schema.type !== undefined && schema.type !== 'object' && !(Array.isArray(schema.type) && schema.type.includes('object'))) {
        throw requestRefusal('MCP tool inputs require an object schema', 'request_tool_schema');
      }
      return { type: 'function', function: { ...fn, parameters: schema } };
    });
    this.validators = compileToolSchemas(normalized, 'Invalid MCP tool schema');
    if (this.validators.size !== request.tools.length) throw requestRefusal('Duplicate MCP tool name');
    const selected = request.expectedFunctionCall?.name;
    if (selected && !this.validators.has(selected)) throw requestRefusal('Requested MCP tool is unavailable');
    const allowed = selected && !direct && !this.providerSelectsTools ? normalized.filter(({ function: fn }) => fn.name === selected) : normalized;
    const validToolName = options?.identifierToolNames ? /^[A-Za-z_]\w{0,57}$/ : /^[\w-]{1,58}$/;
    this.tools = allowed.map(({ function: fn }, index) => {
      // Leave room for the prefix the CLI adds before passing names to the model.
      const name = fn.name.length <= (options?.maxToolNameLength ?? 58) && validToolName.test(fn.name) && !reservedToolPrefixRe.test(fn.name)
        ? fn.name : `grunt_alias_${index}`;
      this.names.set(name, fn.name);
      return { name, description: fn.description, inputSchema: mcpInputSchema(fn.parameters) };
    });
    this.captureTurnAttempt();
    void this.terminal.promise.catch(() => {});
  }

  private captureTurnAttempt() {
    const ctx = currentDiagnosticContext();
    if (ctx?.attemptId && ctx.sink?.recordAttemptUsage) {
      this.turnAttempts.set(this.turnGeneration, { requestId: ctx.requestId, attemptId: ctx.attemptId, sink: ctx.sink });
    }
  }

  private expectedTool() {
    if (!this.expected) return;
    const name = this.tools.find(tool => this.names.get(tool.name) === this.expected?.name)?.name;
    return name ? { name } : {};
  }

  private resetIdle() {
    clearTimeout(this.idle);
    this.idle = setTimeout(() => this.close(new SourceError('timeout', 'Paused MCP tool session expired')), this.timeout);
  }

  private historyFor(messages: ModelRequest['messages'], remember = false) {
    const results = this.piToolResults;
    if (!results) return historyKey(messages);
    if (remember) results.clear();
    return historyKey(messages, message => {
      const id = message.tool_call_id;
      if (message.role !== 'tool' || !id) return message.content;
      // Pi can replace an older result with a transcript reference. The CLI
      // already received that result, so compare against its last known hash.
      const previous = results.get(id);
      if (!remember && previous && piToolStub.test(messageText(message.content))) return previous;
      const hash = createHash('sha256').update(canonicalJson(message.content)).digest('hex');
      if (remember) results.set(id, hash);
      return hash;
    });
  }

  private async callTool(alias: string, args: unknown): Promise<string> {
    const name = this.names.get(alias);
    if (!name || !this.validators.get(name)?.(args) || this.pending.size >= 16) throw new Error('Invalid MCP tool call');
    this.lifetime.signal.throwIfAborted();
    const id = 'call_' + randomUUID();
    const result = deferred<string>();
    this.pending.set(id, result);
    this.queued.push({ type: 'function', id, function: { name, arguments: JSON.stringify(args) },
      ...(this.custom.has(name) ? { customInput: (args as { input: string }).input } : {}) });
    this.schedule();
    return result.promise;
  }

  private pendingForCurrentTurn() {
    return this.pendingByTurn.get(this.turnGeneration) ?? 0;
  }

  private recordUsage(usage: UsageCounts) {
    const valid = extractUsageCounts(usage);
    if (!valid) return;
    this.turnUsage = addUsageCounts(this.turnUsage, valid);
    this.notifyUsageWaiters();
  }

  private beginUsage(): UsageTracker {
    const gen = this.turnGeneration;
    const usageId = randomUUID();
    this.pendingByTurn.set(gen, (this.pendingByTurn.get(gen) ?? 0) + 1);
    let recorded = false;
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      const remaining = (this.pendingByTurn.get(gen) ?? 1) - 1;
      if (remaining <= 0) this.pendingByTurn.delete(gen);
      else this.pendingByTurn.set(gen, remaining);
      if (gen === this.turnGeneration && remaining <= 0) this.notifyUsageWaiters();
    };
    return {
      record: usage => {
        if (recorded) return;
        const valid = extractUsageCounts(usage);
        if (!valid) return;
        if (gen === this.turnGeneration) {
          recorded = true;
          this.turnUsage = addUsageCounts(this.turnUsage, valid);
          settle();
          return;
        }
        // Preserve the originating attempt when fallback usage arrives after tool publication.
        const origin = this.turnAttempts.get(gen);
        if (origin) {
          recorded = true;
          if (this.priorToolUsageTotal && gen < this.turnGeneration) {
            this.priorToolUsageTotal = addUsageCounts(this.priorToolUsageTotal, valid);
          }
          origin.sink.recordAttemptUsage?.(origin.requestId, origin.attemptId, valid, usageId);
        }
      },
      end: () => settle(),
      active: () => gen === this.turnGeneration
    };
  }

  private notifyUsageWaiters() {
    for (const wake of this.usageWaiters.splice(0)) wake();
  }

  private waitForTurnUsage(): Promise<void> {
    if (this.pendingForCurrentTurn() === 0 || this.lifetime.signal.aborted) {
      return Promise.resolve();
    }
    return new Promise<void>(resolve => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        this.lifetime.signal.removeEventListener('abort', done);
        resolve();
      };
      const check = () => {
        if (this.pendingForCurrentTurn() === 0 || this.lifetime.signal.aborted) {
          done();
          return;
        }
        this.usageWaiters.push(check);
      };
      this.lifetime.signal.addEventListener('abort', done, { once: true });
      this.usageWaiters.push(check);
    });
  }

  private consumeTurnUsage(): UsageCounts | undefined {
    const usage = this.turnUsage;
    this.turnUsage = undefined;
    return usage;
  }

  private priorToolUsage(): PriorToolUsage {
    return {
      complete: this.priorToolTurnsComplete,
      ...(this.priorToolUsageTotal ? { total: { ...this.priorToolUsageTotal } } : {})
    };
  }

  async startNative(launch: NativeLaunch) {
    const result = await launch({
      tools: this.tools,
      timeoutMs: this.timeout,
      completedToolTurns: () => this.completedToolTurns,
      expectedTool: () => this.expectedTool(),
      liveness: () => this.liveness,
      callTool: (name, args) => this.callTool(name, args),
      recordUsage: usage => this.recordUsage(usage),
      beginUsage: () => this.beginUsage(),
      currentUsage: () => this.turnUsage,
      hasPendingUsage: () => this.pendingForCurrentTurn() > 0,
      priorToolUsage: () => this.priorToolUsage()
    }, this.lifetime.signal);
    await this.finish(result);
  }

  async start(launch: Launch) {
    const token = randomBytes(32).toString('hex');
    const listener = this.listener = createServer(async (req, res) => {
      if (req.url !== '/mcp' || req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(404).end();
        return;
      }
      const server = new Server({ name: 'grunt', version: '1' }, { capabilities: { tools: {} } });
      server.setRequestHandler(ListToolsRequestSchema, () => ({
        tools: this.strictToolChoice && this.expected?.name && !this.providerSelectsTools
          ? this.tools.filter(tool => this.names.get(tool.name) === this.expected!.name) : this.tools
      }));
      server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
        const name = params.name.replace(strippedToolPrefixRe, '');
        return { content: [{ type: 'text', text: await this.callTool(name, params.arguments ?? {}) }] };
      });
      try {
        const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
        await server.connect(transport);
        res.once('close', () => { void server.close(); });
        await transport.handleRequest(req, res);
      } catch { if (!res.headersSent) res.writeHead(500).end(); }
    });
    const listening = once(listener, 'listening', { signal: this.lifetime.signal });
    listener.listen({ port: 0, host: '127.0.0.1', signal: this.lifetime.signal });
    await listening;
    this.lifetime.signal.throwIfAborted();
    const addr = listener.address();
    if (!addr || typeof addr === 'string') throw new Error('MCP listener unavailable');
    const result = await launch({
      url: `http://127.0.0.1:${addr.port}/mcp`,
      headers: { Authorization: `Bearer ${token}` },
      tools: [...this.names.keys()],
      toolAliases: new Map([...this.names.entries()].map(([alias, original]) => [original, alias])),
      timeoutMs: this.timeout,
      completedToolTurns: () => this.completedToolTurns,
      expectedTool: () => this.expectedTool(),
      liveness: () => this.liveness,
      recordUsage: usage => this.recordUsage(usage),
      beginUsage: () => this.beginUsage(),
      currentUsage: () => this.turnUsage,
      hasPendingUsage: () => this.pendingForCurrentTurn() > 0,
      priorToolUsage: () => this.priorToolUsage()
    }, this.lifetime.signal);
    await this.finish(result);
  }

  private async finish(result: Completion) {
    if (this.strictToolChoice
      ? (this.expected && !this.turnHadCalls)
      : (this.expected && !this.completedToolTurns && result.finishReason !== 'length')) {
      throw new SourceError('upstream', 'CLI did not satisfy tool choice');
    }
    if (this.pendingForCurrentTurn() > 0) {
      await this.waitForTurnUsage();
    }
    if (this.lifetime.signal.aborted) return;
    const usage = this.consumeTurnUsage();
    this.turnGeneration++;
    this.terminal.resolve(withUsageCounts(result, usage, this.completedToolTurns > 0 && usage !== undefined));
  }

  private flushToolTurn() {
    const calls = this.queued.splice(0);
    const selected = this.strictToolChoice ? this.expected?.name : undefined;
    if (selected && !calls.every(call => call.function.name === selected)) {
      this.close(new SourceError('upstream', 'CLI did not satisfy tool choice'));
      return;
    }
    this.issued = calls;
    this.turnHadCalls = true;
    const usage = this.consumeTurnUsage();
    this.turnGeneration++;
    if (usage) this.priorToolUsageTotal = addUsageCounts(this.priorToolUsageTotal, usage);
    else this.priorToolTurnsComplete = false;
    this.turn.resolve(withUsageCounts({ text: '', calls: structuredClone(this.issued), finishReason: 'tool_calls', free: true }, usage));
    this.resetIdle();
  }

  private schedule() {
    if (!this.queued.length || this.issued.length || this.batch || this.waitingForUsage) return;
    this.batch = setTimeout(() => {
      this.batch = undefined;
      if (this.pendingForCurrentTurn() === 0) {
        this.flushToolTurn();
        return;
      }
      // Wait within the turn deadline for every contributing upstream response in this turn.
      this.waitingForUsage = true;
      void this.waitForTurnUsage().finally(() => {
        this.waitingForUsage = false;
        if (!this.lifetime.signal.aborted && this.queued.length && !this.issued.length) {
          this.flushToolTurn();
        }
      });
    }, 10);
  }

  wait(signal: AbortSignal) {
    const abort = () => {
      if (this.classifyDeadlineAbort && isTimeoutAbortReason(signal.reason)) {
        this.abort(signal.reason);
        return;
      }
      this.close(signal.reason);
    };
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    return Promise.race([this.terminal.promise, this.turn.promise]).finally(() => signal.removeEventListener('abort', abort));
  }

  abortedReason(fallback: unknown): unknown {
    return this.abortedWith ? this.abortedWith.reason : fallback;
  }

  allowsClassifiedAbortError(): boolean {
    return this.classifyDeadlineAbort && this.abortedWith !== undefined && isTimeoutAbortReason(this.abortedWith.reason);
  }

  private tearDownResources(error: unknown) {
    this.lifetime.abort(error);
    clearTimeout(this.batch);
    clearTimeout(this.idle);
    this.waitingForUsage = false;
    this.pendingByTurn.clear();
    this.usageWaiters.length = 0;
    this.listener?.close();
    this.listener?.closeAllConnections();
    for (const call of this.pending.values()) call.reject(error);
    this.pending.clear();
  }

  abort(error: unknown) {
    this.abortedWith ??= { reason: error };
    this.tearDownResources(error);
    // Let the launching transport finish its abort teardown (e.g. PTY screen error
    // classification) before falling back to the raw abort reason.
    if (!this.abortGraceTimer) {
      this.abortGraceTimer = setTimeout(() => this.close(error), 3000);
      this.abortGraceTimer.unref();
    }
  }

  matchesTurnState(request: ModelRequest, messages: ModelRequest['messages'], assistantIndex: number): boolean {
    const assistant = messages[assistantIndex];
    const results = messages.slice(assistantIndex + 1);
    const ids = new Set(results.map(r => r.tool_call_id));
    return this.history === this.historyFor(messages.slice(0, assistantIndex))
      && assistant?.role === 'assistant'
      && assistant.content === ''
      && isDeepStrictEqual(this.issued.map(comparableCall), assistant.tool_calls?.map(comparableCall))
      && this.issued.length > 0
      && ids.size === results.length
      && ids.size === this.issued.length
      && this.issued.every(c => ids.has(c.id))
      && (!request.tools.length || canonicalJson(request.tools) === this.scope);
  }

  matchesResume(request: ModelRequest, messages: ModelRequest['messages'], assistantIndex: number): boolean {
    if (!this.matchesTurnState(request, messages, assistantIndex)) return false;
    if (this.strictToolChoice) {
      const selected = request.expectedFunctionCall?.name;
      if (selected && (!this.validators.has(selected) || ![...this.names.values()].includes(selected))) {
        return false;
      }
    }
    return true;
  }

  resume(request: ModelRequest, messages: ModelRequest['messages'], assistantIndex: number) {
    const results = messages.slice(assistantIndex + 1);
    if (!this.matchesTurnState(request, messages, assistantIndex)) {
      this.close(mismatch());
      throw mismatch();
    }
    if (this.strictToolChoice) {
      const selected = request.expectedFunctionCall?.name;
      if (selected && !this.validators.has(selected)) {
        const error = requestRefusal('Requested MCP tool is unavailable');
        this.close(error);
        throw error;
      }
      if (selected && ![...this.names.values()].includes(selected)) {
        const error = new SourceError('upstream', 'CLI did not satisfy tool choice');
        this.close(error);
        throw error;
      }
      this.expected = request.expectedFunctionCall;
      this.turnHadCalls = false;
    }
    // A validated continuation unblocks the same CLI invocation. Preserve its
    // dispatch identity without recording a new dispatch or claiming a served
    // model. Explicit model evidence on this turn still takes precedence.
    const attempt = currentDiagnosticContext()?.attemptModel;
    if (attempt && this.launchModel) attempt.dispatched ??= this.launchModel;
    this.history = this.historyFor(messages, true);
    this.turn = deferred<Completion>();
    this.issued = [];
    this.turnGeneration++;
    this.turnUsage = undefined;
    this.captureTurnAttempt();
    this.completedToolTurns++;
    this.liveness = providerLiveness();
    this.liveness?.accept();
    clearTimeout(this.idle);
    for (const result of results) {
      this.pending.get(result.tool_call_id!)!.resolve(messageText(result.content));
      this.pending.delete(result.tool_call_id!);
    }
    this.schedule();
  }

  close(error: unknown) {
    clearTimeout(this.abortGraceTimer);
    this.abortGraceTimer = undefined;
    this.terminal.reject(error);
    this.tearDownResources(error);
  }
}

export class McpToolProxy {
  private sessions = new Map<Session, Promise<void>>();
  constructor(private readonly options?: McpToolProxyOptions) {}

  private lookupSession(request: ModelRequest) {
    const key = conversationKey(request);
    const messages = request.messages;
    const last = messages.findLastIndex(m => m.role !== 'tool');
    const results = messages.slice(last + 1);
    const candidates = [...this.sessions.keys()].filter(s => s.key === key && !s.lifetime.signal.aborted);
    const ids = new Set([...results.map(m => m.tool_call_id), ...(messages[last]?.tool_calls ?? []).map(c => c.id)]);
    const session = candidates.find(s => s.issued.some(c => ids.has(c.id)));
    return { messages, last, results, candidates, session };
  }

  hasPausedSession(request: ModelRequest): boolean {
    const { messages, last, results, session } = this.lookupSession(request);
    return Boolean(results.length && last >= 0 && session?.matchesResume(request, messages, last));
  }

  resume(request: ModelRequest, signal: AbortSignal, options?: { replayHistory: boolean }): Promise<Completion> | undefined {
    const { messages, last, results, candidates, session } = this.lookupSession(request);
    if (session) {
      session.resume(request, messages, last);
      return session.wait(signal);
    }
    if (request.sessionId) {
      for (const stale of candidates) if (stale.issued.length) stale.close(mismatch());
    }
    if (results.length && options?.replayHistory) {
      const assistant = messages[last];
      const calls = assistant?.tool_calls ?? [];
      const returned = new Set(results.map(message => message.tool_call_id));
      if (assistant?.role === 'assistant' && calls.length === results.length && returned.size === results.length
        && calls.every(call => call.id && returned.delete(call.id))) return;
      throw mismatch();
    }
    if (results.length && !request.handoffPrompt) {
      // Stateless harnesses can rewind and replace both the assistant and result
      // IDs. Retire only a uniquely identifiable paused history.
      if (!request.sessionId && last >= 0) {
        const history = historyKey(messages.slice(0, last));
        const stale = candidates.filter(s => s.issued.length && s.history === history);
        if (stale.length === 1) stale[0]!.close(mismatch());
      }
      throw mismatch();
    }
  }

  start(request: ModelRequest, signal: AbortSignal, timeout: number, launch: Launch, options?: { classifyDeadlineAbort?: boolean }) {
    return this.startSession(new Session(request, timeout, this.options, false, options?.classifyDeadlineAbort === true), signal, session => session.start(launch));
  }

  startNative(request: ModelRequest, signal: AbortSignal, timeout: number, launch: NativeLaunch, options?: { classifyDeadlineAbort?: boolean }) {
    return this.startSession(new Session(request, timeout, this.options, true, options?.classifyDeadlineAbort === true), signal, session => session.startNative(launch));
  }

  private startSession(session: Session, signal: AbortSignal, launch: (session: Session) => Promise<void>) {
    const done = launch(session).catch(error => {
      const classified = session.allowsClassifiedAbortError()
        && error instanceof SourceError
        && ['quota', 'logged_out', 'refused'].includes(error.code);
      session.close(classified ? error : session.abortedReason(error));
    }).finally(() => {
      session.close(session.abortedReason(new SourceError('cancelled', 'MCP session ended')));
      this.sessions.delete(session);
    });
    this.sessions.set(session, done);
    return session.wait(signal);
  }

  async close(reason: unknown = new SourceError('cancelled', 'MCP session stopped')) {
    const active = [...this.sessions.entries()];
    for (const [session] of active) session.close(reason);
    await Promise.all(active.map(([, done]) => done));
  }
}
